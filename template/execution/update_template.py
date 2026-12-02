#!/usr/bin/env python3
"""
update_template.py — Safe harness update driver.

Reads .agent/update-manifest.yaml and applies harness updates
from a source directory, respecting HARNESS/WORKSPACE/DERIVED/MERGE boundaries.

Usage:
  python3 execution/update_template.py [--dry-run] [--apply] [--source DIR]

Default mode is --dry-run (safe, read-only). Pass --apply to write changes.
"""
import argparse
import base64
import errno
import fnmatch
import hashlib
import json
import os
import posixpath
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from pydeps import require
except ImportError:  # the updater can run before pydeps.py has been delivered
    pass
else:
    require("yaml")


# Baseline hash store for the HARNESS overwrite guard (GitHub issue #104).
# Flat JSON map of manifest "path" string -> sha256 hex digest of the content
# last written to that path FROM the template/upstream source. Used to detect
# whether a HARNESS file has in-flight local modifications since the last
# sync before silently clobbering it.
TEMPLATE_BASELINES_PATH = Path(".agent/memory/scratch/template_baselines.json")

# Operator opt-in allow-list for the symlink guard (update-template-write-
# safety-hardening F2). Plain-text, one fnmatch pattern per line, same
# comment/blank-line-skipping convention as .agent/no-update. Off by default
# -- when this file doesn't exist, _refuse_symlinked_write() behaves exactly
# as before this feature.
ALLOWED_SYMLINKS_PATH = Path(".agent/allowed-symlinks")

# Populated once by main() (persistent file + any --allow-symlink CLI
# values) before the first write-capable guard call in a real --apply run.
# _refuse_symlinked_write() reads this module-level list directly so the
# opt-in is enforced at the single shared choke-point without touching any
# of its ~15 call sites individually.
_ALLOWED_SYMLINK_PATTERNS: list[str] = []

# Applied-version state file (issue #1293 follow-on) — direct-write updater-owned
# state, tracked outside .agent/update-manifest.yaml entirely (same pattern as
# .agent/version itself). Written on EVERY --apply run (delivery-integrity F4b),
# carrying a "delivery" field of "complete" or "partial" plus the withheld/failed
# paths, so the stamp describes what actually landed instead of freezing at an
# old value on exactly the runs that delivered most of their content.
TEMPLATE_STATE_PATH = Path(".agent/.template_state")

# Workspace-provenance field inside .agent/.template_state (delivery-integrity
# F4b addendum). The stamp is a TRACKED file, so every clone and fork of a
# harness repo inherits the upstream workspace's stamp as its own: a checkout
# that has never applied anything starts life asserting that it has, and the
# receipt looks perfectly current because bump_version.sh keeps it moving. An
# inherited stamp reads as HIGH confidence to _stamp_is_high_confidence() and
# can drive a hard refusal on a workspace it says nothing about.
#
# Gitignoring the file was rejected: it makes an inherited stamp less likely
# while leaving it exactly as undetectable, and does nothing about the stamps
# already sitting in every existing clone. Identity flags those on the very
# next read, with no migration.
#
# ABSENCE OF IDENTITY IS THE INHERITED SIGNATURE, not a compatibility
# exemption. Every stamp written before this feature — including the one
# committed in this repo — carries no identity, which is exactly the
# population that must stop being trusted. There is deliberately no
# "unstamped means local" escape hatch.
WORKSPACE_IDENTITY_FIELD = "workspace_id"

# How far .agent/.template_state may trail local .agent/version, in patch
# releases, before it stops being trustworthy evidence about upstream
# (delivery-integrity F4). Consulted ONLY when the incoming version sorts
# BELOW the stamp: a healthy consumer restamps on every --apply, so more than
# a handful of patch releases of drift means deliveries are not landing or not
# stamping — which is a fact about this workspace, not about upstream. Its
# only effect is to DOWNGRADE a hard refusal to a warning, so erring generous
# is the safe direction.
STAMP_STALENESS_PATCH_LIMIT = 5

# Name the harness checkout answers to when profile.json carries no
# `harness_name` (GH #1369) or cannot be read. The self-update guard compared
# the WORKSPACE file against this literal for its whole life; keeping it as the
# fallback means a workspace scaffolded before that field existed classifies
# exactly as it always did, while a renamed fork is covered by the profile.
HARNESS_NAME_FALLBACK = "Athanor"

# The only two values write_template_state() ever writes into
# .agent/.template_state's `delivery` field. _stamp_is_high_confidence() tests
# MEMBERSHIP against these rather than mere presence: the stamp is a plain file
# any local process can write, and a presence test would let `delivery: "x"`
# re-arm a refusal that the real writer would never have armed.
DELIVERY_COMPLETE = "complete"
DELIVERY_PARTIAL = "partial"


def _lf_text(data: bytes) -> bytes:
    """Fold CRLF to LF in text content before hashing.

    With git core.autocrlf=true (the Windows default) every checked-out file is
    CRLF while the upstream and historical blobs are LF, so raw-byte hashes
    never matched and the whole tree was withheld as hand-edited. Binary
    content (any NUL byte) is left alone.
    """
    return data if b"\x00" in data else data.replace(b"\r\n", b"\n")


def _heal_crlf_checkout(src_file: Path, dst_file: Path, label: str) -> None:
    """Give an autocrlf=true checkout upstream's LF bytes back.

    The hashes above fold CRLF, so a harness .sh checked out as CRLF reads as
    "unchanged" and was never rewritten -- and bash dies on $'\\r'. Content is
    identical once folded, so this is not a delivery and takes no backup.
    execution/.gitattributes (eol=lf) keeps it LF from here on. Never raises.
    """
    try:
        raw = dst_file.read_bytes()
        if b"\r\n" not in raw or b"\x00" in raw:
            return
        want = src_file.read_bytes()
        if b"\r\n" in want or _lf_text(raw) != want:
            return
        _copy2_nofollow(src_file, dst_file, label)
    except OSError:
        pass


def _sha256_of_file(path: Path) -> str:
    """Return the sha256 hex digest of a file's content, line endings folded."""
    return hashlib.sha256(_lf_text(path.read_bytes())).hexdigest()


def load_template_baselines(store_path: Path = TEMPLATE_BASELINES_PATH) -> dict:
    """Load the HARNESS baseline hash store.

    Missing file, missing directory tree, or corrupt/malformed JSON all
    degrade gracefully to "no baselines recorded" (empty dict) — this must
    never raise or block the update.
    """
    if not store_path.exists():
        return {}
    try:
        data = json.loads(store_path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if not isinstance(data, dict):
        return {}
    return data


def save_template_baselines(
    baselines: dict, store_path: Path = TEMPLATE_BASELINES_PATH,
    stop_at: Path | None = None,
) -> None:
    """Write the baseline hash store, creating parent directories as needed.

    Also serves as the self-heal path: a corrupt store gets overwritten with
    a fresh, valid one the next time a baseline is recorded.

    Symlink refusal (template-update-actually-updates F10, #11): lower
    blast radius than a HARNESS delivery (this is our own bookkeeping, and
    a refused write here just means the baseline that would have been
    recorded is not, which degrades to F5's already-safe "no record ->
    treat as diverged" default), but the missing-check pattern is
    identical, so it is closed for consistency. No caller inspects this
    function's return value, so a refusal degrades silently to a no-op
    write, exactly like the pre-existing corrupt-store degrade path.

    stop_at (F21) lets a caller writing a store OUTSIDE the current working
    directory -- --record-scaffold-baselines targets a freshly scaffolded
    PROJECT path, not necessarily cwd -- bound the symlink ancestor walk at
    that project's own root instead of defaulting to Path.cwd(), which
    would be wrong for that call site. Defaults to None, which
    _refuse_symlinked_write() itself resolves to Path.cwd() -- every
    existing caller is unaffected.
    """
    if _refuse_symlinked_write(store_path, "template baseline store", stop_at=stop_at):
        return
    store_path.parent.mkdir(parents=True, exist_ok=True)
    _write_text_nofollow(
        store_path, json.dumps(baselines, indent=2, sort_keys=True) + "\n",
        "template baseline store",
    )


# Critical harness files that MUST exist in any onboarded workspace.
# Backstop pass guarantees these land even when the main manifest loop is
# bypassed by (a) .agent/no-update protection on a covering glob, (b) gh fetch
# fallback to a missing template/ dir, or (c) downstream that never ran
# update_template.py during initial onboard.
REQUIRED_FILES: list[str] = [
    "execution/handoff_check.py",
    "execution/mission.py",
    "execution/contract.py",
    ".agent/handoffs.yaml",
]


def _contains_symlink_component(path: Path, stop_at: Path) -> tuple[bool, Path | None]:
    """Walk `path`'s ancestor chain (leaf first, inclusive) up to and
    including `stop_at`, returning (True, offending_component) if ANY
    component in that chain is itself a symlink -- not just the leaf.

    `stop_at` is normally the workspace root (Path.cwd() when this script
    runs) — every write this script performs targets a path under it, so
    checking further up the filesystem than that adds nothing. Relative vs.
    absolute symlink targets make no difference (is_symlink()/lstat do not
    distinguish target format).

    This is the SINGLE walk implementation (template-update-actually-
    updates F10) reused by _sync_file_with_guard()'s leaf check,
    copy_harness()'s and apply_fresh_manifest_backstop()'s directory
    branches (checked once against the entry root itself before entering),
    and merge_line_union()/merge_json_deep() (which had ZERO symlink
    awareness at any level before this fix) -- so the ancestor-walk logic
    exists once, not reimplemented at each call site.
    """
    p = path if path.is_absolute() else Path.cwd() / path
    try:
        stop_resolved = stop_at.resolve()
    except OSError:
        stop_resolved = stop_at if stop_at.is_absolute() else Path.cwd() / stop_at

    for comp in [p] + list(p.parents):
        try:
            comp_resolved = comp.resolve()
        except OSError:
            comp_resolved = comp
        if comp_resolved == stop_resolved:
            break
        if comp.is_symlink():
            return True, comp
    return False, None


def _describe_symlink_target(offending: Path) -> str:
    """Format an offending symlink component's resolved (or unresolvable) target."""
    try:
        return str(offending.resolve())
    except OSError:
        return f"{os.readlink(offending)} (unresolvable)"


def _load_allowed_symlinks(path: Path = ALLOWED_SYMLINKS_PATH) -> list[str]:
    """Load the operator opt-in allow-list for _refuse_symlinked_write()
    (update-template-write-safety-hardening F2), following the same
    comment/blank-line-skipping plain-text convention as the .agent/no-update
    loader in main(). Returns an empty list when the file doesn't exist --
    the opt-in is off by default, and default (opt-in-unset) behavior stays
    byte-for-byte unchanged.
    """
    patterns: list[str] = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                patterns.append(line)
    return patterns


def _is_allowed_symlink(offending: Path, patterns: list[str], stop_at: Path) -> bool:
    """Check whether `offending` -- the actual symlinked ancestor component
    _contains_symlink_component() flagged, not necessarily the leaf write
    target -- matches an operator-declared allow-list pattern.

    Matches `offending`'s path relative to `stop_at` (the same relative form
    operators write in .agent/allowed-symlinks, e.g. ".agent/memory/scratch")
    against each pattern with the same fnmatch-or-exact-match rule main()'s
    is_protected() already uses for .agent/no-update. Because `offending` is
    the symlinked component itself, an allow-listed ancestor still matches
    when a deeper file under it is the real write target.
    """
    if not patterns:
        return False
    try:
        stop_resolved = stop_at.resolve()
    except OSError:
        stop_resolved = stop_at if stop_at.is_absolute() else Path.cwd() / stop_at
    try:
        rel_str = str(offending.relative_to(stop_resolved))
    except ValueError:
        rel_str = str(offending)
    for pattern in patterns:
        if fnmatch.fnmatch(rel_str, pattern) or rel_str == pattern:
            return True
    return False


def _refuse_symlinked_write(path: Path, label: str, stop_at: Path | None = None) -> bool:
    """Full-path symlink guard shared by every write site in this file
    (template-update-actually-updates F10, extended beyond contract-f5's 6
    rows to all ~15 write-to-destination sites enumerated from source: the
    HARNESS delivery/backstop paths, the MERGE category, the state-file
    writers (update_profile_version, write_template_state,
    save_template_baselines), and backup creation itself).

    Checks `path`'s full ancestor chain via _contains_symlink_component();
    if any component is a symlink, prints a standard WARN naming `label`
    (the caller's description of what was being written), the offending
    component, and its resolved target, and returns True (caller MUST
    refuse the write -- never unlink-and-replace). Returns False when the
    path is clear to write.
    """
    stop_at = stop_at if stop_at is not None else Path.cwd()
    contains_symlink, offending = _contains_symlink_component(path, stop_at=stop_at)
    if not contains_symlink:
        return False
    target_desc = _describe_symlink_target(offending)
    if _is_allowed_symlink(offending, _ALLOWED_SYMLINK_PATTERNS, stop_at):
        print(
            f"  INFO  {label} is reached through a symlink at {offending} -> "
            f"{target_desc} — proceeding (allow-listed via "
            f"{ALLOWED_SYMLINKS_PATH} or --allow-symlink)."
        )
        return False
    print(
        f"  WARN  {label} is reached through a symlink at {offending} -> "
        f"{target_desc} — REFUSING to write through a symlinked "
        "destination (would write content to an external, potentially "
        "attacker- or operator-controlled path). Replace or remove the "
        "symlink manually, then re-run, if this path should hold "
        "canonical content."
    )
    return True


def _open_fd_nofollow(path: Path, label: str, stop_at: Path | None = None) -> int | None:
    """Fd-pinned successor to _refuse_symlinked_write() (update-template-
    write-safety-hardening F3) that closes the check-then-write TOCTOU
    window: the ancestor-walk check and the write now happen against the
    SAME open() syscall/fd instead of a path-string check followed by a
    separately re-resolved write call.

    Runs the identical ancestor-walk check _refuse_symlinked_write() uses
    (same helper, same messages, same F2 allow-list consultation):
      - Symlink found, NOT allow-listed -> WARN, return None (refused).
      - Symlink found, allow-listed -> INFO, open the leaf WITHOUT
        O_NOFOLLOW (follows the symlink, writes through it) -- required so
        F2's operator-authorized escape hatch keeps working unchanged.
      - No symlink found at check time -> open the leaf WITH O_NOFOLLOW.
        If the leaf was swapped for a symlink in the race window between
        the check above and this exact syscall, the kernel refuses to
        follow it and raises OSError(errno.ELOOP) -- caught explicitly and
        treated as a refusal, same as a normal symlink-refusal WARN. Any
        other OSError is a real, unrelated filesystem error and propagates.

    Returns a writable fd on success, or None if refused.
    """
    stop_at = stop_at if stop_at is not None else Path.cwd()
    contains_symlink, offending = _contains_symlink_component(path, stop_at=stop_at)
    if contains_symlink:
        target_desc = _describe_symlink_target(offending)
        if _is_allowed_symlink(offending, _ALLOWED_SYMLINK_PATTERNS, stop_at):
            print(
                f"  INFO  {label} is reached through a symlink at {offending} -> "
                f"{target_desc} — proceeding (allow-listed via "
                f"{ALLOWED_SYMLINKS_PATH} or --allow-symlink)."
            )
            return os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o644)
        print(
            f"  WARN  {label} is reached through a symlink at {offending} -> "
            f"{target_desc} — REFUSING to write through a symlinked "
            "destination (would write content to an external, potentially "
            "attacker- or operator-controlled path). Replace or remove the "
            "symlink manually, then re-run, if this path should hold "
            "canonical content."
        )
        return None

    try:
        return os.open(
            str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0), 0o644
        )
    except OSError as e:
        if e.errno == errno.ELOOP:
            print(
                f"  WARN  {label} was swapped for a symlink between the "
                "ancestor check and the write (race window) — REFUSING to "
                "write through a symlinked destination."
            )
            return None
        raise


def _write_text_nofollow(path: Path, text: str, label: str, stop_at: Path | None = None) -> bool:
    """Fd-pinned replacement for the "_refuse_symlinked_write() then
    Path.write_text()" pattern. Returns True on success, False if refused
    (symlinked destination, not allow-listed, or swapped mid-race)."""
    fd = _open_fd_nofollow(path, label, stop_at=stop_at)
    if fd is None:
        return False
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    return True


def _write_text_atomic_nofollow(path: Path, text: str, label: str,
                                stop_at: Path | None = None) -> bool:
    """All-or-nothing sibling of _write_text_nofollow() (F33, Codex finding 4).

    _write_text_nofollow() opens the destination with O_TRUNC and writes in
    place, so a crash or a concurrent writer can leave a truncated or
    internally mixed file. .agent/.template_state cannot afford that: it
    carries `reconcile_from`, `withheld`, `untracked` and now
    `bootstrap_unresolved` together, and a torn write loses the anchor and the
    debt record at the same time -- the one state from which the recovery this
    feature exists for cannot start.

    Writes to a fresh temp file in the SAME directory, fsyncs it, then
    os.replace()s it over the destination. The temp name comes from
    tempfile.mkstemp(), never a predictable one: a fixed sibling name is a
    plantable symlink target, and replacing a symlink planted there would
    truncate whatever it points at before the rename ever ran.

    Symlink semantics are delegated to _write_text_nofollow() unchanged, so
    both the refusal WARN and F2's allow-listed write-through hatch behave
    exactly as they do today. Only the ordinary, non-symlinked case becomes
    atomic -- and it is also strictly safer in the race window, since
    os.replace() swaps the name and can never write THROUGH a symlink planted
    after the check.
    """
    stop_at = stop_at if stop_at is not None else Path.cwd()
    contains_symlink, _offending = _contains_symlink_component(path, stop_at=stop_at)
    if contains_symlink:
        return _write_text_nofollow(path, text, label, stop_at=stop_at)

    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, str(path))
        return True
    except BaseException:
        # Never leave the scratch file behind on any failure path, including
        # KeyboardInterrupt -- the destination is untouched either way.
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _copy2_nofollow(src: Path, dst: Path, label: str, stop_at: Path | None = None) -> bool:
    """Fd-pinned replacement for the "_refuse_symlinked_write() then
    shutil.copy2()" pattern. Preserves shutil.copy2()'s mode/mtime copy
    semantics via fchmod/utime on the already-open fd. Returns True on
    success, False if refused (symlinked destination, not allow-listed, or
    swapped mid-race)."""
    fd = _open_fd_nofollow(dst, label, stop_at=stop_at)
    if fd is None:
        return False
    src_stat = os.stat(src)
    with os.fdopen(fd, "wb") as f:
        with open(src, "rb") as sf:
            shutil.copyfileobj(sf, f)
        f.flush()
        # Windows has no os.fchmod and (before 3.13) no fd-based os.utime
        if hasattr(os, "fchmod"):
            os.fchmod(f.fileno(), stat.S_IMODE(src_stat.st_mode))
        if os.utime in os.supports_fd:
            os.utime(f.fileno(), ns=(src_stat.st_atime_ns, src_stat.st_mtime_ns))
    if not hasattr(os, "fchmod"):
        os.chmod(dst, stat.S_IMODE(src_stat.st_mode))
    if os.utime not in os.supports_fd:
        os.utime(dst, ns=(src_stat.st_atime_ns, src_stat.st_mtime_ns))
    return True


class BackupDirRefused(Exception):
    """Raised by _create_guarded_backup_dir() when the constructed backup
    directory's own ancestor chain contains a symlink. This function never
    decides what "refused" means for the caller's run -- main()'s --apply
    aborts the whole run over it; cmd_reconcile_from_history() degrades to
    "delivery deferred" for this run, same as an unavailable live tree.
    """


def remove_if_no_files(root: Path) -> None:
    """Remove `root` and its subdirectories when the tree holds no file, so a
    run that backed nothing up leaves no directory behind."""
    if root.is_symlink() or not root.is_dir():
        return
    if any(not p.is_dir() or p.is_symlink() for p in root.rglob("*")):
        return
    for directory in sorted((p for p in root.rglob("*") if p.is_dir()), reverse=True):
        directory.rmdir()
    root.rmdir()


def _create_guarded_backup_dir(prefix: str) -> Path:
    """Construct, symlink-check, and mkdir a fresh timestamped backup
    directory under .agent/memory/scratch/ -- the single implementation
    shared by main()'s --apply backup_dir and cmd_reconcile_from_history()'s
    reconcile-backup dir (template-update-actually-updates F14). Lowest
    severity of the write sites this mission has closed (the timestamp
    component is partially unpredictable), but .agent/memory/scratch/
    itself is a fixed, predictable, symlinkable path an attacker can plant
    ahead of any run, so it gets the same ancestor-walk check as every
    other write site here.

    `prefix` is the label before the timestamp (e.g. "update-backup",
    "reconcile-backup"); the timestamp is generated fresh on every call so
    two calls never collide.

    Raises BackupDirRefused (never returns a partially-created directory)
    if any component of the resulting path's ancestor chain, up to the
    workspace root, is a symlink.
    """
    # Unique per pass: a pass never reuses a directory another pass created,
    # even within the same second (an updater that re-execs into a newer one).
    while True:
        now = time.time()
        ts = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now))
        micro = int((now % 1) * 1_000_000)
        backup_dir = Path(f".agent/memory/scratch/{prefix}-{ts}-{micro:06d}-{os.getpid()}")
        if _refuse_symlinked_write(backup_dir, f"{prefix} directory"):
            raise BackupDirRefused(str(backup_dir))
        try:
            backup_dir.mkdir(parents=True, exist_ok=False)
        except FileExistsError:
            continue
        return backup_dir


def _sync_file_with_guard(
    src_file: Path, dst_file: Path, backup_dir: Path | None, baseline_key: str,
    force: bool = False, predict: bool = False,
    refused_out: list[str] | None = None,
    untracked_out: list[str] | None = None,
) -> str:
    """Single point of write for one HARNESS file (issue #104, round 2; force=
    True path is issue #1348's remediation / F6).

    Checks the baseline-hash guard for dst_file, then either backs up + copies
    src_file over it and refreshes the baseline, or WARNs and leaves dst_file
    byte-for-byte untouched. Both copy_harness()'s single-file branch and its
    directory/rglob branch route every individual file write through this
    helper, so the guard applies uniformly and is independent of manifest
    entry order — a directory entry can never clobber a file before a later
    file-level entry's own guard would have run, because the check lives here,
    at the point of write, not in the manifest-loop dispatch.

    force=True bypasses the guard for THIS baseline_key only, when (and only
    when) this function actually reaches the guarded branch below — the
    caller (main()) only ever invokes copy_harness()/this function from the
    --apply code path; the --dry-run branch of the manifest loop never calls
    into copy_harness at all, so passing --force-path without --apply can
    never write anything, by construction, not by an extra check here. A
    backup is still taken before a forced overwrite, exactly like the normal
    unguarded path below — --force-path's entire purpose is to deliberately
    destroy a local hand-patch, and the backup is the cheap, unconditional
    undo for that irreversible-by-default action; there is no reason to skip
    it just because the guard was bypassed.

    Returns "copied", "unchanged", "skipped", or "forced". "forced" is
    returned ONLY when the guard-bypass branch below actually fired (a local
    baseline mismatch was found and force=True let it through) — never
    merely because the caller passed force=True. A --force-path name for a
    file with no local modifications (or no baseline recorded yet, e.g. a
    fresh delivery that was never installed locally) has nothing to force;
    reporting "forced" for that case would announce that local modifications
    were cleared when none existed, which is exactly the kind of overstated
    success this feature exists to eliminate, not reproduce.

    predict=True (template-update-actually-updates F10) runs every decision
    branch below exactly as normal -- symlink refusal, byte-identical
    short-circuit, baseline-hash divergence check, --force-path bypass --
    and returns the SAME outcome vocabulary, but suppresses every actual
    write (backup copy, destination write, baseline-store update). This is
    the single point of write AND the single point of prediction: --dry-run
    calls this exact function (via predict_harness() below) instead of
    re-deriving a second, independently maintained guess from
    src_path.exists(), which is how the preview and the real --apply
    outcome silently drifted apart in the first place.

    untracked_out (baseline-guard-clearability F1/D1) is an optional
    accumulator, parallel to refused_out: every baseline_key withheld
    because it carries NO recorded baseline (as opposed to a real baseline
    mismatch) is appended to it. "No record of whether this file ever
    diverged" is a state distinct from "this file was locally modified" --
    conflating the two is exactly what made Omarchy's byte-identical,
    never-edited execution/bump_version.sh read as a local hand-edit and
    get withheld forever. main() uses this list to annotate the WITHHELD
    report honestly and to decide whether .agent/.template_state needs a
    `reconcile_from` anchor written (see write_template_state()).
    """
    guard_bypassed = False

    # Symlink refusal (template-update-actually-updates F8 EDGE 1, extended to
    # full-path ancestor checking by F10) -- checked FIRST, unconditionally,
    # before anything else in this function. A HARNESS destination reached
    # through a symlink -- whether the leaf itself, an intermediate directory,
    # or the manifest entry root -- is a write-target-confusion / potential
    # escape hazard, not a staleness question: Path.is_file() returns True for
    # a symlink pointing at a regular file (and normal OS path resolution
    # transparently follows a symlinked ANCESTOR directory before ever
    # lstat-ing the leaf), so without a full-chain check a legitimate row-C
    # write (local matches baseline, incoming differs -- exactly the case F5
    # delivers freely) would fall through to shutil.copy2() below, which
    # follows symlinks and writes attacker- or operator-controlled content to
    # whatever external path the link resolves to, possibly outside the
    # workspace entirely. Refuse unconditionally -- this is NOT bypassable via
    # --force-path (force clears a recorded/no-record content divergence; it
    # does not authorize redirecting a write through an arbitrary external
    # target) and never silently unlinks-and-replaces the link, since an
    # operator may have created it deliberately. Name the path AND its
    # resolved target so the operator can act explicitly.
    if _refuse_symlinked_write(dst_file, baseline_key):
        print(f"  ({baseline_key}: refusal above is NOT overridable via --force-path)")
        # delivery-integrity F4c-2: recorded in its OWN bucket, not merged into
        # the ordinary withheld one. This is a security event about the write
        # PATH, not a content disagreement, and the two must stay separable all
        # the way to the terminal report and the exit code.
        if refused_out is not None and baseline_key not in refused_out:
            refused_out.append(baseline_key)
        return "skipped"

    if dst_file.exists() and dst_file.is_file():
        # Idempotency short-circuit: if dst already holds byte-identical
        # content to src, there is nothing to sync — skip the backup +
        # rewrite entirely so a second --apply run on an already-current
        # workspace is a true no-op (no new backup-dir entries, no touched
        # mtimes). Applies whether or not force was requested — there is
        # nothing to force when dst already matches src.
        try:
            dst_hash = _sha256_of_file(dst_file)
            if dst_hash == _sha256_of_file(src_file):
                # F11: this is the ONE moment a baseline can be recorded for
                # free -- content already matches upstream, so nothing is at
                # risk. Returning "unchanged" without recording it (the old
                # behavior) is a dead end: an operator who hand-edits a
                # diverged file to exactly match upstream gets a clean-
                # looking "unchanged" and no baseline, so the NEXT genuine
                # upstream advance finds no record and refuses all over
                # again, forever. Gated on `not predict` like every other
                # write in this function (F10), and only writes when the
                # stored value is actually missing/stale -- an
                # already-correct record is left untouched (no pointless
                # store rewrite on every byte-identical hit).
                if not predict:
                    # Best-effort baseline recording, guaranteed-correct
                    # verdict: scoped to its OWN try/except, separate from
                    # the outer one above (which exists for the hash
                    # comparison, not for this). save_template_baselines()
                    # can raise OSError (e.g. a read-only or full
                    # .agent/memory/scratch/) -- if it does, that must NOT
                    # fall through to the outer except and skip past
                    # `return "unchanged"` below into the diverged/no-record
                    # branch, which would then report a false "no baseline,
                    # differs from incoming" refusal for content already
                    # proven byte-identical.
                    try:
                        baselines = load_template_baselines()
                        if baselines.get(baseline_key) != dst_hash:
                            baselines[baseline_key] = dst_hash
                            save_template_baselines(baselines)
                    except OSError:
                        pass
                    _heal_crlf_checkout(src_file, dst_file, baseline_key)
                return "unchanged"
        except OSError:
            pass

        baselines = load_template_baselines()
        baseline_hash = baselines.get(baseline_key)
        try:
            current_hash = _sha256_of_file(dst_file)
        except OSError:
            current_hash = None

        if baseline_key == VERSION_FILE_KEY:
            # Delivered by update_profile_version() by design, never judged
            # here; a baseline poisoned by an older updater must not hold it.
            diverged = False
            no_record = False
        elif baseline_hash:
            diverged = current_hash is not None and current_hash != baseline_hash
            no_record = False
        else:
            # No recorded baseline (template-update-actually-updates F5): the
            # store may be absent entirely, missing this key, corrupt/
            # unparseable, or present-but-empty -- load_template_baselines()
            # already collapses all four to the same falsy baseline_hash, so
            # they reach this branch identically, by construction, not by
            # four coincidentally-matching special cases.
            #
            # "No record of whether this file ever diverged" is NOT the same
            # claim as "this file has never diverged" -- only the second is
            # safe to act on by overwriting. The byte-identical short-circuit
            # above already handled the one truly safe no-record case (local
            # already matches incoming, nothing to lose); reaching this far
            # means local DIFFERS from incoming with no history to consult,
            # so the conservative default is to treat it exactly like a
            # confirmed divergence -- skip, WARN, name --force-path -- rather
            # than silently overwrite content that might be a real, precious,
            # never-synced hand-edit (GH #1343's failure mode arriving
            # through the no-baseline door instead of the old whole-directory
            # skip this mission already closed).
            diverged = current_hash is not None
            no_record = True

        if baseline_key != VERSION_FILE_KEY:
            # ...unless the local bytes are a blob the harness itself shipped
            # under this path: that is proof the file was never edited, so
            # there is nothing to protect and the update is delivered. Without
            # this, a workspace whose recorded release postdates its files
            # (SAOC, 2026-10-25: 12 provably-unedited files) is withheld on
            # every run, because only the bootstrap reconcile read the ledger.
            # It applies to a STALE baseline too, not only a missing one: a
            # file updated by a git pull instead of the updater keeps the old
            # baseline, and was withheld on every run (Alembic Win and the
            # Omarchy VM, 2026-11-22: six unedited files, cleared only by
            # --force-path).
            if diverged and _INCOMING_SHIPPED_LEDGER:
                try:
                    blob_id = _git_blob_id(dst_file)
                    if any(f"{blob_id} {candidate}" in _INCOMING_SHIPPED_LEDGER
                           for candidate in _shipped_path_candidates(baseline_key)):
                        diverged = False
                        no_record = False
                except OSError:
                    pass

        if diverged:
            if not force:
                # Shell-quoted for the "Re-run with ..." suggestions below: a
                # manifest path containing a space would otherwise be pasted
                # back as two wrong targets. Ordinary paths are unchanged.
                quoted_key = shlex.quote(baseline_key)
                # F21 requirement 2: name the release --reconcile-from-history
                # would check this path against, right here at the point of
                # refusal -- an agent reading "no record that it was ever
                # synced" has no way to judge whether reconciliation is even
                # likely to resolve anything before trying it. Sourced from
                # the SAME _read_reconcile_from_version() the reconcile
                # command itself calls, so this is one shared read, not two
                # independently-maintained ones that could drift apart.
                _named_release, _ = _read_reconcile_from_version()
                release_desc = _named_release if _named_release else "none recorded"
                if no_record:
                    # baseline-guard-clearability F1/F2: this state must never
                    # be reported as a local edit -- the operator has no
                    # evidence one happened, and a careful operator who reads
                    # a false "local modifications" claim correctly declines
                    # the remedy and stays broken forever (the live Omarchy
                    # report). Named "no baseline recorded" (the literal
                    # phrase the goldens key on), and the remedy is ordered
                    # by evidence -- reconcile first, since it can prove the
                    # file was never edited -- then force, then adopt, with
                    # the force/adopt asymmetry stated here at the point of
                    # offer, not only in --help.
                    if untracked_out is not None and baseline_key not in untracked_out:
                        untracked_out.append(baseline_key)
                    print(
                        f"  WARN  {baseline_key} has no baseline recorded "
                        "(this workspace has no record that it was ever "
                        "synced) and differs from incoming content -- "
                        "SKIPPING overwrite. Recorded release to reconcile "
                        f"against: {release_desc}. Recovery: "
                        "--reconcile-from-history checks this path against "
                        "the release this workspace records and delivers it "
                        "only if the bytes match. "
                        "--force-path delivers the incoming content NOW, "
                        "this run, and prints a loud FORCE line naming what "
                        "it destroyed (a backup is taken first) -- the "
                        "overwrite is visible immediately. --adopt-baseline "
                        "does not touch this file now, but the NEXT --apply "
                        "after it delivers the incoming content silently, "
                        "with no further warning -- adopt is only safe when "
                        "you are confident this file was never edited; if "
                        "you cannot tell, treat it as one that was. Re-run "
                        f"with --reconcile-from-history {quoted_key}, "
                        f"--force-path {quoted_key}, or --adopt-baseline "
                        f"{quoted_key} as appropriate."
                    )
                else:
                    print(
                        f"  WARN  {baseline_key} has local modifications "
                        "since the last template sync -- SKIPPING overwrite "
                        "(baseline mismatch; see .agent/memory/scratch/"
                        "template_baselines.json). Recorded release to "
                        f"reconcile against: {release_desc}. Recovery: "
                        "--reconcile-from-history checks this path against "
                        "the release this workspace records and delivers it "
                        "only if the bytes match (unlikely for a real edit). "
                        "--force-path delivers the incoming content NOW, "
                        "this run, discarding these local modifications, "
                        "and prints a loud FORCE line naming what it "
                        "destroyed (a backup is taken first) -- the "
                        "overwrite is visible immediately. --adopt-baseline "
                        "does not touch this file now, but the NEXT --apply "
                        "after it delivers the incoming content silently, "
                        "with no further warning -- adopt is only safe when "
                        "you are confident this file was never edited; if "
                        "you cannot tell, treat it as one that was. Re-run "
                        f"with --force-path {quoted_key} or "
                        f"--adopt-baseline {quoted_key} as appropriate."
                    )
                return "skipped"
            # Explicit opt-in via --force-path for this exact path. State
            # what is about to be overwritten BEFORE overwriting it —
            # naming the file and the fact that local modifications are
            # being cleared, not just printing a generic "copied" line.
            # Only reached when the guard actually had something to
            # bypass (a real baseline mismatch OR a no-record divergence),
            # so this is the one and only place "forced" may be reported.
            guard_bypassed = True
            divergence_desc = (
                "no baseline recorded for it" if no_record else
                "local modifications detected (baseline mismatch)"
            )
            print(
                f"  FORCE {baseline_key} — {divergence_desc}; overwriting "
                "with canonical content because --force-path was passed "
                "explicitly for this path"
                + (f" (backup: {backup_dir / dst_file})" if backup_dir is not None else " (no backup_dir configured)")
            )

    if dst_file.exists() and backup_dir is not None:
        # Backup-target symlink refusal (F10) -- backup_path's structure
        # under backup_dir mirrors dst_file, which is not itself attacker-
        # shaped, but a symlink planted anywhere in backup_path's OWN
        # ancestor chain (e.g. inside backup_dir from an earlier file in
        # this same run) would redirect the backup of the user's EXISTING
        # content to an attacker-chosen location -- an exfiltration path,
        # not merely a write primitive. Refuse the whole sync (not just the
        # backup) rather than proceed without the backup that protects
        # dst_file's pre-overwrite content.
        backup_path = backup_dir / dst_file
        if _refuse_symlinked_write(backup_path, f"{baseline_key} backup target"):
            # Also a refusal, and a sharper one: a symlink in the BACKUP path
            # redirects the user's existing content outward, which is an
            # exfiltration primitive rather than merely a write one.
            if refused_out is not None and baseline_key not in refused_out:
                refused_out.append(baseline_key)
            return "skipped"
        if not predict:
            backup_path.parent.mkdir(parents=True, exist_ok=True)
            _copy2_nofollow(dst_file, backup_path, f"{baseline_key} backup target")

    if not predict:
        dst_file.parent.mkdir(parents=True, exist_ok=True)
        _copy2_nofollow(src_file, dst_file, baseline_key)

        try:
            new_hash = _sha256_of_file(dst_file)
        except OSError:
            new_hash = None
        if new_hash is not None:
            baselines = load_template_baselines()
            baselines[baseline_key] = new_hash
            save_template_baselines(baselines)

    return "forced" if guard_bypassed else "copied"


def _workspace_identity() -> str:
    """Opaque, offline identity for the workspace rooted at the current
    directory (delivery-integrity F4b).

    Truncated sha256 of the workspace root's real path. Properties this must
    hold, in the order they matter:

      unique per checkout -- two checkouts on one machine, and a fork on
        another, never collide, so an inherited stamp is DISTINGUISHABLE
        rather than merely less likely;
      stable across applies -- derived from the path alone, so repeated
        --apply runs in one workspace agree and a local bump never turns a
        trusted stamp into a foreign-looking one;
      offline -- no subprocess, no `git`, no network. The stamp must be
        writable with PATH stripped to an empty directory;
      opaque -- the stamp is committed to public repos, so a raw path would
        publish a username and directory layout. A hash publishes nothing.

    A workspace that is legitimately MOVED reads as foreign afterwards. That
    is deliberate and safe: foreign only ever DOWNGRADES confidence to
    warn-and-proceed, never to a refusal, and the next --apply restamps it.
    """
    return hashlib.sha256(
        os.path.realpath(os.getcwd()).encode("utf-8")
    ).hexdigest()[:16]


def _stamp_identity_fields() -> dict:
    """The provenance fields every stamp writer must record. Single source of
    truth for both writers -- execution/bump_version.sh obtains these through
    `update_template.py --print-workspace-identity` rather than recomputing
    them, so the two can never drift (delivery-integrity F4b B15).
    """
    return {WORKSPACE_IDENTITY_FIELD: _workspace_identity()}


def _stamp_is_from_this_workspace(state: dict) -> bool:
    """Was this stamp written by an --apply/bump IN this workspace?

    False for a stamp carrying another workspace's identity AND for one
    carrying no identity at all -- see WORKSPACE_IDENTITY_FIELD's note on why
    absence is the inherited signature rather than an exemption.
    """
    if not isinstance(state, dict):
        return False
    return state.get(WORKSPACE_IDENTITY_FIELD) == _workspace_identity()


def _harness_name(workspace: Path) -> str:
    """The name that identifies the harness checkout for `workspace`.

    profile.json's `harness_name` (GH #1369, which split harness identity from
    project identity) when it carries one, else the historical literal. Never
    raises: a workspace scaffolded before that field existed, or one whose
    profile is unreadable, still resolves to the literal the self-update guard
    compared against for its whole life, so behaviour there is unchanged.
    """
    try:
        profile = json.loads((workspace / ".agent" / "profile.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return HARNESS_NAME_FALLBACK
    if not isinstance(profile, dict):
        return HARNESS_NAME_FALLBACK
    name = profile.get("harness_name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    return HARNESS_NAME_FALLBACK


def is_harness_checkout(workspace: str | Path = ".") -> bool:
    """Is `workspace` the harness checkout rather than a downstream workspace?

    This is the ONE test that partitions workspaces into "authors harness
    releases" and "receives harness releases", and it is deliberately the same
    test main()'s self-update guard has always used -- the WORKSPACE file's
    content. Extracted here (version-stamp-provenance-split F32) so
    execution/bump_version.sh can consume the same answer through
    --print-workspace-role instead of drawing a second, differently placed
    line. The invariant both sides depend on: a workspace may move
    .agent/.template_state from a local bump IFF `--apply` refuses to run
    there. Two predicates would drift, and the drift would reopen exactly the
    ratchet F32 closed.

    It also, usefully, captures Athanor's sibling checkouts (athlin/athwin),
    which share the harness name: they are refused by the self-update guard, so
    their stamps never face the version guard.

    Never raises. An unreadable or absent WORKSPACE file answers "not the
    harness", which is the safe direction -- a downstream misread as harness is
    what ratchets its own delivery receipt out of the update channel.
    """
    root = Path(workspace)
    try:
        marker = (root / "WORKSPACE").read_text(encoding="utf-8").strip()
    except OSError:
        return False
    return bool(marker) and marker == _harness_name(root)


def _paths_have_identical_content(src: Path, dst: Path) -> bool:
    """True iff both are regular files with byte-identical content.

    Used to retract a withheld-delivery claim (delivery-integrity F1): a key
    the baseline guard refused to write may still have been delivered by a
    later direct writer in the same run (update_profile_version() writes
    .agent/version itself), and claiming a file was withheld when the
    workspace demonstrably holds the canonical content is the same false
    report, inverted. Never raises -- an unreadable side means "cannot prove
    delivery", which keeps the withheld claim.
    """
    try:
        if not (src.is_file() and dst.is_file()):
            return False
        return _sha256_of_file(src) == _sha256_of_file(dst)
    except OSError:
        return False


def _is_interpreter_cache(rel: Path) -> bool:
    """True for compiled Python bytecode: anything under a __pycache__/ directory, or a stray
    *.pyc/*.pyo file. It is the interpreter's own cache of a sibling .py, regenerated with no
    human involvement, so it is never delivered, guarded or baselined. Without this, a
    --source checkout's bytecode differs from the project's and trips the no-baseline skip
    gate (exit 1) on a fresh scaffold (Athanor Win, 2026-11-07)."""
    return "__pycache__" in rel.parts or rel.suffix in (".pyc", ".pyo")


def copy_harness(
    src: Path, dst: Path, backup_dir: Path, path_key: str | None = None,
    force_paths: frozenset[str] = frozenset(),
    withheld_out: list[str] | None = None,
    refused_out: list[str] | None = None,
    untracked_out: list[str] | None = None,
) -> tuple[str, bool]:
    """Copy a HARNESS path (file or directory) with backup.

    Returns (message, changed) -- changed is True iff at least one byte
    was actually written somewhere under this entry (copied or forced
    count > 0 for a directory entry; status in ("copied", "forced") for a
    single-file entry). The caller must classify paths_changed/paths_skipped
    off this boolean, NOT by re-parsing the message string (template-update-
    actually-updates F9): a directory entry's message always reads
    "update (dir) ..." regardless of whether anything inside it actually
    changed -- a bare `msg.startswith("SKIP")` check only ever matches the
    single-file entry's guarded format, so a directory entry whose every
    file was guarded (0 bytes written) was misclassified as paths_changed,
    a false-success claim recurring one layer down inside F5's own fix.

    path_key is the manifest "path" string this entry corresponds to, used to key
    the baseline-hash overwrite guard (issue #104). For directory entries, every
    file discovered via rglob gets its own baseline key of
    f"{path_key.rstrip('/')}/{relative_posix_path}" so nested files (e.g.
    execution/pulse_mission_loop.sh inside the execution/ directory entry) are
    guarded individually.

    .agent/no-update protection is enforced SOLELY by the per-file baseline-hash
    guard in _sync_file_with_guard() below (issue: template-update-actually-
    updates F2). A prior version of this function also short-circuited on a
    whole-path is_protected() match before ever reaching the guard; that skipped
    delivery of safe upstream content to unmodified local files sitting in a
    directory-style .agent/no-update entry (e.g. ".agent/skills/") and, for
    wildcard-style entries (e.g. ".agent/skills/*"), skipped every single file
    unconditionally regardless of whether it had ever diverged locally. The
    baseline guard already implements the correct 3-row model (new file ->
    deliver; local matches baseline, incoming differs -> update freely; local
    diverges from baseline -> skip + WARN + name --force-path) on its own, so a
    second, coarser protection check here only ever throws away safe deliveries
    it should have let through.

    force_paths (issue #1348 remediation / F6) is a set of exact baseline keys
    (single-file path_key, or "{dir_path_key}/{relative}" for a file inside a
    directory entry) whose guard should be bypassed for this run only. Default
    is empty — normal `--apply` behavior (no --force-path on the CLI) is
    completely unaffected; force_paths must be built explicitly by main() from
    an explicit --force-path argument, never inferred, and is validated for
    manifest membership AND real-path containment before this function is ever
    called (see _collect_valid_harness_keys / main()).

    withheld_out (delivery-integrity F1) is an optional accumulator: every
    per-file baseline key whose _sync_file_with_guard() call returned
    "skipped" — i.e. content this run was carrying but did NOT deliver — is
    appended to it, in the same key format force_paths uses. This is the
    STRUCTURAL report of a partial delivery; main() drives its exit code and
    its WITHHELD summary block off this list, never off the returned message
    string (F9's rule: a directory entry's message reads "update (dir) ..."
    whether it delivered everything or nothing). The parameter is an
    accumulator rather than a third return element deliberately — the return
    shape (message, changed) is unpacked by existing golden verifiers.

    untracked_out (baseline-guard-clearability F1) is passed straight through
    to every _sync_file_with_guard() call this function makes -- the subset
    of withheld_out withheld because no baseline was ever recorded, as
    opposed to a real local edit. See _sync_file_with_guard()'s own docstring.
    """
    if path_key is None:
        path_key = str(dst)

    if not src.exists():
        return f"  SKIP  (source missing: {src})", False

    if src.is_dir():
        # Entry-root symlink refusal (template-update-actually-updates F10,
        # ROW 1/1b) -- checked BEFORE dst.mkdir(parents=True, exist_ok=True)
        # below, whose exist_ok path checks is_dir() and follows the
        # symlink, succeeding silently with no check of its own. Without
        # this, every file the rglob loop below discovers would still be
        # individually caught by _sync_file_with_guard()'s own ancestor
        # walk (same helper), but only after one WARN per file instead of
        # one clear WARN for the whole entry -- refuse the entire entry up
        # front instead.
        if _refuse_symlinked_write(dst, f"{path_key} entry root"):
            print(f"  ({path_key}: refusal above is NOT overridable via --force-path)")
            if refused_out is not None and path_key not in refused_out:
                refused_out.append(path_key)
            return f"  SKIP  (symlinked entry root) {dst}", False

        dst.mkdir(parents=True, exist_ok=True)
        base_key = path_key.rstrip("/")
        copied: list[str] = []
        unchanged_count = 0
        guarded: list[str] = []
        forced: list[str] = []
        for src_file in sorted(src.rglob("*")):
            if src_file.is_dir():
                continue
            rel = src_file.relative_to(src)
            if _is_interpreter_cache(rel):
                continue
            dst_file = dst / rel
            file_key = f"{base_key}/{rel.as_posix()}"
            status = _sync_file_with_guard(
                src_file, dst_file, backup_dir, file_key, force=file_key in force_paths,
                refused_out=refused_out, untracked_out=untracked_out,
            )
            if status == "copied":
                copied.append(str(rel))
            elif status == "forced":
                forced.append(str(rel))
            elif status == "unchanged":
                unchanged_count += 1
            else:
                guarded.append(str(rel))
                # A refusal already claimed this key; it must not ALSO be
                # reported as an ordinary withholding.
                #
                # The `not in` membership guard matches every sibling
                # accumulator (refused_out, untracked_out) and is NOT
                # cosmetic here: .agent/update-manifest.yaml lists
                # `execution/` as a directory HARNESS entry AND five
                # execution/*.py files as their own entries, so those five
                # are guarded twice per run and landed in `withheld` twice.
                # The bootstrap entry condition (see _bootstrap_should_run())
                # does set arithmetic against recorded lists, and an
                # operator-facing count derived from a list with duplicates
                # is simply wrong.
                if withheld_out is not None and file_key not in withheld_out and not (
                        refused_out is not None and file_key in refused_out):
                    withheld_out.append(file_key)
        detail = f"copied {len(copied)}, unchanged {unchanged_count}"
        if forced:
            detail += f", FORCED {forced}"
        if guarded:
            detail += f", guarded {guarded}"
        changed = bool(copied or forced)
        return f"  update (dir)  {dst}  [{detail}]", changed
    else:
        status = _sync_file_with_guard(src, dst, backup_dir, path_key,
                                       force=path_key in force_paths,
                                       refused_out=refused_out,
                                       untracked_out=untracked_out)
        if status == "copied":
            return f"  update (file) {dst}", True
        if status == "forced":
            return f"  FORCE (file)  {dst}", True
        if status == "unchanged":
            return f"  unchanged     {dst}", False
        # Same `not in` membership guard as the directory branch above, and
        # for the same reason: a path listed both as its own file entry and
        # under a directory entry reaches this line twice per run.
        if withheld_out is not None and path_key not in withheld_out and not (
                refused_out is not None and path_key in refused_out):
            withheld_out.append(path_key)
        return f"  SKIP  (guarded) {dst}", False


# Translates _sync_file_with_guard()'s real outcome vocabulary into the
# --dry-run preview vocabulary contract-f10 (template-update-actually-
# updates) requires. Kept as the single place this translation happens --
# predict_harness() returns the UNTRANSLATED real vocabulary so a caller
# that wants the real outcome names (e.g. future tooling) is not forced to
# reverse a preview-only renaming.
PREDICT_STATUS_TO_PREVIEW_WORD = {
    "copied": "would-update",
    "unchanged": "would-skip",
    "skipped": "would-refuse",
    "forced": "would-force",
}


def predict_harness(
    src: Path, dst: Path, path_key: str, force_paths: frozenset[str] = frozenset(),
) -> list[tuple[str, str]]:
    """Read-only --dry-run companion to copy_harness() (template-update-
    actually-updates F10). Walks the exact same source-tree structure
    copy_harness() would deliver from, and classifies each real file's
    predicted --apply outcome via _sync_file_with_guard(predict=True) --
    the SAME decision function --apply itself calls at the point of write,
    not a second, independently maintained guess re-derived from
    src_path.exists() (which is how the old preview and the real --apply
    outcome silently drifted apart). Performs NO writes: predict=True
    suppresses every write inside _sync_file_with_guard(), and this
    function itself never creates dst or any backup directory (unlike
    copy_harness(), which mkdir()s dst up front).

    Returns a list of (file_key, status) pairs, one per real on-disk file
    under `src` -- file_key is the SAME per-file key format copy_harness()'s
    directory branch and F6's baseline-adoption path already use
    ("{path_key}/{relative}" for a directory entry, path_key itself for a
    single-file entry), and status is _sync_file_with_guard()'s own
    unmodified return vocabulary ("copied"/"unchanged"/"skipped"/"forced").
    The caller translates status via PREDICT_STATUS_TO_PREVIEW_WORD.
    """
    if not src.exists():
        return []

    if src.is_dir():
        # Entry-root symlink refusal, mirrored from copy_harness() (see the
        # matching check there) so the dry-run preview matches the real
        # --apply outcome instead of walking into a symlinked directory and
        # emitting one WARN + one result tuple per file.
        if _refuse_symlinked_write(dst, f"{path_key} entry root"):
            return [(path_key, "skipped")]

        base_key = path_key.rstrip("/")
        results: list[tuple[str, str]] = []
        for src_file in sorted(src.rglob("*")):
            if src_file.is_dir():
                continue
            rel = src_file.relative_to(src)
            if _is_interpreter_cache(rel):
                continue
            dst_file = dst / rel
            file_key = f"{base_key}/{rel.as_posix()}"
            status = _sync_file_with_guard(
                src_file, dst_file, None, file_key,
                force=file_key in force_paths, predict=True,
            )
            results.append((file_key, status))
        return results
    else:
        status = _sync_file_with_guard(
            src, dst, None, path_key, force=path_key in force_paths, predict=True,
        )
        return [(path_key, status)]


def adopt_delivered_baselines(source: Path, manifest: dict) -> int:
    """Record a baseline for every HARNESS file whose bytes now equal the
    payload's, and return how many were recorded.

    Called only after a run that withheld, refused and failed nothing, so the
    workspace provably holds what was delivered. Without it a file the guard
    never reached stays baseline-less and the next update withholds it again.
    Only byte-identical files are recorded; a locally edited file never is.
    """
    baselines = load_template_baselines()
    recorded = 0
    for entry in manifest.get("paths", []):
        if not (isinstance(entry, dict) and entry.get("category") == "HARNESS"
                and entry.get("path")) or _is_project_owned(entry["path"]):
            continue
        key = entry["path"].rstrip("/")
        src = source / key
        files = [(key, src)] if src.is_file() else [
            (f"{key}/{f.relative_to(src).as_posix()}", f)
            for f in sorted(src.rglob("*"))
            if f.is_file() and not _is_interpreter_cache(f.relative_to(src))
        ] if src.is_dir() else []
        for file_key, src_file in files:
            dst_file = Path(file_key)
            if dst_file.is_symlink() or not dst_file.is_file():
                continue
            digest = _sha256_of_file(dst_file)
            if digest == _sha256_of_file(src_file) and baselines.get(file_key) != digest:
                baselines[file_key] = digest
                recorded += 1
    if recorded:
        save_template_baselines(baselines)
    return recorded


# Project-owned documents the updater never writes, whatever the manifest it
# runs with says. A pre-3.8.27 manifest declares README.md as MERGE line_union,
# which appends Athanor's own README to the project's (GH #1464).
PROJECT_OWNED_PATHS = frozenset({"README.md", "CHANGELOG.md", "comms.md"})
PROJECT_OWNED_PREFIXES = ("docs/", ".agent/memory/", ".agent/identity/")


def _is_project_owned(path: str) -> bool:
    """True when a manifest path names project-owned content, however spelled:
    `./README.md`, a case variant on a case-insensitive filesystem, or a
    symlinked spelling that resolves to a project-owned file in the workspace.
    """
    def fold(p: str) -> str:
        p = posixpath.normpath(p)
        return p.casefold() if sys.platform == "darwin" else p

    def owned(p: str) -> bool:
        p = fold(p)
        return p in {fold(o) for o in PROJECT_OWNED_PATHS} or any(
            (p + "/").startswith(fold(pre)) for pre in PROJECT_OWNED_PREFIXES)

    if owned(path):
        return True
    try:
        root = Path.cwd().resolve()
        return owned((root / path).resolve().relative_to(root).as_posix())
    except (OSError, ValueError, RuntimeError):
        return False
LINE_UNION_RESTORE_PATH = "README.md"
SELF_HEAL_REEXEC_ENV = "ATHANOR_UPDATER_SELF_HEAL_REEXEC"
# The pass that re-exec'd into this one wrote the newest backup dir, and only
# the newest: an older dir belongs to an earlier update.
BACKUP_SCAN_LIMIT = 1


MIN_README_TAIL_LINES = 3
VERSION_FILE_KEY = ".agent/version"
# Mirrors check_autonomy.sh floor_glob_match: a pin can never satisfy these.
FLOOR_PIN_GLOBS = (
    "init.sh", "full_boot.sh", ".claude/settings.json", ".claude/settings.local.json",
    ".claude/hooks/*", "execution/hooks/*", "CLAUDE.md", "AGENTS.md", "GEMINI.md",
    ".agent/autonomy_matrix.json", ".agent/enforcement_breakglass.json",
    ".git/*", ".env", ".sops.yaml", "*.pem", "*.key", "secrets/*",
    ".ssh/*", ".aws/*", ".gnupg/*",
)


def _is_floor_protected(key: str) -> bool:
    return any(fnmatch.fnmatch(key, g) or fnmatch.fnmatch(key, "*/" + g)
               for g in FLOOR_PIN_GLOBS)


NO_UPDATE_PATH = Path(".agent/no-update")


def _load_no_update_patterns(no_update_path: Path = NO_UPDATE_PATH) -> list[str]:
    """The project's .agent/no-update patterns: one per line, '#' comments and blanks dropped."""
    if not no_update_path.exists():
        return []
    return [line.strip() for line in no_update_path.read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.strip().startswith("#")]


def _matches_no_update(path: str, patterns: list[str]) -> bool:
    """True when a .agent/no-update pattern pins path: fnmatch, exact, or a directory prefix
    ('dir/' or bare 'dir' both pin every file beneath it)."""
    return any(fnmatch.fnmatch(path, p) or path == p or path.startswith(p.rstrip("/") + "/")
               for p in patterns)


def _pinned_line(key: str) -> str:
    return (f"  PINNED  {key}  (.agent/no-update) -- declared pin, kept local, "
            "not counted as withheld")


PIN_UNUSED_FMT = ("  PIN UNUSED  {pattern}: matches no file the harness delivers -- "
                  "remove it from .agent/no-update")
PIN_STALE_FMT = ("  PIN STALE   {key}: identical to the harness copy -- the pin protects "
                 "nothing and holds back later updates; remove '{pattern}' from .agent/no-update")


def pin_report(patterns: list[str], manifest: dict, source: Path,
               project_root: Path) -> list[str]:
    """Report lines for .agent/no-update pins that protect nothing. Writes nothing.

    PIN UNUSED: the pattern pins no HARNESS key and no MERGE path the harness delivers.
    PIN STALE: a pinned HARNESS key whose project file is byte-identical to the harness copy.
    A real pin (file differs), a missing project file or a MERGE-only pin is silent.
    """
    lines: list[str] = []
    if not patterns:
        return lines
    harness_keys = sorted(_collect_valid_harness_keys(manifest, source))
    merge_paths = [e["path"] for e in manifest.get("paths", []) if e.get("category") == "MERGE"]
    reported: set[str] = set()
    for pattern in dict.fromkeys(patterns):
        pinned_keys = [k for k in harness_keys if _matches_no_update(k, [pattern])]
        if not pinned_keys and not any(_matches_no_update(p, [pattern]) for p in merge_paths):
            lines.append(PIN_UNUSED_FMT.format(pattern=pattern))
            continue
        for key in pinned_keys:
            if key in reported:
                continue
            if _paths_have_identical_content(source / key, project_root / key):
                reported.add(key)
                lines.append(PIN_STALE_FMT.format(key=key, pattern=pattern))
    return lines


def _rerecord_version_baseline(version_path: Path | None) -> None:
    """Keep the .agent/version baseline equal to what the hold-restore left on
    disk (or drop it when the file was removed), so a held run never leaves a
    baseline for content that was not kept."""
    try:
        baselines = load_template_baselines()
        if version_path is None:
            baselines.pop(VERSION_FILE_KEY, None)
        else:
            baselines[VERSION_FILE_KEY] = _sha256_of_file(version_path)
        save_template_baselines(baselines)
    except OSError as e:
        print(f"  WARN  could not re-record the {VERSION_FILE_KEY} baseline "
              f"({e.__class__.__name__}): {e}")


def _readme_append_split(lines: list[str], payload_lines: list[str]) -> int | None:
    """Smallest k such that lines[k:] is exactly what a line_union of the
    payload README appended to lines[:k] (None when no such split exists).
    Smallest k = longest tail: every suffix of a true tail also satisfies the
    equation, so only the longest one strips the whole append."""
    first = max(1, len(lines) - len(payload_lines))
    for k in range(first, len(lines) - MIN_README_TAIL_LINES + 1):
        seen = set(lines[:k])
        if lines[k:] == [ln for ln in payload_lines if ln not in seen]:
            # A head made only of payload/blank lines is a copy of Athanor's
            # own README, not a project README an append was made to.
            payload_set = set(payload_lines)
            if any(ln.strip() and ln not in payload_set for ln in lines[:k]):
                return k
            return None
    return None


def restore_line_union_readme(source: Path, current_backup: Path | None = None) -> str | None:
    """Undo a README.md line_union an older updater applied earlier, and
    return a report line (None when nothing was undone).

    The old updater has no project-owned guard: it appends Athanor's README
    lines to the project's. Two proofs, each exact, never a heuristic:
    1. a recent backup dir (other than `current_backup`) holds the original and
       the README equals the line_union of it with the payload README;
    2. stateless: the README is `P + tail` where tail is exactly the payload
       README lines absent from P (see _readme_append_split), tail >= 3 lines.
    A README with no proven appended tail is never touched. The pre-heal file
    is copied into `current_backup` before it is rewritten.
    """
    src, dst = source / LINE_UNION_RESTORE_PATH, Path(LINE_UNION_RESTORE_PATH)
    if not (src.is_file() and dst.is_file()) or dst.is_symlink():
        return None
    payload_lines = src.read_text(encoding="utf-8").splitlines()
    current = dst.read_text(encoding="utf-8")
    backups = sorted((b for b in Path(".agent/memory/scratch").glob("update-backup-*")
                      if b != current_backup), reverse=True)
    for backup_dir in backups[:BACKUP_SCAN_LIMIT]:
        backup = backup_dir / LINE_UNION_RESTORE_PATH
        if not backup.is_file() or backup.is_symlink():
            continue
        original = backup.read_text(encoding="utf-8").splitlines()
        seen = set(original)
        appended = [ln for ln in payload_lines if ln not in seen]
        if appended and current == "\n".join(original + appended) + "\n":
            _write_text_nofollow(dst, backup.read_text(encoding="utf-8"), f"{dst} (restore)")
            return (f"  RESTORED  {dst}: undid {len(appended)} line(s) an older updater "
                    f"appended earlier in this update (project-owned, from {backup})")
    lines = current.splitlines()
    split = _readme_append_split(lines, payload_lines)
    if split is None:
        return None
    if current_backup is not None:
        pre_heal = current_backup / dst
        if _refuse_symlinked_write(pre_heal, f"{dst} pre-heal backup"):
            return None
        pre_heal.parent.mkdir(parents=True, exist_ok=True)
        _copy2_nofollow(dst, pre_heal, f"{dst} pre-heal backup")
    _write_text_nofollow(dst, "\n".join(lines[:split]) + "\n", f"{dst} (restore)")
    return (f"  RESTORED  {dst}: undid {len(lines) - split} line(s) an older updater "
            "appended (proved from the payload README; project-owned)")


def classify_merge_result(msg: str) -> str:
    """Classify a MERGE strategy's result line as changed, skipped or failed.

    merge-source-missing-silent (#1526): a merge that wrote nothing is not a
    change, and a missing source or unknown strategy is a delivery failure,
    never an ordinary skip a run can report success over.
    """
    if msg.startswith("  merge "):
        return "changed"
    if "(source missing:" in msg or "unknown merge strategy" in msg:
        return "failed"
    return "skipped"


def merge_entry_message(strategy: str, src_path: Path, dst_path: Path,
                        backup_dir: Path, path: str,
                        source_is_authoritative: bool) -> str:
    """Run one MERGE entry and return its result line.

    GH #1481: the local template/ fallback ships no payload for repo-root merge
    entries such as .gitignore. With a non-authoritative source that is a kept
    local file, not a delivery failure; an authoritative source still fails.
    """
    if strategy in ("line_union", "json_deep_merge"):
        if not src_path.exists() and not source_is_authoritative:
            return f"  SKIP  (no local-template payload for {path}; local kept)"
        if strategy == "line_union":
            return merge_line_union(src_path, dst_path, backup_dir)
        return merge_json_deep(src_path, dst_path, backup_dir)
    return f"  WARN  unknown merge strategy {strategy!r} for {path}"


def merge_line_union(src: Path, dst: Path, backup_dir: Path) -> str:
    """Merge strategy: union of lines (src lines added if not already in dst)."""
    if not src.exists():
        return f"  SKIP  (source missing: {src})"

    # Symlink refusal (template-update-actually-updates F10, ROW 3) -- the
    # MERGE category had ZERO symlink awareness at any level before this
    # fix: dst.write_text() below follows symlinks unconditionally. Checked
    # before reading dst's existing content so a symlinked destination is
    # never even opened.
    if _refuse_symlinked_write(dst, f"{dst} (MERGE destination)"):
        return f"  SKIP  (symlinked destination) {dst}"

    src_lines = src.read_text(encoding="utf-8").splitlines()
    dst_lines = dst.read_text(encoding="utf-8").splitlines() if dst.exists() else []

    dst_set = set(dst_lines)
    new_lines = [line for line in src_lines if line not in dst_set]

    if not new_lines:
        return f"  unchanged (line_union): {dst}"

    if dst.exists():
        # Backup-target symlink refusal (F10) -- same rationale as
        # _sync_file_with_guard's backup block: a symlink planted in
        # backup_path's own ancestor chain would redirect the backup of
        # dst's pre-merge content to an attacker-chosen location.
        backup_path = backup_dir / dst
        if _refuse_symlinked_write(backup_path, f"{dst} backup target"):
            return f"  SKIP  (symlinked backup target) {dst}"
        backup_path.parent.mkdir(parents=True, exist_ok=True)
        _copy2_nofollow(dst, backup_path, f"{dst} backup target")

    merged = dst_lines + new_lines
    dst.parent.mkdir(parents=True, exist_ok=True)
    _write_text_nofollow(dst, "\n".join(merged) + "\n", f"{dst} (MERGE destination)")
    return f"  merge  (line_union, +{len(new_lines)} lines): {dst}"


HARNESS_HOOK_DIR = "execution/" + "hooks/"


def _hook_entry_identity(entry):
    """What makes two hook registrations THE SAME registration (#1394).

    A registration is identified by the hook SCRIPT it invokes, never by its
    command string. The guarded wrapper around a script has been respelled
    more than once -- `[ -f X ] && bash X || exit 0` became
    `[ -f X ] || exit 0; bash X` -- and a timeout has been added and removed.
    Exact-value dedup reads every respelling as a NEW hook, so each
    `make update-template` laid the new spelling down beside the old one and
    both fired. That is #1394, and it has already shipped downstream.

    Returns None for an entry naming no script, or naming more than one: an
    inline command has no identity beyond its own text and keeps exact-value
    dedup.
    """
    if not isinstance(entry, dict):
        return None
    scripts = _hook_scripts_in(entry)
    if len(scripts) == 1 and UNRESOLVABLE_REF not in scripts:
        return ("script", scripts.pop())
    return None


def merge_hook_entries(base_list: list, override_list: list) -> list:
    """Union two hook-registration lists so that applying the same template
    twice changes nothing (#1394).

    Keyed by _hook_entry_identity(): the LAST entry carrying a key wins, in the
    position the key was first seen. So the template's spelling REPLACES a
    stale one rather than joining it, and a destination that already carries
    the same script twice -- the shipped defect -- collapses back to one on the
    next update instead of needing a hand edit.

    Idempotent by construction: after one merge every template key already
    holds the template's value, so merging the same template again overwrites
    each with itself and adds nothing.
    """
    result: list = []
    index: dict = {}
    for entry in list(base_list) + list(override_list):
        ident = _hook_entry_identity(entry)
        key = ident if ident is not None else ("literal", _dedupe_value_key(entry))
        if key in index:
            result[index[key]] = entry
        else:
            index[key] = len(result)
            result.append(entry)
    return result


def _dedupe_value_key(entry):
    """Exact-value identity: dict/list by their JSON form (sort_keys, so key
    order never manufactures a spurious duplicate), scalars by value."""
    if isinstance(entry, (dict, list)):
        return json.dumps(entry, sort_keys=True)
    return entry


def _is_hook_config(value) -> bool:
    """True for a settings.json `hooks` value: event name -> list of matcher
    groups, each {"matcher": ..., "hooks": [...]}; "matcher" is optional (Claude
    Code allows SessionEnd/Stop groups without one). Shape-checked rather than
    name-checked alone, so an unrelated key called "hooks" is never caught."""
    if not isinstance(value, dict) or not value:
        return False
    for groups in value.values():
        if not isinstance(groups, list) or not groups:
            return False
        if not all(isinstance(g, dict) and isinstance(g.get("hooks"), list)
                   for g in groups):
            return False
    return True


PROJECT_DIR_PREFIXES = ("$CLAUDE_PROJECT_DIR/", "${CLAUDE_PROJECT_DIR}/")
SCRIPT_SUFFIXES = (".sh", ".py")
SHELL_OPERATOR_CHARS = ";&|"
# Never equals a template path and is not a plain relative path, so an entry
# carrying it is PRESERVED by both drop branches.
UNRESOLVABLE_REF = "$unresolvable"
PLAIN_PATH_RE = re.compile(r"[A-Za-z0-9_./-]+")
FD_REDIRECT_RE = re.compile(r"^\d*[<>]&\d+-?$")  # 2>&1 is not a glued operator


def _hook_scripts_in(entry) -> set:
    """Normalised paths of every script a registration's command references.

    Ownership is by EXACT normalised path, wherever the script lives: the
    command is tokenised with shlex (so "scripts/my hook.sh" is one path),
    $CLAUDE_PROJECT_DIR/ is stripped from each token, and every token ending
    .sh or .py is normalised with posixpath.normpath. No other prefix is
    stripped. Only a token fully matching PLAIN_PATH_RE (no escape, not
    absolute) is a script ref; an unparseable command, a glued operator
    (a.sh&&b.sh), a backtick, or any other token mentioning .sh/.py adds
    UNRESOLVABLE_REF so the entry is preserved rather than judged."""
    if not isinstance(entry, dict):
        return set()
    try:
        tokens = shlex.split(str(entry.get("command", "")), posix=True)
    except ValueError:
        return {UNRESOLVABLE_REF}
    refs = set()
    for tok in tokens:
        for prefix in PROJECT_DIR_PREFIXES:
            if tok.startswith(prefix):
                tok = tok[len(prefix):]
        if FD_REDIRECT_RE.match(tok):
            continue
        core = tok.strip(SHELL_OPERATOR_CHARS)
        if "`" in tok or any(c in core for c in SHELL_OPERATOR_CHARS):
            refs.add(UNRESOLVABLE_REF)
        elif core.endswith(SCRIPT_SUFFIXES) and PLAIN_PATH_RE.fullmatch(core):
            norm = posixpath.normpath(core)
            if posixpath.isabs(norm) or norm == ".." or norm.startswith("../"):
                refs.add(UNRESOLVABLE_REF)
            else:
                refs.add(norm)
        elif any(suffix in tok for suffix in SCRIPT_SUFFIXES):
            refs.add(UNRESOLVABLE_REF)  # a script mention we cannot resolve
    return refs


def _harness_hook_scripts(override_hooks: dict) -> set:
    """Every hook script the template itself registers."""
    scripts = set()
    for groups in (override_hooks or {}).values():
        if not isinstance(groups, list):
            continue
        for group in groups:
            if isinstance(group, dict):
                for entry in group.get("hooks", []):
                    scripts |= _hook_scripts_in(entry)
    scripts.discard(UNRESOLVABLE_REF)  # never a path the template owns
    return scripts


HOOK_DIRS = ("execution/" + "hooks", ".claude/" + "hooks",
             ".gemini/" + "hooks", ".grok/" + "hooks")


def _plain_relative(ref: str) -> bool:
    """A ref the updater can resolve against the project root: no variable,
    no ~, not absolute, no `..` climbing out of the root."""
    if "$" in ref or "~" in ref or posixpath.isabs(ref):
        return False
    return ref != ".." and not ref.startswith("../")


def _hook_scripts_retired(entry, target_root) -> bool:
    """True only when the registration is PROVABLY a dead reference: every
    script ref is a plain relative path, none exists at that path, and the
    basename fallback finds none in the four hook directories (#1453). Any
    unresolvable ref ($PWD, ~, absolute, ..) is preserved, never retired."""
    if target_root is None:
        return False
    refs = _hook_scripts_in(entry)
    if not refs or not all(_plain_relative(ref) for ref in refs):
        return False
    root = Path(target_root)
    for ref in refs:
        if (root / ref).exists():
            return False
        if any((root / base / posixpath.basename(ref)).exists() for base in HOOK_DIRS):
            return False
    return True


def _drop_existing_registration(entry, harness_scripts: set, target_root) -> bool:
    """Should this pre-existing registration be dropped during an update?

    DIRECTORY IS NOT OWNERSHIP. The previous attempt keyed on the script living
    in the harness hooks directory, and mumbl-ai-f0 measured the result on a
    live update: every one of that project's own hooks lives there, so all
    eight were classified harness-owned, then classified retired because the
    current template does not ship them, then deregistered. Eleven hook events
    went to six. The scripts stayed on disk, so an existence check reported a
    false all-clear while nothing ran them -- the worst end state available,
    because a session simply stops wrapping up and nothing says why.

    Two narrow reasons to drop, and PRESERVE for everything else:

    1. The current template ships EVERY script the entry names (by path; a
       compound command that also names a project script is preserved). The template's own groups
       supply it, so keeping the old registration duplicates it -- and this is
       what collapses three old check_autonomy registrations (Bash, Write,
       Edit) into the one `Bash|Edit|Write` group (#1394).

    2. The script is gone from disk. That is a real retirement: the overlay
       deleted the file, so the registration can only be a dead reference.

    A registration naming no script at all is the project's and is preserved.
    Ambiguity resolves to PRESERVE in every case, because the failure modes are
    not symmetric: a stale registration is a no-op behind its own `[ -f X ]`
    guard, while a deleted one goes unnoticed until a session ends without a
    wrap-up.
    """
    referenced = _hook_scripts_in(entry)
    if not referenced:
        return False
    if referenced <= harness_scripts:  # non-empty: checked above
        return True
    return _hook_scripts_retired(entry, target_root)


def replace_hook_config(override_hooks: dict, existing_hooks=None,
                        target_root=None, label: str = "settings") -> dict:
    """The `hooks` key of a settings file is REPLACED wholesale, never unioned.

    THE DEFECT (#1394). Unioning hook registrations by (event, matcher) let
    every `make update-template` lay new registrations down beside the old
    ones. Measured 2026-09-06 across this machine: ~/ai/SAOC and
    ~/ai/SAOC NOS Design each carry 69 registrations against a clean 38 --
    check_autonomy.sh three times over, require_contract_for_write.sh three
    times over, require_maintainer.sh twice, full_boot.sh once. Every guard in
    those workspaces fires two to four times per tool call.

    WHY DEDUP IS NOT ENOUGH, AND WHY THE KEY CANNOT INCLUDE THE MATCHER.
    Two respellings of the same registration are not equal strings, so
    exact-value dedup never saw them as one. Keying on the script instead
    fixes that -- but not the harder half: the MATCHER SET ITSELF changes
    between versions. This very release collapses check_autonomy.sh's three
    registrations (Bash, Write, Edit) into one alternation group,
    `Bash|Edit|Write`. Under any matcher-keyed union the old three survive
    alongside the new one and the floor fires FOUR times on a Bash call.
    A key containing the matcher cannot recognise a hook across the versions
    it is supposed to reconcile.

    AND ONLY REPLACEMENT RETIRES A HOOK. CEO Directive v2 deletes 22 hook
    scripts. A union has no way to express a removal, so every downstream
    would carry those registrations forever -- silent no-ops behind their
    `[ -f X ] || exit 0` guard, but 22 of them, in a file the directive is
    cutting to six.

    WHAT REPLACEMENT USED TO COST, AND WHY THAT WAS NOT ACCEPTABLE. This
    function used to return a result that was a function of the template
    ALONE, on the reasoning that a project's own hooks "are not meant to live
    here" and belong in the WORKSPACE-category settings.local.json. The
    reasoning was fine and the behaviour was not: nothing ever migrated an
    existing project's hooks there, nothing warned that they were about to go,
    and the strategy doing it is declared `json_deep_merge` on a MERGE-category
    file. A merge that deletes keys is mislabelled.

    Measured by mumbl-ai-f0 2026-09-21, updating to 3.8.3: 77 deletions
    against 5 insertions on .claude/settings.json. Nine project hooks were
    destroyed, including the ENTIRE SessionEnd block -- that project's
    session-end wrap-up and memory persistence, documented in its own memory.md
    as the mechanism that runs automatically. Two of the five insertions were
    genuine. Everything else was destruction, and fleet_acceptance passed 6/6
    while it happened.

    SO: HARNESS-OWNED REGISTRATIONS ARE STILL REPLACED -- that is what retires
    a hook and what reconciles a changed matcher set, and both are still
    required. Registrations the template does not own are CARRIED OVER. A
    registration is harness-owned if its command names a script the template
    ships under execution/hooks or .claude/hooks; anything else is the
    project's and is none of the updater's business.

    Still idempotent: replacing harness registrations and preserving the same
    local ones twice gives the same file.

    Matcher-less groups (2026-11-14 incident): the template's SessionEnd and
    Stop groups carry no "matcher", which Claude Code allows. _is_hook_config()
    demanded the key, so this function was never reached, the merge fell back
    to merge_list_union and legacy harness registrations were never pruned
    (Omarchy ARM: "hooks: 30 -> 30 / unchanged"). A missing matcher is now its
    own key (None) and only matches other matcher-less groups.
    """
    harness_scripts = _harness_hook_scripts(override_hooks)
    if existing_hooks is not None and not isinstance(existing_hooks, dict):
        # Malformed destination (e.g. "hooks": [...]): never crash the update.
        # merge_json_deep has already backed the file up.
        print(f"  WARN: {label}: existing 'hooks' is not an object "
              f"({type(existing_hooks).__name__}); ignored, template hooks installed")
        existing_hooks = {}

    out = {}
    for event, groups in override_hooks.items():
        rebuilt = []
        for group in groups:
            new_group = dict(group)
            # Normalise the template's own list too, so a hand-edited template
            # carrying an accidental duplicate does not ship one downstream.
            new_group["hooks"] = merge_hook_entries([], group.get("hooks", []))
            rebuilt.append(new_group)
        out[event] = rebuilt

    # Carry over every registration the template does not own, in its original
    # event and matcher group. A project-local hook sharing a matcher with a
    # template group is appended to that group rather than dropped.
    for event, groups in (existing_hooks or {}).items():
        if not isinstance(groups, list):
            continue
        for group in groups:
            if not isinstance(group, dict):
                continue
            held = group.get("hooks", [])
            if not isinstance(held, list):
                continue
            local = [h for h in held
                     if not _drop_existing_registration(
                         h, harness_scripts, target_root)]
            if not local:
                continue
            matcher = group.get("matcher")
            target = None
            for candidate in out.setdefault(event, []):
                if candidate.get("matcher") == matcher:
                    target = candidate
                    break
            if target is None:
                target = dict(group)
                target["hooks"] = []
                out[event].append(target)
            target["hooks"] = merge_hook_entries(target.get("hooks", []), local)
    return out


def _hook_key(entry):
    ident = _hook_entry_identity(entry)
    return ident if ident is not None else ("literal", _dedupe_value_key(entry))


def _merge_into_groups(groups: list, new_hooks: list) -> None:
    """Merge hook entries into a set of same-matcher groups: an entry already
    present in any group is refreshed in place there, a novel one is appended
    to the first group only."""
    for hook in new_hooks:
        key = _hook_key(hook)
        placed = False
        for group in groups:
            hooks = group.setdefault("hooks", [])
            for i, held in enumerate(hooks):
                if _hook_key(held) == key:
                    hooks[i] = hook
                    placed = True
        if not placed:
            groups[0].setdefault("hooks", []).append(hook)


def merge_list_union(base_list: list, override_list: list) -> list:
    """Union two JSON lists, preserving base order, then appending anything
    from override not already present.

    Claude Code hook-group entries have the shape
    {"matcher": ..., "hooks": [...]}. For lists made entirely of that shape
    on both sides, union by "matcher": a matcher present on both sides gets
    its inner "hooks" list unioned recursively (so a local-only hook
    *inside* an existing matcher group -- the exact incident this fixes --
    is preserved instead of the whole group being replaced); a matcher only
    present on one side is kept as-is.

    Every other list shape (permissions.allow/deny/ask string arrays,
    plain hook-command dicts, scalars) is unioned by exact-value dedup,
    preserving first-seen order -- base items first, then novel override
    items.
    """

    def _is_hook_group_list(lst):
        return len(lst) > 0 and all(
            isinstance(e, dict) and isinstance(e.get("hooks"), list) for e in lst
        )

    if _is_hook_group_list(base_list) and _is_hook_group_list(override_list):
        result = [dict(e) for e in base_list]
        by_matcher: dict = {}
        for e in result:
            by_matcher.setdefault(e.get("matcher"), []).append(e)
        for entry in override_list:
            matcher = entry.get("matcher")  # absent matcher is its own key (None)
            if matcher in by_matcher:
                # Every base group sharing the key is deduped against, so
                # several matcher-less groups never gain a duplicate.
                # Hook registrations dedup by SCRIPT, not by command string --
                # see merge_hook_entries() and #1394.
                _merge_into_groups(by_matcher[matcher], entry.get("hooks", []))
            else:
                new_entry = dict(entry)
                new_entry["hooks"] = merge_hook_entries([], entry.get("hooks", []))
                result.append(new_entry)
                by_matcher[matcher] = [new_entry]
        return result

    # Generic order-preserving dedup union. dict/list elements are compared
    # by their JSON-serialized form (sort_keys, so key order never causes a
    # spurious duplicate); scalars compare by value directly.
    seen = set()
    result = []
    for e in list(base_list) + list(override_list):
        k = _dedupe_value_key(e)
        if k not in seen:
            seen.add(k)
            result.append(e)
    return result


def deep_merge(base: dict, override: dict, target_root=None, label: str = "settings") -> dict:
    """Deep merge: override values take priority; nested dicts are merged
    recursively; lists present on both sides are unioned (see
    merge_list_union) instead of replaced."""
    result = dict(base)
    for key, val in override.items():
        if key == "hooks" and _is_hook_config(val):
            # Harness registrations are REPLACED (only replacement retires a
            # hook or reconciles a changed matcher set); project-local ones are
            # preserved. See replace_hook_config().
            result[key] = replace_hook_config(val, result.get(key),
                                              target_root, label)
        elif key in result and isinstance(result[key], dict) and isinstance(val, dict):
            result[key] = deep_merge(result[key], val, target_root, label)
        elif key in result and isinstance(result[key], list) and isinstance(val, list):
            result[key] = merge_list_union(result[key], val)
        else:
            result[key] = val
    return result


def _count_hook_registrations(hooks_value) -> int:
    """Count hook command entries across every event -> matcher -> hooks list.

    Mirrors the counting rule in replace_hook_config()'s docstring: a
    "registration" is one object in a matcher group's "hooks" list, summed
    across every matcher group in every event array.
    """
    if not isinstance(hooks_value, dict):
        return 0
    total = 0
    for groups in hooks_value.values():
        if not isinstance(groups, list):
            continue
        for group in groups:
            if isinstance(group, dict):
                hooks_list = group.get("hooks")
                if isinstance(hooks_list, list):
                    total += len(hooks_list)
    return total


COMPACT_WINDOW_KEY = "autoCompactWindow"


# Every window the harness itself ever shipped in a project's settings.json.
HARNESS_SHIPPED_WINDOWS = (100000, 235000, 300000, 500000)


def _drop_harness_compact_window(dst_data: dict, src_data: dict, merged: dict, dst: Path) -> None:
    """Remove a harness-shipped autoCompactWindow; the operator's own value stays.

    A project-level key outranks the value /autocompact saves at user level, so the
    harness no longer pins one. Only a value the harness itself shipped is removed.
    """
    if dst.name != "settings.json" or COMPACT_WINDOW_KEY in src_data:
        return
    cur = dst_data.get(COMPACT_WINDOW_KEY)
    if isinstance(cur, bool) or cur not in HARNESS_SHIPPED_WINDOWS:
        return
    merged.pop(COMPACT_WINDOW_KEY, None)
    print(f"  autoCompactWindow {cur} removed from {dst}: the harness no longer pins it; "
          "set your own with /autocompact")


def merge_json_deep(src: Path, dst: Path, backup_dir: Path) -> str:
    """Merge strategy: deep merge JSON objects (src values win on conflict)."""
    if not src.exists():
        return f"  SKIP  (source missing: {src})"

    # Symlink refusal (template-update-actually-updates F10, ROW 3 sibling)
    # -- same rationale as merge_line_union(): this MERGE strategy had ZERO
    # symlink awareness before this fix, and dst.write_text() below follows
    # symlinks unconditionally.
    if _refuse_symlinked_write(dst, f"{dst} (MERGE destination)"):
        return f"  SKIP  (symlinked destination) {dst}"

    src_data = json.loads(src.read_text(encoding="utf-8"))
    if dst.exists():
        try:
            dst_data = json.loads(dst.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            # Corrupt destination degrades gracefully to "no existing
            # content" (mirrors load_template_baselines()'s corrupt-JSON
            # handling) instead of raising and aborting the whole apply run.
            dst_data = {}
    else:
        dst_data = {}

    # The settings file sits one level inside the project root
    # (.claude/settings.json), so its grandparent is that root --
    # needed to tell a retired hook from a project hook by asking
    # whether the script is still on disk.
    merged = deep_merge(dst_data, src_data, dst.parent.parent, str(dst))
    _drop_harness_compact_window(dst_data, src_data, merged, dst)

    # Hook-reconciliation telemetry (delivery-and-truth F1, #1410). Only
    # emitted for a file that actually carries a `hooks` key on either side
    # of the merge -- most json_deep_merge targets (e.g. statusline.json)
    # never do. This callsite runs only on the --apply path: the MERGE
    # branch in main()'s manifest loop prints "would merge (...)" and skips
    # straight past this function under --dry-run, so no separate gating is
    # needed here to keep the line off a dry-run preview.
    if "hooks" in dst_data or "hooks" in merged:
        n = _count_hook_registrations(dst_data.get("hooks"))
        m = _count_hook_registrations(merged.get("hooks"))
        print(f"hooks: {n} -> {m}")

    if merged == dst_data:
        return f"  unchanged (json_deep_merge): {dst}"

    if dst.exists():
        # Backup-target symlink refusal (F10) -- same rationale as
        # merge_line_union()'s backup block.
        backup_path = backup_dir / dst
        if _refuse_symlinked_write(backup_path, f"{dst} backup target"):
            return f"  SKIP  (symlinked backup target) {dst}"
        backup_path.parent.mkdir(parents=True, exist_ok=True)
        _copy2_nofollow(dst, backup_path, f"{dst} backup target")

    dst.parent.mkdir(parents=True, exist_ok=True)
    _write_text_nofollow(dst, json.dumps(merged, indent=2) + "\n", f"{dst} (MERGE destination)")
    return f"  merge  (json_deep_merge): {dst}"


RETRACTIONS_LOG_PATH = Path(".agent/memory/scratch/retractions_applied.json")


def _resolve_retraction_key_path(data: dict, key_path: str) -> tuple[dict | None, str | None]:
    """Walk a dotted key_path ("env.FOO") into a nested dict.

    Returns (parent_dict, leaf_key) if every intermediate segment exists and
    is itself a dict, or (None, None) if the path cannot be resolved at all
    (e.g. an intermediate segment is absent or not a dict). Callers must
    still check `leaf_key in parent_dict` themselves -- a resolvable parent
    with an absent leaf key is the ordinary "nothing to retract" case, not
    an error.
    """
    parts = key_path.split(".")
    parent = data
    for part in parts[:-1]:
        if not isinstance(parent, dict) or part not in parent:
            return None, None
        parent = parent[part]
    if not isinstance(parent, dict):
        return None, None
    return parent, parts[-1]


SEEDED_AGENT_NAME = "Athanor Agent"


def migrate_seeded_identity(project_root: Path, dry_run: bool) -> bool:
    """Rename a project's agent away from the harness's seeded constant.

    Until 2026-09-02 (8ea0b4fd) init.sh seeded identity.agent_name with the
    constant "Athanor Agent" in every project, and nothing ever revisited it:
    each session of those projects is told its agent IS the harness (backlog
    P0, alembic-39 2026-09-22). Only that exact seeded value is replaced, by
    "<project_name> Agent"; a name the operator chose is never touched, and
    the harness's own checkout (project_name Athanor) is left alone.
    """
    profile = project_root / ".agent" / "profile.json"
    tmp = profile.with_suffix(".json.tmp")
    if not profile.exists() and not profile.is_symlink():
        return False
    # Full-path guard: a symlinked .agent/ (or a planted .tmp) must not
    # redirect this write outside the project.
    if (_refuse_symlinked_write(profile, "identity migration profile", stop_at=project_root)
            or _refuse_symlinked_write(tmp, "identity migration temp file", stop_at=project_root)
            or not profile.is_file()):
        return False
    try:
        data = json.loads(profile.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"  WARN  identity migration: cannot read {profile} ({exc}) -- skipped",
              file=sys.stderr)
        return False
    identity = data.get("identity") if isinstance(data, dict) else None
    project = str(data.get("project_name") or "").strip() if isinstance(data, dict) else ""
    if not isinstance(identity, dict) or identity.get("agent_name") != SEEDED_AGENT_NAME:
        return False
    if not project or project.lower() == "athanor":
        return False
    new_name = f"{project} Agent"
    print(f"  MIGRATE identity.agent_name: {SEEDED_AGENT_NAME!r} -> {new_name!r} "
          f"(the seeded harness name, never chosen){' (dry run)' if dry_run else ''}")
    if dry_run:
        return True
    identity["agent_name"] = new_name
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, profile)
    return True


def apply_retired_paths(
    manifest: dict,
    project_root: Path,
    backup_dir: Path | None,
    dry_run: bool,
    is_pinned=None,
) -> list[str]:
    """Remove harness files the harness itself has deleted.

    The manifest loop only ever adds or overwrites, so a file Athanor stops
    shipping stays in every project forever -- and is still read. The retired
    Gemini CLI provider JSON kept `make sync` failing in every project
    (Alembic, 2026-10-07: sync_autonomy reported gemini-cli as BROKEN).
    manifest["retired_paths"] lists such files as {path, reason, sha256}. A
    file is removed (after a backup into backup_dir) only when its bytes match
    a version Athanor shipped; a locally modified copy is kept and reported.
    Files only, and never through a symlinked path component.
    """
    entries = manifest.get("retired_paths") or []
    if not isinstance(entries, list):
        print("  WARN  retired_paths: expected a list -- skipping", file=sys.stderr)
        return []
    removed = []
    for entry in entries:
        rel = entry.get("path") if isinstance(entry, dict) else None
        if not rel or Path(rel).is_absolute() or ".." in Path(rel).parts:
            print(f"  WARN  retired_paths: refusing entry {entry!r}", file=sys.stderr)
            continue
        target = project_root / rel
        if not target.exists() and not target.is_symlink():
            continue
        if is_pinned is not None and is_pinned(rel):
            # A .agent/no-update pin keeps the file local, retired upstream or not.
            print(_pinned_line(rel))
            continue
        if _refuse_symlinked_write(target, f"retired path {rel}", stop_at=project_root):
            continue
        if not target.is_file():
            continue
        shipped = set(entry.get("sha256") or [])
        if hashlib.sha256(target.read_bytes()).hexdigest() not in shipped:
            # Never delete a local edit: only bytes Athanor itself shipped.
            print(f"  KEEP  {rel} -- retired upstream but locally modified; "
                  f"delete it by hand if unused ({entry.get('reason', '')})")
            continue
        if dry_run:
            print(f"  RETIRE {rel} (dry run) -- {entry.get('reason', '')}")
            removed.append(rel)
            continue
        if backup_dir is not None:
            backup_path = backup_dir / rel
            backup_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, backup_path)
        target.unlink()
        print(f"  RETIRE {rel} -- {entry.get('reason', '')}")
        removed.append(rel)
    return removed


def retired_already_gone(manifest: dict, project_root: Path) -> list[str]:
    """Retired paths an EARLIER update already deleted (absent from disk now).

    apply_retired_paths reports only what it removes this run, so a project that
    lost the scripts to a pre-fix update kept their registrations forever (Acrux
    Accounting, 2026-11-11: test_hook_integrity red after updating). A
    registration naming a retired path that does not exist is dead for certain;
    a path still on disk (a local edit apply_retired_paths kept) is not listed.
    """
    entries = manifest.get("retired_paths") or []
    if not isinstance(entries, list):
        return []
    gone = []
    for entry in entries:
        rel = entry.get("path") if isinstance(entry, dict) else None
        if not rel or Path(rel).is_absolute() or ".." in Path(rel).parts:
            continue
        target = project_root / rel
        if not target.exists() and not target.is_symlink():
            gone.append(rel)
    return gone


def _names_live_script(entry, retired: set, project_root: Path) -> bool:
    """True when the command also names a non-retired .sh/.py that exists on disk.

    A compound registration (`bash scripts/x.sh; [ -f <retired> ] || true`) still
    runs a live hook, so it is never pruned for merely mentioning a retired path.
    """
    command = str(entry.get("command", "")) if isinstance(entry, dict) else ""
    for tok in command.replace("'", " ").replace('"', " ").replace("\\", "/").replace(";", " ").split():
        tok = tok.replace("$CLAUDE_PROJECT_DIR/", "").replace("${CLAUDE_PROJECT_DIR}/", "")
        if tok.startswith("./"):
            tok = tok[2:]
        if tok in retired or not tok.endswith((".sh", ".py")):
            continue
        if not Path(tok).is_absolute() and ".." not in Path(tok).parts and (project_root / tok).is_file():
            return True
    return False


def _names_retired_path(entry, retired: set) -> bool:
    """True when the registration's command names one of the retired paths exactly."""
    command = str(entry.get("command", "")) if isinstance(entry, dict) else ""
    for tok in command.replace("'", " ").replace('"', " ").replace("\\", "/").split():
        tok = tok.replace("$CLAUDE_PROJECT_DIR/", "").replace("${CLAUDE_PROJECT_DIR}/", "")
        if tok.startswith("./"):
            tok = tok[2:]
        if tok in retired:
            return True
    return False


def prune_retired_hook_registrations(project_root: Path, backup_dir: Path | None,
                                     dry_run: bool, retired: list) -> int:
    """Drop hook registrations naming a script apply_retired_paths deleted this run.

    The settings merge runs in the manifest loop, BEFORE retired scripts are
    removed, so it still sees them on disk and keeps their registrations as
    dead references (Acrux Accounting, 3.8.88: test_hook_integrity failed on
    quota_death_checkpoint.sh). Only an exact path match against the files
    removed in THIS run drops an entry: a project hook whose path merely
    cannot be resolved (cd-then-relative, quoted spaces) is preserved.
    """
    if dry_run or not retired:
        return 0
    retired_set = set(retired)
    settings = project_root / ".claude" / "settings.json"
    if (_refuse_symlinked_write(settings, "retired-hook prune settings", stop_at=project_root)
            or not settings.is_file()):
        return 0
    try:
        data = json.loads(settings.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return 0
    hooks = data.get("hooks") if isinstance(data, dict) else None
    if not isinstance(hooks, dict):
        return 0
    dropped = 0
    for event, groups in hooks.items():
        if not isinstance(groups, list):
            continue
        kept_groups = []
        for group in groups:
            entries = group.get("hooks") if isinstance(group, dict) else None
            if not isinstance(entries, list):
                kept_groups.append(group)
                continue
            kept = [e for e in entries if not (_names_retired_path(e, retired_set)
                                               and not _names_live_script(e, retired_set, project_root))]
            dropped += len(entries) - len(kept)
            if kept or not entries:
                kept_groups.append({**group, "hooks": kept})
        hooks[event] = kept_groups
    if not dropped:
        return 0
    if backup_dir is not None:
        backup_path = backup_dir / settings.relative_to(project_root)
        if _refuse_symlinked_write(backup_path, "retired-hook prune backup target"):
            return 0
        if not backup_path.exists():
            # Never replace the pre-update copy merge_json_deep already took.
            backup_path.parent.mkdir(parents=True, exist_ok=True)
            _copy2_nofollow(settings, backup_path, "retired-hook prune backup target")
    _write_text_nofollow(settings, json.dumps(data, indent=2) + "\n",
                         f"{settings} (retired-hook prune)")
    print(f"  PRUNE {dropped} hook registration(s) naming retired scripts in {settings}")
    return dropped


def apply_retractions(
    manifest: dict,
    project_root: Path,
    backup_dir: Path | None,
    dry_run: bool,
) -> list[dict]:
    """Retract known-bad values this tool previously delivered that
    deep_merge()/json_deep_merge() can never remove on their own
    (delivered-value-retraction F1, SPEC.md): deep_merge only ever adds or
    overwrites keys present in the incoming source, so a key upstream has
    since dropped is never touched in the workspace's own copy, no matter
    how many future --apply runs happen.

    Runs as its own pass, AFTER the normal manifest loop (same shape as
    apply_missing_file_backstop). Reads manifest["retractions"] -- an
    optional list of {path, key_path, bad_value (optional), action,
    replacement, reason, issue} entries; action "remove_item" drops each
    element JSON-equal to the (required) bad_value from the list at key_path,
    for list items deep_merge's union can never retract (see .agent/update-manifest.yaml).
    For each entry: load `path` (workspace-relative) as JSON, resolve the
    dotted `key_path`, and act on the CURRENT value there. `bad_value` is
    OPTIONAL: when present, act ONLY if the current value is JSON-equal to
    it (exact-match mode -- e.g. the haiku-model entry); when omitted, act
    on ANY present value at `key_path` (any-value mode -- e.g. retiring
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, fleet-observed at both 30 and 35). In
    BOTH modes, never act on "key absent" (that would clobber a legitimate
    local customization upstream never shipped) and never dependent on any
    prior delivery record, so this fires correctly on a workspace that has
    never seen this mechanism before (every real affected workspace today).
    On a match: back up the file under backup_dir (mirrors
    merge_json_deep()'s own backup step -- same backup_dir + symlink-
    refusal machinery every other write site in this module already uses),
    remove or replace the key per `action`, write the file, print an audit
    line, and append a record to
    .agent/memory/scratch/retractions_applied.json.

    Honors dry_run: reports what WOULD fire, writes nothing.

    Returns the list of fired-retraction records (empty if none fired).
    """
    fired: list[dict] = []
    entries = manifest.get("retractions") or []
    if not isinstance(entries, list):
        print(
            f"  WARN  retractions: expected a list, got {type(entries).__name__} "
            "— skipping retraction pass entirely",
            file=sys.stderr,
        )
        return fired
    if not entries:
        return fired

    # Resolve once so the symlink guard's ancestor walk compares like-for-
    # like against `stop_at` (mirrors the `Path(tempfile.mkdtemp()).resolve()`
    # convention used by this module's own tmp-root test fixtures elsewhere
    # in execution/checks/ -- an unresolved macOS tmp root's ancestor chain
    # passes through the /var -> /private/var symlink, which would otherwise
    # make every path under it look symlink-reached even though nothing an
    # operator controls is symlinked).
    project_root = project_root.resolve()
    if backup_dir is not None:
        backup_dir = backup_dir.resolve()

    print("Retraction pass:")
    pins = _load_no_update_patterns(project_root / NO_UPDATE_PATH)

    for entry in entries:
        try:
            rel_path = entry["path"]
            key_path = entry["key_path"]
            has_bad_value = "bad_value" in entry
            bad_value = entry.get("bad_value")
        except (KeyError, TypeError) as e:
            print(
                f"  WARN  retraction entry {entry!r} missing required field(s) "
                f"or malformed: {e} — skipping this entry, continuing",
                file=sys.stderr,
            )
            continue
        if isinstance(rel_path, str) and _matches_no_update(rel_path, pins):
            print(_pinned_line(rel_path))
            continue
        action = entry.get("action", "remove")
        replacement = entry.get("replacement")
        reason = entry.get("reason", "")
        issue = entry.get("issue", "")

        dst = project_root / rel_path

        if not dst.exists():
            print(f"  retraction SKIP   {rel_path} (file absent)")
            continue

        if _refuse_symlinked_write(dst, f"{rel_path} (retraction target)", stop_at=project_root):
            continue

        try:
            data = json.loads(dst.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError) as e:
            print(f"  retraction SKIP   {rel_path} (unreadable/invalid JSON: {e})")
            continue

        parent, leaf = _resolve_retraction_key_path(data, key_path)
        if parent is None or leaf not in parent:
            print(f"  retraction SKIP   {rel_path}::{key_path} (key absent -- never touched)")
            continue

        current_value = parent[leaf]
        if action == "remove_item":
            if not has_bad_value:
                print(
                    f"  WARN  retraction {rel_path}::{key_path}: remove_item requires "
                    "bad_value — skipping this entry",
                    file=sys.stderr,
                )
                continue
            # JSON identity, not Python ==, so true never matches 1.
            bad_key = json.dumps(bad_value, sort_keys=True)
            if not isinstance(current_value, list) or not any(
                    json.dumps(item, sort_keys=True) == bad_key for item in current_value):
                print(
                    f"  retraction SKIP   {rel_path}::{key_path} "
                    "(no list element matches bad_value -- left untouched)"
                )
                continue
        elif has_bad_value and current_value != bad_value:
            print(
                f"  retraction SKIP   {rel_path}::{key_path} (current value "
                "differs from known-bad signature -- left untouched)"
            )
            continue

        if dry_run:
            print(f"  retraction WOULD  {rel_path}::{key_path} -- would {action} (currently {current_value!r})")
            continue

        # Backup before write -- mirrors merge_json_deep()'s own backup step.
        if backup_dir is not None:
            rel_for_backup = dst.relative_to(project_root) if dst.is_relative_to(project_root) else Path(rel_path)
            backup_path = backup_dir / rel_for_backup
            if _refuse_symlinked_write(backup_path, f"{rel_path} backup target", stop_at=project_root):
                continue
            backup_path.parent.mkdir(parents=True, exist_ok=True)
            _copy2_nofollow(dst, backup_path, f"{rel_path} backup target", stop_at=project_root)

        if action == "remove_item":
            bad_key = json.dumps(bad_value, sort_keys=True)
            parent[leaf] = [item for item in current_value
                            if json.dumps(item, sort_keys=True) != bad_key]
            new_value = parent[leaf]
        elif action == "remove":
            del parent[leaf]
            new_value = "removed"
        elif action == "replace":
            parent[leaf] = replacement
            new_value = replacement
        else:
            print(f"  retraction SKIP   {rel_path}::{key_path} (unknown action {action!r})")
            continue

        try:
            wrote = _write_text_nofollow(
                dst, json.dumps(data, indent=2) + "\n",
                f"{rel_path} (retraction target)", stop_at=project_root,
            )
        except OSError as e:
            print(f"  retraction SKIP   {rel_path}::{key_path} (write failed: {e})", file=sys.stderr)
            continue
        if not wrote:
            print(
                f"  retraction SKIP   {rel_path}::{key_path} "
                "(write refused: symlinked destination)",
                file=sys.stderr,
            )
            continue

        print(f"  retraction FIRED  {rel_path}::{key_path} -- {action} (was {current_value!r}) -- {reason}")

        # Retraction only edits the on-disk settings file -- it cannot un-export
        # a variable a running process already inherited into its own environment
        # (delivered-value-retraction cannot self-heal a live session, see
        # .agent/memory/project/data/p2-env-var-retraction-cannot-self-heal-a.md).
        # If this process's own environment still carries the retracted var, the
        # session that spawned this run needs a restart before the fix applies.
        env_var_name = key_path.split(".", 1)[1] if key_path.startswith("env.") else None
        if env_var_name is not None and env_var_name in os.environ:
            print(
                f"  ⚠️  RESTART REQUIRED: {env_var_name} was retracted from {rel_path} but is "
                "still set in this process's live environment -- it will not take effect until "
                "you restart your Claude Code session."
            )

        fired.append({
            "path": rel_path,
            "key_path": key_path,
            "old_value": current_value,
            "new_value": new_value,
            "reason": reason,
            "issue": issue,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        })

    if fired:
        log_path = project_root / RETRACTIONS_LOG_PATH
        if _refuse_symlinked_write(log_path, "retraction audit log", stop_at=project_root):
            print("  WARN  retraction(s) applied above, but the audit log write was refused (symlinked ancestor)")
        else:
            try:
                existing = json.loads(log_path.read_text(encoding="utf-8")) if log_path.exists() else []
                if not isinstance(existing, list):
                    existing = []
            except Exception:
                existing = []
            existing.extend(fired)
            log_path.parent.mkdir(parents=True, exist_ok=True)
            _write_text_nofollow(
                log_path, json.dumps(existing, indent=2) + "\n",
                "retraction audit log", stop_at=project_root,
            )

    return fired


def update_profile_version(source: Path, profile_path: Path) -> str:
    """After a successful apply, bump template_version in profile.json AND sync the
    standalone .agent/version file, both from the fetched source's .agent/version.

    The two files are kept in lockstep so full_boot.sh/init and
    pulse_mission_loop.sh never see a stale local .agent/version while
    profile.json.template_version has already moved on (issue #1285).
    """
    version_file = source / ".agent" / "version"
    if not version_file.exists():
        return "  SKIP  template_version update (source .agent/version not found)"

    new_version = version_file.read_text(encoding="utf-8").strip()
    if not new_version:
        return "  SKIP  template_version update (source .agent/version is empty)"

    changes = []

    # Sync the standalone .agent/version file (created if missing), independent
    # of whether profile.json exists/parses — this is the file #1285 is about.
    local_version_path = profile_path.parent / "version"
    if local_version_path.is_dir():
        changes.append(
            "WARN local .agent/version is a directory, not a file — skipping local version sync"
        )
    elif _refuse_symlinked_write(local_version_path, "local .agent/version"):
        # F10 (#9): a fixed workspace-relative path narrows this to an
        # attacker who has planted a symlink at exactly .agent/version, but
        # does not eliminate it -- close it like every other write site.
        changes.append("WARN local .agent/version is symlinked — skipping local version sync")
    else:
        old_local_version = (
            local_version_path.read_text(encoding="utf-8").strip() if local_version_path.exists() else None
        )
        if old_local_version != new_version:
            local_version_path.parent.mkdir(parents=True, exist_ok=True)
            _write_text_nofollow(local_version_path, new_version + "\n", "local .agent/version")
            changes.append(
                f".agent/version: {old_local_version if old_local_version is not None else 'missing'} → {new_version}"
            )

    if not profile_path.exists():
        if changes:
            return f"  updated: {'; '.join(changes)} (profile.json not found — skipped)"
        return "  SKIP  template_version update (profile.json not found)"

    try:
        profile = json.loads(profile_path.read_text(encoding="utf-8"))
    except Exception as e:
        if changes:
            return f"  updated: {'; '.join(changes)}; WARN template_version update failed (bad profile.json): {e}"
        return f"  WARN  template_version update failed (bad profile.json): {e}"

    profile_changed = False
    old_version = profile.get("template_version", "unknown")
    if old_version != new_version:
        if old_version != "unknown" and not profile.get("scaffold_version"):
            # First move off the scaffold release: remember it so directives.py can
            # tell which directives the project's own scaffold already contained.
            profile["scaffold_version"] = old_version
        profile["template_version"] = new_version
        changes.append(f"template_version: {old_version} → {new_version}")
        profile_changed = True

    # Seed autonomy.level if absent — runs regardless of version match
    # (check_autonomy.sh falls back to "low" when missing)
    autonomy = profile.get("autonomy")
    if not (isinstance(autonomy, dict) and autonomy.get("level")):
        matrix_path = profile_path.parent.parent / ".agent" / "autonomy_matrix.json"
        try:
            matrix = json.loads(matrix_path.read_text(encoding="utf-8"))
            seed_level = matrix.get("onboarding_default", "low")
        except Exception:
            seed_level = "medium"
        if not isinstance(autonomy, dict):
            profile["autonomy"] = {}
        profile["autonomy"]["level"] = seed_level
        changes.append(f"autonomy.level: seeded as {seed_level}")
        profile_changed = True

    if profile_changed:
        # F10 (#10): symlink refusal before the profile.json write itself.
        if _refuse_symlinked_write(profile_path, "profile.json"):
            changes.append("WARN profile.json is symlinked — skipping template_version update")
        else:
            _write_text_nofollow(profile_path, json.dumps(profile, indent=2) + "\n", "profile.json")

    if not changes:
        return f"  unchanged template_version ({new_version})"

    return f"  updated: {'; '.join(changes)}"


def write_template_state(
    source: Path, state_path: Path = TEMPLATE_STATE_PATH,
    delivery: str = DELIVERY_COMPLETE, withheld: list[str] | None = None,
    failed: list[str] | None = None, refused: list[str] | None = None,
    untracked: list[str] | None = None,
    prior_local_version: str | None = None,
    bootstrap_unresolved: dict | None = None,
    version_held: bool = False,
) -> str:
    """Persist the applied template_version to .agent/.template_state.

    Called on EVERY --apply run, including one that withheld or failed paths
    (delivery-integrity F4b). Gating the write on a clean run was rejected
    deliberately: a partial run has still delivered most of its content, so
    freezing the stamp at the old version understates delivery and produces
    exactly the frozen-stamp ambiguity that destroys the version guard's
    discriminator. The run's honesty lives in the `delivery` field instead —
    "complete" or "partial", accompanied by the withheld/failed keys on a
    partial run — so a later reader can tell WHICH content is missing rather
    than only that the number moved.

    Rewrites when the version OR the recorded delivery outcome changed, so a
    no-op second --apply run leaves the file byte-identical instead of
    refreshing applied_at every time, while a partial run at an unchanged
    version can never leave a stale "complete" behind.

    That same argument extends to `untracked` and `bootstrap_unresolved`
    (F33), and used not to: the short-circuit compared template_version,
    delivery, withheld and reconcile_from only, so a run that changed just
    the CLASSIFICATION of a withheld path -- from "has no baseline recorded"
    to "has local modifications", which moves it out of `untracked` while
    leaving it in `withheld` -- returned "unchanged .template_state" and left
    the previous run's `untracked` on disk, naming a path that demonstrably
    does carry a baseline. `bootstrap_unresolved` lives in this same record
    and would be silently unwritable on exactly the runs that need to record
    it, so both fields join the comparison.

    bootstrap_unresolved (F33) is the debt-driven bootstrap reconcile's
    negative cache, {"anchor": "<version>", "paths": {path: sha256}} -- the
    paths a reconcile PROVED unresolvable against that anchor, each carrying
    the digest of the bytes that proof was drawn against so a later run can
    corroborate it rather than trust it. None means "this run proved nothing
    new", which PRESERVES whatever is already recorded rather than clearing
    it: a degraded attempt must neither add to the cache nor destroy it. See
    _bootstrap_settled_paths() and _bootstrap_should_run().

    untracked (baseline-guard-clearability F1/D3, the keystone fix) is the
    subset of `withheld` that carries NO recorded baseline. Whenever this run
    leaves at least one such path undelivered, `reconcile_from` is written
    (or preserved, if already set) as the version this workspace held
    IMMEDIATELY BEFORE this run -- the one anchor an untracked file's bytes
    can still be proven against. Without this, `template_version` below
    advances to the version this very run just applied on every single call,
    including this one, and --reconcile-from-history would resolve against
    the release it just applied and never find a match again (D-B in
    DECISIONS.md).

    Three rules govern that anchor, and the first two are the whole point:

    1. The pre-run version is read from the EXISTING stamp when there is one,
       and otherwise from `prior_local_version` -- the local .agent/version
       captured by the caller BEFORE update_profile_version() overwrote it.
       A workspace that predates baseline tracking is exactly the population
       this mission exists for, and it has no stamp at all; reading only the
       stamp there yields None, drops the anchor, and mints one equal to the
       applied version on the following run.
    2. An anchor equal to `new_version` is NEVER minted. That value is the
       version this run just applied, so a withheld file's bytes cannot match
       it by construction -- recording it turns the printed remedy into the
       trap this field was added to close, and reports a file byte-identical
       to a real release as a hand-edit, forever. No usable anchor means no
       anchor: absence degrades to "could not resolve", presence of a wrong
       one degrades to a false accusation.
    3. A run that leaves ZERO untracked paths undelivered CLEARS the anchor,
       UNLESS a refused path (symlinked destination, F4c-2) still carries no
       recorded baseline -- a refusal removes a path from the untracked
       bucket without delivering it, and the anchor must survive until that
       path is truly delivered or baselined. Otherwise the anchor has been
       spent, and a stale anchor pointing at an ancient release would
       send a LATER reconcile (for a file that first appears untracked at
       some newer version) at the wrong tree, which resolves as UNRESOLVED
       and calls a never-edited file a hand-edit. Clearing it lets the next
       withholding run mint a correct one.
    """
    version_file = source / ".agent" / "version"
    if not version_file.exists():
        return "  SKIP  .template_state update (source .agent/version not found)"

    new_version = version_file.read_text(encoding="utf-8").strip()
    if not new_version:
        return "  SKIP  .template_state update (source .agent/version is empty)"

    withheld = sorted(withheld or [])
    failed = list(failed or [])
    refused = sorted(refused or [])
    untracked = sorted(untracked or [])

    current: dict = {}
    if state_path.exists():
        try:
            current = json.loads(state_path.read_text(encoding="utf-8"))
        except Exception:
            current = {}
        if not isinstance(current, dict):
            current = {}

    # None means "this run proved nothing new about unresolvable debt" --
    # carry the existing record forward untouched. The record is rebuilt from
    # scratch below, so without this an ordinary --apply would silently drop
    # a cache an earlier reconcile earned.
    if bootstrap_unresolved is None:
        existing_unresolved = current.get("bootstrap_unresolved")
        bootstrap_unresolved = (
            existing_unresolved if isinstance(existing_unresolved, dict) else None
        )

    # D3: preserve an existing reconcile_from anchor across every later run
    # while any untracked path remains -- overwriting it with THIS run's own
    # prior template_version one run later is the same trap with a delay.
    # Set it fresh, from the version this workspace held before this write,
    # only the first time an untracked path is left undelivered. See the
    # three numbered rules in the docstring.
    reconcile_from = current.get("reconcile_from")
    if not untracked:
        # Rule 3: the anchor is spent when nothing is being withheld for lack
        # of a baseline -- with ONE narrow exception (D9/C11): a refused path
        # (symlink at the destination, F4c-2) leaves the untracked bucket
        # without being delivered and without a baseline, and clearing there
        # loses the anchor permanently (once the symlink is removed the only
        # mintable candidate equals the applied version, which rule 2
        # correctly refuses). `paths_refused` holds real path keys -- never
        # the decorated strings `paths_failed` carries -- so baseline
        # membership is safe to read as debt here. The wider stamp-debt
        # carry that once lived here was REVERTED (D17): one scalar anchor
        # cannot serve paths of different provenance, and pinning it at an
        # old era makes a LATER untracked path reconcile against the wrong
        # tree and read as a hand-edit. Other undelivered exits (a failed
        # write, a path absent from this run's source or manifest) clear the
        # anchor; recovery for those falls back to --force-path -- an
        # accepted, documented limitation, not a silent one.
        owing_refused: list[str] = []
        if refused and reconcile_from:
            known_baselines = load_template_baselines()
            owing_refused = [p for p in refused if p not in known_baselines]
        if not owing_refused:
            reconcile_from = None
    elif not reconcile_from:
        # Rule 1: the stamp first, then the pre-run local .agent/version --
        # a pre-baseline-tracking workspace has no stamp, and that is the
        # case this whole field exists to serve.
        candidate = current.get("template_version") or prior_local_version
        # Rule 2: an anchor equal to the version this run just applied is
        # worse than no anchor at all.
        reconcile_from = candidate if candidate and candidate != new_version else None

    # A held run printed "template_version NOT bumped", so the stamp keeps the
    # version this workspace was last fully at; writing the new version here
    # would contradict that and move the reconcile_from anchor with it.
    stamp_version: str | None = new_version
    if version_held:
        stamp_version = current.get("template_version") or prior_local_version

    if (
        current.get("template_version") == stamp_version
        and current.get("delivery") == delivery
        and list(current.get("withheld") or []) == withheld
        and list(current.get("untracked") or []) == untracked
        and current.get("reconcile_from") == reconcile_from
        and (current.get("bootstrap_unresolved") or None) == (bootstrap_unresolved or None)
        # F4b: an inherited stamp must be REPLACED by a local one on the
        # first apply here, even when every other field already matches
        # — otherwise a fresh clone whose incoming version equals the
        # inherited one keeps the foreign receipt forever.
        and _stamp_is_from_this_workspace(current)
    ):
        held = f", held below incoming {new_version}" if stamp_version != new_version else ""
        return f"  unchanged .template_state ({stamp_version}{held}, delivery={delivery})"

    # F10 (#9): same fixed-workspace-relative-path caveat as
    # update_profile_version()'s local .agent/version write above.
    if _refuse_symlinked_write(state_path, ".agent/.template_state"):
        return (
            "  WARN  .template_state NOT updated (destination is symlinked) — "
            f"the recorded template version does not describe this workspace's "
            f"delivered content ({new_version} was applied)"
        )

    applied_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    state_path.parent.mkdir(parents=True, exist_ok=True)
    record = {"applied_at": applied_at, "delivery": delivery}
    if stamp_version:
        # A held run that never knew a prior version claims none.
        record = {"template_version": stamp_version, **record}
    # Provenance (F4b): records WHERE this delivery happened, so a clone that
    # inherits this file through git cannot present it as its own receipt.
    record.update(_stamp_identity_fields())
    if withheld:
        record["withheld"] = withheld
    if failed:
        record["failed"] = failed
    if refused:
        record["refused"] = refused
    if untracked:
        record["untracked"] = untracked
    if reconcile_from:
        record["reconcile_from"] = reconcile_from
    if bootstrap_unresolved:
        record["bootstrap_unresolved"] = bootstrap_unresolved
    # Atomic (F33): this record carries reconcile_from, withheld, untracked
    # and bootstrap_unresolved together, and a torn write loses the anchor and
    # the debt record at once.
    _write_text_atomic_nofollow(
        state_path,
        json.dumps(record, indent=2) + "\n",
        ".agent/.template_state",
    )
    return (
        f"  updated .template_state: template_version → {stamp_version or "unrecorded"} "
        f"(delivery={delivery}"
        + (f", withheld={len(withheld)}" if withheld else "")
        + (f", failed={len(failed)}" if failed else "")
        + (f", refused={len(refused)}" if refused else "")
        + ")"
    )


def apply_missing_file_backstop(
    source: Path,
    is_protected,
    dry_run: bool,
    backup_dir: Path | None,
) -> tuple[list[str], list[str]]:
    """Copy any REQUIRED_FILES absent in the workspace.

    Runs AFTER the main manifest loop, BEFORE update_profile_version.
    Additive only: never overwrites existing files. Respects is_protected().

    Returns (copied, warnings) for summary integration.
    """
    copied: list[str] = []
    warnings: list[str] = []

    print("Missing-file backstop pass:")

    for rel_path in REQUIRED_FILES:
        src = source / rel_path
        dst = Path(rel_path)

        # Idempotency: skip when target already exists.
        if dst.exists():
            print(f"  backstop ok       {rel_path} (present)")
            continue

        # Protection check: never bypass project opt-out, but make it loud.
        if is_protected(rel_path):
            msg = (
                f"  backstop WARN     {rel_path} is MISSING and PROTECTED"
                " — manual intervention required"
            )
            print(msg)
            warnings.append(rel_path)
            continue

        # Source-side check: cannot copy what we don't have.
        if not src.exists():
            msg = f"  backstop WARN     {rel_path} missing in source ({src}) — cannot restore"
            print(msg)
            warnings.append(rel_path)
            continue

        if dry_run:
            print(f"  backstop would    {rel_path} -> would copy from {src}")
            continue

        # Apply. Routed through _sync_file_with_guard() (issue:
        # template-update-actually-updates F5's category-(b) finding) rather
        # than a bare shutil.copy2 -- a direct copy here recorded no baseline
        # for the delivered file, so a REQUIRED_FILES entry created by this
        # backstop was permanently born into the "no record" danger bucket:
        # the first time it was later hand-edited and then re-synced via a
        # HARNESS directory entry covering the same path (e.g. execution/),
        # that edit would be silently overwritten with no history to consult.
        # dst is guaranteed not to exist here (the idempotency check above
        # already `continue`d otherwise), so this always takes the plain
        # create-and-record path -- same file-system effect as before, now
        # with a baseline recorded going forward.
        status = _sync_file_with_guard(src, dst, backup_dir, rel_path)
        if status in ("copied", "forced"):
            print(f"  backstop copy     {rel_path} (restored from source, {status})")
            copied.append(rel_path)
        else:
            print(f"  backstop REFUSED  {rel_path} (guard returned {status}, not counted)")

    return copied, warnings


LOCAL_MANIFEST = Path(".agent/update-manifest.local.yaml")


def local_manifest_owned() -> list[str]:
    """Paths the project classified itself in .agent/update-manifest.local.yaml.

    WORKSPACE/DERIVED only (validate_manifest.sh rejects anything else). Each
    is returned in both its bare and its "/" form, so an entry written "src"
    still overlaps an upstream "src/" or "src/new.py" whether or not the
    directory exists yet. Alembic 2026-10-20: a project had to edit the
    HARNESS manifest to classify src/, and the updater then refused it.

    Raises ValueError when the file exists but is not a YAML mapping with a
    paths list: an update that ignored it would deliver into exactly the
    paths the project meant to own.
    """
    import yaml
    try:
        data = yaml.safe_load(LOCAL_MANIFEST.read_text(encoding="utf-8")) or {}
    except FileNotFoundError:
        return []
    except Exception as e:
        raise ValueError(f"{LOCAL_MANIFEST} is unreadable ({type(e).__name__})") from e
    entries = data.get("paths") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise ValueError(f"{LOCAL_MANIFEST} needs a 'paths:' list")
    owned: list[str] = []
    for e in entries:
        if (isinstance(e, dict) and isinstance(e.get("path"), str) and e["path"].strip("/")
                and e.get("category") in ("WORKSPACE", "DERIVED")):
            bare = e["path"].rstrip("/")
            owned += [bare, bare + "/"]
    return owned


def overlaps_owned(path: str, owned: list[str]) -> bool:
    """True when manifest path PATH equals, contains or sits inside an owned path."""
    return any(path == o or (o.endswith("/") and path.startswith(o))
               or (path.endswith("/") and o.startswith(path)) for o in owned)


def apply_fresh_manifest_backstop(
    manifest_path: Path,
    source: Path,
    dry_run: bool,
    backup_dir: Path | None,
) -> list[str]:
    """Re-read .agent/update-manifest.yaml from disk and deliver any HARNESS
    entry whose destination is still missing (issue #1293).

    The main manifest loop in main() drives off an in-memory snapshot loaded
    at the top of the run from the WORKSPACE's own (possibly stale)
    .agent/update-manifest.yaml — a downstream copy that can predate a
    brand-new entry the upstream source has just introduced. That entry is
    invisible to the stale in-memory snapshot, and
    REQUIRED_FILES/apply_missing_file_backstop() only guards a fixed list of
    4 paths, not arbitrary new manifest entries.

    This pass re-reads the manifest fresh off disk — preferring the SOURCE's
    copy (the authoritative, current definition of what HARNESS paths should
    exist; when .agent/update-manifest.yaml is itself a self-syncing HARNESS
    entry, the main loop will already have overwritten the workspace's own
    copy to match it, so the two agree) and falling back to the workspace's
    own manifest_path if the source has none — and delivers any missing
    HARNESS destination in the SAME run instead of requiring a second
    invocation.

    Returns the list of destination paths delivered (empty list in dry-run
    mode, since dry-run never writes).

    Does NOT consult .agent/no-update / is_protected() (template-update-
    actually-updates F4): protection is a property of files that already
    exist, and this pass by construction only ever reaches its sync call
    for a destination that does NOT exist yet (the exists() check always
    runs first and short-circuits delivery of anything already present).
    A prior version of this function skipped missing files whose path
    matched a protected pattern regardless of existence — for a wildcard-
    style .agent/no-update entry (e.g. ".agent/skills/*"), that silently
    blocked delivery of brand-new files into a protected directory, which
    is the exact "new file must be delivered" row (row A) this backstop
    exists to guarantee.
    """
    import yaml

    delivered: list[str] = []

    source_manifest_path = source / ".agent" / "update-manifest.yaml"
    fresh_source = source_manifest_path if source_manifest_path.exists() else manifest_path

    try:
        fresh_manifest = yaml.safe_load(fresh_source.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"  WARN  fresh-manifest backstop: failed to re-read manifest ({fresh_source}): {e}")
        return delivered

    try:
        project_owned = local_manifest_owned()
    except ValueError as e:
        print(f"  WARN  fresh-manifest backstop: {e} -- nothing delivered")
        return delivered
    for entry in fresh_manifest.get("paths", []):
        if entry.get("category") != "HARNESS":
            continue
        path = entry["path"]
        if overlaps_owned(path, project_owned):
            print(f"  note  {path} belongs to {LOCAL_MANIFEST} -- the upstream HARNESS entry is not delivered")
            continue
        # Isolate-and-continue per entry (template-update-actually-updates F8
        # EDGE 3): this loop runs OUTSIDE the main manifest loop in main(),
        # which already wraps each entry in its own try/except so one bad
        # entry can never abort the whole run. This loop previously had no
        # such protection -- a directory/file manifest-entry mismatch (e.g.
        # `path: .agent/skills/` while the workspace has a plain FILE named
        # `.agent/skills`) crashed with an uncaught FileExistsError from
        # dst_file.parent.mkdir() deep in _sync_file_with_guard(), producing a
        # raw traceback with no WARN naming the actual problem. The explicit
        # is_dir()/exists() checks below catch the common, nameable mismatch
        # proactively (clear WARN, no exception needed); the try/except is
        # defense-in-depth for anything else this entry's processing could
        # raise (e.g. a permission error walking the source tree).
        try:
            if path.endswith("/"):
                dst_dir = Path(path.rstrip("/"))
                if dst_dir.exists() and not dst_dir.is_dir():
                    print(
                        f"  WARN  fresh-manifest backstop: manifest entry {path!r} "
                        f"expects a DIRECTORY at {dst_dir}, but a FILE with that "
                        "name already exists in the workspace — skipping this "
                        "entry (directory/file manifest mismatch)"
                    )
                    continue
                # Entry-root symlink refusal (template-update-actually-
                # updates F10, ROW 4) -- same rationale as copy_harness()'s
                # directory branch: refuse the whole entry up front rather
                # than one WARN per file (the per-file _sync_file_with_guard
                # call below would still independently catch each file via
                # the same ancestor-walk helper, since dst_dir is itself an
                # ancestor of every dst_file it computes).
                if _refuse_symlinked_write(dst_dir, f"fresh-manifest backstop entry {path!r}"):
                    continue
                src_dir = source / path.rstrip("/")
                if not src_dir.exists():
                    continue
                for src_file in sorted(src_dir.rglob("*")):
                    if src_file.is_dir():
                        continue
                    rel = src_file.relative_to(src_dir)
                    if _is_interpreter_cache(rel):
                        continue
                    dst_file = dst_dir / rel
                    dst_key = f"{path.rstrip('/')}/{rel.as_posix()}"
                    if dst_file.exists():
                        continue
                    if not dry_run:
                        status = _sync_file_with_guard(src_file, dst_file, backup_dir, dst_key)
                        if status in ("copied", "forced"):
                            delivered.append(dst_key)
            else:
                dst_file = Path(path)
                src_file = source / path
                if dst_file.is_dir():
                    print(
                        f"  WARN  fresh-manifest backstop: manifest entry {path!r} "
                        f"expects a FILE at {dst_file}, but a DIRECTORY with that "
                        "name already exists in the workspace — skipping this "
                        "entry (directory/file manifest mismatch)"
                    )
                    continue
                if dst_file.exists() or not src_file.exists():
                    continue
                if not dry_run:
                    status = _sync_file_with_guard(src_file, dst_file, backup_dir, path)
                    if status in ("copied", "forced"):
                        delivered.append(path)
        except Exception as e:
            print(
                f"  WARN  fresh-manifest backstop: entry {path!r} failed "
                f"({e.__class__.__name__}: {e}) — continuing"
            )

    if delivered:
        print(f"  fresh-manifest backstop delivered: {delivered}")

    return delivered


def fetch_latest_from_github(tmpdir: Path) -> bool:
    """Stream the current InunuNet/Athanor main tarball into tmpdir.

    Uses: gh api repos/InunuNet/Athanor/tarball/main | tar xz -C <tmpdir> --strip-components=1

    Returns True on success (tmpdir now contains the upstream tree at root level —
    i.e. <tmpdir>/execution/, <tmpdir>/.agent/, <tmpdir>/template/, etc.).
    Returns False on any failure; caller falls back to local template/.
    """
    try:
        if shutil.which("gh") is None:
            print("[fetch] WARN: 'gh' not found on PATH — skipping upstream fetch")
            return False

        p1 = subprocess.Popen(
            ["gh", "api", "repos/InunuNet/Athanor/tarball/main"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        p2 = subprocess.Popen(
            ["tar", "xz", "-C", str(tmpdir), "--strip-components=1"],
            stdin=p1.stdout,
            stderr=subprocess.PIPE,
        )
        p1.stdout.close()  # allow p1 to receive SIGPIPE if p2 exits early
        p1.stdout = None  # Windows communicate() reads any non-None stdout, closed or not (#win-update-closed-file)
        _, tar_err = p2.communicate(timeout=120)
        _, gh_err = p1.communicate(timeout=120)

        if p1.returncode != 0:
            summary = gh_err.decode(errors="replace").strip()[:200] if gh_err else ""
            print(f"[fetch] WARN: gh api exited {p1.returncode}: {summary}")
            return False

        if p2.returncode != 0:
            summary = tar_err.decode(errors="replace").strip()[:200] if tar_err else ""
            print(f"[fetch] WARN: tar exited {p2.returncode}: {summary}")
            return False

        sanity = tmpdir / "execution" / "update_template.py"
        if not sanity.exists():
            print(
                f"[fetch] WARN: sanity check failed — {sanity} not found after extraction. "
                "Tarball layout may have changed. Falling back to local template/."
            )
            return False

        return True

    except subprocess.TimeoutExpired:
        print("[fetch] WARN: gh/tar timed out after 120 s — falling back to local template/")
        return False
    except Exception as exc:  # noqa: BLE001
        print(f"[fetch] WARN: unexpected error during GitHub fetch: {exc}")
        return False


def _collect_valid_harness_keys(manifest: dict, source: Path) -> dict[str, list[Path]]:
    """Enumerate every baseline key a --force-path value is allowed to name
    (issue #1348 remediation / F6), mapped to the destination path(s) it
    would resolve to.

    Walks only HARNESS-category manifest entries (the only category the
    baseline-hash guard ever applies to — DERIVED entries are regenerated by
    `make sync` and MERGE entries have no guard) and, for directory entries,
    the SOURCE side's rglob (the same walk copy_harness() will perform),
    producing the same "{dir_path}/{relative}" keys copy_harness() computes,
    paired with the exact destination Path each key would write to.

    Returned as key -> list[Path] (not key -> Path) so a caller can detect
    collisions: two distinct manifest entries that happen to compute the same
    string key but a different destination. That should never legitimately
    happen, but a --force-path value is a deliberate bypass of a safety
    guard, so an ambiguous key must be refused rather than resolved by
    picking one of the candidates arbitrarily.

    This lets main() validate --force-path values up front and refuse a
    request that does not correspond to any real HARNESS file, is ambiguous,
    or escapes the project tree, BEFORE touching disk — --force-path is a
    targeted rescue for one #104-guarded file, not a generic "overwrite
    anything" primitive, and a typo or a path outside the manifest's HARNESS
    tree must fail loud rather than silently match nothing (which would look
    like success while forcing nothing).
    """
    valid: dict[str, list[Path]] = {}
    for entry in manifest.get("paths", []):
        if entry.get("category") != "HARNESS":
            continue
        path = entry["path"]
        if path.endswith("/"):
            src_dir = source / path.rstrip("/")
            if not src_dir.exists():
                continue
            base_key = path.rstrip("/")
            for src_file in sorted(src_dir.rglob("*")):
                if src_file.is_dir():
                    continue
                rel = src_file.relative_to(src_dir)
                if _is_interpreter_cache(rel):
                    continue
                key = f"{base_key}/{rel.as_posix()}"
                dst = Path(base_key) / rel
                valid.setdefault(key, []).append(dst)
        else:
            valid.setdefault(path, []).append(Path(path))
    return valid


def _validate_force_paths(
    force_paths: frozenset[str], manifest: dict, source: Path, project_root: Path,
) -> None:
    """Validate every requested --force-path value BEFORE any disk write
    (issue #1348 remediation / F6, path-traversal/collision hardening).

    Exits the process with code 2 and a clear message naming the offending
    value(s) — never returns a partial/best-effort result — for any of:
      - a path that does not correspond to any real HARNESS manifest entry
      - a key that resolves ambiguously (collides) across manifest entries
      - a resolved destination that escapes the project tree (`..`
        traversal, an absolute path outside the project, or a symlink that
        resolves outside the project) — checked via real path containment
        (`Path.resolve()` + `is_relative_to`), never string-prefix matching,
        so a crafted value cannot slip past a naive `startswith()` check.

    Refusing is always safe here; guessing is not — every branch below is a
    hard error, not a WARN-and-continue.
    """
    valid_force_keys = _collect_valid_harness_keys(manifest, source)

    unknown = sorted(force_paths - set(valid_force_keys.keys()))
    if unknown:
        print(
            "ERROR: --force-path given for path(s) not found in any HARNESS "
            f"manifest entry (nothing will be forced): {unknown}\n"
            "--force-path only rescues a file the #104 baseline guard is "
            "already protecting; it is not a generic overwrite-anything flag.",
            file=sys.stderr,
        )
        sys.exit(2)

    # NOTE: unreachable by construction under today's key scheme — every key
    # is a deterministic string serialization of its own destination
    # (base_key + "/" + relative-posix-path, or the bare manifest path for a
    # file entry), so two manifest entries can never map the same key to two
    # different destinations. This branch exists as a guardrail against a
    # FUTURE change (e.g. an alias layer, a case-insensitive key, or a
    # differently-derived key -> destination mapping) that could reintroduce
    # ambiguity; see execution/checks/test_force_path_traversal.sh's
    # collision_rejected case, which exercises it via monkeypatch since a
    # real fixture cannot currently trigger it.
    ambiguous = sorted(
        key for key in force_paths if len({str(p) for p in valid_force_keys[key]}) > 1
    )
    if ambiguous:
        print(
            "ERROR: --force-path value(s) are ambiguous — they match more than "
            f"one distinct destination across manifest entries: {ambiguous}\n"
            "Refusing rather than guessing which destination was intended.",
            file=sys.stderr,
        )
        sys.exit(2)

    escapes: list[str] = []
    for key in sorted(force_paths):
        candidate = valid_force_keys[key][0]
        resolved = candidate.resolve()
        if not resolved.is_relative_to(project_root):
            escapes.append(f"{key} -> {resolved}")
    if escapes:
        print(
            "ERROR: --force-path value(s) resolve outside the project tree "
            f"(rejected before any write): {escapes}\n"
            "This includes `..` traversal, absolute paths that escape the "
            "project, and symlinks that resolve outside the project.",
            file=sys.stderr,
        )
        sys.exit(2)

    # D20 (baseline-guard-clearability round 5): a key that IS a real HARNESS
    # manifest entry but is ABSENT from this payload is the same class of
    # unsatisfiable request as the unknown-key case above -- an explicit,
    # destructive-intent flag naming exactly one path must never complete
    # with exit 0 having delivered nothing, its only trace a "SKIP (source
    # missing: ...)" line lumped among ordinary skips. That is non-delivery
    # reporting success, the exact shape delivery-integrity closed. Only
    # single-file manifest entries can reach here: directory-derived keys are
    # enumerated FROM the source-side rglob above, so a source-missing file
    # under a directory entry is already refused as unknown. Ordinary --apply
    # skips of source-missing paths are untouched -- this fires only for
    # explicitly requested --force-path values.
    missing_from_payload = sorted(
        key for key in force_paths if not (source / key).is_file()
    )
    if missing_from_payload:
        print(
            "ERROR: --force-path given for path(s) that ARE in the HARNESS "
            "manifest but are ABSENT from this payload (nothing can be "
            f"forced from a payload that does not carry them): {missing_from_payload}\n"
            "The local file was NOT touched. Re-run once the update source "
            "actually ships these path(s) — with the default fetch, or with "
            "a --source that contains them.",
            file=sys.stderr,
        )
        sys.exit(2)


# --- F6: baseline reconciliation for already-stale workspaces -------------
# (template-update-actually-updates F6). Two strictly opt-in affordances,
# neither ever invoked by a plain --apply -- see cmd_reconcile_from_history()
# and cmd_adopt_baseline() docstrings for the full design rationale. Both
# are reachable ONLY via their own explicit CLI flag's handler in main(),
# short-circuiting before the normal --apply/--dry-run manifest loop runs.

ATHANOR_REPO = "InunuNet/Athanor"


def _walk_harness_manifest_files(manifest: dict, root: Path = Path(".")) -> list[tuple[str, Path]]:
    """Yield (baseline_key, file_path) for every real on-disk file under
    every HARNESS entry in `manifest`, keyed EXACTLY the way copy_harness()
    keys the baseline store: the bare path string for a single-file entry,
    or f"{path.rstrip('/')}/{relative_posix_path}" for a file discovered
    inside a directory entry.

    Single walk implementation (F21), shared by
    _enumerate_no_baseline_harness_paths() (baseline-guard-clearability F1)
    and --record-scaffold-baselines (F21) -- two callers that both need
    "every real on-disk HARNESS file, correctly keyed" must not each grow
    their own copy of this walk; that is exactly how a scaffold-time
    baseline store keyed subtly differently from copy_harness()'s own keys
    would happen, producing a store that exists and never matches (worse
    than no store at all, because it looks fixed and isn't).

    Excludes a symlinked destination -- never a valid baseline target (F8
    EDGE 1): adopting/recording a baseline for a symlink would let a LATER
    normal --apply treat "local matches baseline" as license to write
    through it on a future divergence. Also excludes compiled Python
    bytecode (F9): any __pycache__/ directory at any depth and any stray
    *.pyc/*.pyo file, since that content is the interpreter's own cached
    compile of a sibling .py file, regenerated with zero human involvement,
    and a baseline recorded for it goes stale the moment the interpreter
    recompiles it.

    `root` lets a caller walk a manifest describing a DIFFERENT workspace
    than the current directory -- --record-scaffold-baselines runs against
    a freshly scaffolded project path, not necessarily cwd.
    """
    results: list[tuple[str, Path]] = []
    for entry in manifest.get("paths", []):
        if entry.get("category") != "HARNESS":
            continue
        path = entry["path"]
        if path.endswith("/"):
            dst_dir = root / path.rstrip("/")
            if not dst_dir.is_dir():
                continue
            for f in sorted(dst_dir.rglob("*")):
                if f.is_symlink() or f.is_dir() or not f.is_file():
                    continue
                if _is_interpreter_cache(f.relative_to(dst_dir)):
                    continue
                if f.name == ".DS_Store":
                    # macOS Finder junk, not harness content -- no exclusion
                    # existed for it (found live 2026-09-17, jordanpumps-2e):
                    # execution/.DS_Store and template/.DS_Store were adopted
                    # as HARNESS baselines even though upstream ships neither,
                    # dead bookkeeping that can never gate a real delivery.
                    continue
                key = f"{path.rstrip('/')}/{f.relative_to(dst_dir).as_posix()}"
                results.append((key, f))
        else:
            dst_file = root / path
            if dst_file.is_symlink():
                continue
            if dst_file.exists() and dst_file.is_file():
                results.append((path, dst_file))
    return results


def _enumerate_no_baseline_harness_paths(manifest_path: Path) -> list[str]:
    """Walk .agent/update-manifest.yaml's HARNESS entries and return every
    on-disk file with no recorded baseline. Used by --adopt-baseline all,
    --reconcile-from-history's default target set, and the debt-driven
    bootstrap reconcile's entry condition (see _bootstrap_should_run()).
    Never returns a symlinked destination -- see
    _walk_harness_manifest_files()'s docstring.

    DEDUPED, first-occurrence order preserved. The manifest lists
    `execution/` as a directory HARNESS entry AND five execution/*.py files
    as their own entries, so _walk_harness_manifest_files() yields those
    five keys twice. That was cosmetic while this list was only ever a
    target set (reconciling a path twice is idempotent); it stopped being
    cosmetic once the bootstrap entry condition does set arithmetic against
    it and reports its length to the operator.
    """
    import yaml

    if not manifest_path.exists():
        return []
    try:
        manifest = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
    except Exception:
        return []

    baselines = load_template_baselines()
    seen: set[str] = set()
    unbaselined: list[str] = []
    for key, _f in _walk_harness_manifest_files(manifest):
        if baselines.get(key) or key in seen:
            continue
        seen.add(key)
        unbaselined.append(key)
    return unbaselined


# Names the comparison a negative-cache record was drawn with. Bump it when the
# provenance test widens, so records from the narrower test are re-attempted.
BOOTSTRAP_PROOF_METHOD = "shipped-history-v2"


def _bootstrap_settled_paths(cached, anchor: str | None) -> set[str]:
    """The paths a PREVIOUS reconcile proved unresolvable at `anchor`, AND
    whose on-disk content still corroborates that proof.

    `cached` is .agent/.template_state's `bootstrap_unresolved` record:

        {"anchor": "3.7.153", "paths": {"<path>": "<sha256 at proof time>"}}

    THE ANCHOR IS NECESSARY AND NOT SUFFICIENT (F33, Codex finding 3). An
    entry says "this path, with THIS content, was compared against the
    anchor's tree and matched neither snapshot". Believing the path alone
    lets anyone disable recovery permanently by hand-writing every manifest
    path into the record -- and .agent/.template_state is a TRACKED file, so
    a clone inherits whatever the origin workspace recorded about content the
    clone may not even have. Requiring the recorded digest to match the file
    on disk right now makes an unverifiable entry worth nothing: a hand-
    written list, a legacy list-shaped record, an inherited record describing
    different bytes, and a file edited since the proof was drawn all fail to
    corroborate and are RE-ATTEMPTED.

    Every read degrades to "nothing is settled" -- retry, the safe direction.
    That asymmetry is the whole point: a cache entry that cannot be
    corroborated is not evidence, and the cost of being wrong is one extra
    reconcile attempt, against permanently disabled recovery on the other
    side.

    Keyed on the anchor: when the anchor moves, a DIFFERENT historical tree
    is in play and a path that could not be resolved against the old one may
    resolve against the new, so the cache self-clears with no expiry logic.
    """
    if not anchor or not isinstance(cached, dict):
        return set()
    if cached.get("anchor") != anchor:
        return set()
    if cached.get("method") != BOOTSTRAP_PROOF_METHOD:
        # Drawn by an updater that compared against one snapshot path only; it
        # proved nothing about template/<path> or the rest of git history.
        return set()
    paths = cached.get("paths")
    if not isinstance(paths, dict):
        # A list-shaped record carries no proof of WHAT was compared, so it
        # cannot be corroborated and settles nothing.
        return set()
    settled: set[str] = set()
    for key, recorded_hash in paths.items():
        if not isinstance(key, str) or not isinstance(recorded_hash, str):
            continue
        local_path = Path(key)
        if local_path.is_symlink() or not local_path.is_file():
            continue
        try:
            if _sha256_of_file(local_path) == recorded_hash:
                settled.add(key)
        except OSError:
            continue
    return settled


def _bootstrap_proof_record(anchor: str, keys) -> dict:
    """Build a `bootstrap_unresolved` record that carries its own evidence.

    Records, for each path, the sha256 of the bytes the verdict was drawn
    against, so a later run can ask "is this still the file that was
    compared?" instead of taking the path list on faith. See
    _bootstrap_settled_paths() for why the anchor alone is not sufficient.

    A path that cannot be hashed right now (removed, replaced by a symlink,
    unreadable) is simply left out: an entry with no digest could never be
    corroborated, so recording one would only grow the file.
    """
    proofs: dict[str, str] = {}
    for key in sorted(set(keys)):
        local_path = Path(key)
        if local_path.is_symlink() or not local_path.is_file():
            continue
        try:
            proofs[key] = _sha256_of_file(local_path)
        except OSError:
            continue
    return {"anchor": anchor, "method": BOOTSTRAP_PROOF_METHOD, "paths": proofs}


def _bootstrap_should_run(unbaselined: list[str], anchor: str | None,
                          cached) -> bool:
    """Should the debt-driven bootstrap reconcile run this invocation? (F33)

    THE ONE predicate, consulted by both the --apply path and the --dry-run
    preview so the two cannot drift; only --apply acts on a True.

    Fire when there is unbaselined HARNESS debt that is not already covered
    by a proof, recorded against the anchor currently in force, that it
    cannot be resolved. Two properties earn their place:

      * SUBSET, not equality -- a newly appearing unbaselined path fires the
        reconcile even when every previously known one is settled.
      * Nothing to do when there is no debt at all. A freshly scaffolded
        workspace and a workspace after a clean --apply each enumerate ZERO
        unbaselined HARNESS paths, so the healthy population pays nothing.
    """
    debt = set(unbaselined)
    if not debt:
        return False
    return not debt <= _bootstrap_settled_paths(cached, anchor)


def cmd_record_scaffold_baselines(project_path: str) -> int:
    """--record-scaffold-baselines PATH handler (F21).

    Called once by init.sh, at the very end of scaffolding a NEW workspace
    at PATH -- after .agent/update-manifest.yaml has been copied in and
    every HARNESS file init.sh writes has landed on disk. Walks that
    manifest's HARNESS entries via _walk_harness_manifest_files() -- the
    SAME walk _enumerate_no_baseline_harness_paths() uses -- and records
    sha256(current content) for EVERY file found, not only ones lacking a
    baseline (moot on a fresh scaffold, since nothing has a baseline yet,
    but reusing one enumeration keeps this from silently drifting from
    _enumerate_no_baseline_harness_paths() over time).

    Keys EXACTLY the way copy_harness() keys the store, because
    _walk_harness_manifest_files() is the same function copy_harness()'s
    sibling reads keys from -- a store that exists and never matches this
    key format is worse than no store at all: it looks fixed and isn't.

    Never invoked by a plain --apply -- reachable ONLY via this explicit
    CLI flag, exactly like --adopt-baseline and --reconcile-from-history.
    Any failure here (missing/unparseable manifest, unreadable file,
    refused write) degrades to today's status quo -- no baselines recorded,
    the first update guards and warns per file -- rather than aborting
    scaffolding, consistent with save_template_baselines()'s own
    established "a refused write here degrades silently" precedent.
    """
    root = Path(project_path)
    manifest_path = root / ".agent" / "update-manifest.yaml"
    if not manifest_path.exists():
        print(f"--record-scaffold-baselines: no manifest at {manifest_path} -- nothing recorded")
        return 0
    try:
        import yaml
        manifest = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"--record-scaffold-baselines: could not parse {manifest_path}: {e} -- nothing recorded")
        return 0

    baselines: dict = {}
    hash_failures = 0
    pins = _load_no_update_patterns(root / NO_UPDATE_PATH)
    for key, f in _walk_harness_manifest_files(manifest, root=root):
        if _matches_no_update(key, pins):
            print(f"  SKIP  {key}: pinned in .agent/no-update -- no baseline recorded")
            continue
        try:
            baselines[key] = _sha256_of_file(f)
        except OSError as e:
            hash_failures += 1
            print(f"  WARN: could not hash {f} ({key}): {e} -- skipping")

    store_path = root / TEMPLATE_BASELINES_PATH
    try:
        save_template_baselines(baselines, store_path=store_path, stop_at=root)
    except Exception as e:
        print(
            f"--record-scaffold-baselines: could not write baseline store at "
            f"{store_path}: {e} -- scaffold continues without recorded "
            "baselines (degrades to today's status quo)"
        )
        return 0
    print(
        f"--record-scaffold-baselines: recorded {len(baselines)} baseline(s) "
        f"at {store_path}"
        + (f" ({hash_failures} file(s) unreadable, skipped)" if hash_failures else "")
    )
    return 0


def cmd_adopt_baseline(targets: list[str]) -> int:
    """--adopt-baseline PATH...|all handler (F6).

    Records baseline = sha256(CURRENT local content) for each named
    no-baseline HARNESS path, WITHOUT touching the file itself. This is a
    broad, UNREVIEWED trust decision ("whatever is on disk right now is
    accepted as ground truth") in exchange for avoiding per-file manual
    review -- an acceptable trade for a DELIBERATE, RARE, one-time migration
    bridging pre-baseline-tracking history to F5-era operation. It becomes
    actively dangerous only if ever automated or run repeatedly as part of
    normal operation (see the golden's docstring for the exact mechanism:
    it would continuously re-stamp each file's baseline to match whatever is
    there immediately before the divergence check runs, defeating detection
    entirely) -- this function is reachable ONLY from this explicit CLI
    flag's own handler in main(), never from the ordinary --apply flow.

    Prints an explicit count of what was adopted; never silent.
    """
    if targets == ["all"]:
        paths = _enumerate_no_baseline_harness_paths(Path(".agent/update-manifest.yaml"))
        if not paths:
            print("--adopt-baseline all: no no-baseline HARNESS files found — nothing to adopt.")
            return 0
        print(f"--adopt-baseline all: found {len(paths)} no-baseline HARNESS file(s) to consider.")
    else:
        paths = targets

    baselines = load_template_baselines()
    adopted: list[str] = []
    skipped: list[str] = []
    # A .agent/no-update pin declares a deliberate local edit. Adopting it as
    # pristine is what let the next --apply overwrite Mumbl AI's pinned
    # contract.py sign-off code (3.8.2, 2026-09-17). Only the bulk form skips
    # pins; naming the path explicitly remains the operator's own choice.
    pins = _load_no_update_patterns() if targets == ["all"] else []
    for key in paths:
        if _matches_no_update(key, pins):
            print(f"  SKIP  {key}: pinned in .agent/no-update -- a declared local edit is never "
                  "adopted as pristine by 'all'; name the path to adopt it deliberately")
            skipped.append(key)
            continue
        p = Path(key)
        if p.is_symlink():
            print(f"  SKIP  {key}: is a symlink — refusing to adopt a baseline through a symlink (F8 EDGE 1)")
            skipped.append(key)
            continue
        if not p.exists() or not p.is_file():
            # D19 family: .exists() is False for a MISSING path and for one
            # that cannot be stat'd (e.g. EACCES on a parent) alike, so this
            # message must not assert the file is not there — that sends an
            # operator hunting for a missing file that is sitting on disk
            # with a permission problem.
            print(f"  SKIP  {key}: no readable regular file at this path (missing, not a regular file, or not readable) — nothing to adopt")
            skipped.append(key)
            continue
        try:
            content_hash = _sha256_of_file(p)
        except OSError as e:
            print(f"  SKIP  {key}: could not read ({e}) — nothing to adopt")
            skipped.append(key)
            continue
        baselines[key] = content_hash
        adopted.append(key)
        print(f"  ADOPT {key} -> baseline recorded from CURRENT local content ({content_hash[:12]}...)")

    if adopted:
        save_template_baselines(baselines)

    print()
    print(f"--adopt-baseline: adopted {len(adopted)}, skipped {len(skipped)}")
    if adopted:
        # baseline-guard-clearability F2/B11 -- the FOURTH offer point. This
        # summary used to end "ONLY a subsequent real upstream change delivers
        # normally", which is false for exactly the case adopt is invoked in:
        # the incoming content ALREADY differs, so adopt puts these files on
        # the "local matches baseline, incoming differs" row -- the DELIVER
        # FREELY row -- and the next plain --apply delivers this very payload.
        # An operator told nothing will happen until upstream moves again is
        # precisely the operator who will not read the next run's output.
        print(
            "  Nothing about these files was touched by this run -- only the "
            "baseline store was. The NEXT --apply DELIVERS the incoming "
            "content over them, silently: no FORCE line, no warning, no "
            "acknowledgement that a divergence was ever cleared. That is the "
            "intended outcome for a file that truly was never edited. For a "
            "file that WAS edited, it is a deferred overwrite of that edit, "
            "one run later, in a run that reports success."
        )
    return 0


def _read_recorded_template_version() -> str | None:
    """Recorded version this workspace last knew itself to be at. Prefers
    .agent/.template_state (updater-owned, written on every --apply run and
    carrying its own delivery-completeness field) over profile.json's
    template_version -- the same precedence full_boot.sh uses (issue
    #1295/#1312), since profile.json can lag or never move if a prior run
    bailed early.

    NOTE (delivery-integrity F4): this fallback to profile.json is why this
    helper must NOT be the evidence the version-monotonicity guard refuses
    on. profile.json's template_version moves in lockstep with a local
    `bump_version.sh`, so with no stamp a locally-bumped consumer would be
    compared against its OWN bump and refused on a perfectly healthy
    checkout. _classify_version_and_guard() reads the stamp directly and
    treats its absence as missing evidence, never as evidence of a
    regression.
    """
    if TEMPLATE_STATE_PATH.exists():
        try:
            data = json.loads(TEMPLATE_STATE_PATH.read_text(encoding="utf-8"))
            v = data.get("template_version")
            if v:
                return str(v)
        except Exception:
            pass
    profile_path = Path(".agent/profile.json")
    if profile_path.exists():
        try:
            data = json.loads(profile_path.read_text(encoding="utf-8"))
            v = data.get("template_version")
            if v:
                return str(v)
        except Exception:
            pass
    return None


def _read_reconcile_from_version() -> tuple[str | None, bool]:
    """(version, came_from_anchor) --reconcile-from-history resolves against
    (baseline-guard-clearability D3, the keystone half of this feature).

    Prefers .agent/.template_state's `reconcile_from` field -- the version
    the stamp held IMMEDIATELY BEFORE the run that last left an untracked
    path undelivered -- over its `template_version` field, which a plain
    --apply advances on EVERY run, including one that withheld files (D-B).
    Resolving against template_version here would resolve against the
    release this workspace just applied, which by construction is not what
    a withheld, never-edited file's content still matches, so the recovery
    the WITHHELD report names could never succeed. Falls back to
    _read_recorded_template_version()'s ordinary precedence when no
    reconcile_from is recorded (nothing was ever withheld here, the state
    predates this field, or the field was removed by hand).

    The second element says WHICH of the two was used, because the caller
    must say so out loud: a silent fallback prints an authoritative-looking
    "recorded version = ..." for the version this workspace just applied,
    which is the trap this feature exists to close, wearing the fix's own
    output as a disguise.
    """
    if TEMPLATE_STATE_PATH.exists():
        try:
            data = json.loads(TEMPLATE_STATE_PATH.read_text(encoding="utf-8"))
            v = data.get("reconcile_from")
            if v:
                return str(v), True
        except Exception:
            pass
    return _read_recorded_template_version(), False


def _parse_dotted_version(v) -> tuple[int, ...] | None:
    """Parse a dotted version string ("3.7.10") into a tuple of ints.

    Never raises -- returns None on any unparseable input (missing,
    non-numeric component, etc.) so callers can degrade safely.
    """
    if v is None:
        return None
    try:
        parts = str(v).strip().split(".")
        if not parts:
            return None
        return tuple(int(p) for p in parts)
    except (ValueError, AttributeError):
        return None


def _compare_dotted_versions(a, b) -> int | None:
    """Numeric (not lexicographic) comparison of two dotted version strings.

    Shorter tuple is zero-padded to the longer one's length before
    comparing, so "3.7" == "3.7.0". Returns negative/zero/positive like a
    standard comparator, or None if either side is unparseable -- e.g.
    "3.7.9" vs "3.7.10" must resolve as 3.7.9 < 3.7.10 numerically, not as
    strings (lexicographically "3.7.9" > "3.7.10" because '9' > '1').
    """
    pa = _parse_dotted_version(a)
    pb = _parse_dotted_version(b)
    if pa is None or pb is None:
        return None
    length = max(len(pa), len(pb))
    pa = pa + (0,) * (length - len(pa))
    pb = pb + (0,) * (length - len(pb))
    if pa < pb:
        return -1
    if pa > pb:
        return 1
    return 0


def _check_version_regression(payload_version, installed_version, force) -> None:
    """Refuse an --apply whose payload template version is older than the
    installed one, unless --force was passed.

    No-op (returns normally) when force is truthy, when either version is
    missing/unparseable (degrade-safe -- never block on an unrelated
    versioning defect), or when payload >= installed. Otherwise exits via
    sys.exit(2) with a stderr message naming both version strings.
    """
    if force:
        return
    cmp_result = _compare_dotted_versions(payload_version, installed_version)
    if cmp_result is None:
        return
    if cmp_result < 0:
        print(
            f"ERROR: refusing to apply older template version "
            f"{payload_version!r} over installed version {installed_version!r} "
            "-- pass --force to override.",
            file=sys.stderr,
        )
        sys.exit(2)


def _read_template_state_record() -> dict:
    """Parsed .agent/.template_state, or {} when absent, unreadable or not a
    JSON object. Never raises -- an unparseable stamp is missing evidence,
    handled identically to an absent one.
    """
    if not TEMPLATE_STATE_PATH.exists():
        return {}
    try:
        data = json.loads(TEMPLATE_STATE_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def _stamp_is_high_confidence(stamp_version, stamp_delivery, local_version,
                              stamp_is_local: bool = True) -> bool:
    """Is the recorded last-delivered version trustworthy enough to REFUSE on?

    Only consulted when the incoming version sorts below the stamp (see
    _classify_version_and_guard) -- when incoming is at or above the stamp,
    upstream demonstrably has not regressed and staleness is irrelevant.

    Low confidence when the stamp was not written in THIS workspace (F4b: an
    inherited receipt is not evidence about the workspace that inherited it),
    when it is absent, unparseable, records a partial delivery (it names a
    version this workspace never fully received), or has drifted from local
    .agent/version by a different major/minor or by more than
    STAMP_STALENESS_PATCH_LIMIT patch releases.

    Confidence requires `delivery` to be EXACTLY the value a complete delivery
    writes (version-stamp-provenance-split F32). Anything else -- absent, the
    honest "partial", or any value write_template_state() does not emit -- is
    low confidence. Testing for PRESENCE rather than membership would let any
    non-empty value re-arm a refusal, and .agent/.template_state is a plain
    file any local process can write: `delivery: "forged"` would then be
    indistinguishable from a real receipt on the one axis this check exists to
    read. The set is closed and tiny (DELIVERY_COMPLETE / DELIVERY_PARTIAL, the
    only two values the writer emits), so membership costs nothing and presence
    buys nothing.

    Absence specifically used to be an amnesty -- "it predates that feature and
    is not penalised for it" -- written for a finite legacy population. It was
    not finite: write_template_state() records
    `delivery` on every --apply, and execution/bump_version.sh recorded
    {template_version, applied_at, workspace_id} and never `delivery`, at every
    mission wrap-up in every workspace, until F32 made it harness-scoped. So
    absence of `delivery` is UNKNOWN PROVENANCE, not benign legacy -- the same
    reasoning WORKSPACE_IDENTITY_FIELD already applies to a missing
    workspace_id. It is also the migration for workspaces already ratcheted
    out of their own update channel, and it self-heals: the recovering --apply
    writes `delivery`, so the next check on that workspace is high confidence
    again. The amnesty it costs is bounded and deliberate -- a pre-F32 stamp
    warns-and-proceeds on a genuine upstream rollback exactly once.

    THE DRIFT WINDOW IS ONE-SIDED, DELIBERATELY (delivery-integrity F4d).
    STAMP_STALENESS_PATCH_LIMIT applies only when the stamp is BEHIND local.
    A stamp strictly AHEAD of local .agent/version is LOW confidence at ANY
    distance -- ahead-ness is not a tolerance window, because no honest
    sequence produces any ahead-ness at all. After an --apply,
    update_profile_version() sets .agent/version to the payload version, so
    local == stamp; local then only moves AHEAD, via bump_version.sh. Getting
    local BELOW the stamp requires a hand-edit down, a restore from an old
    backup, a stamp inherited from a further-ahead workspace (the F4c case),
    or a partial run where the stamp moved and .agent/version did not -- every
    one of them a reason to distrust the stamp, not to refuse on it. Refusing
    there hard-bricks the workspace behind a --force-only verdict, on the
    single record we have the most specific cause to doubt. Warn-and-proceed
    is the safe failure direction: incoming still sorts above local, so
    nothing regresses relative to what is actually installed.

    Reading this as a SYMMETRIC window is what hid the defect: every fixture
    that existed was stamp-behind, so `local[2] - stamp[2] <= LIMIT` -- trivially
    true for every negative difference -- was never exercised in the other
    direction.
    """
    if not stamp_is_local:
        return False
    stamp_parts = _parse_dotted_version(stamp_version)
    local_parts = _parse_dotted_version(local_version)
    if stamp_parts is None or local_parts is None:
        return False
    if stamp_delivery != DELIVERY_COMPLETE:
        return False
    length = max(len(stamp_parts), len(local_parts), 3)
    stamp_parts = stamp_parts + (0,) * (length - len(stamp_parts))
    local_parts = local_parts + (0,) * (length - len(local_parts))
    if stamp_parts[:2] != local_parts[:2]:
        return False
    if stamp_parts > local_parts:
        # Stamp AHEAD of local -- low confidence at any distance (F4d). Checked
        # BEFORE the staleness arithmetic below, which is satisfied by every
        # negative difference and so silently rated this state HIGH.
        return False
    return local_parts[2] - stamp_parts[2] <= STAMP_STALENESS_PATCH_LIMIT


def _stamp_is_ahead_of_local(stamp_version, local_version) -> bool:
    """Is the recorded stamp strictly AHEAD of local .agent/version?

    Used only to NAME the condition in the low-confidence warning (F4d D1/D2):
    a generic "low confidence" line leaves the operator with no idea which of
    the two records to repair. Returns False whenever either side is missing or
    unparseable -- an unresolvable comparison is a different report, handled by
    the unparseable branch in _classify_version_and_guard.
    """
    stamp_parts = _parse_dotted_version(stamp_version)
    local_parts = _parse_dotted_version(local_version)
    if stamp_parts is None or local_parts is None:
        return False
    length = max(len(stamp_parts), len(local_parts), 3)
    stamp_parts = stamp_parts + (0,) * (length - len(stamp_parts))
    local_parts = local_parts + (0,) * (length - len(local_parts))
    return stamp_parts > local_parts


def _classify_version_and_guard(payload_version, force) -> str:
    """Classify this --apply's version movement, report it in one line, and
    refuse only on evidence that actually supports a refusal.

    Returns the classification: UPGRADE, NO-CHANGE, RECONCILE-DOWN,
    REGRESSION or UNKNOWN. Exits 2 (via _check_version_regression) on a
    refused regression unless --force was passed.

    ORDERING IS THE DESIGN (delivery-integrity F4). incoming-vs-STAMP is
    consulted BEFORE stamp confidence:

      incoming >= stamp -- upstream cannot have regressed below a version it
        has already delivered here. Positive evidence, true no matter how
        stale the stamp is, so staleness is not even consulted. A local bump
        ahead of upstream lands here: informational, never a warning. Warning
        on this common, healthy case is what teaches a fleet to ignore the
        signal.
      incoming < stamp -- a regression is possible, so confidence decides:
        HIGH -> refuse (exit 2), naming both versions and --force.
        LOW  -> never refuse; warn loudly, proceed, converge. An honest weak
                guard beats a confident wrong one.

    The classification itself is measured against local .agent/version,
    because that is the number a human reads: a downward reconciliation and
    an ordinary upgrade previously printed the same "updated: .agent/version:
    X -> Y" line, and that ambiguity is what cost a consumer whole sessions.
    """
    local_version_path = Path(".agent/version")
    local_version = None
    if local_version_path.is_file():
        try:
            local_version = local_version_path.read_text(encoding="utf-8").strip() or None
        except OSError:
            local_version = None

    state = _read_template_state_record()
    stamp_version = state.get("template_version") or None
    stamp_delivery = state.get("delivery")

    cmp_local = _compare_dotted_versions(payload_version, local_version)
    cmp_stamp = _compare_dotted_versions(payload_version, stamp_version)

    # F4b: provenance is consulted ONLY inside the decisive branch below.
    # Announcing it on every run — including the ordinary forward upgrade that
    # never consults the stamp at all — would put a WARN on every consumer
    # forever, which is the same credibility burn this feature exists to end,
    # re-entering through the door it just closed.
    stamp_is_local = _stamp_is_from_this_workspace(state)

    warning = None
    refuse_against = None
    if cmp_stamp is not None and cmp_stamp < 0:
        if _stamp_is_high_confidence(stamp_version, stamp_delivery, local_version,
                                     stamp_is_local=stamp_is_local):
            refuse_against = stamp_version
        elif not stamp_is_local:
            warning = (
                f"incoming template version {payload_version} sorts below the "
                f"recorded last-delivered version ({stamp_version}), but that record "
                "was NOT applied in this workspace — .agent/.template_state is a "
                "tracked file, so it arrives inherited through git in every clone "
                "and fork"
                + ("" if state.get(WORKSPACE_IDENTITY_FIELD)
                   else " (this one carries no workspace identity at all, which is "
                        "how every stamp written before this check looks)")
                + ". An inherited receipt is not evidence about this workspace, so "
                "it cannot justify refusing the update — proceeding and restamping "
                "it locally."
            )
        else:
            warning = (
                f"incoming template version {payload_version} sorts below the last "
                f"version recorded as delivered here ({stamp_version}), but that "
                f"record is low-confidence (delivery={stamp_delivery!r}, local "
                f".agent/version={local_version}, staleness limit "
                f"{STAMP_STALENESS_PATCH_LIMIT} patch releases) — proceeding "
                "instead of refusing"
                # F4d: name the specific inconsistency when it is ahead-ness.
                # "Low confidence" alone does not tell the operator WHICH of the
                # two records to repair, and this one is repairable: the stamp is
                # ahead of a version this workspace claims to be running.
                + (f". The recorded version {stamp_version} is AHEAD of local "
                   f".agent/version ({local_version}), which no honest sequence "
                   "produces — an --apply leaves them equal and bump_version.sh "
                   "only ever moves .agent/version up — so the record is treated "
                   "as corrupt or inherited rather than as grounds for a refusal"
                   if _stamp_is_ahead_of_local(stamp_version, local_version) else "")
                # F32: name the delivery-less case for the same reason. This one
                # is not repairable by hand and needs no repair — the next
                # --apply restamps it with a delivery outcome and the refusal
                # re-arms by itself.
                + (". The record carries no `delivery` field at all, which is the "
                   "signature execution/bump_version.sh minted at every mission "
                   "wrap-up before it became harness-scoped — a version recorded "
                   "as delivered by a purely local bump is unknown provenance, "
                   "not evidence about upstream, so it cannot justify a refusal. "
                   "This run restamps it; the next check is high-confidence again"
                   if stamp_delivery is None else "")
            )
    elif cmp_stamp is None and cmp_local is not None and cmp_local < 0:
        warning = (
            f"no usable last-delivered version record (.agent/.template_state is "
            f"absent or unparseable), so the incoming version {payload_version} "
            f"cannot be checked against what upstream actually delivered here; "
            f"local .agent/version is {local_version}. A missing record is "
            "missing evidence, not evidence of an upstream rollback — proceeding."
        )

    # F4d: an UNRESOLVABLE comparison must be loud, not silent. When a version
    # string exists but does not parse, both _compare_dotted_versions() calls
    # return None, no branch above fires, and the run proceeds having checked
    # nothing while stdout prints an ordinary-looking classification line and
    # the exit code says the guard ran. That is a guard quietly declining to
    # run, which is worse than no guard.
    #
    # Loud, NOT refusing: refusing on an unparseable version would brick
    # legitimate pre-release workflows (3.7.149-rc1 is a plausible thing for a
    # consumer to be running) and would convert a reporting defect into an
    # availability one. Scoped strictly to strings that EXIST and fail to parse
    # -- an ABSENT stamp is already covered by the branch above, and warning on
    # absence would put a WARN on every fresh workspace's first apply.
    if warning is None and refuse_against is None:
        unresolvable = [
            (label, value)
            for label, value in (
                ("the incoming template version", payload_version),
                ("local .agent/version", local_version),
                ("the recorded version in .agent/.template_state", stamp_version),
            )
            if value is not None and _parse_dotted_version(value) is None
        ]
        if unresolvable:
            named = "; ".join(f"{label} ({value!r})" for label, value in unresolvable)
            warning = (
                f"{named} could not be parsed as a dotted numeric version, so NO "
                "monotonicity verdict was reached for this run — nothing was "
                "compared, and neither an upstream regression nor a local "
                "divergence would have been detected. The update proceeds (a "
                "pre-release or build-metadata version is a legitimate thing to "
                "be running, so this is reported rather than refused) and is "
                "classified UNKNOWN below."
            )

    if refuse_against is not None:
        classification = "REGRESSION"
        detail = (
            f"incoming {payload_version} sorts below {stamp_version}, the last "
            "version upstream actually delivered into this workspace"
        )
    elif cmp_local is None:
        classification = "UNKNOWN"
        detail = (
            f"cannot compare local .agent/version ({local_version!r}) with the "
            f"incoming version ({payload_version!r}) numerically — proceeding "
            "without a monotonicity verdict"
        )
    elif cmp_local > 0:
        classification = "UPGRADE"
        detail = f"{local_version} → {payload_version}"
    elif cmp_local == 0:
        classification = "NO-CHANGE"
        detail = f"already at {payload_version}"
    else:
        classification = "RECONCILE-DOWN"
        detail = (
            f"local {local_version} is AHEAD of upstream {payload_version}: this is "
            "a local bump ahead of upstream being reconciled downward, not an "
            "upstream rollback (last upstream delivery recorded here: "
            f"{stamp_version or 'none recorded'}). Converging on {payload_version}."
        )

    print(f"  version: {classification} — {detail}")
    if warning is not None:
        print(f"  WARN  version: {warning}", file=sys.stderr)
    if refuse_against is not None:
        # Reuses the existing refusal primitive verbatim: same message shape,
        # same exit 2, same --force bypass. Only the evidence it is handed
        # changed -- the stamp, never profile.json's local-bump-mirroring
        # template_version.
        _check_version_regression(payload_version, refuse_against, force=force)
    return classification


def _resolve_version_to_commit(version: str, repo: str = ATHANOR_REPO) -> str | None:
    """Bounded search over the .agent/version-touching commit history to find
    the commit whose resulting .agent/version content equals `version`.

    Tags are NOT usable for this -- confirmed empirically against the real
    Athanor repo: `git rev-parse v3.7.29` fails outright (no such tag) even
    though .agent/version's own history clearly passed through that value.
    ONE bounded search here resolves ONE sha for the whole recorded version,
    reused for every no-baseline file in the run -- the cost is a handful of
    `gh api` calls total, not one per file.

    Returns the commit sha, or None if `gh` is unavailable, any API call
    fails, or no commit in the searched history produced this exact version
    string. NEVER raises -- the caller must degrade to UNRESOLVED on None,
    never treat a failed/absent resolution as "safe to overwrite" (that
    would reopen exactly the defect class F5 fixed).
    """
    if shutil.which("gh") is None:
        print("  [reconcile] WARN: 'gh' not found on PATH — cannot resolve version to a commit")
        return None

    try:
        # --method GET is required: `gh api` defaults to POST the moment any
        # -f/-F param is present, which 404s against a read-only listing
        # endpoint like this one (confirmed empirically against the real
        # repo -- silently wrong without this flag, not a hypothetical).
        result = subprocess.run(
            ["gh", "api", f"repos/{repo}/commits", "--method", "GET",
             "-f", "path=.agent/version", "-f", "per_page=100",
             "--paginate", "--jq", ".[].sha"],
            capture_output=True, text=True, timeout=60, encoding="utf-8", errors="replace",
        )
        if result.returncode != 0:
            print(f"  [reconcile] WARN: gh api commit history lookup failed: {result.stderr.strip()[:200]}")
            return None
        shas = [s for s in result.stdout.splitlines() if s.strip()]
    except (subprocess.TimeoutExpired, OSError) as e:
        print(f"  [reconcile] WARN: gh api commit history lookup failed: {e}")
        return None

    if not shas:
        print("  [reconcile] WARN: no commits found touching .agent/version — cannot resolve")
        return None

    target = version.strip()
    for sha in shas:
        try:
            result = subprocess.run(
                ["gh", "api", f"repos/{repo}/contents/.agent/version", "--method", "GET",
                 "-f", f"ref={sha}", "--jq", ".content"],
                capture_output=True, text=True, timeout=30, encoding="utf-8", errors="replace",
            )
            if result.returncode != 0:
                continue
            content = base64.b64decode(result.stdout.strip()).decode(errors="replace").strip()
        except Exception:
            continue
        if content == target:
            return sha

    print(
        f"  [reconcile] WARN: version {target!r} not found among "
        f"{len(shas)} commits touching .agent/version — cannot resolve"
    )
    return None


def _fetch_historical_tree(sha: str, tmpdir: Path, repo: str = ATHANOR_REPO) -> bool:
    """Stream the tarball at a specific historical commit sha into tmpdir.
    Same mechanism and cost class as fetch_latest_from_github() (one tarball
    fetch), parameterized by ref instead of always using main. Returns True
    on success; never raises.
    """
    try:
        p1 = subprocess.Popen(
            ["gh", "api", f"repos/{repo}/tarball/{sha}"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        p2 = subprocess.Popen(
            ["tar", "xz", "-C", str(tmpdir), "--strip-components=1"],
            stdin=p1.stdout, stderr=subprocess.PIPE,
        )
        p1.stdout.close()
        p1.stdout = None  # see fetch_latest_from_github
        _, tar_err = p2.communicate(timeout=120)
        _, gh_err = p1.communicate(timeout=120)
        if p1.returncode != 0:
            summary = gh_err.decode(errors="replace").strip()[:200] if gh_err else ""
            print(f"  [reconcile] WARN: gh api tarball fetch at {sha} exited {p1.returncode}: {summary}")
            return False
        if p2.returncode != 0:
            summary = tar_err.decode(errors="replace").strip()[:200] if tar_err else ""
            print(f"  [reconcile] WARN: tar extract at {sha} exited {p2.returncode}: {summary}")
            return False
        return True
    except (subprocess.TimeoutExpired, OSError) as e:
        print(f"  [reconcile] WARN: historical tarball fetch at {sha} failed: {e}")
        return False


# baseline-guard-clearability F2/D5 (QA Q14): every degrade path below names
# --adopt-baseline as the next thing to try, which makes each of them an offer
# point. An offer without its hazard is how the operator ends up authorising a
# silent overwrite of a real edit one run later -- state it wherever the flag
# is suggested, not only in --help.
ADOPT_HAZARD_NOTE = (
    "    --adopt-baseline records the CURRENT local bytes as never diverged; "
    "the NEXT --apply then delivers the incoming content over them silently, "
    "with no FORCE line and no further warning. That is the intended outcome "
    "for a file you are confident was never edited, and a deferred silent "
    "overwrite of a real edit otherwise -- and a path withheld here is one "
    "this workspace could not tell apart."
)

# F21 test/offline seam: when set, reconciliation reads the historical tree
# for a given release from <this dir>/<version>/ instead of resolving a
# commit via `gh api` and fetching a GitHub tarball. Read ONLY by
# _resolve_historical_tree() below (link 1 of its fallback chain) -- never
# documented in --help, never touches the safety argument (the byte-for-byte
# comparison against whatever tree this resolves is unchanged either way),
# only replaces where the historical tree's bytes come from. Exists so the
# auto-reconcile bootstrap (F21) is hermetically testable without `gh` or
# network access, the same way --source already lets --apply read its
# incoming payload from a local directory instead of GitHub.
ATHANOR_RECONCILE_HISTORY_DIR_ENV = "ATHANOR_RECONCILE_HISTORY_DIR"

# F21 residual-risk mitigation: reconciliation historically depended
# entirely on `gh` + network (link 3 below), so a downstream with neither
# fell straight through to the pre-fix broken behavior. This lets an
# operator point reconciliation at a LOCAL git checkout of Athanor instead
# -- no `gh`, no network -- which matters for any workspace co-located with
# a full Athanor clone on the same machine. Generic and operator-set
# (never auto-probed against a guessed filesystem path): unlike
# ATHANOR_RECONCILE_HISTORY_DIR, this points at a real git repo, and the
# version -> commit resolution below walks its `git log` history the same
# way _resolve_version_to_commit() walks GitHub's.
ATHANOR_LOCAL_CHECKOUT_ENV = "ATHANOR_LOCAL_CHECKOUT"


def _resolve_version_to_commit_local(version: str, checkout: Path) -> str | None:
    """Local-git equivalent of _resolve_version_to_commit() (link 2 of
    _resolve_historical_tree()'s fallback chain): walks .agent/version's
    commit history in a LOCAL git checkout -- no `gh`, no network -- looking
    for the commit whose resulting .agent/version content equals `version`.
    Never raises; returns None on any git failure or on no match found.
    """
    target = version.strip()
    try:
        result = subprocess.run(
            ["git", "-C", str(checkout), "log", "--format=%H", "--", ".agent/version"],
            capture_output=True, text=True, timeout=30, encoding="utf-8", errors="replace",
        )
        if result.returncode != 0:
            return None
        shas = [s for s in result.stdout.splitlines() if s.strip()]
    except (subprocess.TimeoutExpired, OSError):
        return None

    for sha in shas:
        try:
            result = subprocess.run(
                ["git", "-C", str(checkout), "show", f"{sha}:.agent/version"],
                capture_output=True, text=True, timeout=15, encoding="utf-8", errors="replace",
            )
        except (subprocess.TimeoutExpired, OSError):
            continue
        if result.returncode == 0 and result.stdout.strip() == target:
            return sha
    return None


def _export_local_checkout_tree(checkout: Path, sha: str, tmpdir: Path) -> bool:
    """Export `sha`'s full tree from a local git checkout into tmpdir --
    the local-git equivalent of _fetch_historical_tree()'s tarball stream,
    same output shape, no network. Never raises.
    """
    try:
        p1 = subprocess.Popen(
            ["git", "-C", str(checkout), "archive", sha],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        p2 = subprocess.Popen(
            ["tar", "x", "-C", str(tmpdir)],
            stdin=p1.stdout, stderr=subprocess.PIPE,
        )
        p1.stdout.close()
        p1.stdout = None  # see fetch_latest_from_github
        _, tar_err = p2.communicate(timeout=60)
        _, git_err = p1.communicate(timeout=60)
        if p1.returncode != 0:
            summary = git_err.decode(errors="replace").strip()[:200] if git_err else ""
            print(f"  [reconcile] WARN: git archive at {sha} exited {p1.returncode}: {summary}")
            return False
        if p2.returncode != 0:
            summary = tar_err.decode(errors="replace").strip()[:200] if tar_err else ""
            print(f"  [reconcile] WARN: tar extract at {sha} exited {p2.returncode}: {summary}")
            return False
        return True
    except (subprocess.TimeoutExpired, OSError) as e:
        print(f"  [reconcile] WARN: local checkout export at {sha} failed: {e}")
        return False


def _history_tree_is_populated(tree: Path) -> bool:
    """Does `tree` hold at least one regular file? (F33, Codex finding 1)

    "Successfully resolved" must mean the historical tree is present AND
    plausibly populated, not merely that a directory exists at the path. An
    empty seam subdirectory, or a tarball that expanded to nothing, otherwise
    reads as a resolved tree in which EVERY manifest path "did not exist" --
    a verdict the bootstrap is entitled to cache. One empty or truncated
    archive would then permanently settle the whole manifest as unrecoverable,
    which is precisely the cache poisoning the unresolved_out placement exists
    to prevent, arriving through the door marked "resolved".

    An empty history is missing evidence. Stops at the first hit, so it costs
    one directory read on a populated tree.
    """
    try:
        for entry in tree.rglob("*"):
            if entry.is_file() and not entry.is_symlink():
                return True
    except OSError:
        return False
    return False


def _resolve_historical_tree(version: str, tmpdir: Path) -> tuple[Path | None, str]:
    """Resolve the historical tree reconciliation checks `version` against,
    into an existing directory. Ordered fallback chain (F21):

      1. ATHANOR_RECONCILE_HISTORY_DIR_ENV / <version> -- the hermetic test
         seam; also usable as an offline source if an operator pre-stages
         historical trees there.
      2. ATHANOR_LOCAL_CHECKOUT_ENV, if set and a real git checkout --
         resolves the version -> commit locally via `git log`/`git show`
         and exports the tree via `git archive`, no `gh`, no network. Only
         ever tried when explicitly configured; never auto-detected against
         a guessed filesystem path.
      3. `gh` + network -- production default, unchanged:
         _resolve_version_to_commit() then _fetch_historical_tree().
      4. Otherwise: (None, reason) -- the reason states WHY reconciliation
         is unavailable (no seam, no usable local checkout, no `gh`, or a
         resolution/fetch failure at whichever link was tried), not merely
         that it failed, so a downstream missing `gh` and network entirely
         is told what to fix rather than left to guess.

    The returned Path, when not None, may be `tmpdir` itself (caller owns
    cleanup) or an externally-owned directory under
    ATHANOR_RECONCILE_HISTORY_DIR (caller must NOT delete it) -- callers
    always rmtree `tmpdir` unconditionally in a finally block regardless of
    which case fired, since an external directory is never the same path as
    `tmpdir` and rmtree-ing an unused, still-empty `tmpdir` is harmless.
    """
    override_dir = os.environ.get(ATHANOR_RECONCILE_HISTORY_DIR_ENV)
    if override_dir:
        candidate = Path(override_dir) / version
        if candidate.is_dir() and _history_tree_is_populated(candidate):
            return candidate, f"{ATHANOR_RECONCILE_HISTORY_DIR_ENV} seam ({candidate})"
        if candidate.is_dir():
            print(
                f"  [reconcile] WARN: {ATHANOR_RECONCILE_HISTORY_DIR_ENV} has a "
                f"{version!r} subdirectory but it holds no files -- an EMPTY "
                "history is missing evidence, not a resolved tree; falling "
                "through to the next history source"
            )
        else:
            print(
                f"  [reconcile] WARN: {ATHANOR_RECONCILE_HISTORY_DIR_ENV} is set to "
                f"{override_dir!r} but has no {version!r} subdirectory -- "
                "falling through to the next history source"
            )

    local_checkout = os.environ.get(ATHANOR_LOCAL_CHECKOUT_ENV)
    if local_checkout:
        checkout_path = Path(local_checkout)
        if (checkout_path / ".git").exists():
            sha = _resolve_version_to_commit_local(version, checkout_path)
            if (sha is not None
                    and _export_local_checkout_tree(checkout_path, sha, tmpdir)
                    and _history_tree_is_populated(tmpdir)):
                return tmpdir, f"local Athanor checkout at {checkout_path} (commit {sha})"
            print(
                f"  [reconcile] WARN: local checkout at {checkout_path} "
                f"({ATHANOR_LOCAL_CHECKOUT_ENV}) did not resolve version "
                f"{version!r} -- falling through to gh + network"
            )
        else:
            print(
                f"  [reconcile] WARN: {ATHANOR_LOCAL_CHECKOUT_ENV}={local_checkout!r} "
                "is not a git checkout (no .git found) -- falling through to "
                "gh + network"
            )

    if shutil.which("gh") is None:
        return None, (
            "no gh + network fallback available: no "
            f"{ATHANOR_RECONCILE_HISTORY_DIR_ENV} seam and no usable "
            f"{ATHANOR_LOCAL_CHECKOUT_ENV} resolved a tree, and 'gh' is not "
            "on PATH"
        )
    sha = _resolve_version_to_commit(version)
    if sha is None:
        return None, f"gh could not resolve version {version!r} to a commit"
    if not _fetch_historical_tree(sha, tmpdir):
        return None, f"gh could not fetch the historical tarball at commit {sha}"
    if not _history_tree_is_populated(tmpdir):
        return None, (
            f"gh fetched the historical tarball at commit {sha} but it "
            "expanded to no files (empty or truncated archive)"
        )
    return tmpdir, f"gh + network (commit {sha})"


GIT_RAW_ZERO_ID = "0" * 40
SHIPPED_BLOB_LEDGER = "execution/shipped_blobs.txt"
# The incoming release's ledger lines, set once by main() after the source
# resolves; empty means the no-baseline guard has no shipped-history proof.
_INCOMING_SHIPPED_LEDGER: set[str] = set()
ATHANOR_REPO_SLUG = "InunuNet/Athanor"
PROVIDER_RULES_DIRS = (".claude/rules/", ".grok/rules/")
CORE_RULES_DIR = ".agent/rules/_core/"


def _shipped_path_candidates(key: str) -> list[str]:
    """Every path the harness has shipped the bytes of `key` under.

    init.sh delivers template/<key>, which differs from the repo-root <key>
    for Makefile, paired-copies.yaml and the rule files; and a provider rules
    copy is rendered from .agent/rules/_core/, so its bytes live under that
    name in history, not under its own.
    """
    candidates = [key, "template/" + key]
    for rules_dir in PROVIDER_RULES_DIRS:
        if key.startswith(rules_dir):
            core = CORE_RULES_DIR + key[len(rules_dir):]
            candidates += [core, "template/" + core]
    return candidates


def _git_blob_id(path: Path) -> str:
    data = _lf_text(path.read_bytes())
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _historical_blob_ids(checkout: Path, ref: str, paths: list[str]) -> set[str]:
    """Blob ids git history holds for `paths`, over commits reachable from `ref`."""
    proc = subprocess.run(
        ["git", "-C", str(checkout), "log", ref, "--no-abbrev", "--raw",
         "--no-renames", "--format=", "--"] + paths,
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if proc.returncode != 0:
        return set()
    ids: set[str] = set()
    for line in proc.stdout.splitlines():
        fields = line.split()
        if line.startswith(":") and len(fields) >= 4:
            ids.update(f for f in fields[2:4] if f != GIT_RAW_ZERO_ID)
    return ids


def _verified_athanor_checkout() -> tuple[Path, str] | None:
    """(checkout, ref) for ATHANOR_LOCAL_CHECKOUT, only when it really is an
    Athanor checkout that is not this workspace. `ref` is the remote-tracking
    main of the remote naming InunuNet/Athanor: only history reachable from it
    counts as shipped, never local branches or unpushed commits. A downstream repo pointed at here would make its own
    committed edits look like shipped history.
    """
    raw = os.environ.get(ATHANOR_LOCAL_CHECKOUT_ENV)
    if not raw:
        return None
    checkout = Path(raw).resolve()
    if not (checkout / ".git").exists() or checkout == Path.cwd().resolve():
        return None
    if not (checkout / "template").is_dir() or not (checkout / "execution" / "update_template.py").is_file():
        return None

    def git(root: Path, *args: str) -> str | None:
        proc = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True,
                              encoding="utf-8", errors="replace")
        return proc.stdout.strip() if proc.returncode == 0 else None

    remote = None
    for line in (git(checkout, "remote", "-v") or "").splitlines():
        fields = line.split()
        if len(fields) > 1 and ATHANOR_REPO_SLUG.lower() in fields[1].lower():
            remote = fields[0]
            break
    if remote is None:
        return None
    ref = f"refs/remotes/{remote}/main"
    if git(checkout, "rev-parse", "--verify", "--quiet", ref) is None:
        return None
    mine, theirs = (git(r, "rev-parse", "--path-format=absolute", "--git-common-dir")
                    for r in (Path.cwd(), checkout))
    if mine is not None and mine == theirs:
        return None
    return checkout, ref


def _load_shipped_blob_ledger(new_tree: Path | None = None) -> set[str]:
    """"<blob id> <path>" lines of the INCOMING release's
    execution/shipped_blobs.txt. Only `new_tree` is trusted: a workspace's own
    copy is operator-editable and proves nothing. No tree, no ledger, or an
    unreadable one is an empty set, never an error.
    """
    if new_tree is None:
        return set()
    try:
        return set((new_tree / SHIPPED_BLOB_LEDGER).read_text(encoding="utf-8").splitlines())
    except OSError:
        return set()


def _matches_shipped_history(
    local_path: Path, key: str, old_tree: Path, new_tree: Path | None = None,
) -> bool:
    """True iff `local_path`'s bytes equal ANY blob the harness ever shipped
    for `key`: the recorded-version snapshot (`old_tree`) under every name the
    path ships under, a (blob id, path) pair in the incoming release's
    shipped-blob ledger (`new_tree`/execution/shipped_blobs.txt) for any name
    the path ships under, or a blob anywhere in the local checkout's git
    history (ATHANOR_LOCAL_CHECKOUT). A match is proof the file was never
    edited; no match proves nothing and the file stays withheld.
    """
    try:
        local_hash = _sha256_of_file(local_path)
        candidates = _shipped_path_candidates(key)
        for candidate in candidates:
            snapshot = old_tree / candidate
            if snapshot.is_file() and _sha256_of_file(snapshot) == local_hash:
                return True
        ledger = _load_shipped_blob_ledger(new_tree)
        blob_id = _git_blob_id(local_path)
        if any(f"{blob_id} {candidate}" in ledger for candidate in candidates):
            return True
        verified = _verified_athanor_checkout()
        if verified is not None:
            blobs = _historical_blob_ids(verified[0], verified[1], candidates)
            return blob_id in blobs
    except OSError:
        return False
    return False


def _reconcile_targets(
    targets: list[str], new_tree: Path | None = None,
    unresolved_out: list[str] | None = None,
    new_tree_is_authoritative: bool = True,
) -> int:
    """Core of --reconcile-from-history (F6), factored out (F21) so the
    auto-reconcile bootstrap inside a plain --apply (see main()) can call
    the exact same comparison/delivery logic instead of a second,
    independently maintained copy of it.

    Resolves the version recorded in .agent/.template_state (profile.json
    fallback) via _read_reconcile_from_version(), resolves the historical
    tree for that version via _resolve_historical_tree()'s ordered fallback
    chain (test seam -> local checkout -> gh + network), and for each named
    no-baseline path: if local content matches what THAT version shipped,
    the file was never edited -- DELIVER the incoming update immediately,
    IN THIS SAME RUN (not deferred to a second --apply), and record a
    baseline for it. If local already matches the CURRENT live content
    (nothing to deliver), still record a baseline so the file is protected
    going forward. If local matches NEITHER the old nor the new upstream
    content, it is a genuine hand-edit -- leave it exactly as F5 already
    treats it (skip + WARN on the next --apply), do not touch it.

    new_tree (F21): the CURRENT live content to compare against and
    (on a confirmed-old-match) deliver from. When None (the CLI
    --reconcile-from-history entry point), fetched from GitHub via
    fetch_latest_from_github() into a tmpdir this function owns and cleans
    up, exactly as before this parameter existed. When given (the
    auto-reconcile bootstrap inside --apply), it is the SAME `source` tree
    --apply already resolved for its own manifest loop (fetched-from-
    GitHub, --source, or the template/ fallback) -- reused rather than
    fetched a second time, and NOT owned by this function: it is never
    rmtree'd here.

    Delivery reuses _sync_file_with_guard() itself (issue: template-update-
    actually-updates F6) rather than a bare copy: for a confirmed-old-match,
    this function seeds the in-memory baseline to the historical hash
    (which equals local's current hash, by definition of the match) BEFORE
    calling the guard, so the guard's own existing, already-correct logic
    ("local matches baseline, incoming differs -> deliver freely") does the
    actual write -- including the symlink refusal (F8 EDGE 1) and backup
    creation that guard already implements, uniformly, with nothing
    duplicated here.

    NEVER records a baseline for, or delivers to, a file this function
    could not positively verify against a real historical or current
    snapshot -- degrading to "unresolved" is always the safe failure mode,
    overwriting never is. Every degrade path below returns 0 (a degraded
    recovery attempt is not a failure to complete the command) and never
    writes anything.

    unresolved_out (F33) is an optional accumulator following the same
    convention as copy_harness()'s withheld_out/refused_out/untracked_out,
    including their `not in` membership guard. It collects ONLY the paths
    this function PROVED unresolvable, and the definition of "proved" is
    the whole safety property, not a detail:

      * appended in exactly two branches, both reached only AFTER
        _resolve_historical_tree() returned a real tree -- "did not exist in
        the historical tree", and "matches neither the historical nor the
        live snapshot" (the genuine hand-edit);
      * appended NOWHERE else. Every early return above the loop (no
        recorded version, no resolvable historical tree, a historical tree
        that resolved but holds no files), the symlink refusal, the
        unreadable/missing-file case, and a mismatch that could not be
        checked against a live snapshot are all MISSING EVIDENCE, not
        proof. The caller uses this list to stop re-attempting a reconcile,
        so caching missing evidence as proof would permanently disable
        recovery -- which is precisely the defect F33 exists to close,
        rebuilt one level up. A degraded run must leave this list empty.

    new_tree_is_authoritative (F33, Codex finding 2) says whether `new_tree`
    is genuinely the CURRENT upstream content. When --apply's own fetch
    fails it falls back to the workspace's local `template/` directory,
    which is a vendored mirror that can lag the live tree by hundreds of
    lines and by whole features. Comparing against it still DELIVERS safely
    (delivery is gated on a byte-match to the historical tree, not to this
    one), but its "matches neither snapshot" verdicts are worthless: a file
    that differs from a stale mirror may match live upstream exactly. Caching
    those would let one offline --apply permanently record recoverable files
    as unrecoverable. False here therefore suppresses the hand-edit verdict's
    cache write only -- the "did not exist in the historical tree" verdict is
    drawn from the historical tree alone and is unaffected.

    The return value and every existing caller contract are unchanged;
    cmd_reconcile_from_history() passes None and is unaffected.
    """
    # baseline-guard-clearability D4: this revisits delivery-integrity F4b's
    # refusal for THIS call site only (F4b's own version-regression guard
    # elsewhere is untouched). The refusal's original justification -- that
    # reconciling against the wrong upstream snapshot overwrites local
    # content -- does not hold here: this function DELIVERS a file only when
    # its local bytes match a real historical release byte-for-byte, so the
    # recorded version is a hypothesis SELECTOR, not the safety gate. A wrong
    # hypothesis degrades to UNRESOLVED below, never to an overwrite. And
    # .agent/.template_state is a TRACKED file, so a foreign-identity stamp is
    # exactly what every fresh clone and fork inherits -- refusing outright
    # blocked the entire population this command exists for, while protecting
    # against nothing. Warn that the provenance is unverified, and proceed.
    state = _read_template_state_record()
    if state.get("template_version") and not _stamp_is_from_this_workspace(state):
        print(
            "--reconcile-from-history: WARN — the recorded version in "
            ".agent/.template_state was NOT applied in this workspace (the "
            "file is tracked, so it arrives inherited through git in every "
            "clone and fork) — its provenance is unverified. Proceeding "
            "anyway: this command only ever delivers a file when its local "
            "bytes match a real historical release byte-for-byte, so the "
            "hash comparison below is the safety gate, not this stamp — a "
            "wrong version hypothesis degrades to UNRESOLVED, never to an "
            "overwrite."
        )

    recorded_version, from_anchor = _read_reconcile_from_version()
    if not recorded_version:
        print(
            "--reconcile-from-history: no recorded version to reconcile from "
            "(.agent/.template_state missing, and .agent/profile.json has no "
            f"template_version either) — {len(targets)} file(s) unreconciled; "
            "try --adopt-baseline instead.\n" + ADOPT_HAZARD_NOTE
        )
        return 0

    if from_anchor:
        print(
            f"--reconcile-from-history: recorded version = {recorded_version!r} "
            "(from the `reconcile_from` anchor in .agent/.template_state — the "
            "version this workspace held before the run that withheld these "
            "paths)"
        )
    else:
        # D5/Q13: never let a fallback look like an anchor. Without this the
        # run prints a confident "recorded version = '9.9.9'" for the release
        # it just applied, and the resulting UNRESOLVED reads as proof the
        # file was hand-edited when it is only proof the anchor is missing.
        print(
            f"--reconcile-from-history: recorded version = {recorded_version!r} "
            "— WARN: NO `reconcile_from` anchor is recorded in "
            ".agent/.template_state, so this is the version this workspace "
            "last APPLIED, not the one it held before these paths were "
            "withheld. A never-edited file's bytes will not match a release "
            "applied after it was withheld, so expect UNRESOLVED here; that "
            "would be missing evidence, NOT evidence of a local edit."
        )
    old_tmpdir = Path(tempfile.mkdtemp(prefix="athanor-reconcile-old-"))
    # F21: new_tree may be supplied by the caller (the --apply auto-reconcile
    # bootstrap, reusing --apply's already-resolved `source`) -- only a tree
    # THIS function fetches itself (new_tree is None on entry) is ours to
    # clean up.
    owned_new_tmpdir: Path | None = None
    try:
        old_tree, old_tree_desc = _resolve_historical_tree(recorded_version, old_tmpdir)
        if old_tree is None:
            print(
                f"--reconcile-from-history: reconciliation unavailable for "
                f"version {recorded_version!r} ({old_tree_desc}) — "
                f"{len(targets)} file(s) unreconciled; try --adopt-baseline "
                "instead.\n" + ADOPT_HAZARD_NOTE
            )
            return 0

        print(
            f"--reconcile-from-history: historical tree for {recorded_version!r} "
            f"resolved via {old_tree_desc} (a match against this is "
            "provisional evidence, not proof -- a WRONG recorded version "
            "cannot be detected by this mechanism alone; sanity-check the "
            "resolved version if you suspect drift)"
        )

        if new_tree is not None:
            have_new_tree = new_tree.exists()
            if not have_new_tree:
                print(
                    f"  [reconcile] WARN: supplied current-tree path {new_tree} "
                    "does not exist — will still verify against history and "
                    "record baselines, but cannot deliver in this run; a "
                    "subsequent plain --apply will deliver once a baseline "
                    "is recorded."
                )
        else:
            # Current live tree, fetched ONCE and reused for every target --
            # same mechanism and cost class as a plain --apply's own default
            # fetch. If this fails, degrade to record-only (still correct,
            # non-destructive) rather than aborting the whole command over a
            # secondary fetch failure -- a partial win over none.
            owned_new_tmpdir = Path(tempfile.mkdtemp(prefix="athanor-reconcile-new-"))
            new_tree = owned_new_tmpdir
            have_new_tree = fetch_latest_from_github(new_tree)
            if not have_new_tree:
                print(
                    "  [reconcile] WARN: could not fetch current live tree — will still "
                    "verify against history and record baselines, but cannot deliver "
                    "in this run; a subsequent plain --apply will deliver once a "
                    "baseline is recorded."
                )

        # F14: created eagerly (mirroring main()'s own pattern) only when
        # there is a live tree to potentially deliver from -- if the
        # backup directory itself can't be safely created, every RECONCILED
        # target below degrades to "delivery deferred" for this run rather
        # than a mid-delivery refusal, same policy as an unavailable live
        # tree.
        backup_dir: Path | None = None
        backup_dir_refused = False
        if have_new_tree:
            try:
                backup_dir = _create_guarded_backup_dir("reconcile-backup")
            except BackupDirRefused:
                backup_dir_refused = True
                print(
                    "  [reconcile] WARN: refusing to create the reconcile "
                    "backup directory (symlinked ancestor) — delivery "
                    "deferred for all targets this run; baselines will "
                    "still be recorded where resolvable."
                )

        # The git-history proof ran only against a verified Athanor checkout;
        # without one a miss is missing evidence and must not be cached.
        history_checked = _verified_athanor_checkout() is not None
        baselines = load_template_baselines()
        reconciled: list[str] = []
        already_current: list[str] = []
        unreconciled: list[str] = []
        for key in targets:
            local_path = Path(key)
            if local_path.is_symlink():
                print(f"  UNRESOLVED  {key}: is a symlink — never a valid reconcile target (F8 EDGE 1)")
                unreconciled.append(key)
                continue
            if not local_path.exists() or not local_path.is_file():
                # D19 family: same caveat as --adopt-baseline's SKIP — an
                # unreadable path and a missing one are indistinguishable
                # here, so assert neither; this is missing evidence of
                # provenance, not evidence about the file.
                print(f"  UNRESOLVED  {key}: no readable regular file at this path (missing, not a regular file, or not readable) — provenance could not be established")
                unreconciled.append(key)
                continue

            historical_path = old_tree / key
            shipped_proof = _matches_shipped_history(local_path, key, old_tree, new_tree)
            if not historical_path.exists() and not shipped_proof:
                print(f"  UNRESOLVED  {key}: did not exist in the historical tree ({old_tree_desc})")
                unreconciled.append(key)
                # CACHEABLE VERDICT 1 of 2 (F33). The tree resolved and the
                # path is absent from it -- typically a project-local file
                # living under a HARNESS directory entry (copy_harness()
                # iterates SOURCE files, so nothing has ever recorded a
                # baseline for it and nothing ever can). This is a real
                # conclusion drawn from real evidence, not a degrade.
                if (unresolved_out is not None and history_checked
                        and key not in unresolved_out):
                    unresolved_out.append(key)
                continue

            try:
                local_hash = _sha256_of_file(local_path)
                historical_hash = (
                    _sha256_of_file(historical_path) if historical_path.exists()
                    else local_hash
                )
            except OSError as e:
                print(f"  UNRESOLVED  {key}: could not read for comparison ({e})")
                unreconciled.append(key)
                continue

            if local_hash != historical_hash and shipped_proof:
                historical_hash = local_hash

            if local_hash != historical_hash:
                # Does not match the OLD snapshot either -- check the NEW
                # (current live) content too before giving up: a file that
                # already matches current upstream exactly has nothing to
                # deliver, but is still worth protecting with a retroactive
                # baseline. Only a match to NEITHER is treated as a genuine
                # hand-edit.
                new_path = new_tree / key
                # F33: did the live snapshot actually get COMPARED? Only a
                # completed comparison licenses the "matches neither" verdict
                # below to be cached. An absent live tree, or a live file that
                # could not be read, is missing evidence and must not be.
                live_compared = False
                if have_new_tree and new_path.exists():
                    try:
                        new_hash = _sha256_of_file(new_path)
                    except OSError:
                        new_hash = None
                    live_compared = new_hash is not None
                    if new_hash is not None and local_hash == new_hash:
                        baselines[key] = local_hash
                        save_template_baselines(baselines)
                        already_current.append(key)
                        print(f"  CURRENT     {key}: already matches live upstream content — nothing to deliver, baseline recorded")
                        continue
                elif have_new_tree:
                    # The live tree resolved and simply does not carry this
                    # path: it cannot match live, and that is a conclusion,
                    # not an absence of one.
                    live_compared = True
                unreconciled.append(key)
                # CACHEABLE VERDICT 2 of 2 (F33): local matches NEITHER the
                # historical nor the live snapshot -- the genuine hand-edit.
                # Both snapshots were real and both comparisons completed, so
                # this path will not resolve against THIS anchor however many
                # times it is retried. Gated on live_compared so a run that
                # never saw a live snapshot caches nothing, and on
                # new_tree_is_authoritative so a run that compared against the
                # stale local template/ mirror caches nothing either --
                # live_compared tests PRESENCE of a live tree, which the
                # template/ fallback satisfies while not being live at all.
                if (unresolved_out is not None and live_compared and history_checked
                        and new_tree_is_authoritative
                        and key not in unresolved_out):
                    unresolved_out.append(key)
                if from_anchor:
                    # D19: "likely a real hand-edit" is only warranted when
                    # the anchor is known to be contemporaneous with THIS
                    # path becoming untracked, and a single scalar anchor
                    # cannot establish that -- one anchor serves every
                    # untracked path, however different their eras (D14). So
                    # even with a real anchor the mismatch is degraded to
                    # what is actually known, reusing the fallback branch's
                    # honest wording rather than asserting an edit nobody
                    # may have made.
                    print(f"  UNRESOLVED  {key}: differs from historical content at {recorded_version!r} — but a single anchor cannot prove it dates from when this path became untracked, so this is missing evidence of provenance, NOT evidence of a local edit; left as-is")
                else:
                    # No `reconcile_from` anchor: the version compared against
                    # is only the one this workspace last APPLIED (the header
                    # WARN above already conceded a never-edited file cannot
                    # match it). Asserting a hand-edit here would contradict
                    # that concession -- this mismatch is missing evidence,
                    # not evidence of a local edit.
                    print(f"  UNRESOLVED  {key}: differs from historical content at {recorded_version!r} — no `reconcile_from` anchor was available, so this is missing evidence of provenance, NOT evidence of a local edit; left as-is")
                continue

            # Matches OLD exactly -- never edited. Seed the baseline to the
            # historical (== current local) hash BEFORE calling the guard,
            # so _sync_file_with_guard()'s own existing "local matches
            # baseline, incoming differs" logic performs the actual delivery
            # -- reusing the guard rather than duplicating its write path.
            baselines[key] = historical_hash
            save_template_baselines(baselines)
            if have_new_tree and backup_dir is not None and (new_tree / key).exists():
                status = _sync_file_with_guard(new_tree / key, local_path, backup_dir, key)
                reconciled.append(key)
                print(f"  RECONCILED  {key}: matches historical content at {recorded_version!r} — never edited, delivered ({status})")
            else:
                reconciled.append(key)
                defer_reason = (
                    "backup directory unavailable (symlinked ancestor)" if backup_dir_refused
                    else "current live tree unavailable this run"
                )
                print(f"  RECONCILED  {key}: matches historical content at {recorded_version!r} — never edited, baseline recorded "
                      f"(delivery deferred: {defer_reason})")

        print()
        print(
            f"--reconcile-from-history: reconciled {len(reconciled)}, "
            f"already-current {len(already_current)}, unreconciled {len(unreconciled)}"
        )
        if unreconciled:
            print(f"  {len(unreconciled)} file(s) not reconciled: {unreconciled}")
            print("  These are UNCHANGED and remain protected under F5's default (skip + WARN). "
                  "Review individually, then consider --adopt-baseline for any confirmed safe.\n"
                  + ADOPT_HAZARD_NOTE)
        return 0
    finally:
        # old_tmpdir is always ours (mkdtemp'd above), even when
        # _resolve_historical_tree() returned an EXTERNALLY-owned directory
        # (the test seam or a local-checkout export target that happened to
        # write elsewhere) -- rmtree-ing our own still-unused tmpdir in that
        # case is harmless. owned_new_tmpdir is only set (and only rmtree'd)
        # when this function fetched the live tree itself; a caller-supplied
        # new_tree is never ours to delete.
        shutil.rmtree(old_tmpdir, ignore_errors=True)
        if owned_new_tmpdir is not None:
            shutil.rmtree(owned_new_tmpdir, ignore_errors=True)


def cmd_reconcile_from_history(targets: list[str]) -> int:
    """--reconcile-from-history PATH... handler (F6): CLI entry point.

    Thin wrapper over _reconcile_targets() (F21) -- fetches the current
    live tree from GitHub itself (new_tree=None), exactly as this command
    behaved before that parameter existed. See _reconcile_targets()'s
    docstring for the full design.
    """
    return _reconcile_targets(targets, new_tree=None)


# Ship-time content hash of THIS file, written by execution/bump_version.sh
# at every version bump (updater-self-check F1). Independent of the
# 587b1896 self-heal below (updater_self_stale /
# updater_disk_hash_before), which only detects drift during a real --apply
# fetch -- this answers "does the code I am running match what my own
# version number claims" on ANY invocation, no fetch or prior run required.
UPDATER_HASH_PATH = Path("execution/update_template.sha256.json")


def _self_check_updater_staleness() -> str | None:
    """Compare the RUNNING execution/update_template.py's content hash
    against the one recorded for the version .agent/version claims.

    Returns the warning string if the recorded hash exists for the current
    version and does not match -- the updater on disk is hand-patched,
    truncated, or corrupted relative to what that version shipped. Returns
    None when there is nothing to report: UPDATER_HASH_PATH is missing,
    unreadable, not valid JSON, or its recorded version does not match
    .agent/version (an ordinary behind-upstream workspace, already
    surfaced by full_boot.sh's update banner and the version-regression
    guard -- not the corruption case this check exists for), or the hashes
    match.

    Never raises: every failure mode collapses to "nothing to report".
    Callers should still wrap the call in try/except (fail-open, mirroring
    full_boot.sh/boot_panel.py's "steps never fatal" doctrine) since this is
    pure diagnostic output that must never affect a normal run's exit code.
    """
    try:
        version = Path(".agent/version").read_text(encoding="utf-8").strip()
        record = json.loads(UPDATER_HASH_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(record, dict) or record.get("version") != version:
        return None
    try:
        actual_hash = _sha256_of_file(Path(__file__).resolve())
    except OSError:
        return None
    if record.get("sha256") == actual_hash:
        return None
    return (
        f"⚠️  STALE UPDATER: execution/update_template.py claims version "
        f"{version} but its content does not match what {version} shipped "
        "(recorded hash mismatch). This updater may be hand-patched, "
        "truncated, or corrupted. Run `python3 execution/update_template.py "
        "--apply` to fetch a clean copy, or re-run `make update-template`."
    )


def _self_source_digest() -> str:
    """SHA-256 of this module's own file, or "" if it cannot be read."""
    try:
        return hashlib.sha256(Path(__file__).resolve().read_bytes()).hexdigest()
    except Exception:
        return ""


def _warn_if_self_replaced(before: str) -> bool:
    """Say so, loudly, when the overlay replaced this module mid-run.

    AN UPDATER FIX CANNOT PROTECT THE RUN THAT DELIVERS IT. Python loads this
    module at process start; the overlay then rewrites the file on disk
    partway through; every step after that still executes the OLD code. So the
    run that installs a fix to the merge path is the one run guaranteed to
    behave as though the fix does not exist -- silently, at exactly the moment
    the operator is told it has landed.

    Diagnosed by mumbl-ai-f0 2026-09-21 after three destructive settings
    merges. The third was this: 099ac075 was on disk and irrelevant, because
    the process had 6afb6870 in memory. They proved it by calling
    replace_hook_config() directly on the same inputs and watching it behave
    correctly while the live run did not. That investigation cost an evening
    and produced a report that said a fix had failed when it had not.

    Detection is cheap and re-exec is not, so this warns rather than restarts:
    a re-run under the new code is always correct and always available.
    """
    after = _self_source_digest()
    if not before or not after or before == after:
        return False
    print("")
    print("  " + "!" * 68)
    print("  !! update_template.py WAS REPLACED DURING THIS RUN.")
    print("  !! Everything after the overlay ran under the PREVIOUS version,")
    print("  !! including every MERGE-strategy file (.claude/settings.json).")
    print("  !! Those results do NOT reflect the logic you just installed.")
    print("  !!")
    print("  !! Re-run `make update-template` to apply the new logic, then")
    print("  !! check your hook registrations:")
    print("  !!   python3 -c \"import json;d=json.load("
          "open('.claude/settings.json'));print({k:sum(len(g.get('hooks',[])) "
          "for g in v) for k,v in d.get('hooks',{}).items()})\"")
    print("  " + "!" * 68)
    print("")
    return True



# Max ignored harness files listed in the post-apply warning; the rest is a count.
IGNORED_WARN_LIMIT = 10


def _shipped_ignore_patterns(source):
    """Non-comment lines of the update SOURCE's .gitignore: rules the harness itself
    ships, so a hit on one is the harness's decision, not a project misconfiguration.
    Unreadable source .gitignore: empty set."""
    try:
        text = (Path(source) / ".gitignore").read_text(encoding="utf-8")
    except (OSError, ValueError):
        return set()
    return {ln.strip() for ln in text.splitlines()
            if ln.strip() and not ln.lstrip().startswith("#")}


def warn_gitignored_harness_files(manifest, source, root=Path(".")):
    """Warn for each HARNESS file the project gitignores and does not track.

    A fresh clone lacks such a file, so the harness is broken there (Alembic's
    `lib/` rule hid execution/skills/lib/). One `git check-ignore -v --stdin`
    call without --no-index: tracked files are never reported. Hits on a rule the
    harness's own shipped .gitignore contains are skipped. Not a git repo,
    git missing or any error: print nothing. Never changes the exit code.
    """
    # template/ is the payload mirror of the live dirs checked here: same files, same
    # fix, so listing it would only double every line.
    keys = [key for key, _f in _walk_harness_manifest_files(manifest, root=root)
            if not key.startswith("template/")]
    if not keys:
        return
    try:
        r = subprocess.run(
            ["git", "check-ignore", "-v", "--stdin", "-z"],
            cwd=str(root), input="\0".join(keys) + "\0", capture_output=True,
            text=True, timeout=60,
        )
    except (OSError, subprocess.SubprocessError):
        return
    if r.returncode != 0:  # 1 = nothing ignored, 128 = not a repo / error
        return
    shipped = _shipped_ignore_patterns(source)
    hits = []
    fields = r.stdout.split("\0")
    # -z -v output: source, linenum, pattern, pathname per record.
    for i in range(0, len(fields) - 3, 4):
        source, line, pattern, path = fields[i:i + 4]
        if not pattern.startswith("!") and pattern not in shipped:
            hits.append((path, f"{source}:{line}:{pattern}", pattern))
    if not hits:
        return
    print(
        f"WARN: {len(hits)} harness file(s) are gitignored and untracked; a fresh "
        "clone will lack them and the harness will break there:",
        file=sys.stderr,
    )
    for path, rule, pattern in hits[:IGNORED_WARN_LIMIT]:
        print(f"  {path}  (ignored by {rule})", file=sys.stderr)
    if len(hits) > IGNORED_WARN_LIMIT:
        print(f"  ... and {len(hits) - IGNORED_WARN_LIMIT} more", file=sys.stderr)
    dirs = sorted({posixpath.dirname(p) for p, _r, _p in hits})
    print(
        "  Fix: add a re-include rule to .gitignore, e.g. "
        + ", ".join(f"`!{d}/`" for d in dirs[:3]) + ", then `git add` the files.",
        file=sys.stderr,
    )


# Mirrors the Makefile `sync:` target (called directly: make is often missing on Windows Git Bash).
POST_APPLY_SYNC_STEPS = (
    ("sync_autonomy", "python", "execution/sync_autonomy.py", ()),
    ("sync_agents", "bash", "execution/sync_agents.sh", ()),
    ("paired_copies", "python", "execution/paired_copies.py", ("--sync",)),
    ("sync_skills", "bash", "execution/sync_skills.sh", ()),
    ("sync_rules", "bash", "execution/sync_rules.sh", ()),
)
POST_APPLY_SYNC_TIMEOUT_S = 300
SYNC_OUTPUT_TAIL_CHARS = 1500
DERIVED_DIRS = (".claude/agents", ".claude/skills", ".claude/rules", ".codex/agents")


def _bash_exe():
    """Git Bash on Windows, never the System32 WSL launcher (see bash_exe.py).
    Lazy: this updater must run in a tree that does not ship bash_exe.py yet."""
    try:
        from bash_exe import bash_exe
        return bash_exe()
    except ImportError:
        pass
    # Inline copy of bash_exe(): first PATH bash outside System32, then bash
    # beside git. Bare "bash" only when neither exists (non-Windows, or no Git).
    override = os.environ.get("ATHANOR_BASH")
    if override and os.path.exists(override):
        return override
    if os.name != "nt":
        return "bash"
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if not entry or "system32" in entry.lower().replace("/", "\\"):
            continue
        for name in ("bash.exe", "bash"):
            cand = os.path.join(entry, name)
            if os.path.isfile(cand):
                return cand
    git = shutil.which("git")
    if git:
        root = os.path.dirname(os.path.dirname(os.path.realpath(git)))
        for rel in (("bin", "bash.exe"), ("usr", "bin", "bash.exe")):
            cand = os.path.join(root, *rel)
            if os.path.isfile(cand):
                return cand
    return "bash"


def _warn_stray_cr_dirs(root):
    """Old Windows sync_agents.sh printed a CR into the path; name any leftover dir, never delete."""
    # Git Bash maps a CR in a filename to U+F00D on NTFS, so check both spellings.
    for rel in DERIVED_DIRS:
        stray = next((s for s in (root / (rel + "\r"), root / (rel + "\uf00d")) if s.exists()), None)
        if stray is not None:
            print(f"[sync] WARNING: stray directory {rel!r}+CR exists ({stray.name!r}) next to the "
                  f"DERIVED dir {rel}; left untouched, remove it by hand after checking it.")


def run_post_apply_sync(root, dry_run=False):
    """Regenerate every DERIVED output from the freshly delivered scripts. True when all steps ran ok."""
    steps = [(n, k, root / rel, a) for n, k, rel, a in POST_APPLY_SYNC_STEPS if (root / rel).exists()]
    if dry_run:
        for name, _kind, path, args in steps:
            print(f"  would run {path.relative_to(root).as_posix()} {' '.join(args)}".rstrip())
        return True
    _warn_stray_cr_dirs(root)
    env = dict(os.environ, PYTHONUTF8="1")
    ok = True
    for name, kind, path, args in steps:
        cmd = ([sys.executable] if kind == "python" else [_bash_exe()]) + [str(path), *args]
        try:
            res = subprocess.run(cmd, cwd=str(root), capture_output=True, text=True, env=env,
                                 encoding="utf-8", errors="replace",
                                 timeout=POST_APPLY_SYNC_TIMEOUT_S)
            code, out = res.returncode, (res.stdout or "") + (res.stderr or "")
        except (OSError, subprocess.TimeoutExpired) as e:
            code, out = 1, f"{type(e).__name__}: {e}"
        if code != 0:
            ok = False
            print(f"[sync] step {name} FAILED (exit {code}):\n{out[-SYNC_OUTPUT_TAIL_CHARS:]}")
    if ok:
        print("[sync] derived files regenerated")
    else:
        print("[sync] derived files may be stale -- run `make sync`")
    return ok


def _console_safe_streams():
    """A Windows console is cp1252: printing an arrow or em dash raised UnicodeEncodeError
    mid-update (Win11 Tweaks 2026-11-07). Replace unencodable characters instead."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass


def main():
    parser = argparse.ArgumentParser(
        description="Athanor harness update driver — reads update-manifest.yaml, applies changes safely."
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        default=False,
        help="Show what would change without writing (safe default — use --apply to write)",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Apply changes (writes files, creates backups). Requires explicit flag.",
    )
    parser.add_argument(
        "--source",
        default=None,
        help="Source directory for harness files (default: fetch from upstream GitHub, fall back to template/)",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        default=False,
        help=(
            "Bypass the pre-apply version-regression guard -- allows applying "
            "a payload whose declared template version is older than the "
            "installed version. Distinct from --force-path (which bypasses "
            "the #104 baseline-hash guard for a single named path)."
        ),
    )
    parser.add_argument(
        "--force-path",
        action="append",
        default=None,
        metavar="PATH",
        help=(
            "DELIVERS the incoming content for exactly this one HARNESS path "
            "(repeatable) NOW, this run, replacing whatever is here now, "
            "even if it was hand-patched locally — a loud FORCE line names "
            "what it destroyed (a backup is taken first); the overwrite is "
            "visible immediately. Clears the #104 baseline-hash guard and "
            "force-overwrites it with canonical content. Opposite in effect "
            "to --adopt-baseline, which delivers nothing now — it silently "
            "defers delivery to the NEXT --apply instead. Never fires "
            "implicitly — requires --apply; a bare --force-path with "
            "--dry-run only previews what would be forced, it writes "
            "nothing. issue #1348 remediation: the supported 'un-stick this "
            "one file' path, narrower than FORCE_UPDATE=true (which "
            "re-applies everything)."
        ),
    )
    parser.add_argument(
        "--print-workspace-identity",
        action="store_true",
        default=False,
        help=(
            "Print this workspace's provenance fields as JSON and exit. Pure "
            "local read — no network, no writes. Used by execution/"
            "bump_version.sh so both stamp writers record identity the same "
            "way, and useful for diagnosing an 'inherited stamp' warning."
        ),
    )
    parser.add_argument(
        "--print-workspace-role",
        action="store_true",
        default=False,
        help=(
            "Print 'harness' or 'downstream' and exit. Pure local read — no "
            "network, no writes. Same single-source-of-truth precedent as "
            "--print-workspace-identity: execution/bump_version.sh asks THIS "
            "command whether it may move the upstream-owned version records, "
            "so the population that may bump them is exactly the population "
            "the self-update guard below refuses to serve."
        ),
    )
    parser.add_argument(
        "--allow-skips",
        action="store_true",
        default=False,
        help=(
            "Acknowledge withheld deliveries: restore exit 0 on an --apply run "
            "that withheld or failed paths, while STILL printing the full "
            "WITHHELD report. Changes nothing about which files are delivered. "
            "Intended for automated loops that must keep going across a "
            "downstream with a permanent, deliberate local divergence — "
            "execution/fleet_update.sh (which reaches the updater indirectly, "
            "via `make update-template`) and execution/pulse_mission_loop.sh. "
            "NEITHER passes it today, and no caller in this repo does: it is "
            "CLI-only, per-invocation, and cannot be set out of band by an env "
            "var or a config file. Never implied by --force or --force-path, "
            "and it never clears a symlink refusal (see REFUSED, below)."
        ),
    )
    parser.add_argument(
        "--allow-symlink",
        action="append",
        default=None,
        metavar="PATH",
        help=(
            "One-shot supplement to .agent/allowed-symlinks (repeatable): "
            "let _refuse_symlinked_write() proceed through a symlinked "
            "ancestor at this path for THIS run only, without touching the "
            "project's committed allow-list. Matched the same way as "
            ".agent/allowed-symlinks entries (fnmatch pattern, or exact "
            "match, against the offending symlinked path relative to the "
            "workspace root)."
        ),
    )
    parser.add_argument(
        "--adopt-baseline",
        nargs="+",
        default=None,
        metavar="PATH_OR_ALL",
        help=(
            "Record baseline = sha256(CURRENT local content) for the named "
            "no-baseline HARNESS path(s), WITHOUT touching the file itself "
            "now — the NEXT plain --apply after this then delivers the "
            "incoming content over it silently, with no further warning, "
            "because the baseline now matches local exactly. Opposite in "
            "effect to --force-path, which delivers now, this run, "
            "visibly. Only safe when you are confident this path was never "
            "edited; if you cannot tell, treat it as one that was. Pass "
            "the single value 'all' to adopt every no-baseline HARNESS "
            "file found via the manifest. A DELIBERATE, one-time trust "
            "decision for migrating a pre-baseline-tracking workspace to "
            "F5-era operation — never invoked by --apply on its own, never "
            "safe to automate/run repeatedly (see docstring). Exits "
            "immediately after; does not run the normal update flow. "
            "template-update-actually-updates F6."
        ),
    )
    parser.add_argument(
        "--no-prune",
        action="store_true",
        default=False,
        help=(
            "Opt out of the default foreign-platform prune (platform-scoped-"
            "delivery D2). By default, --apply runs execution/prune_foreign.py "
            "against the fetched/--source template payload after delivery; "
            "--dry-run previews the same prune with --dry-run. A file is only "
            "ever pruned if manifest-governed with a scope excluding this "
            "host, template-shipped at the same relpath, AND byte-identical "
            "to the template copy -- see execution/prune_foreign.py's own docstring "
            "for the full candidacy rule."
        ),
    )
    parser.add_argument(
        "--reconcile-from-history",
        nargs="+",
        default=None,
        metavar="PATH",
        help=(
            "Resolve the version recorded in .agent/.template_state (or "
            "profile.json fallback) to a historical commit, fetch that "
            "historical tree once, and for each named no-baseline HARNESS "
            "path: if local content matches what that version shipped, "
            "record a baseline retroactively (the file was never edited); "
            "otherwise leave it exactly as F5 already treats it (skip + "
            "WARN on the next run). Degrades to 'unresolved' — never to "
            "'safe to overwrite' — if the recorded version cannot be "
            "resolved. Exits immediately after; does not run the normal "
            "update flow. template-update-actually-updates F6."
        ),
    )
    parser.add_argument(
        "--self-check",
        action="store_true",
        default=False,
        help=(
            "Run ONLY the content-hash staleness check (updater-self-check "
            "F1) against execution/update_template.sha256.json and exit -- "
            "no fetch, manifest load, or writes. Prints OK and exits 0 if "
            "the hash matches the recorded version (or the recorded/local "
            "version don't line up -- not this check's problem); prints "
            "the stale warning and exits 1 on a genuine hash mismatch for "
            "a matching version."
        ),
    )
    parser.add_argument(
        "--record-scaffold-baselines",
        default=None,
        metavar="PATH",
        help=(
            "Record sha256 baselines for every on-disk HARNESS file under "
            "PATH's .agent/update-manifest.yaml, keyed exactly like "
            "copy_harness() keys the store. Intended to be called ONCE by "
            "init.sh at the end of scaffolding a brand-new workspace -- "
            "never invoked by a plain --apply. Exits immediately after; "
            "does not run the normal update flow. delivery-channel-"
            "baselines F21."
        ),
    )
    args = parser.parse_args()

    # updater-self-check F1: standalone answer to "does the updater I am
    # running match what my own version number claims" -- checked, and
    # exited on, before any other main() logic (no fetch, no manifest load,
    # no writes). Deliberately ahead of every other short-circuit below so
    # --self-check never triggers any of their side effects either.
    if args.self_check:
        try:
            _self_check_warning = _self_check_updater_staleness()
        except Exception:
            _self_check_warning = None
        if _self_check_warning:
            print(_self_check_warning, file=sys.stderr)
            sys.exit(1)
        try:
            _self_check_version = Path(".agent/version").read_text(encoding="utf-8").strip()
        except OSError:
            _self_check_version = "unknown"
        print(
            "OK — execution/update_template.py matches the hash recorded "
            f"for version {_self_check_version}"
        )
        sys.exit(0)

    # updater-self-check F1: passive top-of-main() pass, runs on EVERY
    # invocation (--dry-run, --apply, or bare) -- warn-only, fail-open, and
    # must never change a normal run's exit code. Covers the "no --apply has
    # ever run against this hash file" case the 587b1896 self-heal below
    # cannot see, since that heal only fires during a real fetch.
    try:
        _passive_staleness_warning = _self_check_updater_staleness()
        if _passive_staleness_warning:
            print(_passive_staleness_warning, file=sys.stderr)
    except Exception:
        pass

    # F6's two recovery affordances are standalone commands, not modifiers of
    # a normal --apply/--dry-run run: neither reads/writes HARNESS content,
    # both operate purely on the baseline store, and both must be reachable
    # ONLY via their own explicit flag being parsed here — never from inside
    # the ordinary --apply flow below, which is exactly what
    # verify_baseline_reconciliation.py's grep-level check exists to catch a
    # future regression of. Checked before any of the normal --apply/--source
    # setup below, so a plain --apply invocation is byte-for-byte unaffected
    # by either flag existing.
    # F4b: reported BEFORE every other gate (including the self-update guard),
    # because it is a pure local read that writes nothing — and because
    # execution/bump_version.sh, the other stamp writer, shells out to it as
    # the single source of truth for provenance rather than reimplementing the
    # hash. Two writers computing identity two ways is exactly the drift B15
    # exists to catch.
    if args.print_workspace_identity:
        print(json.dumps(_stamp_identity_fields()))
        sys.exit(0)
    # F32: reported alongside identity and for the same reason — the other
    # writer of the version records asks this command which role it is in,
    # rather than reimplementing the test and drifting away from the
    # self-update guard it must agree with.
    if args.print_workspace_role:
        print("harness" if is_harness_checkout(".") else "downstream")
        sys.exit(0)
    if args.adopt_baseline is not None:
        sys.exit(cmd_adopt_baseline(args.adopt_baseline))
    if args.reconcile_from_history is not None:
        sys.exit(cmd_reconcile_from_history(args.reconcile_from_history))
    if args.record_scaffold_baselines is not None:
        sys.exit(cmd_record_scaffold_baselines(args.record_scaffold_baselines))

    force_paths = frozenset(args.force_path or [])

    # Symlink allow-list opt-in (update-template-write-safety-hardening F2):
    # persistent .agent/allowed-symlinks file plus any one-shot --allow-symlink
    # values, merged and loaded into the module-level list
    # _refuse_symlinked_write() consults directly. Loaded here, before any
    # write-capable guard call (the guarded backup-dir creation below is the
    # first one in a real --apply run), so the opt-in covers every call site.
    global _ALLOWED_SYMLINK_PATTERNS
    _ALLOWED_SYMLINK_PATTERNS = _load_allowed_symlinks()
    _ALLOWED_SYMLINK_PATTERNS.extend(args.allow_symlink or [])
    if _ALLOWED_SYMLINK_PATTERNS:
        print(f"Symlink allow-list active: {_ALLOWED_SYMLINK_PATTERNS}")

    dry_run = not args.apply

    # Self-update guard: refuse to run inside the Athanor template repo itself.
    # Checked before fetch_latest_from_github() below -- a run this guard would
    # refuse must never perform the network fetch at all.
    #
    # The test lives in is_harness_checkout() rather than inline here (F32):
    # execution/bump_version.sh consumes the same answer via
    # --print-workspace-role, so the population allowed to move the delivery
    # stamp by a local bump is exactly the population this guard refuses to
    # serve. The WORKSPACE file is still the only signal -- a bare
    # project_name == "Athanor" check would self-block downstream workspaces
    # that happen to carry that project name.
    profile_file = Path(".agent/profile.json")
    is_template_repo = is_harness_checkout(".")

    if is_template_repo and not os.environ.get("FORCE_UPDATE") and not dry_run:
        print(
            "ERROR: Running inside the Athanor template repo. "
            "This command is for downstream workspaces only.\n"
            "Set FORCE_UPDATE=1 to proceed (development use only).",
            file=sys.stderr,
        )
        sys.exit(2)

    # Track whether we own a temp dir so we can clean it up in finally.
    fetched_tmpdir: Path | None = None

    # F33 (Codex finding 2): is `source` genuinely the CURRENT upstream tree?
    # True for a successful fetch and for an operator-supplied --source; FALSE
    # for the local template/ fallback, which is a vendored mirror that can lag
    # live upstream by whole features. Delivery is unaffected (it is gated on a
    # byte-match to the HISTORICAL tree), but the bootstrap must not cache a
    # "matches neither snapshot" verdict drawn against a stale mirror.
    source_is_authoritative = True
    if args.source is None:
        fetched_tmpdir = Path(tempfile.mkdtemp(prefix="athanor-update-"))
        if fetch_latest_from_github(fetched_tmpdir):
            source = fetched_tmpdir
            print(f"[fetch] Using upstream main from {source}")
        else:
            print("[fetch] WARN: gh fetch failed — falling back to local template/")
            source = Path("template")
            source_is_authoritative = False
            global _FETCH_FELL_BACK
            _FETCH_FELL_BACK = True
            # We won't use fetched_tmpdir but we still own it; finally will clean it.
    else:
        source = Path(args.source)

    try:
        if not source.exists():
            print(f"ERROR: source directory not found: {source}", file=sys.stderr)
            sys.exit(1)

        # The guard's no-baseline branch consults the incoming release's
        # shipped-blob ledger; the local template/ fallback is workspace-
        # editable and proves nothing, so it supplies no ledger.
        global _INCOMING_SHIPPED_LEDGER
        _INCOMING_SHIPPED_LEDGER = (
            _load_shipped_blob_ledger(source) if source_is_authoritative else set()
        )

        # updater-self-staleness F1: does the RUNNING update_template.py
        # (this process, already loaded into memory) differ from the
        # payload's own copy? Captured HERE, before the manifest loop below
        # can overwrite Path(__file__) on disk -- a comparison performed
        # after delivery would always read "matches" and guard nothing. A
        # payload tree missing execution/update_template.py is treated as
        # NOT stale (guard skipped) so an incomplete source doesn't brick
        # the run. Never set on --dry-run: nothing is delivered or stamped,
        # so there is nothing to guard.
        updater_self_stale = False
        # fleet-heal F1: the digest of the RUNNING updater's own file as it
        # stood BEFORE the manifest loop / bootstrap-reconcile could rewrite
        # it. Compared against the same file at exit to tell the two stale
        # outcomes apart: "stale and STILL stale" (the updater was withheld,
        # nothing changed, a re-run would repeat this run exactly) from
        # "stale but HEALED this run" (a fresh updater is now on disk and a
        # re-run would behave differently). Only the second may re-exec.
        updater_disk_hash_before: str | None = None
        if dry_run:
            print("[dry-run] No changes will be written. Pass --apply to apply changes.")
        else:
            print(f"[apply] Source: {source}. Backups created before overwriting.")

            payload_updater = source / "execution" / "update_template.py"
            if payload_updater.exists():
                updater_self_stale = not _paths_have_identical_content(
                    payload_updater, Path(__file__).resolve()
                )
                try:
                    updater_disk_hash_before = _sha256_of_file(Path(__file__).resolve())
                except OSError:
                    # Unreadable own file: leave None, which the exit-time
                    # check treats as "cannot prove a heal" and so never
                    # re-execs. Degrading to today's exit 1 is always safe.
                    updater_disk_hash_before = None

            # Pre-apply version-regression guard: refuse to install a payload
            # whose declared template version is older than what's already
            # installed, unless --force was passed. Gated to real --apply
            # runs only -- a --dry-run preview never writes anything so
            # there's nothing to regress.
            payload_version_file = source / ".agent" / "version"
            payload_version = (
                payload_version_file.read_text(encoding="utf-8").strip()
                if payload_version_file.exists()
                else None
            )
            # delivery-integrity F4: classify the movement in one explicit
            # line and refuse only on evidence that supports a refusal (the
            # stamp, never profile.json's local-bump-mirroring
            # template_version -- see _classify_version_and_guard).
            _classify_version_and_guard(payload_version, force=args.force)

        # Load manifest
        manifest_path = Path(".agent/update-manifest.yaml")
        if not manifest_path.exists():
            print("ERROR: .agent/update-manifest.yaml not found", file=sys.stderr)
            sys.exit(1)

        try:
            import yaml
            manifest = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))
        except ImportError:
            print("ERROR: PyYAML not available. Install with: pip install pyyaml", file=sys.stderr)
            sys.exit(1)
        except Exception as e:
            print(f"ERROR: Failed to parse .agent/update-manifest.yaml: {e}", file=sys.stderr)
            sys.exit(1)

        # Upstream HARNESS paths the local manifest never listed are added.
        # The loop runs off the LOCAL manifest, and a downstream copy that
        # predates its own self-listing never refreshes: SAOC's May manifest
        # (23 paths, 2026-10-08) never received paired-copies.yaml or any
        # later harness path. A local entry for the same path still wins, and
        # an existing file with no recorded baseline is WITHHELD by the guard,
        # never overwritten.
        try:
            _upstream_paths = yaml.safe_load(
                (source / ".agent" / "update-manifest.yaml").read_text(encoding="utf-8")).get("paths", [])
        except Exception:
            _upstream_paths = []
        _local_paths = {e.get("path") for e in manifest.get("paths", []) if isinstance(e, dict)}
        # A path the project declared non-HARNESS is never brought back under
        # an added entry: an upstream directory containing it, or an upstream
        # file inside a directory it declared, is skipped whole.
        _local_owned = [str(e.get("path")) for e in manifest.get("paths", [])
                        if isinstance(e, dict) and e.get("category") != "HARNESS" and e.get("path")]
        # The project's own classifications (.agent/update-manifest.local.yaml)
        # are project-owned too. A HARNESS entry over one -- an upstream claim
        # that already reached the local manifest on an earlier run -- leaves
        # this run entirely; validate_manifest.sh reports the conflict.
        try:
            _project_owned = local_manifest_owned()
        except ValueError as e:
            print(f"ERROR: {e}. Fix or remove it, then re-run; updating without it "
                  "could overwrite the paths it claims.", file=sys.stderr)
            sys.exit(1)
        _local_owned += _project_owned
        _kept = []
        for _entry in manifest.get("paths", []):
            if (isinstance(_entry, dict) and _entry.get("category") == "HARNESS"
                    and isinstance(_entry.get("path"), str)
                    and overlaps_owned(_entry["path"], _project_owned)):
                print(f"  note  {_entry['path']} belongs to {LOCAL_MANIFEST} -- "
                      "the HARNESS entry is not delivered")
                continue
            _kept.append(_entry)
        if _project_owned:
            manifest["paths"] = _kept
        def _overlaps(a, b):
            return a == b or (a.endswith("/") and b.startswith(a)) or (b.endswith("/") and a.startswith(b))
        for _entry in _upstream_paths:
            if (isinstance(_entry, dict) and _entry.get("category") == "HARNESS"
                    and _entry.get("path") and _entry["path"] not in _local_paths
                    and not any(_overlaps(_entry["path"], o) for o in _local_owned)):
                manifest.setdefault("paths", []).append(dict(_entry))
                _local_paths.add(_entry["path"])
                print(f"  note  {_entry['path']} is HARNESS upstream, absent from the local manifest -- added")

        # Upstream non-HARNESS wins. The loop runs off the LOCAL manifest, so a
        # path upstream reclassified HARNESS -> DERIVED or WORKSPACE was still
        # delivered (and guarded, and withheld -> exit 1) on the very update
        # that ships the reclassification. Only this direction is honoured: it
        # can only stop a write, never start one. (WOSA 2026-09-28: generated
        # autonomy policies; GJ Dauth Estate: stale HARNESS .template_state.)
        try:
            _upstream = yaml.safe_load((source / ".agent" / "update-manifest.yaml").read_text(encoding="utf-8"))
            _upstream_demote = {e.get("path"): e.get("category")
                                for e in (_upstream or {}).get("paths", [])
                                if isinstance(e, dict)
                                and e.get("category") in ("DERIVED", "WORKSPACE")}
        except Exception:
            _upstream_demote = {}
        for _entry in manifest.get("paths", []):
            if (isinstance(_entry, dict) and _entry.get("category") == "HARNESS"
                    and _entry.get("path") in _upstream_demote):
                _to = _upstream_demote[_entry["path"]]
                _entry["category"] = _to
                print(f"  note  {_entry['path']} is HARNESS locally but {_to} upstream "
                      f"-- using {_to} for this run, not delivered")

        # --force-path validation (issue #1348 remediation / F6) — fail fast,
        # before touching disk, if a requested path does not correspond to
        # any real HARNESS manifest entry, is ambiguous, or would resolve
        # outside the project tree. A silently-matching-nothing --force-path
        # would look like success while forcing nothing, which is exactly
        # the kind of quiet non-propagation this mission exists to
        # eliminate — so any of these is a hard error, not a WARN.
        if force_paths:
            _validate_force_paths(force_paths, manifest, source, project_root=Path.cwd().resolve())
            print(f"--force-path requested for: {sorted(force_paths)}")

        # Load .agent/no-update protected file list (optional)
        protected_patterns = _load_no_update_patterns()
        if protected_patterns:
            print(f"Protected patterns from .agent/no-update: {protected_patterns}")

        def is_protected(path: str) -> bool:
            return any(fnmatch.fnmatch(path, p) or path == p for p in protected_patterns)

        def is_pinned(path: str) -> bool:
            return _matches_no_update(path, protected_patterns)

        paths_changed = []
        paths_skipped = []
        paths_failed = []
        # delivery-integrity F1: content this run was carrying and did NOT
        # deliver. Deliberately NOT paths_skipped, which also collects
        # WORKSPACE entries, DERIVED entries, .agent/no-update protected
        # entries and every entry of a --dry-run -- keying the exit code off
        # that bucket would make every run in the fleet exit non-zero forever,
        # a louder version of the same lie.
        paths_withheld: list[str] = []
        # F4c-2: symlink refusals, kept apart from paths_withheld. A refusal is
        # a fact about the write PATH being unsafe, not about content
        # disagreeing, so it is exempt from the identical-content retraction
        # below (the bytes are there because whoever controls the symlink
        # target put them there, and they can change them a moment later) and
        # is not clearable with --allow-skips. The sanctioned hatch is the
        # per-path, auditable allow-list, which makes the write PROCEED.
        paths_refused: list[str] = []
        # baseline-guard-clearability F1: the subset of paths_withheld that
        # carries NO recorded baseline, as opposed to a real local edit. Used
        # to annotate the WITHHELD report honestly and to decide whether
        # .agent/.template_state needs a `reconcile_from` anchor.
        paths_untracked: list[str] = []
        backup_dir = None

        if not dry_run:
            # F14: every write this run performs relies on backup_dir being
            # real -- if it isn't, continuing would mean running the whole
            # apply WITHOUT the backup protection every other write site
            # assumes exists. Abort the run entirely rather than silently
            # degrade to unbacked writes.
            try:
                backup_dir = _create_guarded_backup_dir("update-backup")
            except BackupDirRefused:
                print("ERROR: refusing to run --apply with a symlinked backup directory ancestor.", file=sys.stderr)
                sys.exit(1)
            print(f"Backup directory: {backup_dir}")

        # baseline-guard-clearability D3/rule 1: capture the version this
        # workspace held BEFORE any writer this run touches it, so
        # write_template_state still has a real pre-run anchor to record for
        # a workspace that carries no .agent/.template_state at all -- the
        # pre-baseline-tracking population this feature exists for. This
        # MUST run before the manifest loop below: .agent/version is itself
        # a HARNESS manifest path, so on a workspace where it is
        # tracked-clean the loop overwrites it to the payload version --
        # reading it afterwards yields the applied version, which rule 2
        # correctly refuses to mint, and the anchor is lost entirely.
        prior_local_version: str | None = None
        if not dry_run:
            local_version_file = profile_file.parent / "version"
            try:
                if local_version_file.is_file():
                    prior_local_version = local_version_file.read_text(encoding="utf-8").strip() or None
            except OSError:
                prior_local_version = None

        # A DEBT-DRIVEN RECONCILE (F33), which is what F21's one-time
        # bootstrap should always have been. It recovers the fleet
        # scaffolded before init.sh recorded baselines at scaffold time:
        # such a workspace's baseline store was never populated, so the
        # normal per-file guard below reads every HARNESS file as fully
        # hand-edited and refuses everything.
        #
        # F21 gated this on "the baseline store is empty", and argued that
        # it MUST be one-time. That gate asked a question about HISTORY --
        # "have I ever run" -- which is unfalsifiable once true, and it made
        # the recovery permanently unreachable for the population that most
        # needs it: ONE ordinary --apply populates the store for every file
        # it DID resolve while leaving the withheld ones unbaselined, so the
        # store is non-empty forever and those paths can never be recovered
        # by following the documented command. Measured in the field: 1056
        # baselines written, 52 paths still withheld, no reconcile on any
        # later --apply.
        #
        # So the question is now about the PRESENT -- "is there unrecovered
        # debt I have not yet proved unrecoverable" -- which self-clears.
        # F21's cost objection (that re-running a whole-tree, gh- and
        # network-dependent reconcile on every invocation would tax every
        # operator's every --apply) is answered by measurement, not by
        # rhetoric: a freshly scaffolded workspace and a workspace after a
        # clean --apply each enumerate ZERO unbaselined HARNESS paths and
        # never enter here at all. Only the population this exists for pays.
        #
        # Two shapes of path can never be baselined, though -- a genuine
        # hand-edit, and a project-local file under a HARNESS directory
        # entry -- and without a further term either would re-arm the
        # reconcile forever, which is F21's cost objection arriving through
        # a different door. _bootstrap_should_run() therefore also consults
        # `bootstrap_unresolved`: paths a reconcile PROVED unresolvable
        # against the anchor currently in force, each recorded WITH the digest
        # of the bytes the verdict was drawn against, so an entry that cannot
        # be corroborated against the file on disk is re-attempted rather than
        # believed. Only proof is ever recorded there; a degraded attempt --
        # no resolvable history, an empty history tree, or a comparison
        # against the stale template/ mirror -- records nothing at all (see
        # _reconcile_targets() and _bootstrap_settled_paths()).
        #
        # Reuses `source` -- the tree --apply already resolved above for
        # its own manifest loop (fetched-from-GitHub, --source, or the
        # template/ fallback) -- as the "current live content"
        # _reconcile_targets() compares against, instead of a second fetch.
        # This is SAFE, not --adopt-baseline in disguise: a file is only
        # ever delivered/baselined here when its bytes match an
        # INDEPENDENTLY obtained historical snapshot (see
        # _resolve_historical_tree()'s fallback chain) byte-for-byte; a
        # genuine hand-edit necessarily fails that match and is left exactly
        # where the normal guard already leaves an unresolved divergence:
        # unbaselined, guarded, warned, skipped by the loop below.
        bootstrap_unresolved_out: dict | None = None
        bootstrap_state = _read_template_state_record()
        bootstrap_unbaselined = _enumerate_no_baseline_harness_paths(manifest_path)
        bootstrap_version, _bootstrap_from_anchor = _read_reconcile_from_version()
        if _bootstrap_should_run(
                bootstrap_unbaselined, bootstrap_version,
                bootstrap_state.get("bootstrap_unresolved")):
            if not bootstrap_version:
                print(
                    "[bootstrap-reconcile] "
                    f"{len(bootstrap_unbaselined)} HARNESS path(s) carry no "
                    "recorded baseline, but there is no recorded release to "
                    "reconcile against (.agent/.template_state and "
                    ".agent/profile.json both carry no template_version) -- "
                    "falling through to the normal per-file guard below"
                )
            elif dry_run:
                # REPORTS, never simulates. The preview resolves no
                # historical tree and writes nothing, so it can promise
                # nothing per-path: that tree is resolved at apply time
                # through a network-dependent chain, and a preview
                # announcing "would reconcile 51 of 52" can still deliver 0
                # a minute later. Replacing today's false negative (silence,
                # which reads as "the recovery did not ship") with a false
                # POSITIVE would be strictly worse, because the operator
                # acts on it. Naming the count and the anchor answers the
                # question actually being asked -- will the recovery be
                # attempted, and against what?
                print(
                    "[bootstrap-reconcile] would attempt to reconcile "
                    f"{len(bootstrap_unbaselined)} unbaselined HARNESS "
                    "path(s) against this workspace's recorded release "
                    f"{bootstrap_version!r} on --apply -- per-path outcomes "
                    "are determined at apply time; this preview fetches "
                    "nothing and writes nothing"
                )
            else:
                print(
                    "[bootstrap-reconcile] "
                    f"{len(bootstrap_unbaselined)} HARNESS path(s) carry no "
                    "recorded baseline -- reconciling them against this "
                    f"workspace's own recorded release {bootstrap_version!r} "
                    "before the normal sync loop (F21/F33; debt-driven, and "
                    "it stops once the debt is recovered or proved "
                    "unrecoverable)"
                )
                proved_unresolvable: list[str] = []
                _reconcile_targets(
                    bootstrap_unbaselined, new_tree=source,
                    unresolved_out=proved_unresolvable,
                    new_tree_is_authoritative=source_is_authoritative,
                )
                # Record ONLY what this run proved. An empty list is the
                # degraded case (no anchor-era tree resolved, so nothing was
                # concluded about anything) and must leave the previous
                # record alone rather than overwrite it with a confident
                # "nothing here is unresolvable".
                if proved_unresolvable:
                    prior = bootstrap_state.get("bootstrap_unresolved")
                    # Merge at the SAME anchor; replace outright when the
                    # anchor has moved, since the older proofs were drawn
                    # against a different historical tree and say nothing
                    # about this one. Only STILL-CORROBORATED prior entries
                    # are carried forward -- _bootstrap_settled_paths() drops
                    # any whose file no longer matches its recorded digest,
                    # so a stale proof cannot survive by being re-merged.
                    settled = _bootstrap_settled_paths(prior, bootstrap_version)
                    record = _bootstrap_proof_record(
                        bootstrap_version, settled | set(proved_unresolvable))
                    bootstrap_unresolved_out = record if record["paths"] else None
        elif not bootstrap_unbaselined and not load_template_baselines():
            # F21's own diagnostic, preserved. Under the old empty-store gate
            # it covered the surprising "the store has never been populated,
            # yet there is nothing on disk to reconcile" state; the debt gate
            # above never enters there, so say it here instead of letting the
            # one genuinely odd case go silent.
            print(
                "[bootstrap-reconcile] no baseline store found, and no "
                "on-disk HARNESS files to reconcile"
            )

        if not dry_run:
            restored_readme = restore_line_union_readme(source, backup_dir)
            if restored_readme:
                print(restored_readme)

        for entry in manifest.get("paths", []):
            path = entry["path"]
            category = entry["category"]

            # One bad manifest entry must never abort the whole run — a
            # single uncaught exception here used to skip the trailing
            # version-bump entirely, stranding the workspace in a permanent
            # "behind" state (issue #1295/#1312). Isolate each entry's
            # processing instead of letting it propagate out of main().
            try:
                if category in ("HARNESS", "MERGE") and _is_project_owned(path):
                    print(f"  WARN  {path} is project-owned -- not written, whatever "
                          f"the manifest says ({category})")
                    paths_skipped.append(path)
                elif category == "WORKSPACE":
                    print(f"  skip  {path} (WORKSPACE — project-owned, never overwritten)")
                    paths_skipped.append(path)

                elif category == "DERIVED":
                    print(f"  skip  {path} (DERIVED — regenerated by make sync)")
                    paths_skipped.append(path)

                elif category == "HARNESS":
                    if dry_run:
                        # F10: per-file preview via predict_harness(), which
                        # calls the SAME _sync_file_with_guard() decision
                        # function --apply uses, in a predict=True (no-write)
                        # mode -- not a second, independently maintained
                        # guess from src_path.exists(). One would-* line per
                        # real on-disk file under this entry, not one line
                        # for the whole entry.
                        src_path = source / path.rstrip("/")
                        if not src_path.exists():
                            print(f"  would update: {path}  [MISSING in source]")
                        else:
                            dst_path = Path(path.rstrip("/"))
                            predictions = predict_harness(
                                src_path, dst_path, path, force_paths=force_paths
                            )
                            if not predictions:
                                print(f"  would update: {path}  [exists, no files found]")
                            for file_key, status in predictions:
                                word = PREDICT_STATUS_TO_PREVIEW_WORD.get(status, "would-update")
                                print(f"  {word}  {file_key}")
                        paths_skipped.append(path)
                    else:
                        src_path = source / path.rstrip("/")
                        dst_path = Path(path.rstrip("/"))

                        # The baseline-hash overwrite guard (issue #104) now lives
                        # inside copy_harness() / _sync_file_with_guard() — the
                        # actual point of write — so it applies uniformly whether
                        # this entry is a single file or a directory whose rglob
                        # walk touches many nested files, and regardless of
                        # whether a directory entry or a file entry for the same
                        # path is processed first. force_paths (F6) only ever
                        # bypasses the guard for the exact keys the caller passed
                        # via --force-path — empty by default, so a plain --apply
                        # run is byte-for-byte the same as before this feature.
                        msg, entry_changed = copy_harness(
                            src_path, dst_path, backup_dir, path_key=path,
                            force_paths=force_paths,
                            withheld_out=paths_withheld,
                            refused_out=paths_refused,
                            untracked_out=paths_untracked,
                        )
                        print(msg)
                        # F9: classify off copy_harness()'s own changed
                        # boolean, not by re-parsing msg -- a directory
                        # entry's message always reads "update (dir) ..."
                        # even when every file inside it was guarded (0
                        # bytes written), so a bare "SKIP" string check
                        # only ever caught the single-file guarded format.
                        if entry_changed:
                            paths_changed.append(path)
                        else:
                            paths_skipped.append(path)

                elif category == "MERGE":
                    strategy = entry.get("strategy", "unknown")
                    if is_protected(path):
                        print(f"  protected: {path} (.agent/no-update)")
                        paths_skipped.append(path)
                    elif dry_run:
                        print(f"  would merge ({strategy}): {path}")
                        paths_skipped.append(path)
                    else:
                        src_path = source / path
                        dst_path = Path(path)
                        msg = merge_entry_message(strategy, src_path, dst_path, backup_dir,
                                                  path, source_is_authoritative)
                        print(msg)
                        outcome = classify_merge_result(msg)
                        if outcome == "changed":
                            paths_changed.append(path)
                        else:
                            paths_skipped.append(path)
                        if outcome == "failed":
                            print(f"  WARN  merge entry {path!r} not delivered: {msg.strip()}",
                                  file=sys.stderr)
                            paths_failed.append(f"{path}: {msg.strip()}")

                else:
                    print(f"  WARN: unknown category {category!r} for {path}", file=sys.stderr)
            except Exception as e:
                print(f"  WARN  entry {path!r} failed: {e} — continuing", file=sys.stderr)
                paths_skipped.append(path)
                # template-update-actually-updates F8 EDGE 2: an exception
                # caught here (e.g. PermissionError writing a read-only
                # destination) previously only appeared as this one WARN line
                # mid-run -- easy to miss in scrollback, and the Summary block
                # never referenced it while template_version still bumped in
                # the same run (the exact false-success shape F1 already
                # closed for the skip-vs-version-bump case, recurring one
                # layer down for exception-caught failures specifically).
                # Tracked separately from routine paths_skipped (WORKSPACE/
                # DERIVED/protected entries, which are expected, benign skips)
                # so the Summary can name failures explicitly, not bury them
                # in a skip count that also contains ordinary non-events.
                paths_failed.append(f"{path}: {e.__class__.__name__}: {e}")

        # --- Missing-file backstop (orthogonal to manifest loop) ---
        backstop_copied, backstop_warnings = apply_missing_file_backstop(
            source=source,
            is_protected=is_protected,
            dry_run=dry_run,
            backup_dir=backup_dir,
        )
        paths_changed.extend(backstop_copied)
        # warnings flow into the printed summary; no exit code change

        # --- Fresh-manifest backstop (issue #1293) ---
        # Re-reads .agent/update-manifest.yaml from disk (it may have just been
        # updated by its own HARNESS entry above) and delivers any HARNESS
        # destination that is still missing — closes the stale in-memory
        # manifest-snapshot gap that REQUIRED_FILES alone cannot cover.
        fresh_backstop_delivered = apply_fresh_manifest_backstop(
            manifest_path=manifest_path,
            source=source,
            dry_run=dry_run,
            backup_dir=backup_dir,
        )
        paths_changed.extend(fresh_backstop_delivered)

        # --- Retraction pass (delivered-value-retraction F1) ---
        # Runs after the normal manifest loop and both backstops -- a value
        # we delivered once and now know was wrong (e.g. the unexpanded
        # $ANTHROPIC_DEFAULT_HAIKU_MODEL literal) can never be corrected by
        # deep_merge()/json_deep_merge() above, since that loop only ever
        # adds/overwrites keys the incoming source currently has.
        #
        # #1359: the retractions list MUST come from the freshly-fetched
        # upstream manifest, not the workspace's own local copy. A workspace
        # that needs a retraction has by definition not yet received the
        # manifest entry listing it (the manifest is a HARNESS file that only
        # arrives with this same update), so reading the local manifest here is
        # chicken-and-egg -- the retraction can never fire. Source the list
        # from `source`, mirroring the fresh_source pattern used for the
        # fresh-manifest backstop above; fall back to the local manifest only
        # if the upstream one is unreadable.
        retraction_manifest = manifest
        upstream_manifest_path = source / ".agent" / "update-manifest.yaml"
        if upstream_manifest_path.exists():
            try:
                upstream_manifest = yaml.safe_load(upstream_manifest_path.read_text(encoding="utf-8"))
                if isinstance(upstream_manifest, dict):
                    retraction_manifest = upstream_manifest
            except Exception as e:
                print(
                    f"  WARN  retractions: could not read upstream manifest "
                    f"({e}) -- falling back to local manifest",
                    file=sys.stderr,
                )
        retractions_fired = apply_retractions(
            manifest=retraction_manifest,
            project_root=Path.cwd(),
            backup_dir=backup_dir,
            dry_run=dry_run,
        )
        retired_now = apply_retired_paths(
            manifest=retraction_manifest,
            project_root=Path.cwd(),
            backup_dir=backup_dir,
            dry_run=dry_run,
            is_pinned=is_pinned,
        )
        prune_retired_hook_registrations(
            Path.cwd(), backup_dir, dry_run,
            retired_now + retired_already_gone(retraction_manifest, Path.cwd()))
        migrate_seeded_identity(Path.cwd(), dry_run)

        # After applying all HARNESS/MERGE updates AND backstop,
        # bump template_version in profile.json
        # A path declared in .agent/no-update is a satisfied pin, not an
        # undelivered one: the guard already skipped it, so only its
        # accounting moves out of withheld/untracked into the PINNED report.
        paths_pinned = []
        for key in paths_withheld:
            if not is_pinned(key):
                continue
            if _is_floor_protected(key):
                print(f"  WARN  {key} is declared in .agent/no-update but is a "
                      "floor-protected path -- a pin cannot satisfy it; it stays withheld")
            else:
                paths_pinned.append(key)
        paths_withheld = [key for key in paths_withheld if key not in paths_pinned]
        paths_untracked = [key for key in paths_untracked if key in paths_withheld]
        for key in paths_pinned:
            print(_pinned_line(key))
        pin_report_lines = []
        try:
            pin_report_lines = pin_report(protected_patterns, manifest, source, Path.cwd())
        except Exception as exc:  # noqa: BLE001 -- a report must never fail the run
            print(f"  WARN  pin report skipped: {type(exc).__name__}: {exc}")
        for line in pin_report_lines:
            print(line)
        pins_stale = sum(1 for line in pin_report_lines if line.startswith("  PIN STALE"))
        pins_unused = sum(1 for line in pin_report_lines if line.startswith("  PIN UNUSED"))

        stamp_divergent = False
        if not dry_run:
            # security-floor-hardening F2 (#1405): a HARNESS file the
            # manifest loop just withheld (no baseline recorded, local
            # modifications, etc.) must not be left silently older than a
            # version stamp that advances anyway -- that is exactly the gap
            # that let a stale, possibly-vulnerable check_autonomy.sh hide
            # behind a "you're current" stamp. Decide BEFORE calling
            # update_profile_version(): if anything is GENUINELY stale is
            # withheld at this point, skip the bump entirely and say so
            # loudly.
            #
            # ".agent/version" itself must be excluded from that check, not
            # counted against it: it is a HARNESS path, so a workspace that
            # locally bumped it trips the SAME baseline guard as any other
            # hand-edited file and lands in paths_withheld here -- but
            # update_profile_version() below is the very thing that
            # delivers it (bypassing the guard by design, F1/F14). Gating
            # the bump on the raw list would make that self-healing file a
            # false positive: a workspace whose ONLY withheld entry is its
            # own locally-bumped .agent/version would hold the stamp
            # forever and never receive it, an "inverse of the lie" this
            # feature is meant to close. The identical-content check below
            # (F1/F14) runs AFTER update_profile_version() writes it, so it
            # can't be reused here -- filter out ".agent/version" by key
            # instead; it is judged on the actual reconciliation below.
            stale_withheld = [
                key for key in paths_withheld
                if key != ".agent/version"
                and not _paths_have_identical_content(source / key, Path(key))
            ]
            version_held = bool(stale_withheld or updater_self_stale)
            if version_held:
                if updater_self_stale:
                    # .agent/version is an ordinary HARNESS manifest entry --
                    # the loop above already delivered it (it isn't
                    # baseline-withheld in the common case), so skipping
                    # update_profile_version() alone is not enough to hold
                    # the stamp at its pre-run value. Restore it to its
                    # PRE-LOOP state, captured before the manifest loop ran:
                    # rewrite the old value if one existed, or -- when
                    # prior_local_version is None because the file was
                    # absent before this run -- delete the manifest-
                    # delivered file so the workspace ends with no
                    # .agent/version, matching pre-run state exactly (Codex
                    # finding: the None case was previously left untouched,
                    # so a stale run with no PRIOR .agent/version still
                    # advanced the stamp from absent to the payload
                    # version). Strict here (unlike the ordinary write
                    # sites): never follow a symlink for this restore, not
                    # even one the operator has allow-listed via
                    # .agent/allowed-symlinks -- a restore must never write
                    # or delete through a symlinked destination, so the
                    # ancestor-walk check is used directly instead of
                    # _refuse_symlinked_write()'s allow-list-consulting
                    # wrapper.
                    # The whole restore is wrapped: an exotic filesystem
                    # edge (a symlink-loop RuntimeError out of
                    # _contains_symlink_component(), a TOCTOU/permission
                    # race on unlink(), ...) must fail LOUD, not crash
                    # --apply with a bare traceback. The existing
                    # `if updater_self_stale: sys.exit(1)` below already
                    # guarantees a non-zero exit either way, so a failed
                    # restore still ends as a loud, operator-visible,
                    # non-zero failure -- never a silent stamp advance --
                    # which is the acceptable degraded mode here.
                    try:
                        local_version_path = profile_file.parent / "version"
                        symlinked, offending = _contains_symlink_component(
                            local_version_path, stop_at=Path.cwd()
                        )
                        if symlinked:
                            print(
                                "  WARN  local .agent/version is reached through a "
                                f"symlink at {offending} -- REFUSING to restore "
                                "its pre-run state through a symlinked destination."
                            )
                        elif prior_local_version is not None:
                            _write_text_nofollow(
                                local_version_path, prior_local_version + "\n",
                                "local .agent/version",
                            )
                            _rerecord_version_baseline(local_version_path)
                        elif local_version_path.exists() and not local_version_path.is_symlink() \
                                and local_version_path.is_file():
                            local_version_path.unlink()
                            _rerecord_version_baseline(None)
                    except Exception as e:
                        print(
                            "  WARN  could not restore .agent/version to its "
                            f"pre-run state ({e.__class__.__name__}): {e} -- the "
                            "version stamp may be left at the payload value; "
                            "re-run `make update-template` under the refreshed "
                            "updater."
                        )
                    version_msg = (
                        "  HELD  template_version NOT bumped -- "
                        "UPDATER-SELF-STALE: the updater that ran this pass "
                        "differs from the payload's execution/update_template.py. "
                        "The refreshed updater has been delivered to disk, but "
                        "its new logic did NOT execute this pass (this process "
                        "already loaded the old code) -- template_version was "
                        "NOT advanced. Re-run `make update-template` (or "
                        "update_template.py --apply) now that the current "
                        "updater is in place."
                    )
                else:
                    version_msg = (
                        "  HELD  template_version NOT bumped -- "
                        f"{len(stale_withheld)} HARNESS file(s) withheld and "
                        "stale this run: "
                        + ", ".join(sorted(stale_withheld))
                        + ". Stamping the new version now would claim this "
                        "workspace is current while the file(s) above are still "
                        "the old content. Resolve the withholding (see the "
                        "WITHHELD block below) and re-run to advance the stamp."
                    )
            else:
                # prior_local_version was captured above, BEFORE the
                # manifest loop -- .agent/version is a HARNESS path the loop
                # itself may have just overwritten (baseline-guard-
                # clearability D3/rule 1).
                version_msg = update_profile_version(source, profile_file)
            print(version_msg)

            # F1/F14: a key the manifest loop guarded may still have been
            # delivered by a LATER writer in this same run -- e.g.
            # update_profile_version() (when it runs) writes .agent/version
            # directly, so a consumer who locally bumped it trips the
            # baseline guard and then receives the file anyway. Reporting it
            # as withheld would be a false partial-delivery claim, the exact
            # inverse of the lie this feature closes. Decided on content, not
            # on a hardcoded exemption list: if the destination now matches
            # the payload, it was delivered.
            paths_withheld = [
                key for key in paths_withheld
                if not _paths_have_identical_content(source / key, Path(key))
            ]
            # Keep paths_untracked in lockstep with the same retraction --
            # a key removed above because a later writer already delivered
            # it must not still be reported/tracked as an untracked no-record
            # withholding either.
            paths_untracked = [key for key in paths_untracked if key in paths_withheld]

            delivery_status = (
                DELIVERY_PARTIAL
                if (paths_withheld or paths_refused or paths_failed or updater_self_stale)
                else DELIVERY_COMPLETE
            )
            try:
                state_msg = write_template_state(
                    source, delivery=delivery_status,
                    withheld=paths_withheld, failed=paths_failed,
                    refused=paths_refused, untracked=paths_untracked,
                    prior_local_version=prior_local_version,
                    bootstrap_unresolved=bootstrap_unresolved_out,
                    version_held=version_held,
                )
            except OSError as e:
                state_msg = (
                    "  ERROR .template_state update failed "
                    f"({e.__class__.__name__}: {e})"
                )
            print(state_msg)

            if delivery_status == DELIVERY_COMPLETE:
                adopted = adopt_delivered_baselines(source, manifest)
                if adopted:
                    print(f"  adopted {adopted} baseline(s) for delivered HARNESS file(s)")

            # The stamp is what every downstream drift check reads. If it did
            # not actually record the version this run applied, the workspace
            # is left with divergent version records -- say so here, at the
            # moment it happens, and never exit 0 on it.
            recorded = _read_template_state_record().get("template_version")
            if payload_version and recorded != payload_version and not version_held:
                stamp_divergent = True
                print(
                    "  WARN  .agent/.template_state does not record the applied "
                    f"template version {payload_version} (reads {recorded!r}) — "
                    "this workspace's version records are divergent",
                    file=sys.stderr,
                )

        if backup_dir is not None:
            remove_if_no_files(backup_dir)
            if not backup_dir.exists():
                backup_dir = None

        print()
        print("Summary:")
        print(f"  paths_changed:    {len(paths_changed)}")
        print(f"  paths_skipped:    {len(paths_skipped)}")
        print(f"  paths_withheld:   {len(paths_withheld)}")
        print(f"  paths_pinned:     {len(paths_pinned)}")
        for key in paths_pinned:
            print(_pinned_line(key))
        print(f"  pins_stale:       {pins_stale}")
        print(f"  pins_unused:      {pins_unused}")
        print(f"  paths_refused:    {len(paths_refused)}")
        print(f"  paths_failed:     {len(paths_failed)}")
        if paths_failed:
            # Named explicitly, in the Summary block itself (F8 EDGE 2) --
            # a version bump printed just above must never be the last word
            # a human reading only the tail of a log sees when a legitimate
            # write actually failed mid-run.
            for pf in paths_failed:
                print(f"    - {pf}")
        print(f"  backstop_copies:  {len(backstop_copied)}")
        print(f"  backstop_warns:   {len(backstop_warnings)}")
        print(f"  retractions:      {len(retractions_fired)}")
        if backup_dir:
            print(f"  backup_dir:       {backup_dir}")

        # --- Withheld-delivery report + exit code (delivery-integrity F1) ---
        # A per-file WARN mid-run is easy to lose in scrollback, and the run
        # exiting 0 told `make update-template` and every automated caller
        # that a security fix had landed when it had not (GH #1319 / #1348).
        # Name every undelivered path HERE, in the terminal block, with the
        # two remedies that actually clear it.
        if paths_withheld:
            print()
            print("WITHHELD — these paths were NOT delivered by this run:")
            untracked_set = set(paths_untracked)
            for key in paths_withheld:
                tag = "no baseline recorded" if key in untracked_set else "local modifications"
                print(f"    - {key}  [{tag}]")
            print(
                "  Remedy, ordered by evidence then destructiveness:\n"
                "    1. --reconcile-from-history <path...> checks each "
                "withheld path against the release this workspace records "
                "and DELIVERS only the ones proven byte-identical to what "
                "that release shipped; every other path is left untouched. "
                "It moves a matched file FORWARD to what upstream currently "
                "ships -- a file you deliberately pinned to an older "
                "release is byte-identical to one never touched, so hold "
                "intentional pins in .agent/no-update rather than relying "
                "on this to skip them.\n"
                "    2. --force-path <path> delivers the incoming content "
                "NOW, this run, and prints a loud FORCE line naming what it "
                "destroyed (a backup is taken first) -- the overwrite is "
                "visible immediately.\n"
                "    3. --adopt-baseline <path> does not touch the file "
                "now, but the NEXT --apply after it delivers the incoming "
                "content silently, with no further warning -- only safe "
                "when you are confident the file was never edited; if you "
                "cannot tell, treat it as one that was.\n"
                "  Pass --allow-skips to acknowledge these and exit 0 "
                "without changing what is delivered."
            )
            if paths_untracked:
                print(
                    "  This workspace has no baseline recorded for: "
                    + ", ".join(sorted(paths_untracked))
                    + " -- that is absence of a record, not evidence they "
                    "were edited. Recover them in one step:\n"
                    "    python3 execution/update_template.py "
                    "--reconcile-from-history "
                    # Shell-quoted: a manifest path containing a space would
                    # otherwise paste as two wrong targets, and this command
                    # exists precisely so the operator does not retype it.
                    + " ".join(shlex.quote(p) for p in sorted(paths_untracked))
                )

        if paths_refused:
            print()
            print("REFUSED — symlinked destinations, nothing was written to them:")
            for key in paths_refused:
                print(f"    - {key}  [symlink refusal — this destination is reached "
                      "through a symlink to an external, potentially attacker- or "
                      "operator-controlled path]")
            print(
                "  This is a security refusal about the write PATH, not a content "
                "disagreement, so it is deliberately NOT cleared by --allow-skips "
                "and NOT retracted by the destination happening to hold matching "
                "bytes right now. Remedy: replace or remove the symlink and re-run, "
                "or — if the indirection is intentional — declare that exact path "
                "in .agent/allowed-symlinks (or pass --allow-symlink), which lets "
                "the write actually proceed instead of muting the report."
            )

        # Prune-by-default (platform-scoped-delivery D2/ruling-3): after
        # delivery, sweep the workspace for foreign-platform files this same
        # `source` template payload ships -- a file is only ever pruned if
        # manifest-governed with a scope excluding this host, template-shipped
        # at the same relpath, AND byte-identical to the template copy (see
        # execution/prune_foreign.py). --dry-run previews the same prune with
        # --dry-run so `update-template --dry-run` shows the real run's list
        # before anything is touched. Never runs inside the harness repo
        # itself (is_template_repo) -- the pruner also refuses that on its
        # own, but skipping the call here avoids a spurious PRUNE-REFUSED
        # block on every ordinary harness --dry-run.
        if not args.no_prune and not is_template_repo:
            prune_cmd = [
                sys.executable, str(Path(__file__).parent / "prune_foreign.py"),
                "--workspace-root", str(Path.cwd()),
                "--template-root", str(source),
            ]
            if dry_run:
                prune_cmd.append("--dry-run")
            prune_result = subprocess.run(prune_cmd)
            if prune_result.returncode == 2:
                print("[prune] PRUNE-BLOCKED files present -- see report above; kept, not fatal to this update.")
            elif prune_result.returncode not in (0, 2):
                print(f"[prune] prune_foreign.py exited {prune_result.returncode} -- "
                      "not treated as fatal to this update.")

        # Backlog P1 #4: workspaces scaffolded by the `athanor` launcher carry
        # `origin` -> the harness repo, so a routine push writes the project
        # into the harness. init.sh severs it for new scaffolds; this reaches
        # every workspace that already exists. Never inside the harness.
        if not dry_run and not is_template_repo:
            sever = subprocess.run([
                sys.executable, str(Path(__file__).parent / "git_provision.py"),
                "sever-harness", "--path", str(Path.cwd()),
            ])
            if sever.returncode != 0:
                print(f"[git] git_provision.py sever-harness exited {sever.returncode} -- "
                      "this workspace may still push to the Athanor harness; check `git remote -v`.")

        # Hook-loss heal (backlog P1, 2026-09-28: 67 registrations lost across
        # NOS Site, NOS Design, WOSA). The FIRST pass of an update runs the OLD
        # updater already in memory, and pre-6afb6870 code replaced the hooks
        # block wholesale before this code could run. Re-register, additively,
        # every hook the last COMMITTED settings.json held whose script is
        # still on disk (--last-commit: a hook removed on purpose and
        # committed stays removed). Runs in this (new) process, so it covers the re-exec and any
        # manual second run. Never inside the harness; never fatal.
        if not dry_run and not is_template_repo:
            heal = subprocess.run([
                sys.executable, str(Path(__file__).parent / "repair_hooks.py"),
                "--apply", "--last-commit", "--root", str(Path.cwd()),
            ])
            if heal.returncode != 0:
                print(f"[hooks] repair_hooks.py exited {heal.returncode} -- run "
                      "`python3 execution/repair_hooks.py` and check .claude/settings.json.")

        # Retired providers (.gemini, .grok) keep a settings.json whose hooks
        # name scripts the harness has since deleted; prune them once per apply.
        if not dry_run and not is_template_repo:
            from post_update import prune_retired_provider_hooks
            prune_retired_provider_hooks(Path.cwd())

        # exit 0 for every --dry-run: a preview writes nothing, so it cannot
        # deliver partially. backstop_warns stays deliberately out of the
        # exit code -- it describes an incomplete SOURCE payload, not a
        # withheld local delivery.
        sync_ok = True
        if dry_run and not is_template_repo:
            print("would regenerate derived files:")
            run_post_apply_sync(Path.cwd(), dry_run=True)
        if not dry_run:
            if stamp_divergent:
                sys.exit(1)
            if updater_self_stale:
                # fleet-heal F1: a workspace onboarded before HARNESS
                # baseline coverage reaches here on its FIRST `make
                # update-template` -- the bootstrap-reconcile above proved
                # its updater unmodified and delivered the current one, but
                # THIS process is still the old code loaded into memory, so
                # the stamp was held and everything the new updater knows
                # (new guards, new manifest handling) did not apply. The
                # operator's documented single command therefore ends at
                # exit 1 having half-healed, and only a SECOND, undocumented
                # run finishes the job.
                #
                # Re-exec the freshly delivered updater once, in place, so
                # the heal completes under one command. Three conditions,
                # all required, and each one is load-bearing:
                #
                #   1. The updater on disk actually CHANGED during this run
                #      (digest differs from the pre-loop capture). A stale
                #      updater that was WITHHELD is unchanged, so a re-exec
                #      would re-run identical code to an identical exit 1 --
                #      an infinite loop dressed as a recovery.
                #   2. The new on-disk content MATCHES the payload, i.e. the
                #      staleness this guard fired on is genuinely resolved.
                #      Re-execing toward anything else is not a heal.
                #   3. This process is not itself a re-exec (env guard). One
                #      hop only: if the child still reports staleness, that
                #      is a real defect and must surface as exit 1, never as
                #      another hop.
                #   Baseline or not, the heal re-execs: one `make update-
                #   template` takes an older install to the current one.
                _REEXEC_ENV = SELF_HEAL_REEXEC_ENV
                updater_path = Path(__file__).resolve()
                healed = False
                disk_changed = False
                if updater_disk_hash_before is not None:
                    try:
                        disk_changed = (
                            _sha256_of_file(updater_path) != updater_disk_hash_before
                        )
                    except OSError:
                        disk_changed = False
                if disk_changed and os.environ.get(_REEXEC_ENV) != "1":
                    try:
                        healed = (
                            _paths_have_identical_content(
                                source / "execution" / "update_template.py",
                                updater_path,
                            )
                        )
                    except OSError:
                        healed = False
                if healed:
                    print(
                        "[self-heal] the updater itself was stale and has been "
                        "healed to the payload's copy during this run -- "
                        "re-running the refreshed updater once so this update "
                        "completes under a single command (stamp was held at "
                        "its pre-run value; the re-run stamps it)"
                    )
                    # os.execv never returns, so the `finally` below will not
                    # run. Clean the fetched tree here and clear the handle
                    # so the accounting stays honest either way.
                    if fetched_tmpdir is not None:
                        shutil.rmtree(fetched_tmpdir, ignore_errors=True)
                        fetched_tmpdir = None
                    child_env = dict(os.environ)
                    child_env[_REEXEC_ENV] = "1"
                    sys.stdout.flush()
                    sys.stderr.flush()
                    if os.name == "nt":
                        # Windows has no exec: os.execve starts a new process and ends this
                        # one at once, so the caller saw an early exit and asked for a manual
                        # re-run (Athanor Win 2026-11-07). Wait for the child instead.
                        sys.exit(subprocess.run(
                            [sys.executable, str(updater_path)] + sys.argv[1:],
                            env=child_env,
                        ).returncode)
                    try:
                        os.execve(
                            sys.executable,
                            [sys.executable, str(updater_path)] + sys.argv[1:],
                            child_env,
                        )
                    except OSError as e:
                        # Exec failed: fall through to the historical exit 1
                        # rather than crashing with a traceback. The heal is
                        # still on disk, so the operator's re-run works.
                        print(
                            f"[self-heal] re-exec failed ({e}) -- the refreshed "
                            "updater IS on disk; re-run `make update-template` "
                            "to complete this update",
                            file=sys.stderr,
                        )
                if os.environ.get(_REEXEC_ENV) == "1":
                    not_finished = (
                        "the refreshed updater re-ran once and is still behind "
                        "the payload, so upstream changed during this update. "
                        "Run `make update-template` again."
                    )
                elif not disk_changed:
                    not_finished = (
                        "the updater was not replaced (withheld, pinned in "
                        ".agent/no-update, or locally modified), so the version "
                        "was held and a re-run will repeat this. To update it, "
                        "unpin it or run `python3 execution/update_template.py "
                        "--apply --force-path execution/update_template.py`."
                    )
                else:
                    not_finished = (
                        "this run replaced the updater itself but could not "
                        "re-run the new copy, so the version was held. Run "
                        "`make update-template` once more to complete it."
                    )
                print(
                    "UPDATE NOT FINISHED (exit 1 is expected here): "
                    + not_finished,
                    file=sys.stderr,
                )
                sys.exit(1)
            if not is_template_repo:
                sync_ok = run_post_apply_sync(Path.cwd())
            warn_gitignored_harness_files(manifest, source)
            # --allow-skips acknowledges CONTENT the operator knowingly keeps;
            # it may not mute a compromised write path (F4c-2 C12).
            if paths_refused:
                sys.exit(1)
            if not sync_ok:
                sys.exit(1)
            if (paths_withheld or paths_failed) and not args.allow_skips:
                sys.exit(1)

    finally:
        if fetched_tmpdir is not None:
            shutil.rmtree(fetched_tmpdir, ignore_errors=True)


# Set when the GitHub fetch failed and the run fell back to the local template/
# mirror. That mirror is whatever this workspace last received, so the run
# re-applies the release it already has: it must never read as an update
# (update-fallback-silent, 2026-11-20: five sessions were told to update).
_FETCH_FELL_BACK = False
FALLBACK_EXIT = 3


def _not_updated_line() -> str:
    try:
        have = (Path("template") / ".agent" / "version").read_text(encoding="utf-8").strip()
    except OSError:
        have = "unknown"
    return (
        f"NOT UPDATED: the GitHub fetch failed, so this run used the local "
        f"template/ copy ({have}), not the latest Athanor release. Fix gh auth or "
        "the network and re-run `make update-template`, or point it at an Athanor "
        "checkout: python3 execution/update_template.py --apply --source <path to Athanor>"
    )


if __name__ == "__main__":
    _console_safe_streams()
    # Digest taken BEFORE main() so the comparison spans the whole run,
    # including the overlay that may rewrite this very file partway through.
    # main() exits via sys.exit on most paths, so the check lives in `finally`
    # -- a warning that only printed on the fall-through path would miss every
    # run that matters.
    _source_before = _self_source_digest()
    try:
        main()
    finally:
        _warn_if_self_replaced(_source_before)
        if _FETCH_FELL_BACK:
            sys.stdout.flush()  # buffered stdout would otherwise land after this line
            print(_not_updated_line(), file=sys.stderr)
    if _FETCH_FELL_BACK:
        sys.exit(FALLBACK_EXIT)

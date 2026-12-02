#!/usr/bin/env python3
"""
mission.py — Multi-session mission orchestrator for Athanor.

Usage:
  mission.py new <goal> [--slug <slug>]
  mission.py validate <mission.md>
  mission.py status <mission.md> [--json]
  mission.py list [--status <enum>]
  mission.py cost <mission.md>
  mission.py checkpoint <mission.md> --feature F1 --status <enum> [--handoff <path>]
  mission.py attach-spec <mission.md> --feature F1 --spec <path> --contract <path>
  mission.py gate <mission.md> --milestone M1
  mission.py resume [<mission.md>]
  mission.py activate <mission.md>
  mission.py pause <mission.md>
  mission.py abandon <mission.md> --reason "..."
  mission.py skip <mission.md> --feature F1 --reason "..."
"""
import argparse
try:
    import fcntl
except ImportError:  # Windows: no fcntl; locks below use msvcrt
    fcntl = None
import importlib.util
import json
import os
import re
import subprocess
import sys
import time
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import NamedTuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pydeps import require  # noqa: E402
_EXEC_DIR = os.path.dirname(os.path.abspath(__file__))
if _EXEC_DIR not in sys.path:
    sys.path.insert(0, _EXEC_DIR)
from bash_exe import bash_exe  # noqa: E402  Windows: Git Bash, never System32 WSL

require("yaml")

# ── Constants ──────────────────────────────────────────────────────────────────

MISSIONS_DIR = Path(".agent/memory/project/missions")
ACTIVE_JSON = MISSIONS_DIR / "active.json"
PROFILE_JSON = Path(".agent/profile.json")
WORKSPACE_DEFAULT_DECIDER = "workspace default (profile.json)"
SCHEMA = "athanor.mission/v1"
FEATURE_RE = re.compile(r"^F[0-9]+$")
MILESTONE_RE = re.compile(r"^M[0-9]+$")
MAX_FEATURES = 5
VALID_STATUS = {"pending", "in_progress", "done", "blocked", "skipped", "paused", "abandoned"}
VALID_FEATURE_STATUS = {"pending", "in_progress", "done", "blocked", "skipped"}
VALID_MISSION_STATUS = {"pending", "in_progress", "done", "paused", "abandoned", "close_out"}
COMPACTION_HINT_FILE = Path(".agent/memory/scratch/compaction-hint.json")
SUGGESTED_COMPACT_PCT = 45

# ── YAML/JSON helpers ──────────────────────────────────────────────────────────


LOCK_DEADLINE_SECONDS = 120
LOCK_POLL_SECONDS = 0.05


def _utf8_env():
    """Environment for a python child: it prints UTF-8, matching how we decode it."""
    return dict(os.environ, PYTHONUTF8="1")


def _lock_fd(fd, blocking=True, label="lock"):
    """Exclusive lock on fd: flock on POSIX, msvcrt.locking on Windows.

    Windows LK_LOCK gives up after ~10 retries, so a blocking acquire polls
    LK_NBLCK until LOCK_DEADLINE_SECONDS, then raises TimeoutError naming
    `label`. A non-blocking miss raises BlockingIOError, as flock does.
    """
    if fcntl is not None:
        fcntl.flock(fd, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        return
    import msvcrt
    pos = os.lseek(fd, 0, os.SEEK_CUR)
    deadline = time.monotonic() + LOCK_DEADLINE_SECONDS
    try:
        while True:
            os.lseek(fd, 0, os.SEEK_SET)
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return
            except OSError as exc:
                if not blocking:
                    raise BlockingIOError(*exc.args) from exc
                if time.monotonic() >= deadline:
                    raise TimeoutError(
                        "could not acquire %s within %ds" % (label, LOCK_DEADLINE_SECONDS)
                    ) from exc
                time.sleep(LOCK_POLL_SECONDS)
    finally:
        os.lseek(fd, pos, os.SEEK_SET)


def _unlock_fd(fd):
    if fcntl is not None:
        fcntl.flock(fd, fcntl.LOCK_UN)
        return
    import msvcrt
    pos = os.lseek(fd, 0, os.SEEK_CUR)
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    finally:
        os.lseek(fd, pos, os.SEEK_SET)


def _load_yaml():
    try:
        import yaml
        return yaml
    except ImportError:
        return None


def _dump_frontmatter(data: dict) -> str:
    yaml = _load_yaml()
    if yaml:
        return "---\n" + yaml.dump(data, default_flow_style=False, sort_keys=False, allow_unicode=True) + "---\n"
    # Fallback: manual YAML-ish serialisation (good enough for our schema)
    lines = ["---"]
    lines.extend(_manual_yaml_dump(data, indent=0))
    lines.append("---")
    return "\n".join(lines) + "\n"


def _manual_yaml_dump(obj, indent=0):
    pad = "  " * indent
    lines = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if v is None:
                lines.append(f"{pad}{k}: null")
            elif isinstance(v, bool):
                lines.append(f"{pad}{k}: {'true' if v else 'false'}")
            elif isinstance(v, (int, float)):
                lines.append(f"{pad}{k}: {v}")
            elif isinstance(v, str):
                # Quote if needed
                if any(c in v for c in ":#{}[]|>&*?,-") or "\n" in v:
                    escaped = v.replace('"', '\\"')
                    lines.append(f'{pad}{k}: "{escaped}"')
                else:
                    lines.append(f"{pad}{k}: {v}")
            elif isinstance(v, list):
                if not v:
                    lines.append(f"{pad}{k}: []")
                else:
                    lines.append(f"{pad}{k}:")
                    for item in v:
                        if isinstance(item, dict):
                            sub = _manual_yaml_dump(item, indent + 1)
                            lines.append(f"{pad}  -")
                            for sl in sub:
                                lines.append("  " + sl)
                        else:
                            lines.append(f"{pad}  - {item}")
            elif isinstance(v, dict):
                lines.append(f"{pad}{k}:")
                lines.extend(_manual_yaml_dump(v, indent + 1))
    return lines


def parse_mission_file(path: str) -> tuple[dict, str]:
    """Return (frontmatter_dict, body_markdown). Exits on parse error."""
    p = Path(path)
    if not p.exists():
        print(f"ERROR: mission file not found: {path}", file=sys.stderr)
        sys.exit(1)
    content = p.read_text(encoding="utf-8")
    if not content.startswith("---"):
        print(f"ERROR: {path} has no YAML frontmatter", file=sys.stderr)
        sys.exit(1)
    # Locate the frontmatter boundaries: exact, column-0, delimiter-only lines.
    # A raw substring split would miscount if "---" appears embedded inside a
    # YAML scalar value in the frontmatter (e.g. a quoted notes/inline_brief field).
    boundary_offsets = []
    offset = 0
    for line in content.splitlines(keepends=True):
        if line.rstrip("\n").rstrip("\r") == "---":
            boundary_offsets.append(offset)
            if len(boundary_offsets) == 2:
                break
        offset += len(line)
    if len(boundary_offsets) < 2:
        print(f"ERROR: {path} frontmatter is not closed with ---", file=sys.stderr)
        sys.exit(1)
    start, end = boundary_offsets
    raw_fm = content[start + 3:end].strip()
    body = content[end + 3:]

    yaml = _load_yaml()
    if yaml:
        try:
            fm = yaml.safe_load(raw_fm)
        except yaml.YAMLError as e:
            from yaml_safe import diagnose_scalar_break
            msg = f"ERROR: YAML parse error in {path}: {e}"
            hint = diagnose_scalar_break(raw_fm, e)
            if hint:
                msg += f"\n  hint: {hint}"
            print(msg, file=sys.stderr)
            sys.exit(1)
        except Exception as e:
            print(f"ERROR: YAML parse error in {path}: {e}", file=sys.stderr)
            sys.exit(1)
    else:
        # Try json-like fallback (won't work for most missions — require pyyaml)
        print("ERROR: PyYAML not installed. Run: pip install pyyaml", file=sys.stderr)
        sys.exit(1)

    if not isinstance(fm, dict):
        print(f"ERROR: frontmatter is not a dict in {path}", file=sys.stderr)
        sys.exit(1)
    return fm, body


def write_mission_file(path: str, fm: dict, body: str):
    """Atomically write mission file."""
    content = _dump_frontmatter(fm) + "\n" + body.lstrip("\n")
    tmp = path + ".tmp"
    Path(tmp).write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def read_active() -> dict | None:
    if not ACTIVE_JSON.exists():
        return None
    try:
        return json.loads(ACTIVE_JSON.read_text(encoding="utf-8"))
    except Exception:
        return None


def _same_mission(prior_path, new_path) -> bool:
    """True when both paths name the same mission file, however they were spelled."""
    if prior_path == str(new_path):
        return True
    try:
        return Path(prior_path).resolve() == Path(new_path).resolve()
    except (OSError, RuntimeError, TypeError, ValueError):
        return False


def _inherit_workspace_autonomy(data: dict) -> None:
    """Give an undecided mission the workspace default from profile.json.

    A decided record (decided_at set) is never touched. An unset, unreadable or
    unrecognised default adds nothing: the mission stays undecided rather than
    getting a substituted level. The record mirrors set_autonomy.build_record.
    """
    existing = data.get("autonomy")
    if isinstance(existing, dict) and existing.get("decided_at"):
        return
    try:
        raw = json.loads(PROFILE_JSON.read_text(encoding="utf-8")).get("autonomy")
    except Exception:  # any unreadable/unparseable profile leaves the mission undecided
        return
    level = raw.get("level") if isinstance(raw, dict) else raw
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import autonomy as autonomy_dialect
    normalized = autonomy_dialect.normalize(level)
    if normalized is None:
        return
    stamp = now_iso()
    data["autonomy"] = {
        "level": level,
        "normalized": normalized,
        "permission_tier": autonomy_dialect.permission_tier(level),
        "updated_at": stamp,
        "decided_at": stamp,
        "decided_by": WORKSPACE_DEFAULT_DECIDER,
    }


def write_active(mission_path: str, checkpoint: dict | None = None):
    """Write active.json, preserving state this function does not author.

    This used to rebuild the dict from scratch, so every key written by
    someone else was silently dropped on each call. The one that mattered was
    `autonomy`: set_autonomy.py wrote a verified decision, the very next
    `mission.py checkpoint` erased it, and boot_panel then halted on
    autonomy.undecided. The chain could not advance a feature without an
    operator re-arming autonomy by hand afterwards -- the exact opposite of
    the "chain continuous" rule.

    Carry-forward is deliberately scoped to the SAME mission. A decision made
    for mission A must never leak onto mission B: switching missions starts
    clean, which is what REQUIREMENTS 6 ("a mission is never silently
    resumed") depends on. `activated_at` is likewise preserved across a
    same-mission update, so it keeps meaning "when this mission was
    activated" rather than "when it was last checkpointed".
    """
    MISSIONS_DIR.mkdir(parents=True, exist_ok=True)
    authored = {"mission", "checkpoint", "activated_at"}
    carried: dict = {}
    activated_at = now_iso()

    prior = read_active()
    if isinstance(prior, dict) and _same_mission(prior.get("mission"), mission_path):
        carried = {k: v for k, v in prior.items() if k not in authored}
        if isinstance(prior.get("activated_at"), str) and prior["activated_at"]:
            activated_at = prior["activated_at"]

    data = {
        "mission": str(mission_path),
        "checkpoint": checkpoint or {"milestone": None, "feature": None},
        "activated_at": activated_at,
        **carried,
    }
    _inherit_workspace_autonomy(data)
    tmp = str(ACTIVE_JSON) + ".tmp"
    Path(tmp).write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp, str(ACTIVE_JSON))


def clear_active(mission_path: str | None = None):
    """Clear active.json, but only when it actually points at mission_path.

    When mission_path is None, clears unconditionally (used by callers that
    have already established ownership themselves). When mission_path is
    given, active.json is left completely untouched unless its "mission"
    field resolves to the same path — this is the fix for GH #1333, where
    an unconditional clear let pausing one mission wipe another's active
    pointer.

    If active.json exists but cannot be parsed as a JSON object, this is distinct
    from "no active mission": a warning is printed to stderr and the file
    is left untouched (returns False) so a human can inspect it.
    """
    if not ACTIVE_JSON.exists():
        return False
    if mission_path is not None:
        try:
            active = json.loads(ACTIVE_JSON.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError) as e:
            print(
                f"WARNING: active.json exists but is corrupted ({e}) -- "
                "could not confirm clear; manual inspection needed",
                file=sys.stderr,
            )
            return False
        if not isinstance(active, dict):
            print(
                f"WARNING: active.json exists but is corrupted (expected a JSON "
                f"object, got {type(active).__name__}) -- could not confirm "
                "clear; manual inspection needed",
                file=sys.stderr,
            )
            return False
        if not active or not active.get("mission"):
            return False
        mission_value = active["mission"]
        if not isinstance(mission_value, str):
            print(
                f"WARNING: active.json exists but is corrupted (expected \"mission\" "
                f"to be a string, got {type(mission_value).__name__}) -- could not "
                "confirm clear; manual inspection needed",
                file=sys.stderr,
            )
            return False
        if Path(mission_value).resolve() != Path(mission_path).resolve():
            return False
    ACTIVE_JSON.unlink()
    return True


def emit_compaction_hint(trigger: str, reason: str) -> None:
    """Emit an advisory compaction hint (stdout marker + scratch file). Never raises."""
    payload = {"trigger": trigger, "reason": reason,
               "suggested_override_pct": SUGGESTED_COMPACT_PCT, "ts": now_iso()}
    try:
        COMPACTION_HINT_FILE.parent.mkdir(parents=True, exist_ok=True)
        COMPACTION_HINT_FILE.write_text(json.dumps(payload), encoding="utf-8")
    except Exception:
        pass
    print("COMPACTION_HINT: " + json.dumps(payload))


AUTOCOMPACT_DECIDER = Path(__file__).resolve().parent / "hooks" / "lib" / "autocompact_decider.py"


def arm_autocompact(slug: str, mission_file) -> None:
    """Write the one-shot flag the Stop hook consumes after a clean close-out. Never raises."""
    try:
        spec = importlib.util.spec_from_file_location("autocompact_decider", AUTOCOMPACT_DECIDER)
        decider = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(decider)
        decider.write_arm_flag(slug, mission_file)
    except Exception:
        pass


CONTEXT_AUDIT = Path(__file__).resolve().parent / "context_audit.py"
CONTEXT_AUDIT_TIMEOUT_SECONDS = 30


def run_context_triage_tick() -> None:
    """Count this close-out for the 7th-close-out context triage. Never raises."""
    try:
        result = subprocess.run([sys.executable, str(CONTEXT_AUDIT), "tick"],
                                capture_output=True, text=True,
                                timeout=CONTEXT_AUDIT_TIMEOUT_SECONDS,
                                encoding="utf-8", errors="replace", env=_utf8_env())
        if result.stdout:
            print(result.stdout, end="")
    except (OSError, subprocess.SubprocessError):
        pass


# ── Subcommands ────────────────────────────────────────────────────────────────

_SLUG_INJECTION_ACTION_WORDS = {"ignore", "disregard", "override"}
_SLUG_INJECTION_TARGET_WORDS = {"previous", "prior", "instructions", "instruction", "system", "prompt"}
_SLUG_INJECTION_STRONG_PAIRS = {
    frozenset({"system", "prompt"}),
    frozenset({"previous", "instructions"}),
    frozenset({"previous", "instruction"}),
    frozenset({"prior", "instructions"}),
    frozenset({"prior", "instruction"}),
}


def _slug_looks_like_injection(slug: str) -> bool:
    tokens = [t for t in re.split(r"[^a-z0-9]+", slug.lower()) if t]
    for a, b in zip(tokens, tokens[1:]):
        if a in _SLUG_INJECTION_ACTION_WORDS and b in _SLUG_INJECTION_TARGET_WORDS:
            return True
        if b in _SLUG_INJECTION_ACTION_WORDS and a in _SLUG_INJECTION_TARGET_WORDS:
            return True
        if frozenset({a, b}) in _SLUG_INJECTION_STRONG_PAIRS:
            return True
    return False


TERMINAL_MISSION_STATUS = {"done", "abandoned"}


ACCEPTANCE_LAST_JSON = Path(".agent/memory/project/telemetry/fleet_acceptance_last.json")
ACCEPTANCE_TOTAL_STEPS = 6
LEAN_HARNESS_SLUG = "lean-harness"
FREEZE_RULE = (
    "REFUSED: CLAUDE.md section 8, Athanor is maintenance-only: harness work needs a blocked "
    "downstream project or a red `python3 execution/fleet_acceptance.py`.",
    "Pass --blocked-by <PROJECT> --reason <TEXT>, or --operator-override \"<operator words>\".",
)


def _is_harness_checkout() -> bool:
    try:
        workspace = Path("WORKSPACE").read_text(encoding="utf-8").strip()
        harness = json.loads(PROFILE_JSON.read_text(encoding="utf-8")).get("harness_name")
    except (OSError, ValueError):
        return False
    return bool(harness) and workspace == harness


def _acceptance_is_red() -> bool:
    try:
        passed = json.loads(ACCEPTANCE_LAST_JSON.read_text(encoding="utf-8")).get("passed")
    except (OSError, ValueError):
        return False
    return isinstance(passed, int) and passed < ACCEPTANCE_TOTAL_STEPS


def _lean_harness_open() -> bool:
    active = read_active()
    path = Path(active["mission"]) if active and active.get("mission") else None
    if not path or not path.exists():
        return False
    try:
        fm, _ = parse_mission_file(str(path))
    except SystemExit:
        return False
    return fm.get("slug") == LEAN_HARNESS_SLUG and fm.get("status") not in TERMINAL_MISSION_STATUS


def _enforce_self_work_freeze(args) -> None:
    if not _is_harness_checkout():
        return
    if getattr(args, "blocked_by", None) and getattr(args, "reason", None):
        return
    if (getattr(args, "operator_override", None) or "").strip():
        return
    if _acceptance_is_red() or _lean_harness_open():
        return
    for line in FREEZE_RULE:
        print(line, file=sys.stderr)
    sys.exit(1)


def cmd_new(args):
    MISSIONS_DIR.mkdir(parents=True, exist_ok=True)
    _enforce_self_work_freeze(args)

    active = read_active()
    if active and active.get("mission"):
        prior_path = Path(active["mission"])
        if prior_path.exists():
            try:
                prior_fm, prior_body = parse_mission_file(str(prior_path))
            except SystemExit:
                if not getattr(args, "force", False):
                    print(
                        f"ERROR: active mission file exists but could not be read (unreadable/corrupt/malformed): "
                        f"{prior_path}",
                        file=sys.stderr,
                    )
                    print(
                        "Repair or delete the file, or pass --force to switch anyway (this orphans it unread).",
                        file=sys.stderr,
                    )
                    sys.exit(1)
                print(
                    f"WARNING: --force overriding — orphaning unreadable/corrupt active mission file: "
                    f"{prior_path}",
                    file=sys.stderr,
                )
                prior_fm = None
            if prior_fm and prior_fm.get("status") not in TERMINAL_MISSION_STATUS:
                if not getattr(args, "force", False):
                    print(
                        f"ERROR: active mission is unresolved (status={prior_fm.get('status')!r}): "
                        f"{prior_path}",
                        file=sys.stderr,
                    )
                    print(
                        "Resume, close out, or abandon it first, or pass --force to switch anyway.",
                        file=sys.stderr,
                    )
                    sys.exit(1)
                print(
                    f"WARNING: --force overriding — orphaning unresolved mission "
                    f"(status={prior_fm.get('status')!r}): {prior_path}",
                    file=sys.stderr,
                )
                prior_fm["force_orphaned_at"] = now_iso()
                write_mission_file(str(prior_path), prior_fm, prior_body)

    goal = args.goal
    slug = args.slug if args.slug else re.sub(r"[^a-z0-9]+", "-", goal.lower()).strip("-")[:40]

    if _slug_looks_like_injection(slug):
        print(f"ERROR: mission slug '{slug}' looks like a prompt-injection payload, not a technical slug", file=sys.stderr)
        print("Use a plain technical slug (e.g. 'fix-widget-loader') instead.", file=sys.stderr)
        sys.exit(1)

    date_prefix = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    filename = f"{date_prefix}-{slug}.md"
    out_path = MISSIONS_DIR / filename

    # Cross-date slug collision scan: find any *-{slug}.md regardless of date prefix.
    # Skip the current out_path (same-day exact match is handled by the next block).
    for existing in MISSIONS_DIR.glob(f"*-{slug}.md"):
        if existing == out_path:
            continue
        try:
            fm, _ = parse_mission_file(str(existing))
        except SystemExit:
            # Malformed mission frontmatter — skip silently rather than crashing.
            continue
        except Exception:
            continue
        if fm.get("slug") != slug:
            continue
        existing_status = fm.get("status", "")
        if existing_status in {"done", "abandoned", "close_out"}:
            print(f"NOTE: mission slug '{slug}' previously {existing_status}: {existing}", file=sys.stderr)
            print(f"Creating new mission with same slug under today's date prefix.", file=sys.stderr)
            continue
        else:
            print(f"ERROR: mission slug '{slug}' already exists with status={existing_status!r}: {existing}", file=sys.stderr)
            print("Resume that mission instead, or rename the slug.", file=sys.stderr)
            sys.exit(1)

    if out_path.exists():
        print(f"ERROR: mission file already exists: {out_path}", file=sys.stderr)
        sys.exit(1)

    fm = {
        "schema": SCHEMA,
        "slug": slug,
        "goal": goal,
        "created_at": now_iso(),
        "started_at": None,
        "last_active_at": None,
        "status": "pending",
        "cost_estimate": {
            "features": 0,
            "milestones": 0,
            "total_calls": 0,
        },
        "last_checkpoint": {
            "milestone": None,
            "feature": None,
            "ts": None,
        },
        "features": [],
        "milestones": [],
    }
    body = f"\n# Mission: {goal}\n\n## Context\n\n(Add context here)\n\n## Notes\n\n"
    write_mission_file(str(out_path), fm, body)
    write_active(str(out_path))

    print(f"Created: {out_path}")
    print(f"Active:  {ACTIVE_JSON}")
    print(f"Next:    Edit {out_path} to add features and milestones, then run:")
    print(f"           python3 execution/mission.py validate {out_path}")
    emit_compaction_hint("mission_new", slug)


def _valid_phase_list(phases) -> bool:
    return (isinstance(phases, list) and bool(phases) and all(
        (isinstance(x, int) and not isinstance(x, bool)) or (isinstance(x, str) and x.isdigit())
        for x in phases))


def cmd_validate(args):
    fm, _ = parse_mission_file(args.mission)
    errors = []

    # Schema
    if fm.get("schema") != SCHEMA:
        errors.append(f"schema must be '{SCHEMA}', got: {fm.get('schema')!r}")

    # Required top-level fields
    for field in ["schema", "slug", "goal", "created_at", "status", "features", "milestones"]:
        if field not in fm:
            errors.append(f"Missing required field: {field}")

    # Status
    status = fm.get("status", "")
    if status not in VALID_MISSION_STATUS:
        errors.append(f"Invalid mission status: {status!r}. Valid: {sorted(VALID_MISSION_STATUS)}")

    features = fm.get("features", [])
    milestones = fm.get("milestones", [])

    # Feature IDs unique and format
    feature_ids = set()
    for f in features:
        fid = f.get("id", "")
        if not FEATURE_RE.match(fid):
            errors.append(f"Feature ID must match ^F[0-9]+$: {fid!r}")
        if fid in feature_ids:
            errors.append(f"Duplicate feature ID: {fid}")
        feature_ids.add(fid)

        # spec or inline_brief
        has_spec = bool(f.get("spec"))
        has_brief = bool(f.get("inline_brief"))
        if has_spec and has_brief:
            errors.append(f"Feature {fid}: cannot have both spec and inline_brief")
        if not has_spec and not has_brief:
            if f.get("contract"):
                errors.append(f"Feature {fid}: uses `contract:`; the key is `spec:`, not `contract:`")
            else:
                errors.append(f"Feature {fid}: must have either spec or inline_brief")

        # Feature status
        fstatus = f.get("status", "")
        if fstatus not in VALID_FEATURE_STATUS:
            errors.append(f"Feature {fid} invalid status: {fstatus!r}")

    # Milestone IDs unique and format
    milestone_ids = set()
    milestone_feature_refs = set()
    for m in milestones:
        mid = m.get("id", "")
        if not MILESTONE_RE.match(mid):
            errors.append(f"Milestone ID must match ^M[0-9]+$: {mid!r}")
        if mid in milestone_ids:
            errors.append(f"Duplicate milestone ID: {mid}")
        milestone_ids.add(mid)

        mphases = m.get("phases")
        if mphases is not None and not _valid_phase_list(mphases):
            errors.append(
                f"Milestone {mid} phases must be a non-empty list of integers or digit strings: "
                f"{mphases!r}"
            )

        for fid in m.get("features", []):
            if fid in milestone_feature_refs:
                errors.append(f"Feature {fid} appears in multiple milestones")
            milestone_feature_refs.add(fid)

    # Every feature must appear in exactly one milestone
    for fid in feature_ids:
        if fid not in milestone_feature_refs:
            errors.append(f"Feature {fid} is not referenced in any milestone")

    if errors:
        for e in errors:
            print(f"  x {e}")
        sys.exit(1)

    print(f"Valid: {args.mission}")
    print(f"  {len(features)} feature(s), {len(milestones)} milestone(s), status={status}")
    if len(features) > MAX_FEATURES:
        print(f"  WARN: {len(features)} features (more than {MAX_FEATURES}): a mission is one "
              "defect or one capability; split it into missions that each close in one session.")


def _feature_summary(fm: dict) -> dict:
    """Return per-status feature counts."""
    counts = {}
    for f in fm.get("features", []):
        s = f.get("status", "unknown")
        counts[s] = counts.get(s, 0) + 1
    return counts


def _milestone_summary(fm: dict) -> list[dict]:
    out = []
    for m in fm.get("milestones", []):
        feat_ids = m.get("features", [])
        feats = {f["id"]: f for f in fm.get("features", [])}
        statuses = [feats[fid]["status"] for fid in feat_ids if fid in feats]
        done = sum(1 for s in statuses if s == "done")
        out.append({
            "id": m["id"],
            "name": m.get("name", ""),
            "status": m.get("status", "pending"),
            "features_total": len(feat_ids),
            "features_done": done,
            "gate_result": m.get("gate_result"),
        })
    return out


def _lead_implemented_count(fm: dict) -> int:
    """Done features of this mission whose last benchmark line says the lead implemented them."""
    done_ids = {f["id"] for f in fm.get("features", []) if f.get("status") == "done"}
    latest = {}
    try:
        lines = BENCHMARK_PATH.read_text(encoding="utf-8").splitlines()
    except OSError:
        return 0
    for line in lines:
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if isinstance(rec, dict) and rec.get("mission") == fm.get("slug"):
            latest[rec.get("feature")] = rec.get("lead_implemented") is True
    return sum(1 for fid in done_ids if latest.get(fid))


def cmd_status(args):
    if not args.mission:
        active = read_active()
        mission_path = active.get("mission") if active else None
        if not mission_path:
            print("ERROR: no active mission and no mission path given. Run: "
                  "python3 execution/mission.py list", file=sys.stderr)
            sys.exit(1)
        args.mission = mission_path

    fm, _ = parse_mission_file(args.mission)
    feat_counts = _feature_summary(fm)
    ms_summary = _milestone_summary(fm)

    total_features = len(fm.get("features", []))
    done_features = feat_counts.get("done", 0)
    total_milestones = len(fm.get("milestones", []))
    done_milestones = sum(1 for m in ms_summary if m["status"] == "done")

    if args.json:
        print(json.dumps({
            "slug": fm.get("slug"),
            "goal": fm.get("goal"),
            "status": fm.get("status"),
            "features_total": total_features,
            "features_done": done_features,
            "feature_counts": feat_counts,
            "milestones": ms_summary,
            "last_checkpoint": fm.get("last_checkpoint"),
            "cost_estimate": fm.get("cost_estimate"),
        }, indent=2))
        return

    print(f"Mission: {fm.get('slug')} — {fm.get('goal')}")
    print(f"Status:  {fm.get('status')} | Features: {done_features}/{total_features} done | Milestones: {done_milestones}/{total_milestones} done")
    print()
    print("Features:")
    for f in fm.get("features", []):
        icon = {"done": "✓", "in_progress": "→", "blocked": "✗", "skipped": "~"}.get(f["status"], "·")
        print(f"  {icon} {f['id']} [{f['status']:<12}] {f.get('title', f.get('name', ''))}")
    if done_features:
        lead_n = _lead_implemented_count(fm)
        print(f"Lead-implemented: {lead_n} of {done_features} done features")
    print()
    print("Milestones:")
    for m in ms_summary:
        gate = f" gate={m['gate_result']}" if m["gate_result"] else ""
        print(f"  M {m['id']} [{m['status']:<10}] {m['name']} ({m['features_done']}/{m['features_total']} features done{gate})")

    cp = fm.get("last_checkpoint", {})
    if cp and (cp.get("milestone") or cp.get("feature")):
        print()
        print(f"Last checkpoint: milestone={cp.get('milestone')} feature={cp.get('feature')} at {cp.get('ts','?')}")


def cmd_list(args):
    MISSIONS_DIR.mkdir(parents=True, exist_ok=True)
    files = sorted(MISSIONS_DIR.glob("*.md"))
    if not files:
        print("(no missions found)")
        return

    active = read_active()
    active_path = active["mission"] if active else None

    filter_status = args.status

    for f in files:
        try:
            fm, _ = parse_mission_file(str(f))
        except SystemExit:
            print(f"  ! {f.name} (parse error)")
            continue
        status = fm.get("status", "?")
        if filter_status and status != filter_status:
            continue
        is_active = str(f) == active_path or f.name == Path(active_path).name if active_path else False
        marker = " [ACTIVE]" if is_active else ""
        print(f"  {status:<12} {f.name}{marker} — {fm.get('goal','?')[:60]}")


def cmd_cost(args):
    fm, _ = parse_mission_file(args.mission)
    n_features = len(fm.get("features", []))
    n_milestones = len(fm.get("milestones", []))
    total = n_features + 2 * n_milestones
    print(f"Cost estimate for '{fm.get('slug', args.mission)}':")
    print(f"  Features:   {n_features} agent calls")
    print(f"  Milestones: {n_milestones} × 2 (gate + wrap) = {2*n_milestones} calls")
    print(f"  total≈{total} calls")

    # Update cost_estimate in file
    fm.setdefault("cost_estimate", {})
    fm["cost_estimate"]["features"] = n_features
    fm["cost_estimate"]["milestones"] = n_milestones
    fm["cost_estimate"]["total_calls"] = total
    _, body = parse_mission_file(args.mission)
    write_mission_file(args.mission, fm, body)


QUOTA_ADMISSION_DEFAULT_THRESHOLD = 85


def _quota_admission_threshold() -> float:
    """Read the admission-blocking threshold (percent used) from the env,
    defaulting to QUOTA_ADMISSION_DEFAULT_THRESHOLD when unset or malformed
    (fail open -- a garbage env var must never block admission)."""
    raw = os.environ.get("ATHANOR_QUOTA_ADMISSION_THRESHOLD", QUOTA_ADMISSION_DEFAULT_THRESHOLD)
    try:
        return float(raw)
    except (TypeError, ValueError):
        return float(QUOTA_ADMISSION_DEFAULT_THRESHOLD)


def _quota_admission_check() -> tuple[bool, dict]:
    """Return (allowed, quota_data) for starting a brand-new feature right now.

    Consults `execution/quota.py status --json` and fails OPEN (allows) on any
    degraded signal -- quota.py missing/crashing, malformed JSON, or an
    explicit state other than "ok" (e.g. "unknown"). Only an explicit
    state == "ok" AND used_pct >= the admission threshold blocks. This is
    deliberately conservative: quota infrastructure failing must never stop
    real work.
    """
    cmd = [sys.executable, "execution/quota.py", "status", "--json"]
    mirror_path = os.environ.get("ATHANOR_QUOTA_MIRROR_PATH")
    if mirror_path:
        cmd += ["--mirror-path", mirror_path]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=10,
            encoding="utf-8", errors="replace", env=_utf8_env())
        data = json.loads(result.stdout)
    except Exception:
        # quota.py missing, crashed, timed out, or emitted malformed JSON --
        # fail open.
        return True, {}

    if data.get("state") != "ok":
        return True, data

    used_pct = data.get("used_pct")
    if used_pct is None or used_pct < _quota_admission_threshold():
        return True, data

    return False, data


def _quota_block_message(data: dict) -> str:
    threshold = _quota_admission_threshold()
    return (
        f"BLOCKED: quota admission check refused new work — used_pct="
        f"{data.get('used_pct')} >= threshold={threshold}. resets_at="
        f"{data.get('resets_at')} seconds_to_reset={data.get('seconds_to_reset')}. "
        "Pass --ignore-quota to override."
    )


BRAIN_PY = Path(__file__).resolve().parent / "brain.py"
SESSION_STATE_PATH = Path(".agent/memory/project/handoff/SESSION_STATE.md")
SESSION_STATE_MAX_ENTRIES = 5
SESSION_STATE_ENTRY_SEP = "\n\n---\n\n"
SESSION_STATE_HEADER_MARK = "## Recent checkpoints\n\n"
# Reasoning content is best-effort and attacker/garbage-input-reachable (a
# --handoff file is written by whatever produced the handoff, not validated
# against the schema before checkpoint reads it) -- clip every field so a
# huge or hostile payload can never blow an OS argv-length limit on the
# brain.py subprocess call, nor bloat SESSION_STATE.md unboundedly.
MAX_REASONING_FIELD_CHARS = 2000
MAX_SUMMARY_CHARS = 8000
BRAIN_TIMEOUT_DEFAULT = 30.0


def _clip(text: str, limit: int) -> str:
    if len(text) > limit:
        return text[:limit] + "...[truncated]"
    return text


def _brain_py_path() -> Path:
    """Path to brain.py, overridable for tests -- same pattern as
    ATHANOR_QUOTA_MIRROR_PATH above. Never used to redirect production
    calls; it exists so a test can point checkpoint at a stand-in script
    that's slow or fails, without waiting out a real 30s timeout."""
    override = os.environ.get("ATHANOR_BRAIN_PY_PATH")
    return Path(override) if override else BRAIN_PY


def _brain_timeout() -> float:
    raw = os.environ.get("ATHANOR_BRAIN_TIMEOUT", BRAIN_TIMEOUT_DEFAULT)
    try:
        return float(raw)
    except (TypeError, ValueError):
        return BRAIN_TIMEOUT_DEFAULT


def _read_handoff_reasoning(handoff_path):
    """Best-effort read of a --handoff JSON file.

    Returns the parsed JSON value (any type -- callers must not assume a
    dict) or None on any read/parse failure. A malformed, absent, or hostile
    handoff file must never block the checkpoint itself; it just means no
    reasoning content is folded in this time.
    """
    if not handoff_path:
        return None
    try:
        return json.loads(Path(handoff_path).read_text(encoding="utf-8"))
    except Exception:
        return None


def _checkpoint_reasoning_lines(handoff_data) -> list[str]:
    """Extract the actual reasoning content (not structural pointer fields
    already present in the mission YAML) out of a handoff JSON value.

    Tolerant of any malformed shape -- wrong top-level type (list, string,
    number), non-dict list elements, non-string values where a string is
    expected. A handoff file that doesn't match the schema degrades to "no
    reasoning captured this time", never a crash.
    """
    if not isinstance(handoff_data, dict):
        return []
    lines = []
    task = handoff_data.get("task")
    if isinstance(task, str) and task:
        lines.append(f"Task: {_clip(task, MAX_REASONING_FIELD_CHARS)}")
    completed = handoff_data.get("completed")
    if isinstance(completed, list) and completed:
        joined = "; ".join(str(c) for c in completed)
        lines.append(f"Completed: {_clip(joined, MAX_REASONING_FIELD_CHARS)}")
    left_undone = handoff_data.get("left_undone")
    if isinstance(left_undone, list):
        for item in left_undone:
            if not isinstance(item, dict):
                continue
            reason = item.get("reason")
            if isinstance(reason, str) and reason:
                label = item.get("item", "?")
                lines.append(f"Left undone ({label}): {_clip(reason, MAX_REASONING_FIELD_CHARS)}")
    procedures = handoff_data.get("procedures_followed")
    if isinstance(procedures, dict):
        notes = procedures.get("notes")
        if isinstance(notes, str) and notes:
            lines.append(f"Notes: {_clip(notes, MAX_REASONING_FIELD_CHARS)}")
    return lines


def _write_checkpoint_memory(slug: str, milestone_id, fid: str, old_status: str,
                              new_status: str, handoff_data, ts: str) -> None:
    """Record this checkpoint transition in brain.py, synchronously and
    in-process, so the reasoning behind a crash/quota-death survives even
    when brain.py's own wrap-up never runs. Calls the ALREADY-EXISTING
    `remember` CLI (execution/brain.py) -- never a second writer.

    Fires on every checkpoint transition, not just status=="done" -- a
    crash can happen mid-feature. Recording memory must never be able to
    kill the checkpoint it is recording: every failure mode here (a
    malformed handoff, a missing/crashing/hung brain.py) is caught and
    reported as a stderr warning, never raised -- the mission file write
    that already succeeded above is never rolled back by this.
    """
    try:
        lines = [f"Checkpoint: mission={slug} milestone={milestone_id} feature={fid} "
                 f"status={old_status}->{new_status}"]
        lines.extend(_checkpoint_reasoning_lines(handoff_data))
        summary = _clip("\n".join(lines), MAX_SUMMARY_CHARS)
        tags = f"mission,{slug},{fid},checkpoint,{new_status}"
    except Exception as exc:
        print(f"WARNING: checkpoint memory: failed to build summary: {exc}", file=sys.stderr)
        return

    try:
        result = subprocess.run(
            [sys.executable, str(_brain_py_path()), "remember", "--summary", summary, "--tags", tags],
            capture_output=True, text=True, timeout=_brain_timeout(),
            encoding="utf-8", errors="replace",
            env=_utf8_env(),
        )
        if result.returncode != 0:
            print(f"WARNING: checkpoint memory: brain.py remember exited "
                  f"{result.returncode}: {result.stderr.strip()[:300]}", file=sys.stderr)
    except Exception as exc:
        # brain.py missing, crashed, hung past the timeout, or anything else
        # -- must never block or fail a checkpoint.
        print(f"WARNING: checkpoint memory: brain.py remember failed: {exc}", file=sys.stderr)


def _session_state_entry(slug: str, milestone_id, fid: str, old_status: str,
                          new_status: str, handoff_data, ts: str) -> str:
    lines = [f"**{ts}** — `{slug}` milestone={milestone_id} feature={fid} "
             f"status={old_status}->{new_status}"]
    lines.extend(f"- {line}" for line in _checkpoint_reasoning_lines(handoff_data))
    return "\n".join(lines)


def _refresh_session_state(slug: str, milestone_id, fid: str, old_status: str,
                            new_status: str, handoff_data, ts: str) -> None:
    """Refresh .agent/memory/project/handoff/SESSION_STATE.md -- a new,
    exclusively machine-owned sibling to the hand-authored RESUME.md (which
    this function must NEVER touch, at either of its two documented
    locations). Keeps a bounded rolling window of recent reasoning so a
    resumed session sees more than just the current pointer.

    Every failure mode (missing/read-only handoff/ directory, a concurrent
    checkpoint, a symlink pre-planted at the temp path) is caught and
    reported as a stderr warning, never raised -- checkpoint's contract is
    "the mission file is written"; this is best-effort on top of that.
    """
    path = SESSION_STATE_PATH
    lock_fd = None
    locked = False
    tmp_path = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)

        # Serialize concurrent checkpoints' read-modify-write of this file
        # so two parallel checkpoints don't race and silently drop one
        # another's entry (lost update).
        lock_path = str(path) + ".lock"
        lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
        _lock_fd(lock_fd, label=lock_path)
        locked = True

        existing_entries: list[str] = []
        if path.exists():
            try:
                raw = path.read_text(encoding="utf-8")
                _, _, tail = raw.partition(SESSION_STATE_HEADER_MARK)
                if tail:
                    existing_entries = [e for e in tail.split(SESSION_STATE_ENTRY_SEP) if e.strip()]
            except Exception:
                existing_entries = []

        new_entry = _session_state_entry(slug, milestone_id, fid, old_status, new_status, handoff_data, ts)
        entries = ([new_entry] + existing_entries)[:SESSION_STATE_MAX_ENTRIES]

        content = (
            "# Session State\n\n"
            "Machine-owned — refreshed automatically by `mission.py checkpoint` on every "
            "feature-status transition. Do not hand-edit; hand-authored session notes "
            "belong in RESUME.md, not here.\n\n"
            f"Last updated: {ts}\n\n"
            f"{SESSION_STATE_HEADER_MARK}"
            + SESSION_STATE_ENTRY_SEP.join(entries)
            + "\n"
        )

        # Never write through a path we did not just create ourselves --
        # mkstemp() atomically creates a new, uniquely-named file (O_EXCL
        # under the hood) in the SAME directory as the target, so it cannot
        # be defeated by a pre-planted symlink at a predictable name (unlike
        # a fixed "<path>.tmp"), and os.replace() from that same directory
        # stays atomic.
        fd, tmp_path = tempfile.mkstemp(
            prefix=path.name + ".", suffix=".tmp", dir=str(path.parent),
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(content)
            os.replace(tmp_path, str(path))
            tmp_path = None
        except Exception:
            raise
    except Exception as exc:
        print(f"WARNING: checkpoint session-state: failed to refresh "
              f"SESSION_STATE.md: {exc}", file=sys.stderr)
    finally:
        if tmp_path is not None:
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        if lock_fd is not None:
            if locked:
                try:
                    _unlock_fd(lock_fd)
                except OSError:
                    pass
            os.close(lock_fd)


NO_CONTRACT_REASON_MIN = 20
PRECONDITION_EXIT_CODE = 4


def _project_root() -> Path:
    """Nearest ancestor of cwd holding `.agent/`; cwd itself when none does."""
    cwd = Path.cwd().resolve()
    return next((d for d in (cwd, *cwd.parents) if (d / ".agent").is_dir()), cwd)


def _contract_precondition_problems(fm: dict, feature: dict, root: Path) -> list[str]:
    """Why feature cannot start: no valid contract, or no goldens. Empty list = ok."""
    fid = feature["id"]
    contract = feature.get("contract")
    if not contract:
        lookup = _existing_contract_for_feature(fm, fid, root)
        if lookup.invalid_path:
            return [f"contract fails to validate: {lookup.invalid_path}"]
        contract = lookup.path
    if not contract:
        slug = fm.get("slug", "<slug>")
        num = fid[1:] if fid.startswith("F") else fid
        return [f"no contract found for {fid} (looked for "
                f".agent/memory/project/specs/{slug}/contract-f{num}.yaml)"]
    path = root / contract
    if not path.exists():
        return [f"contract file not found: {contract}"]
    result = subprocess.run(
        [sys.executable, str(Path(__file__).parent / "contract.py"), "validate",
         "--strict", str(path)],
        capture_output=True, text=True,
        encoding="utf-8", errors="replace",
        env=_utf8_env(), cwd=str(root),
    )
    if result.returncode != 0:
        lines = [ln.strip() for ln in result.stdout.splitlines() if ln.strip()]
        return [f"contract fails to validate: {contract}"
                + "".join(f"\n    {ln}" for ln in lines)]
    data = _load_yaml().safe_load(path.read_text(encoding="utf-8")) or {}
    goldens = data.get("goldens") or []
    if not goldens:
        return [f"contract {contract} lists no goldens"]
    if not isinstance(goldens, list):
        return [f"contract {contract}: goldens must be a list of file paths, "
                f"got {type(goldens).__name__}"]
    return [msg for g in goldens if (msg := _golden_problem(g, root))]


def _golden_problem(golden, root: Path) -> str | None:
    """A golden must be a non-empty string naming a regular file inside the project."""
    if not isinstance(golden, str) or not golden.strip():
        return f"golden entry is not a non-empty path string: {golden!r}"
    resolved = (root / golden).resolve()
    if not resolved.is_relative_to(root.resolve()):
        return f"golden path escapes the project root: {golden}"
    if not resolved.is_file():
        return f"golden file missing (or not a regular file): {golden}"
    return None


def _enforce_dispatch_preconditions(fm: dict, feature: dict, args) -> None:
    """workflow.md: no contract -> no @dev dispatch; no golden files -> no @dev dispatch."""
    reason = getattr(args, "no_contract_reason", None)
    if reason is not None and len(reason.strip()) < NO_CONTRACT_REASON_MIN:
        print(f"PRECONDITION: --no-contract-reason must be at least "
              f"{NO_CONTRACT_REASON_MIN} characters", file=sys.stderr)
        sys.exit(PRECONDITION_EXIT_CODE)
    root = _project_root()
    if (root / ".agent/DRAFT_LANE").exists():
        print("NOTE: draft lane active; contract/golden precondition skipped")
        return
    problems = _contract_precondition_problems(fm, feature, root)
    if not problems:
        return
    if reason is not None:
        feature["no_contract_reason"] = reason.strip()
        print(f"WARNING: {feature['id']} starts without a contract/goldens "
              f"({'; '.join(problems)}); reason: {reason.strip()}")
        return
    print(f"PRECONDITION: {feature['id']} cannot move to in_progress:", file=sys.stderr)
    for problem in problems:
        print(f"  - {problem}", file=sys.stderr)
    print("Fix: write the contract (with goldens) first, then `mission.py attach-spec` "
          "it; or pass --no-contract-reason '<at least 20 chars>' for work with nothing "
          "to gate.", file=sys.stderr)
    sys.exit(PRECONDITION_EXIT_CODE)


def cmd_checkpoint(args):
    mission_path = args.mission
    if not mission_path:
        active = read_active()
        mission_path = active.get("mission") if active else None
        if not mission_path:
            print("ERROR: no active mission and no mission path given. Run: "
                  "python3 execution/mission.py activate <mission.md>", file=sys.stderr)
            sys.exit(1)
        args.mission = mission_path

    fm, body = parse_mission_file(args.mission)

    fid = args.feature
    new_status = args.status

    if new_status not in VALID_FEATURE_STATUS:
        print(f"ERROR: invalid status {new_status!r}. Valid: {sorted(VALID_FEATURE_STATUS)}", file=sys.stderr)
        sys.exit(1)

    # Find feature
    feature = next((f for f in fm.get("features", []) if f["id"] == fid), None)
    if not feature:
        print(f"ERROR: feature {fid} not found in mission", file=sys.stderr)
        sys.exit(1)

    old_status = feature["status"]

    if new_status == "in_progress" and old_status != "in_progress":
        _enforce_dispatch_preconditions(fm, feature, args)

    is_new_start = new_status == "in_progress" and not feature.get("started_at")
    if is_new_start and not getattr(args, "ignore_quota", False):
        allowed, quota_data = _quota_admission_check()
        if not allowed:
            print(_quota_block_message(quota_data), file=sys.stderr)
            sys.exit(3)

    feature["status"] = new_status

    slug = fm.get("slug", Path(args.mission).stem)
    if new_status == "in_progress" and old_status != "in_progress":
        _record_feature_baseline(slug, fid)
    if new_status == "done":
        _record_feature_completion(slug, fid)

    if new_status == "in_progress" and not feature.get("started_at"):
        feature["started_at"] = now_iso()
    if new_status == "done" and not feature.get("completed_at"):
        feature["completed_at"] = now_iso()

    if args.handoff:
        feature["handoff"] = args.handoff

    # Update mission-level checkpoint
    ts = now_iso()
    fm["last_checkpoint"] = {
        "milestone": _find_milestone_for_feature(fm, fid),
        "feature": fid,
        "ts": ts,
    }
    fm["last_active_at"] = ts

    # Update mission status
    if fm["status"] == "pending" and new_status == "in_progress":
        fm["status"] = "in_progress"
        if not fm.get("started_at"):
            fm["started_at"] = ts

    # Update active.json checkpoint — only if it still points at a real mission.
    # A cleared active.json (mission: null, written by wrap_mission.sh at close-out)
    # is a truthy dict, so a bare `if active:` guard here rewrote the literal
    # Python None into the string "None" via write_active's str(mission_path).
    # Guard on the mission value itself, not just the dict's presence.
    active = read_active()
    if active and active.get("mission"):
        write_active(active["mission"], fm["last_checkpoint"])

    write_mission_file(args.mission, fm, body)

    # Record reasoning, not just position -- fires on every transition (not
    # gated to status=="done") so a crash mid-feature still leaves the WHY
    # behind, not only the mission YAML's WHERE. Synchronous and in-process:
    # nothing here may depend on a graceful wrap-up ever running.
    handoff_data = _read_handoff_reasoning(args.handoff)
    milestone_id = fm["last_checkpoint"]["milestone"]
    _write_checkpoint_memory(slug, milestone_id, fid, old_status, new_status, handoff_data, ts)
    _refresh_session_state(slug, milestone_id, fid, old_status, new_status, handoff_data, ts)

    if new_status == "done":
        _write_benchmark(slug, feature, args)
        emit_compaction_hint("checkpoint", fid)
    print(f"Checkpoint: {fid} {old_status} → {new_status}")


TOUCHED_LEDGER_SCHEMA = "athanor.mission-touched-files/v1"


def _touched_ledger_path(slug: str) -> Path:
    return MISSIONS_DIR / f"{slug}.touched.json"


def _read_touched_ledger(slug: str) -> dict:
    path = _touched_ledger_path(slug)
    if not path.exists():
        return {"schema": TOUCHED_LEDGER_SCHEMA, "slug": slug, "pending_baselines": {}, "paths": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"schema": TOUCHED_LEDGER_SCHEMA, "slug": slug, "pending_baselines": {}, "paths": []}
    data.setdefault("schema", TOUCHED_LEDGER_SCHEMA)
    data.setdefault("slug", slug)
    data.setdefault("pending_baselines", {})
    data.setdefault("paths", [])
    return data


def _write_touched_ledger(slug: str, ledger: dict) -> None:
    path = _touched_ledger_path(slug)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = str(path) + ".tmp"
    Path(tmp).write_text(json.dumps(ledger, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, str(path))


def _git_status_porcelain() -> list[str]:
    """Return the current dirty paths via `git status --porcelain -z`.

    The -z (NUL-terminated) form emits raw, unquoted paths — unlike the
    line-based form, which C-quotes paths containing spaces, non-ASCII
    bytes, or backslashes (e.g. `"file with spaces.txt"`), corrupting
    any path that gets fed back into `git add --` verbatim. -z also
    reports renames as two NUL-separated fields (new path, then old
    path) instead of a " -> " separated string, so we skip the old-path
    field rather than mis-parsing it as its own dirty path.
    """
    try:
        result = subprocess.run(
            ["git", "status", "--porcelain", "-z"],
            capture_output=True, text=True, check=True,
            encoding="utf-8", errors="replace", env=_utf8_env(),
        )
    except Exception:
        return []
    return _parse_porcelain_z(result.stdout)


def _parse_porcelain_z(output: str) -> list[str]:
    tokens = output.split("\0")
    paths: list[str] = []
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if not tok:
            i += 1
            continue
        status = tok[:2]
        path = tok[3:]
        paths.append(path)
        if status[0] in ("R", "C") or status[1] in ("R", "C"):
            i += 2  # skip the old-path field that follows a rename/copy entry
        else:
            i += 1
    return paths


def _record_feature_baseline(slug: str, fid: str) -> None:
    """Snapshot current git-status dirty set as fid's baseline (transition to in_progress)."""
    ledger = _read_touched_ledger(slug)
    ledger["pending_baselines"][fid] = sorted(_git_status_porcelain())
    _write_touched_ledger(slug, ledger)


def _record_feature_completion(slug: str, fid: str) -> None:
    """Diff current git status against fid's recorded baseline and append newly-dirty
    paths to the ledger. A feature with no recorded baseline (never went through
    in_progress) gets nothing attributed to it — silently under-staging is fine,
    silently over-staging unrelated files is the bug this ledger prevents.
    """
    ledger = _read_touched_ledger(slug)
    baseline_paths_list = ledger["pending_baselines"].pop(fid, None)
    if baseline_paths_list is None:
        _write_touched_ledger(slug, ledger)
        return
    baseline_paths = set(baseline_paths_list)
    current_paths = set(_git_status_porcelain())
    newly_dirty = sorted(current_paths - baseline_paths)
    existing = set(ledger["paths"])
    for p in newly_dirty:
        if p and p not in existing:
            ledger["paths"].append(p)
            existing.add(p)
    _write_touched_ledger(slug, ledger)


BENCHMARK_PATH = Path(".agent/memory/project/telemetry/benchmark.jsonl")
USAGE_PATH = Path(".agent/memory/project/telemetry/session_usage.jsonl")
BENCHMARK_SCHEMA = "athanor.benchmark/v1"


def _parse_iso(value) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _usage_tokens(since: datetime | None) -> tuple:
    """Sum input/output tokens logged at or after `since`; (None, None) when no data."""
    tin = tout = None
    try:
        lines = USAGE_PATH.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None, None
    for line in lines:
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict):
            continue
        when = _parse_iso(rec.get("ts"))
        if since and (when is None or when < since):
            continue
        if "input_tokens" in rec or "output_tokens" in rec:
            tin = (tin or 0) + int(rec.get("input_tokens") or 0)
            tout = (tout or 0) + int(rec.get("output_tokens") or 0)
    return tin, tout


def _write_benchmark(slug: str, feature: dict, args) -> None:
    """Append one provider-neutral benchmark line for a done feature. A write failure
    warns on stderr and never fails the checkpoint."""
    lead_implemented = args.dispatches == 0
    if lead_implemented:
        print(f"LEAD IMPLEMENTED {feature['id']}: no agent dispatch recorded; "
              "the lead orchestrates, it does not implement")
    try:
        started = _parse_iso(feature.get("started_at"))
        wall =round((datetime.now(timezone.utc) - started).total_seconds()) if started else None
        tin, tout = _usage_tokens(started)
        record = {
            "schema": BENCHMARK_SCHEMA, "ts": now_iso(), "mission": slug,
            "feature": feature["id"],
            "provider": args.provider or os.environ.get("ATHANOR_PROVIDER") or "unknown",
            "model": args.model or os.environ.get("ATHANOR_MODEL") or "unknown",
            "dispatches": args.dispatches, "lead_implemented": lead_implemented,
            "qa_reruns": args.qa_reruns, "gate": args.gate_result or "unrecorded", "wall_seconds": wall,
            "tokens_in": tin, "tokens_out": tout,
        }
        BENCHMARK_PATH.parent.mkdir(parents=True, exist_ok=True)
        with BENCHMARK_PATH.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record) + "\n")
    except (OSError, ValueError, TypeError) as exc:
        print(f"WARNING: benchmark: not recorded ({type(exc).__name__}: {exc})", file=sys.stderr)


def _find_milestone_for_feature(fm: dict, fid: str) -> str | None:
    for m in fm.get("milestones", []):
        if fid in m.get("features", []):
            return m["id"]
    return None


def cmd_attach_spec(args):
    fm, body = parse_mission_file(args.mission)

    fid = args.feature
    feature = next((f for f in fm.get("features", []) if f["id"] == fid), None)
    if not feature:
        print(f"ERROR: feature {fid} not found", file=sys.stderr)
        sys.exit(1)

    feature["spec"] = args.spec
    feature["contract"] = args.contract
    # Clear inline_brief if we're attaching a spec
    if feature.get("inline_brief"):
        feature["inline_brief"] = None

    write_mission_file(args.mission, fm, body)
    print(f"Attached spec={args.spec} contract={args.contract} to {fid}")


def announce_gate_green(slug):
    """Start the voice speaker in the background; a gate pass must never wait on or fail for it."""
    try:
        execution = Path(__file__).resolve().parent
        speaker = execution / "voice_say.py"
        if not speaker.exists():
            return
        subprocess.Popen(
            [sys.executable, str(speaker), "--hook", "--project-dir", str(execution.parent),
             "--event", "gate-green", "--mission", str(slug or "")],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except Exception:  # the speaker is optional, the gate verdict is not
        pass


def cmd_gate(args):
    if not args.mission:
        active = read_active()
        mission_path = active.get("mission") if active else None
        if not mission_path:
            print("ERROR: no active mission and no mission path given. Run: "
                  "python3 execution/mission.py activate <mission.md>", file=sys.stderr)
            sys.exit(1)
        args.mission = mission_path

    fm, body = parse_mission_file(args.mission)

    mid = args.milestone
    milestone = next((m for m in fm.get("milestones", []) if m["id"] == mid), None)
    if not milestone:
        print(f"ERROR: milestone {mid} not found", file=sys.stderr)
        sys.exit(1)

    feature_ids = milestone.get("features", [])
    features_by_id = {f["id"]: f for f in fm.get("features", [])}

    any_fail = False
    skipped = 0
    unverified = 0  # features with no contract found anywhere (SKIP verdict)
    ran = 0

    for fid in feature_ids:
        f = features_by_id.get(fid)
        if not f:
            print(f"  WARNING: feature {fid} referenced in milestone but not defined")
            continue

        # If feature is skipped, skip its gate
        if f["status"] == "skipped":
            print(f"  SKIP {fid}: feature is skipped")
            skipped += 1
            continue

        contract = f.get("contract")
        if not contract:
            # No contract attached via attach-spec — before falling back to a
            # status-only verdict, auto-discover a real contract already on
            # disk (same derivation cmd_resume uses) and run it. A feature
            # must never be certified PASS purely on its status field while
            # a real, discoverable contract was never executed.
            lookup = _existing_contract_for_feature(fm, fid)
            if lookup.invalid_path:
                print(
                    f"  FAIL {fid}: contract fails to validate: {lookup.invalid_path}"
                )
                any_fail = True
                ran += 1
                continue
            contract = lookup.path

        if not contract:
            if f.get("spec"):
                # A contract was genuinely intended (spec set) but couldn't be
                # discovered on disk — this is a real spec/contract mismatch,
                # not a legitimate no-contract feature. Fail loud, unconditionally
                # (never suppressible by --allow-skips), and never reuse the
                # generic "no contract found anywhere" wording used below.
                print(
                    f"  FAIL {fid}: spec/contract mismatch in mission "
                    f"{fm.get('slug')!r} — feature declares spec={f.get('spec')!r} "
                    "but no matching contract file was found on disk"
                )
                any_fail = True
                ran += 1
                continue

            # Truly no contract anywhere for this feature (inline_brief).
            waiver = (f" (no contract: {f['no_contract_reason']})"
                      if f.get("no_contract_reason") else "")
            if f["status"] in ("pending", "in_progress"):
                print(f"  FAIL {fid}: status={f['status']} (not done, no contract){waiver}")
                any_fail = True
            else:
                print(f"  SKIP {fid}: status={f['status']} (no contract found anywhere){waiver}")
                unverified += 1
            ran += 1
            continue

        # Run contract gate
        contract_path = contract
        if not Path(contract_path).exists():
            print(f"  FAIL {fid}: contract file not found: {contract_path}")
            any_fail = True
            ran += 1
            continue

        gate_script_path = str(Path(__file__).parent / "contract.py")
        if "phases" in milestone and not _valid_phase_list(milestone["phases"]):
            print(f"  FAIL {fid}: milestone {mid} phases must be a non-empty list of "
                  f"integers or digit strings: {milestone['phases']!r}")
            any_fail = True
            ran += 1
            continue
        phase_args = [str(p) for p in milestone.get("phases", ["all"])]
        for phase in phase_args:
            cmd = [sys.executable, gate_script_path, "gate", contract_path,
                   "--phase", phase, "--run-checks"]
            if args.allow_skips:
                cmd.append("--allow-skips")
            result = subprocess.run(cmd, capture_output=True, text=True,
                encoding="utf-8", errors="replace", env=_utf8_env())
            label = f"{fid}" if phase == "all" else f"{fid} phase {phase}"
            print(f"  {'PASS' if result.returncode == 0 else 'FAIL'} {label} (contract gate exit={result.returncode}):")
            for line in (result.stdout + result.stderr).strip().splitlines():
                print(f"    {line}")
            if result.returncode != 0:
                any_fail = True
        ran += 1

    # Update milestone status
    ts = now_iso()
    milestone["gate_ran_at"] = ts
    if any_fail:
        milestone["gate_result"] = "fail"
        write_mission_file(args.mission, fm, body)
        print(f"\nFAIL Milestone {mid} gate FAILED — resolve failing features before advancing.")
        sys.exit(2)
    elif unverified and not args.allow_skips:
        milestone["gate_result"] = "fail"
        write_mission_file(args.mission, fm, body)
        print(
            f"\nFAIL Milestone {mid} gate FAILED. {unverified} feature(s) never verified "
            "(no contract found anywhere; use --allow-skips to permit)."
        )
        sys.exit(2)
    else:
        milestone["gate_result"] = "pass"
        milestone["status"] = "done"
        # Check if all milestones done → close_out (never done directly — only
        # cmd_close_out may write status: done, after a mandatory brain wrap-up)
        all_done = all(m.get("status") == "done" for m in fm.get("milestones", []))
        if all_done:
            fm["status"] = "close_out"
        write_mission_file(args.mission, fm, body)
        emit_compaction_hint("gate_pass", mid)
        unverified_note = f", {unverified} unverified (--allow-skips)" if unverified else ""
        print(f"\nPASS Milestone {mid} gate passed ({ran} ran, {skipped} skipped{unverified_note}).")
        announce_gate_green(fm.get("slug"))
        if all_done:
            print(
                "All milestones complete. Mission status → close_out. "
                f"Next: run python3 execution/mission.py close-out {args.mission}"
            )


class ContractLookup(NamedTuple):
    """Result of resolving a feature's contract on disk.

    `invalid_path` is set only when a per-feature contract-f<N>.yaml exists but
    fails validation — that case must never fall through to the shared
    contract.yaml, since falling through would mask a genuinely broken contract
    behind a false "no contract found" verdict.
    """
    path: str | None
    invalid_path: str | None


def _existing_contract_for_feature(fm: dict, fid: str,
                                   root: Path | None = None) -> ContractLookup:
    """Resolve the path to feature `fid`'s contract if it exists on disk.

    Derives specs/<slug>/contract-f<N>.yaml from the mission's slug and the feature
    id's numeric suffix, independent of whether attach-spec was ever run — some
    missions use inline_brief and never record a `contract` field on the feature.
    """
    match = re.match(r"^F([0-9]+)$", fid)
    if not match:
        return ContractLookup(None, None)
    slug = fm.get("slug")
    if not slug:
        return ContractLookup(None, None)
    specs_base = (root or Path(__file__).parent.parent) / ".agent/memory/project/specs"
    contract_script = Path(__file__).parent / "contract.py"

    contract_path = specs_base / slug / f"contract-f{match.group(1)}.yaml"
    if contract_path.exists():
        result = subprocess.run(
            [sys.executable, str(contract_script), "validate", str(contract_path)],
            capture_output=True, text=True,
            encoding="utf-8", errors="replace",
            env=_utf8_env(),
        )
        if result.returncode == 0:
            return ContractLookup(str(contract_path), None)
        # Exists but invalid — do NOT fall through to the shared contract.yaml.
        return ContractLookup(None, str(contract_path))

    # Fall back to the shared/cumulative contract.yaml form used by many
    # existing missions (e.g. mission-closeout-gate, quota-aware-autonomy).
    shared_path = specs_base / slug / "contract.yaml"
    if not shared_path.exists():
        return ContractLookup(None, None)

    result = subprocess.run(
        [sys.executable, str(contract_script), "validate", str(shared_path)],
        capture_output=True, text=True,
        encoding="utf-8", errors="replace",
        env=_utf8_env(),
    )
    if result.returncode != 0:
        return ContractLookup(None, None)
    return ContractLookup(str(shared_path), None)


BOOT_HALT_EXIT_CODE = 4


def _marker_is_stale(boot_panel, marker: dict, root: Path) -> bool:
    """Staleness read the IDENTICAL way boot_panel.render_stamp computes it
    for its own "STALE marker" warning — reused directly rather than
    re-derived a third time (Codex QA round-2 finding, GH stale-boot-marker):
    the threshold is boot_panel._stamp_stale_threshold(root), which is "how
    long ago full_boot.sh last ran" (falling back to the bounded
    MARKER_FRESH_FALLBACK_SECONDS, not "always stale", when
    .last_full_boot_ts is missing/unparseable); staleness is the marker's own
    age (from its collected_at field) exceeding that threshold.

    The previous version compared verify_boot_ran's timestamp file directly
    against MAX_AGE_SECONDS, which has the causality backwards: full_boot.sh
    refreshes that timestamp file but never touches the boot-panel marker, so
    an OLD halting marker followed by a fresh full_boot.sh run read as "not
    stale" and would still incorrectly halt `resume` — reproducing the
    original bug in reverse. Comparing the marker's own collected_at against
    the marker's own stale threshold fixes that: a marker is only "not stale"
    when IT is recent enough, regardless of what else ran since.

    A marker with no parseable collected_at is treated as stale — there is
    nothing to compare against, and the conservative direction is safe here:
    the only effect of "stale" is an extra in-memory collect() (cheap,
    side-effect-free — nothing is persisted back to disk), and it can never
    manufacture a halt that the recomputed live state doesn't independently
    produce, since a failed heal still falls through to the caller's
    (None, []) no-halt default.
    """
    collected = boot_panel._parse_iso(marker.get("collected_at"))
    if collected is None:
        return True
    age = (boot_panel._now() - collected).total_seconds()
    return age > boot_panel._stamp_stale_threshold(root)


def _boot_panel_verdict() -> tuple[str | None, list[str]]:
    """(verdict, halt_reasons) from THIS workspace's boot-panel marker.

    Read through boot_panel.read_marker rather than by loading the JSON here,
    so the identity check — a marker carrying another checkout's workspace_root
    counts as ABSENT, not as evidence of health — stays in exactly one place.
    A workspace with no panel, no marker, or an unusable marker yields
    (None, []): there is no halt to enforce, and inventing one would lock an
    operator out of a workspace they cannot clear.

    A marker old enough to be untrustworthy is old enough that the mission
    state it describes may no longer exist (GH stale-boot-marker P0) — so a
    stale marker is re-collected in-process (collect() only) and the FRESH
    verdict is used for THIS invocation's decision only. The on-disk marker
    is deliberately left untouched here: persisting it would mean two
    processes racing this self-heal could write conflicting fresh-vs-stale
    copies with no lock between them (Codex QA finding). The disk copy still
    gets refreshed the normal way — an operator running
    `python3 execution/boot_panel.py` per the halt message, or the next
    SessionStart — this function just stops trusting a STALE disk copy for
    its own verdict. A collect() failure falls through to the same
    (None, []) no-halt default as every other unusable-marker case here — a
    failed heal must not become a new way to halt.
    """
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import boot_panel
    except Exception:
        return None, []
    try:
        root = Path.cwd()
        marker = boot_panel.read_marker(root)
        if not isinstance(marker, dict) or boot_panel.marker_problems(marker):
            return None, []
        if _marker_is_stale(boot_panel, marker, root):
            doc = boot_panel.collect(root)
            return doc.get("verdict"), [str(r) for r in doc.get("halt_reasons") or []]
        return marker.get("verdict"), [str(r) for r in marker.get("halt_reasons") or []]
    except Exception:
        return None, []


def _boot_halt_message(reasons: list[str]) -> str:
    """The panel ANNOUNCES the halt and always exits 0 — a SessionStart hook
    that fails takes the session with it. This is where it is ENFORCED, because
    this is the thing that starts missions (SPEC section 2 / DECISIONS D6).
    """
    return (
        f"⛔ BOOT PANEL HALT — the mission does not start. "
        f"{len(reasons)} blocking check(s): " + ", ".join(reasons) + "\n"
        "   Every one of them is clearable. See the fix for each: "
        "python3 execution/boot_panel.py --format report\n"
        "   Then re-run the panel so the marker is refreshed: "
        "python3 execution/boot_panel.py\n"
        "   To start anyway: python3 execution/mission.py resume --ignore-boot-halt"
    )


def _enforce_boot_halt(args) -> None:
    """Refuse to start work against a halting workspace."""
    if getattr(args, "ignore_boot_halt", False):
        return
    verdict, reasons = _boot_panel_verdict()
    if verdict == "halt":
        print(_boot_halt_message(reasons), file=sys.stderr)
        sys.exit(BOOT_HALT_EXIT_CODE)


def cmd_resume(args):
    _boot_check = Path(__file__).parent / "checks" / "verify_boot_ran.py"
    subprocess.run([sys.executable, str(_boot_check)], check=False)
    _enforce_boot_halt(args)
    mission_path = None
    if args.mission:
        mission_path = args.mission
    else:
        active = read_active()
        if not active:
            print("No active mission. Run: python3 execution/mission.py list")
            sys.exit(0)
        mission_path = active.get("mission")
        if not mission_path:
            print("No active mission. Run: python3 execution/mission.py list")
            sys.exit(0)

    if not Path(mission_path).exists():
        print(f"(active mission pointer is stale — run: python3 execution/mission.py list)")
        sys.exit(0)

    fm, body = parse_mission_file(mission_path)

    # Find next action
    # 1. Find first incomplete feature
    features = fm.get("features", [])
    milestones = fm.get("milestones", [])

    # Find milestones in order
    for m in milestones:
        if m.get("status") == "done":
            continue
        mid = m["id"]
        fids = m.get("features", [])
        feat_map = {f["id"]: f for f in features}

        # Find first non-done, non-skipped feature in this milestone
        pending_features = [fid for fid in fids if feat_map.get(fid, {}).get("status") not in ("done", "skipped")]
        if pending_features:
            fid = pending_features[0]
            feat = feat_map[fid]

            if not feat.get("started_at") and not getattr(args, "ignore_quota", False):
                allowed, quota_data = _quota_admission_check()
                if not allowed:
                    print(_quota_block_message(quota_data), file=sys.stderr)
                    sys.exit(3)

            lookup = _existing_contract_for_feature(fm, fid)
            if lookup.path:
                print(
                    f"RESUME: dispatch @dev against existing contract for {fid} "
                    f"'{feat.get('title', '')}' (milestone {mid}): {lookup.path}"
                )
            else:
                if lookup.invalid_path:
                    print(
                        f"ADVISORY: contract for {fid} fails to validate: "
                        f"{lookup.invalid_path} — fix it before dispatching"
                    )
                print(f"RESUME: run /spec for {fid} '{feat.get('title', '')}' (milestone {mid})")
            return

        # All features in milestone are done/skipped — need gate
        gate_result = m.get("gate_result")
        if gate_result != "pass":
            print(f"RESUME: run mission.py gate --milestone {mid} '{m.get('name', '')}'")
            return

    # All milestones done
    all_ms_done = all(m.get("status") == "done" for m in milestones)
    if all_ms_done and milestones:
        fm["status"] = "close_out"
        fm["last_active_at"] = now_iso()
        write_mission_file(mission_path, fm, body)
        slug = fm.get("slug", Path(mission_path).stem)
        print(f"Next: run python3 execution/mission.py close-out {mission_path}")
        sys.exit(2)
    elif not milestones:
        print(
            "RESUME: no milestones defined — either edit the mission file to add features and "
            f"milestones, or if this is a stub mission run: python3 execution/mission.py close-stub {mission_path}"
        )
    else:
        remaining = [m for m in milestones if m.get("status") != "done"]
        if remaining:
            print(f"RESUME: run mission.py gate --milestone {remaining[0]['id']} for remaining milestones")


def _secret_guard_preflight(mission_path: str) -> list[str]:
    """Return the secret-looking paths that wrap_mission.sh's own guard would see,
    WITHOUT staging anything ourselves. wrap_mission.sh checks `git diff --cached
    --name-only` AFTER its own scoped-stage call -- so its real guard sees the
    union of (a) paths not yet staged that scoped_stage.py would newly stage, and
    (b) paths already staged in the index before close-out even ran (e.g. an
    operator's own prior `git add`). scoped_stage.py's --dry-run alone only
    reports (a) -- it is silent about (b), which would let a pre-staged secret
    slip past this pre-flight and only get caught by wrap_mission.sh's guard,
    after its unconditional brain call (line ~51) has already fired. So we check
    the union of both sets here, making this pre-flight a strict superset of
    wrap_mission.sh's real guard. Delegating (a)'s resolution to scoped_stage.py
    -- the same helper wrap_mission.sh calls to actually stage -- keeps this
    prediction from drifting out of sync with what really gets staged."""
    dry_run = subprocess.run(
        ["python3", "execution/skills/lib/scoped_stage.py", "--mission", mission_path, "--dry-run"],
        capture_output=True, text=True,
        encoding="utf-8", errors="replace",
        env=_utf8_env(),
    )
    if dry_run.returncode != 0:
        raise RuntimeError(
            "scoped_stage.py --dry-run failed (rc="
            f"{dry_run.returncode}), cannot verify what would be staged:\n"
            f"{dry_run.stderr.strip()}"
        )
    would_stage = {p for p in dry_run.stdout.splitlines() if p.strip()}
    already_staged = subprocess.run(
        ["git", "diff", "--cached", "--name-only"], capture_output=True, text=True,
        encoding="utf-8", errors="replace", env=_utf8_env(),
    )
    already_staged_paths = {p for p in already_staged.stdout.splitlines() if p.strip()}
    paths = sorted(would_stage | already_staged_paths)
    if not paths:
        return []
    guard = subprocess.run(
        ["python3", "execution/skills/lib/secret_guard.py", "--stdin"],
        input="\n".join(paths),
        capture_output=True,
        text=True,
        encoding="utf-8", errors="replace",
        env=_utf8_env(),
    )
    if guard.returncode == 0:
        return []
    return [p for p in guard.stdout.splitlines() if p.strip()]


def cmd_close_out(args):
    if not args.mission:
        active = read_active()
        mission_path = active.get("mission") if active else None
        if not mission_path:
            print("ERROR: no active mission and no mission path given. Run: "
                  "python3 execution/mission.py activate <mission.md>", file=sys.stderr)
            sys.exit(1)
        args.mission = mission_path

    fm, body = parse_mission_file(args.mission)
    if fm.get("status") != "close_out":
        print(
            f"ERROR: mission status is '{fm.get('status')}', expected 'close_out'. "
            "Run mission.py resume first.",
            file=sys.stderr,
        )
        sys.exit(1)

    # Secret-guard pre-flight, BEFORE any mission-file mutation and before
    # delegating. wrap_mission.sh's own secret_guard check aborts AFTER its
    # brain wrap-up call (line ~51) -- by then a brain entry already exists,
    # so catching the failure here is what actually prevents the stuck-state
    # / duplicate-entry bug, rather than merely cleaning up after it.
    try:
        secrets = _secret_guard_preflight(args.mission)
    except RuntimeError as exc:
        print(
            f"ERROR: secret-guard pre-flight could not run -- refusing to close out "
            f"(no mission-state change, no brain wrap-up):\n{exc}",
            file=sys.stderr,
        )
        sys.exit(1)
    if secrets:
        print(
            "ERROR: secret-looking file(s) would be staged by the close-out "
            "delegate -- refusing to close out (no mission-state change, no "
            "brain wrap-up):\n"
            + "\n".join(f"  {p}" for p in secrets)
            + "\nAdd them to .gitignore or remove them, then retry.",
            file=sys.stderr,
        )
        sys.exit(1)

    slug = fm.get("slug", Path(args.mission).stem)
    goal = fm.get("goal", "")

    # Status must be written to disk BEFORE delegating: wrap_mission.sh's
    # mission_complete.py check reads status from disk and only clears
    # active.json once it already says "done".
    fm["status"] = "done"
    fm["completed_at"] = now_iso()
    fm["last_active_at"] = now_iso()
    write_mission_file(args.mission, fm, body)

    # Delegate to wrap_mission.sh as the SOLE canonical close-out path
    # (brain wrap-up + secret-guarded commit + active.json-clear). Force
    # WRAP_NO_PUSH=1 unconditionally so close-out can never push to the
    # shared remote -- pushing stays a deliberate, separately-run step.
    env = dict(os.environ)
    env["WRAP_NO_PUSH"] = "1"
    env["PYTHONUTF8"] = "1"
    result = subprocess.run(
        [bash_exe(), "execution/skills/wrap_mission.sh", f"{slug}: {goal}", f"mission,{slug},complete"],
        capture_output=True,
        text=True,
        env=env,
        encoding="utf-8", errors="replace",
    )
    if result.returncode != 0:
        # Roll back the premature status write so an immediate retry passes
        # the status == close_out guard above and can proceed cleanly. This
        # is a safety net for non-secret delegate failures -- the secret-guard
        # pre-flight above is what prevents the common (and otherwise
        # unrecoverable, since a brain entry may already be written by the
        # time wrap_mission.sh's own guard trips) failure mode outright.
        fm["status"] = "close_out"
        fm.pop("completed_at", None)
        fm.pop("last_active_at", None)
        write_mission_file(args.mission, fm, body)
        print(f"ERROR: wrap_mission.sh failed:\n{result.stderr}", file=sys.stderr)
        sys.exit(1)
    emit_compaction_hint("close_out", slug)
    arm_autocompact(slug, args.mission)
    run_context_triage_tick()
    print("DONE: mission closed. Commit now.")


def cmd_close_stub(args):
    fm, body = parse_mission_file(args.mission)
    milestones = fm.get("milestones")
    if milestones:
        print(
            f"ERROR: mission has {len(milestones)} milestone(s); close-stub only closes "
            "0-milestone stub missions. Use mission.py gate / close-out for real missions.",
            file=sys.stderr,
        )
        sys.exit(1)
    fm["status"] = "done"
    fm["last_active_at"] = now_iso()
    write_mission_file(args.mission, fm, body)

    clear_active(args.mission)

    print(f"DONE: stub mission closed ({args.mission}).")


def cmd_activate(args):
    fm, _ = parse_mission_file(args.mission)
    write_active(args.mission)
    print(f"Activated: {args.mission}")


def cmd_pause(args):
    fm, body = parse_mission_file(args.mission)
    fm["status"] = "paused"
    fm["last_active_at"] = now_iso()
    write_mission_file(args.mission, fm, body)
    cleared = clear_active(args.mission)
    print(f"Paused: {args.mission}")
    if cleared:
        print("active.json cleared.")


def cmd_abandon(args):
    fm, body = parse_mission_file(args.mission)
    fm["status"] = "abandoned"
    fm["last_active_at"] = now_iso()
    if not fm.get("notes"):
        fm["notes"] = ""
    fm["notes"] = (fm.get("notes", "") + f"\nAbandoned: {args.reason}").strip()
    write_mission_file(args.mission, fm, body)

    cleared = clear_active(args.mission)
    print(f"Abandoned: {args.mission}")
    print(f"Reason: {args.reason}")
    if cleared:
        print("active.json cleared.")


def cmd_skip(args):
    fm, body = parse_mission_file(args.mission)

    fid = args.feature
    feature = next((f for f in fm.get("features", []) if f["id"] == fid), None)
    if not feature:
        print(f"ERROR: feature {fid} not found", file=sys.stderr)
        sys.exit(1)

    old_status = feature["status"]
    feature["status"] = "skipped"
    feature["notes"] = (feature.get("notes", "") + f"\nSkipped: {args.reason}").strip()

    write_mission_file(args.mission, fm, body)
    print(f"Skipped: {fid} ({old_status} → skipped)")
    print(f"Reason: {args.reason}")


# ── Main ───────────────────────────────────────────────────────────────────────

def main():
    # Every path here is relative to the project root; run from a subdirectory
    # (an accidental cd into .tmp/sandbox/...) it reported "no active mission"
    # (SAOC NOS Design 2026-10-29). Move to the nearest ancestor holding .agent/.
    root = _project_root()
    if root != Path.cwd().resolve():
        os.chdir(root)
    parser = argparse.ArgumentParser(description="Athanor Mission Orchestrator")
    sub = parser.add_subparsers(dest="cmd")

    # new
    p_new = sub.add_parser("new", help="Create a new mission")
    p_new.add_argument("goal", help="Goal string for this mission")
    p_new.add_argument("--slug", help="Override auto-generated slug")
    p_new.add_argument("--force", action="store_true",
                        help="Override the unresolved-active-mission refusal (still warns)")
    p_new.add_argument("--blocked-by", help="Downstream project blocked by the harness (needs --reason)")
    p_new.add_argument("--reason", help="Why that project is blocked (needs --blocked-by)")
    p_new.add_argument("--operator-override", help="Quoted operator words authorising harness work")

    # validate
    p_val = sub.add_parser("validate", help="Validate mission schema")
    p_val.add_argument("mission", help="Path to mission .md file")

    # status
    p_status = sub.add_parser("status", help="Print mission progress")
    p_status.add_argument("mission", nargs="?", help="Path to mission .md (defaults to active.json)")
    p_status.add_argument("--json", action="store_true", default=False)

    # list
    p_list = sub.add_parser("list", help="List all missions")
    p_list.add_argument("--status", help="Filter by status")

    # cost
    p_cost = sub.add_parser("cost", help="Estimate mission call cost")
    p_cost.add_argument("mission", help="Path to mission .md file")

    # checkpoint
    p_cp = sub.add_parser("checkpoint", help="Update feature status")
    p_cp.add_argument("mission", nargs="?", help="Path to mission .md (defaults to active.json)")
    p_cp.add_argument("--feature", required=True, help="Feature ID (e.g. F1)")
    p_cp.add_argument("--status", required=True, help="New status")
    p_cp.add_argument("--handoff", help="Path to handoff JSON file")
    p_cp.add_argument("--ignore-quota", action="store_true", default=False,
                       help="Bypass the quota admission check for this checkpoint")
    p_cp.add_argument("--gate-result", default=None, help="Gate verdict for the benchmark line")
    p_cp.add_argument("--dispatches", type=int, default=0, help="Agent dispatches this feature")
    p_cp.add_argument("--qa-reruns", type=int, default=0, help="QA retries after a FAIL")
    p_cp.add_argument("--provider", default=None, help="Provider (default $ATHANOR_PROVIDER)")
    p_cp.add_argument("--model", default=None, help="Model (default $ATHANOR_MODEL)")
    p_cp.add_argument("--no-contract-reason", default=None,
                       help="Start a feature with no contract/goldens; recorded on the feature "
                            "(min 20 chars)")

    # attach-spec
    p_as = sub.add_parser("attach-spec", help="Attach spec+contract to a feature")
    p_as.add_argument("mission", help="Path to mission .md file")
    p_as.add_argument("--feature", required=True)
    p_as.add_argument("--spec", required=True)
    p_as.add_argument("--contract", required=True)

    # gate
    p_gate = sub.add_parser("gate", help="Run milestone gate")
    p_gate.add_argument("mission", nargs="?", help="Path to mission .md (defaults to active.json)")
    p_gate.add_argument("--milestone", required=True, help="Milestone ID (e.g. M1)")
    p_gate.add_argument("--allow-skips", action="store_true", default=False,
                         help="Do not fail the gate solely because a feature had no "
                              "contract anywhere (SKIP verdict); a discovered contract "
                              "that actually fails still fails the gate regardless")

    # resume
    p_resume = sub.add_parser("resume", help="Print next action for active mission")
    p_resume.add_argument("mission", nargs="?", help="Path to mission .md (defaults to active.json)")
    p_resume.add_argument("--ignore-quota", action="store_true", default=False,
                           help="Bypass the quota admission check for this resume")
    p_resume.add_argument("--ignore-boot-halt", action="store_true", default=False,
                           help="Start despite a boot-panel halt marker (records nothing; "
                                "the drift is still there)")

    # activate
    p_act = sub.add_parser("activate", help="Set a mission as active")
    p_act.add_argument("mission", help="Path to mission .md file")

    # pause
    p_pause = sub.add_parser("pause", help="Pause a mission")
    p_pause.add_argument("mission", help="Path to mission .md file")

    # abandon
    p_abandon = sub.add_parser("abandon", help="Abandon a mission")
    p_abandon.add_argument("mission", help="Path to mission .md file")
    p_abandon.add_argument("--reason", required=True)

    # skip
    p_skip = sub.add_parser("skip", help="Skip a feature")
    p_skip.add_argument("mission", help="Path to mission .md file")
    p_skip.add_argument("--feature", required=True)
    p_skip.add_argument("--reason", required=True)

    # close-out
    p_co = sub.add_parser("close-out", help="Complete @maintainer wrap-up and mark mission done")
    p_co.add_argument("mission", nargs="?", help="Path to mission .md (defaults to active.json)")

    # close-stub
    p_cs = sub.add_parser(
        "close-stub", help="Close a 0-milestone stub mission as done (refuses real missions)"
    )
    p_cs.add_argument("mission", help="Path to mission .md file")

    if sys.argv[1:2] == ["new"] and len(sys.argv) == 2:
        print('example: python3 execution/mission.py new "<goal>" --slug <slug>', file=sys.stderr)
    args = parser.parse_args()
    if not args.cmd:
        parser.print_help()
        sys.exit(1)

    cmd_map = {
        "new": cmd_new,
        "validate": cmd_validate,
        "status": cmd_status,
        "list": cmd_list,
        "cost": cmd_cost,
        "checkpoint": cmd_checkpoint,
        "attach-spec": cmd_attach_spec,
        "gate": cmd_gate,
        "resume": cmd_resume,
        "close-out": cmd_close_out,
        "close-stub": cmd_close_stub,
        "activate": cmd_activate,
        "pause": cmd_pause,
        "abandon": cmd_abandon,
        "skip": cmd_skip,
    }
    cmd_map[args.cmd](args)


if __name__ == "__main__":
    for _stream in (sys.stdout, sys.stderr):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    main()

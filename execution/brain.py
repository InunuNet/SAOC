#!/usr/bin/env python3
"""Athanor Brain — Semantic memory for AI agents.

Stores session summaries as vector embeddings in a local Chroma database.
Enables semantic search over project history without loading everything into context.

Usage:
    python3 execution/brain.py remember --summary "Refactored auth to use OAuth2" --tags "auth,security"
    python3 execution/brain.py recall "authentication decisions"
    python3 execution/brain.py recall "what framework did we choose" --n 3
    python3 execution/brain.py list
    python3 execution/brain.py forget <memory_id>
    python3 execution/brain.py stats
    python3 execution/brain.py wrap-up --summary "Session: built brain.py for semantic memory"
    python3 execution/brain.py last-session              # Show most recent wrap-up
    python3 execution/brain.py last-session --quiet       # One-liner for hooks
    python3 execution/brain.py export > backup.json       # Export all memories
    python3 execution/brain.py import backup.json         # Import memories
    python3 execution/brain.py compact                    # Merge old memories
    python3 execution/brain.py remember --summary "Hit Tauri popup rendering bug again" --blockers "tauri-popup"
    python3 execution/brain.py wrap-up --summary "Session summary" --blockers "tauri-popup,webview-rendering"
    python3 execution/brain.py scan-blockers            # Detect recurring issues

Semantic recall needs: pip install chromadb (re-exec into ~/.athanor-env when it holds it).
Without chromadb, memories go to a plain JSONL store (.agent/memory/brain/memories.jsonl).
Database: .agent/memory/brain/ (project-local, persistent)
"""
from __future__ import annotations

import argparse
try:
    import fcntl
except ImportError:  # Windows: no fcntl; locks below use msvcrt
    fcntl = None
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

VENV_PATH = os.path.expanduser(os.environ.get("ATHANOR_BRAIN_VENV", "~/.athanor-env"))
MIN_PYTHON = (3, 10)
_REEXEC_FLAG = "ATHANOR_BRAIN_REEXEC"
FALLBACK_WARNING = ("brain: chromadb is not installed; using the plain JSONL store "
                    "(keyword recall). For semantic recall run: pip install chromadb")


LOCK_DEADLINE_SECONDS = 120
LOCK_POLL_SECONDS = 0.05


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


def _venv_exe(name):
    """Path of a venv executable: Scripts/<name>.exe on Windows, bin/<name> elsewhere."""
    if os.name == "nt":
        exe = "python.exe" if name == "python3" else name + ".exe"
        return os.path.join(VENV_PATH, "Scripts", exe)
    return os.path.join(VENV_PATH, "bin", name)


def _python_ok(exe):
    """True when `exe` runs and is at least MIN_PYTHON."""
    try:
        r = subprocess.run([exe, "-c", "import sys; sys.exit(0 if sys.version_info >= %r else 1)"
                            % (MIN_PYTHON,)], capture_output=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return r.returncode == 0


def _reexec(venv_python):
    os.environ[_REEXEC_FLAG] = "1"
    argv = sys.argv
    if os.name == "nt":
        # Windows execv re-joins argv with spaces and no quoting, so an
        # argument holding a space is split in two. Quote each one first.
        argv = [subprocess.list2cmdline([a]) for a in sys.argv]
    os.execv(venv_python, [venv_python] + argv)


def _ensure_chromadb():
    """Return the chromadb module, or None when it is not importable.

    Re-execs once into an existing, version-checked shared venv that may hold
    chromadb. Never creates a venv and never runs pip: without chromadb the
    caller falls back to the plain JSONL store (see _JsonlCollection).
    """
    try:
        import chromadb
        return chromadb
    except ImportError:
        pass

    venv_python = _venv_exe("python3")
    if (not os.environ.get(_REEXEC_FLAG) and os.path.exists(venv_python)
            and _python_ok(venv_python)):
        _reexec(venv_python)
    return None


chromadb = _ensure_chromadb()

BRAIN_DIR = ".agent/memory/brain"


JSONL_STORE = "memories.jsonl"
_WORD_RE = re.compile(r"\w+")
_fallback_warned = False


def _matches(meta: dict, where: dict) -> bool:
    """Chroma-style filter subset: {key: value} equality and {key: {"$ne": value}}."""
    for key, cond in where.items():
        if isinstance(cond, dict):
            if "$ne" in cond and meta.get(key) == cond["$ne"]:
                return False
        elif meta.get(key) != cond:
            return False
    return True


class _JsonlCollection:
    """Append-only JSONL stand-in for the chromadb collection (no chromadb installed).

    Lines are {"op": "add"|"update"|"delete", "id": ...}. State is the replay of
    the file, so nothing is ever rewritten: forget and update append a line.
    """

    def __init__(self, path: Path):
        self.path = path

    def _append(self, rows: list):
        with open(self.path, "a", encoding="utf-8") as fh:
            for row in rows:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")

    def _state(self) -> dict:
        state = {}
        if not self.path.is_file():
            return state
        with open(self.path, encoding="utf-8") as fh:
            for number, line in enumerate(fh, 1):
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    print("brain: skipping corrupt line %d of %s" % (number, self.path),
                          file=sys.stderr)
                    continue
                op, mem_id = row.get("op"), row.get("id")
                if op == "add":
                    state[mem_id] = {"doc": row.get("doc", ""), "meta": row.get("meta", {})}
                elif op == "update" and mem_id in state:
                    state[mem_id]["meta"] = row.get("meta", {})
                elif op == "delete":
                    state.pop(mem_id, None)
        return state

    def add(self, ids, documents, metadatas):
        self._append([{"op": "add", "id": i, "doc": d, "meta": m}
                      for i, d, m in zip(ids, documents, metadatas)])

    def update(self, ids, metadatas):
        self._append([{"op": "update", "id": i, "meta": m} for i, m in zip(ids, metadatas)])

    def delete(self, ids):
        self._append([{"op": "delete", "id": i} for i in ids])

    def count(self) -> int:
        return len(self._state())

    def get(self, ids=None, where=None, include=None):
        rows = [(i, e) for i, e in self._state().items()
                if (ids is None or i in ids) and (not where or _matches(e["meta"], where))]
        return {"ids": [i for i, _ in rows],
                "documents": [e["doc"] for _, e in rows],
                "metadatas": [e["meta"] for _, e in rows]}

    def query(self, query_texts, n_results):
        """Rank by keyword overlap; with no overlap, the most recent entries."""
        words = set(_WORD_RE.findall(query_texts[0].lower()))
        scored = []
        for order, (mem_id, entry) in enumerate(self._state().items()):
            haystack = (entry["doc"] + " " + str(entry["meta"].get("tags", ""))).lower()
            hits = len(words & set(_WORD_RE.findall(haystack)))
            hits += sum(1 for w in words if w in haystack) / (len(words) or 1)
            scored.append((hits, order, mem_id, entry))
        scored.sort(key=lambda t: (-t[0], -t[1]))
        top = scored[:n_results]
        peak = max((t[0] for t in top), default=0) or 1
        return {"ids": [[t[2] for t in top]],
                "documents": [[t[3]["doc"] for t in top]],
                "metadatas": [[t[3]["meta"] for t in top]],
                "distances": [[round(1 - t[0] / peak, 4) if t[0] else 1.0 for t in top]]}


def get_collection():
    """Get or create the project memory collection."""
    global _fallback_warned
    Path(BRAIN_DIR).mkdir(parents=True, exist_ok=True)
    if chromadb is None:
        if not _fallback_warned:
            print(FALLBACK_WARNING, file=sys.stderr)
            _fallback_warned = True
        return _JsonlCollection(Path(BRAIN_DIR) / JSONL_STORE)
    client = chromadb.PersistentClient(path=BRAIN_DIR)
    return client.get_or_create_collection(
        name="project_memory",
        metadata={"hnsw:space": "cosine"},
    )


def remember(summary: str, tags: str = "", source: str = "manual", blockers: str = ""):
    """Store a memory with automatic embedding.

    Serialized across processes with a file lock: chromadb's PersistentClient
    (sqlite-backed) is not safe for two separate processes opening and
    writing to it at the same moment -- one collection.add() can raise
    outright, silently losing that memory (reproduced: two concurrent
    `mission.py checkpoint` calls, one entry never lands). The lock forces
    them to take turns instead.
    """
    Path(BRAIN_DIR).mkdir(parents=True, exist_ok=True)
    lock_path = str(Path(BRAIN_DIR) / ".brain.lock")
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
    try:
        _lock_fd(lock_fd, label=lock_path)
    except BaseException:
        os.close(lock_fd)
        raise
    try:
        collection = get_collection()
        # Second-precision alone collides under concurrent writers too --
        # chromadb.add() with a duplicate id overwrites the earlier entry.
        # A short random suffix makes every id unique regardless of timing,
        # while the timestamp prefix stays human-readable.
        mem_id = f"mem_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:8]}"
        metadata = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "tags": tags,
            "source": source,
            "word_count": len(summary.split()),
        }
        if blockers:
            metadata["blockers"] = blockers
        collection.add(
            ids=[mem_id],
            documents=[summary],
            metadatas=[metadata],
        )
    finally:
        _unlock_fd(lock_fd)
        os.close(lock_fd)
    print(f"✅ Stored: {mem_id} ({metadata['word_count']} words)")
    return mem_id


def recall(query: str, n_results: int = 5):
    """Semantic search over stored memories."""
    collection = get_collection()
    if collection.count() == 0:
        print("🧠 Brain is empty. Nothing to recall.")
        return []

    n = min(n_results, collection.count())
    results = collection.query(query_texts=[query], n_results=n)

    memories = []
    for i in range(len(results["ids"][0])):
        mem = {
            "id": results["ids"][0][i],
            "text": results["documents"][0][i],
            "distance": round(results["distances"][0][i], 4),
            "metadata": results["metadatas"][0][i],
        }
        memories.append(mem)

    # Print formatted output
    for i, mem in enumerate(memories, 1):
        ts = mem["metadata"].get("timestamp", "?")[:10]
        tags = mem["metadata"].get("tags", "")
        dist = mem["distance"]
        relevance = "🟢" if dist < 0.3 else "🟡" if dist < 0.6 else "🔴"
        print(f"\n{relevance} [{i}] {mem['id']}  (dist={dist}, date={ts})")
        if tags:
            print(f"   Tags: {tags}")
        # Truncate long texts for display
        text = mem["text"]
        if len(text) > 300:
            text = text[:300] + "..."
        print(f"   {text}")

    return memories


def recall_raw(query: str, n_results: int = 5):
    """Return memories as JSON (for agent consumption)."""
    collection = get_collection()
    if collection.count() == 0:
        print("[]")
        return

    n = min(n_results, collection.count())
    results = collection.query(query_texts=[query], n_results=n)

    memories = []
    for i in range(len(results["ids"][0])):
        memories.append({
            "id": results["ids"][0][i],
            "text": results["documents"][0][i],
            "distance": results["distances"][0][i],
            "metadata": results["metadatas"][0][i],
        })
    print(json.dumps(memories, indent=2))


def list_all():
    """List all stored memories."""
    collection = get_collection()
    count = collection.count()
    if count == 0:
        print("🧠 Brain is empty.")
        return

    all_data = collection.get()
    print(f"🧠 Brain contains {count} memories:\n")
    for i in range(count):
        mid = all_data["ids"][i]
        meta = all_data["metadatas"][i]
        doc = all_data["documents"][i]
        ts = meta.get("timestamp", "?")[:10]
        tags = meta.get("tags", "")
        words = meta.get("word_count", "?")
        preview = doc[:80] + "..." if len(doc) > 80 else doc
        tag_str = f"  [{tags}]" if tags else ""
        print(f"  {mid}  {ts}  {words}w{tag_str}")
        print(f"    {preview}")
        print()


def forget(memory_id: str):
    """Delete a specific memory."""
    collection = get_collection()
    try:
        collection.delete(ids=[memory_id])
        print(f"🗑️  Forgotten: {memory_id}")
    except Exception as e:
        print(f"❌ Error: {e}", file=sys.stderr)


def stats():
    """Show brain statistics."""
    collection = get_collection()
    count = collection.count()
    brain_path = Path(BRAIN_DIR)
    size = sum(f.stat().st_size for f in brain_path.rglob("*") if f.is_file())
    size_mb = round(size / 1024 / 1024, 2)
    print(f"🧠 Brain Stats:")
    print(f"   Memories: {count}")
    print(f"   Size: {size_mb} MB")
    print(f"   Path: {brain_path.resolve()}")


# The exact two-line header write_reboot() stamps on every file it generates.
# Provenance is decided by matching this in full (not just the title line) —
# see contract-f2.yaml notes.design_decision_guard for why an mtime guard was
# rejected in favor of this.
REBOOT_AUTO_HEADER_RE = re.compile(
    r"\A# Reboot Context\n_Generated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z_\n"
)


def _write_never_clobber(target: Path, content: str) -> Path:
    """Write `content` to `target` without ever overwriting an existing file.

    If `target` already exists (two writes landing on the same intended name —
    e.g. a frozen clock producing the same timestamp twice, as under test), keep
    appending a numeric suffix (`<stem>-1<suffix>`, `-2`, ...) until a free name
    is found. Returns the path actually written to. Callers that want the
    filename itself to carry a timestamp compute one into `target` before
    calling this; this function's own fallback is deliberately plain so it
    never stacks a second timestamp onto an already-timestamped name.
    """
    candidate = target
    n = 1
    while candidate.exists():
        candidate = target.with_name(f"{target.stem}-{n}{target.suffix}")
        n += 1
    candidate.write_text(content, encoding="utf-8")
    return candidate


def _reboot_utc_stamp() -> str:
    """Microsecond-precision UTC timestamp for sibling filenames — fine enough
    that two writes landing on the same one is rare even without the
    collision guard in _write_never_clobber, which handles it regardless."""
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f") + "Z"


def write_reboot(summary: str, next_items: list = None, facts: list = None, do_not_touch: list = None,
                  closure_candidates: list = None, path=None, force_reboot: bool = False):
    """Write a lightweight reboot.md so the next session has instant context (<20 lines).

    reboot.md is the file agents read first at context-compaction/boot time, so an
    unconditional overwrite risks destroying a hand-authored handoff (GH incident:
    Omarchy v3.7.148). Provenance is decided from the file's own bytes: only a file
    that carries write_reboot's own two-line header (or is absent) is safe to
    overwrite silently. Anything else — hand-authored content, a near-miss title
    without the stamp, or a present-but-empty file — is preserved untouched; the
    auto summary is instead written to reboot.auto.md, and a loud WARN is emitted.
    Pass force_reboot=True to opt into overwriting anyway; the prior content is
    copied to a timestamped reboot.preserved-<UTC>.md sibling first.
    """
    path = Path(path) if path else Path(".agent/memory/project/reboot.md")
    lines = [
        "# Reboot Context",
        f"_Generated: {datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M')}Z_",
        "",
        "## What happened last session",
        summary,
        "",
    ]
    if next_items:
        lines += ["## Top priorities", *[f"- {item}" for item in next_items[:5]], ""]
    if facts:
        lines += ["## Critical facts", *[f"- {fact}" for fact in facts[:5]], ""]
    if do_not_touch:
        lines += ["## Do NOT touch", *[f"- {item}" for item in do_not_touch[:5]], ""]
    if closure_candidates:
        lines += ["## Closure candidates (needs sign-off)",
                   *[f"- {item}" for item in closure_candidates[:5]], ""]
    content = "\n".join(lines)
    path.parent.mkdir(parents=True, exist_ok=True)

    existing_text = path.read_text(encoding="utf-8") if path.exists() else None
    is_provenanced = existing_text is not None and bool(REBOOT_AUTO_HEADER_RE.match(existing_text))

    if existing_text is not None and not is_provenanced and not force_reboot:
        # Absent (existing_text is None) is the only case exempt from this guard —
        # present-but-unrecognized (hand-authored, near-miss header, or empty) must
        # never be silently overwritten.
        #
        # The sidecar itself must never be clobbered either: nothing in the repo
        # reads reboot.auto.md automatically, so a second (or Nth) diverted wrap-up
        # silently overwriting it would destroy every summary between the first
        # divert and whenever someone notices — trading one-time data loss for
        # ongoing silent staleness, which is worse. The first divert writes
        # reboot.auto.md itself; every one after that lands on a fresh
        # reboot.auto-<UTC>.md sibling instead, so nothing already on disk is ever
        # replaced and the newest file sorts last by name.
        sidecar_base = path.parent / "reboot.auto.md"
        if sidecar_base.exists():
            sidecar = _write_never_clobber(
                path.parent / f"reboot.auto-{_reboot_utc_stamp()}.md", content)
        else:
            sidecar = _write_never_clobber(sidecar_base, content)
        print(
            f"⚠️  WARN: {path} does not carry write_reboot's provenance header — "
            f"it looks hand-authored, so it was left untouched. The auto-generated "
            f"session summary was written to {sidecar} instead. Run "
            f"`brain.py wrap-up --force-reboot` to overwrite {path} anyway (the "
            f"current content is preserved to a timestamped reboot.preserved-*.md "
            f"copy first)."
        )
        return

    if existing_text is not None and not is_provenanced and force_reboot:
        preserved = _write_never_clobber(
            path.parent / f"reboot.preserved-{_reboot_utc_stamp()}.md", existing_text)
        path.write_text(content, encoding="utf-8")
        print(f"⚠️  WARN: --force-reboot overwrote {path}; prior content preserved to {preserved}")
        return

    # existing_text is None (absent), or the existing file already carries our own
    # provenance header (the everyday wrap-up-to-wrap-up path) — write in place,
    # exactly as before, with no sidecar and no WARN.
    path.write_text(content, encoding="utf-8")
    print(f"📝 Reboot context written to {path}")


# Explicit name allowlist for durable system state that other subsystems are
# designed to keep in .agent/memory/scratch/. Exempt from wrap_up()'s scratch
# purge unconditionally (including under --force). Fixed name set only — never a
# substring/regex match; matched against f.name, so it covers both files and
# directories. contract-results/ (contract.py RESULTS_DIR) holds gate results a
# later gate/handoff reads, and handoffs/ (handoffs.py SCRATCH_DIR) holds the
# handoff artifacts 3.8.1's own hooks require — purging either caused false-red
# gates and lost handoffs (GH #1403).
SCRATCH_PURGE_EXEMPT = {"template_baselines.json", "compaction-hint.json", "autocompact-armed.json", "autocompact-route-a.json",".quota_status.json",
                        ".last_activity.json", "contract-results", "handoffs"}
# Operator markers read by hooks (permission gate, voice, quota resume); never moved.
SCRATCH_OPERATOR_MARKERS = {"UNATTENDED", ".archive"}
SCRATCH_ARCHIVE_RETENTION_DAYS = 14
SECONDS_PER_DAY = 86400


SCRATCH_IDLE_SECONDS = 24 * 3600


def _last_touched(path: Path) -> float:
    """Newest mtime of path and, for a directory, everything under it."""
    try:
        newest = path.stat().st_mtime
    except OSError:
        return float("inf")  # unreadable: treat as fresh, never archive it
    if path.is_dir() and not path.is_symlink():
        for dirpath, dirnames, filenames in os.walk(path):
            for name in dirnames + filenames:
                try:
                    newest = max(newest, os.lstat(os.path.join(dirpath, name)).st_mtime)
                except OSError:
                    return float("inf")
    return newest


def _purge_scratch(scratch_dir: Path, archive_root: Path, now: float) -> int:
    """Move scratch entries into archive_root/<UTC stamp>/, prune old archives.

    Keeps .keep, SCRATCH_PURGE_EXEMPT, SCRATCH_OPERATOR_MARKERS and every name listed in
    scratch/.keep (one per line, # comments) in place: reference files are read, not
    written, so their mtime says idle while they are in use (Omarchy 2026-11-29).
    Returns the number of entries moved.
    """
    keep = {".keep", archive_root.name} | SCRATCH_PURGE_EXEMPT | SCRATCH_OPERATOR_MARKERS
    try:
        listed = (scratch_dir / ".keep").read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        listed = []
    keep |= {n.strip().rstrip("/") for n in listed if n.strip() and not n.lstrip().startswith("#")}
    # Only idle entries: another session or agent may be writing a fresh one right now
    # (SAOC 2026-11-29 lost 23 live entries to a wrap-up).
    entries = [f for f in scratch_dir.iterdir()
               if f.name not in keep and now - _last_touched(f) >= SCRATCH_IDLE_SECONDS]
    moved = 0
    if entries:
        stamp = datetime.fromtimestamp(now, timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        dest = archive_root / stamp
        n = 1
        while dest.exists():
            n += 1
            dest = archive_root / f"{stamp}-{n}"
        dest.mkdir(parents=True)
        for f in entries:
            shutil.move(str(f), str(dest / f.name))
            moved += 1
    if archive_root.is_dir():
        cutoff = now - SCRATCH_ARCHIVE_RETENTION_DAYS * SECONDS_PER_DAY
        for d in archive_root.iterdir():
            if d.is_dir() and d.stat().st_mtime < cutoff:
                shutil.rmtree(d)
    return moved


def _main_worktree_root(cwd: Path = None) -> Path:
    """Resolve the main git worktree root, even when cwd is inside a linked worktree
    (whose own active.json is a stale, branch-frozen snapshot — see golden doc F2).
    Falls back to cwd itself when git resolution is unavailable (not a repo, git
    missing, timeout, non-zero exit) — this preserves today's behavior for the
    common single-worktree case and never raises."""
    cwd = cwd or Path.cwd()
    try:
        result = subprocess.run(
            ["git", "-C", str(cwd), "rev-parse", "--path-format=absolute", "--git-common-dir"],
            capture_output=True, text=True, timeout=5,
            encoding="utf-8", errors="replace", env=dict(os.environ, PYTHONUTF8="1"),
        )
        if result.returncode != 0 or not result.stdout.strip():
            return cwd
        return Path(result.stdout.strip()).parent
    except Exception:
        return cwd


def _should_skip_scratch_purge(cwd: Path = None) -> tuple:
    """Decide whether wrap_up() should skip the scratch purge. Returns (skip, reason).

    Reads active.json from the MAIN worktree root (see _main_worktree_root), and
    resolves the mission path it names relative to that same root — never relative to
    cwd, and never trusting a linked worktree's own (possibly stale) active.json copy.

    Fail-safe: any read/parse failure once active.json is known to exist returns
    skip=True (do NOT purge) rather than silently proceeding — ambiguous state must
    fail toward not destroying scratch, matching the fail-safe direction already
    established for clear_active()/GH #1333.
    """
    root = _main_worktree_root(cwd)
    active_path = root / ".agent/memory/project/missions/active.json"
    if not active_path.exists():
        return False, None
    try:
        active_data = json.loads(active_path.read_text(encoding="utf-8"))
        mission_rel = active_data.get("mission", "")
        if not mission_rel:
            return False, None
        mission_file = root / mission_rel
        if not mission_file.exists():
            return False, None
        mission_text = mission_file.read_text(encoding="utf-8")
        m = re.search(r'^status:\s*(\S+)', mission_text, re.MULTILINE)
        if m and m.group(1) in ("in_progress", "pending"):
            return True, f"active mission in progress: {mission_rel}"
        return False, None
    except Exception as e:
        return True, f"could not verify active-mission state ({e}) — failing safe"


def wrap_up(summary: str, tags: str = "", blockers: str = "", force: bool = False,
            next_items: list = None, facts: list = None, do_not_touch: list = None,
            closure_candidates: list = None, force_reboot: bool = False):
    """End-of-session wrap-up: store summary + archive scratch (14 days)."""
    # Write lightweight reboot context for next session
    write_reboot(summary, next_items=next_items, facts=facts, do_not_touch=do_not_touch,
                 closure_candidates=closure_candidates, force_reboot=force_reboot)
    # Store the session summary
    mem_id = remember(summary, tags=tags or "session,wrap-up", source="wrap-up", blockers=blockers)

    # Guard: skip scratch purge if an active in-progress mission exists
    if not force:
        skip, reason = _should_skip_scratch_purge()
        if skip:
            print(
                "Warning:  Active mission detected — skipping scratch purge. "
                f"({reason}) Run brain.py wrap-up after mission close-out."
            )
            return mem_id

    # Clear scratch files. SCRATCH_PURGE_EXEMPT is an explicit filename
    # allowlist for durable system state that legitimately lives in scratch
    # by another subsystem's design (e.g. the template-updater's baseline
    # store, docs/template-update.md:332). This exemption is unconditional —
    # it applies even under --force. It is a fixed filename set, never a
    # name/content pattern match.
    #
    # DURABLE SESSION HANDOFF NOTES (RESUME.md, relay drafts, etc.) DO NOT
    # LIVE IN SCRATCH. They are written directly to .agent/memory/project/handoff/,
    # which is a committed directory outside scratch entirely and therefore
    # untouched by this purge. See .agent/memory/project/handoff/ and
    # .agent/skills/write-handoff.md (Durable class) for the convention.
    scratch_dir = Path(".agent/memory/scratch")
    if scratch_dir.exists():
        cleared = _purge_scratch(scratch_dir, scratch_dir / ".archive", time.time())
        if cleared:
            print(f"🧹 Archived {cleared} scratch entries idle 24h+ to .archive/ "
                  f"(archives kept 14 days; newer entries and names listed in scratch/.keep stay).")

    return mem_id


def latest_wrapup_timestamp() -> str | None:
    """Return the ISO timestamp of the most recent wrap-up memory, or None if none exist."""
    collection = get_collection()
    if collection.count() == 0:
        return None

    all_data = collection.get(
        where={"source": "wrap-up"},
    )
    if not all_data["ids"]:
        return None

    latest_ts = ""
    for meta in all_data["metadatas"]:
        ts = meta.get("timestamp", "")
        if ts > latest_ts:
            latest_ts = ts
    return latest_ts or None


def last_session(quiet: bool = False):
    """Show the most recent wrap-up memory."""
    collection = get_collection()
    if collection.count() == 0:
        if quiet:
            print("No prior sessions.")
        else:
            print("🧠 No sessions recorded yet.")
        return None

    latest_ts = latest_wrapup_timestamp()
    if latest_ts is None:
        if quiet:
            print("No prior sessions.")
        else:
            print("🧠 No wrap-up memories found.")
        return None

    # Get all wrap-up memories, find the one matching the latest timestamp
    all_data = collection.get(
        where={"source": "wrap-up"},
    )
    latest_idx = 0
    for i, meta in enumerate(all_data["metadatas"]):
        if meta.get("timestamp", "") == latest_ts:
            latest_idx = i
            break

    doc = all_data["documents"][latest_idx]
    meta = all_data["metadatas"][latest_idx]
    ts = meta.get("timestamp", "?")[:16]
    tags = meta.get("tags", "")

    if quiet:
        print(f"Last session ({ts}): {doc}")
    else:
        print(f"🧠 Last Session ({ts}):")
        print(f"   {doc}")
        if tags:
            print(f"   Tags: {tags}")

    return doc


def export_memories():
    """Export all memories to JSON (stdout)."""
    collection = get_collection()
    if collection.count() == 0:
        print("[]")
        return

    all_data = collection.get()
    memories = []
    for i in range(len(all_data["ids"])):
        memories.append({
            "id": all_data["ids"][i],
            "document": all_data["documents"][i],
            "metadata": all_data["metadatas"][i],
        })
    print(json.dumps(memories, indent=2))
    print(f"# Exported {len(memories)} memories", file=sys.stderr)


def import_memories(filepath: str):
    """Import memories from a JSON file."""
    with open(filepath, encoding="utf-8") as f:
        memories = json.load(f)

    collection = get_collection()
    imported = 0
    skipped = 0
    existing_ids = set(collection.get()["ids"])

    for mem in memories:
        if mem["id"] in existing_ids:
            skipped += 1
            continue
        collection.add(
            ids=[mem["id"]],
            documents=[mem["document"]],
            metadatas=[mem["metadata"]],
        )
        imported += 1

    print(f"✅ Imported {imported} memories ({skipped} skipped as duplicates)")


def compact():
    """Merge old memories to reduce noise. Keeps recent, summarizes old."""
    collection = get_collection()
    count = collection.count()
    if count <= 10:
        print(f"🧠 Only {count} memories — too few to compact.")
        return

    all_data = collection.get()
    # Sort by timestamp, keep the 10 newest, flag rest for review
    entries = []
    for i in range(len(all_data["ids"])):
        entries.append({
            "id": all_data["ids"][i],
            "doc": all_data["documents"][i],
            "meta": all_data["metadatas"][i],
        })
    entries.sort(key=lambda e: e["meta"].get("timestamp", ""), reverse=True)

    recent = entries[:10]
    old = entries[10:]
    print(f"🧠 Brain has {count} memories.")
    print(f"   Recent (keeping): {len(recent)}")
    print(f"   Old (candidates for removal): {len(old)}")
    print(f"\nOld memories:")
    for e in old:
        ts = e["meta"].get("timestamp", "?")[:10]
        preview = e["doc"][:60] + "..." if len(e["doc"]) > 60 else e["doc"]
        print(f"   {e['id']}  {ts}  {preview}")
    print(f"\nTo remove old memories: python3 execution/brain.py forget <id>")


def _parse_blockers(raw: str) -> list:
    """Normalize a comma-separated blocker string into a list of lowercase tags."""
    return [b.strip().lower() for b in raw.split(",") if b.strip()]


def scan_blockers():
    """Scan brain for recurring blockers across sessions. Exit 1 if found."""
    collection = get_collection()
    if collection.count() == 0:
        print("No memories to scan.")
        return False

    # Only load memories that have blockers, skip document text
    try:
        all_data = collection.get(
            where={"blockers": {"$ne": ""}},
            include=["metadatas"],
        )
    except Exception:
        # Fallback for older Chroma versions or empty filter results
        all_data = collection.get(include=["metadatas"])

    if not all_data["ids"]:
        print("No recurring blockers detected.")
        return False

    blocker_sessions = {}  # blocker_tag -> list of (date, memory_id)

    for i in range(len(all_data["ids"])):
        meta = all_data["metadatas"][i]
        blockers_str = meta.get("blockers", "")
        if not blockers_str:
            continue
        ts = meta.get("timestamp", "")[:10]
        mem_id = all_data["ids"][i]
        for b in _parse_blockers(blockers_str):
            if b not in blocker_sessions:
                blocker_sessions[b] = []
            blocker_sessions[b].append({"date": ts, "id": mem_id})

    # Filter to recurring only (2+)
    recurring = {k: v for k, v in blocker_sessions.items() if len(v) >= 2}

    if not recurring:
        print("No recurring blockers detected.")
        return False

    print("⚠️  RECURRING BLOCKERS DETECTED:\n")
    for blocker, sessions in sorted(recurring.items(), key=lambda x: -len(x[1])):
        count = len(sessions)
        if count >= 3:
            level = "🔴 PIVOT"
            action = "Architect pivot recommendation needed"
        else:
            level = "🟡 RESEARCH"
            action = "Deep research into alternatives needed"

        dates = ", ".join(s["date"] for s in sessions)
        print(f"  {level} [{count}x] {blocker}")
        print(f"    Sessions: {dates}")
        print(f"    Action: {action}")
        print()

    return True


def resolve_blocker(blocker: str, resolution: str, fix_type: str = "learned"):
    """Mark a recurring blocker as resolved by storing a resolution memory."""
    mem_id = remember(
        summary=f"Resolved blocker '{blocker}': {resolution}",
        tags=f"pain-point,resolved,{blocker}",
        source="pain-point-resolution",
    )
    # Update metadata with extra fields by retrieving and upserting
    collection = get_collection()
    existing = collection.get(ids=[mem_id])
    if existing["ids"]:
        meta = existing["metadatas"][0]
        meta["blocker"] = blocker
        meta["fix_type"] = fix_type
        collection.update(ids=[mem_id], metadatas=[meta])
    print(f"✅ Blocker '{blocker}' marked resolved: {mem_id}")
    return mem_id


def main():
    parser = argparse.ArgumentParser(
        description="Athanor Brain — Semantic memory for AI agents.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="action", required=True)

    # remember
    p_rem = sub.add_parser("remember", help="Store a new memory")
    p_rem.add_argument("--summary", "-s", required=True, help="Memory content")
    p_rem.add_argument("--tags", "-t", default="", help="Comma-separated tags")
    p_rem.add_argument("--source", default="manual", help="Source identifier")
    p_rem.add_argument("--blockers", "-b", default="", help="Comma-separated blocker tags")

    # recall
    p_rec = sub.add_parser("recall", help="Semantic search over memories")
    p_rec.add_argument("query", help="Search query")
    p_rec.add_argument("--n", type=int, default=5, help="Number of results")
    p_rec.add_argument("--json", action="store_true", help="Output as JSON")

    # list
    sub.add_parser("list", help="List all memories")

    # forget
    p_fgt = sub.add_parser("forget", help="Delete a memory")
    p_fgt.add_argument("id", help="Memory ID to delete")

    # stats
    sub.add_parser("stats", help="Show brain statistics")

    # wrap-up
    p_wrap = sub.add_parser("wrap-up", help="Session wrap-up: store summary + clear scratch")
    p_wrap.add_argument("--summary", "-s", required=True, help="Session summary")
    p_wrap.add_argument("--tags", "-t", default="", help="Comma-separated tags")
    p_wrap.add_argument("--blockers", "-b", default="", help="Comma-separated blocker tags")
    p_wrap.add_argument("--force", action="store_true",
                        help="Bypass active-mission guard and archive scratch unconditionally")
    p_wrap.add_argument("--force-reboot", action="store_true", dest="force_reboot",
                        help="Overwrite reboot.md even if it looks hand-authored "
                             "(prior content is preserved to reboot.preserved-*.md first)")
    p_wrap.add_argument("--next", nargs="*", metavar="ITEM", dest="next_items",
                        help="Top priority items for next session (written to reboot.md)")
    p_wrap.add_argument("--facts", nargs="*", metavar="FACT",
                        help="Critical facts to preserve across compact")
    p_wrap.add_argument("--do-not-touch", nargs="*", metavar="PATH", dest="do_not_touch",
                        help="Files/dirs that must not be modified next session")
    p_wrap.add_argument("--closure-candidates", nargs="*", metavar="ITEM", dest="closure_candidates",
                        help="GitHub issue closure candidates for the user to sign off on (written to reboot.md)")

    # last-session
    p_last = sub.add_parser("last-session", help="Show the most recent wrap-up memory")
    p_last.add_argument("--quiet", "-q", action="store_true", help="One-line output for hooks")

    # export
    sub.add_parser("export", help="Export all memories to JSON (stdout)")

    # import
    p_imp = sub.add_parser("import", help="Import memories from JSON file")
    p_imp.add_argument("file", help="JSON file to import")

    # compact
    sub.add_parser("compact", help="Review and merge old memories")

    # scan-blockers
    sub.add_parser("scan-blockers", help="Detect recurring blockers across sessions")

    # resolve-blocker
    p_res = sub.add_parser("resolve-blocker", help="Mark a recurring blocker as resolved")
    p_res.add_argument("--blocker", "-b", required=True, help="Blocker tag to resolve")
    p_res.add_argument("--resolution", "-r", required=True, help="What was done to fix it")
    p_res.add_argument("--fix-type", "-f", default="learned", help="Fix type: learned or backlog")

    args = parser.parse_args()

    if args.action == "remember":
        remember(args.summary, args.tags, args.source, args.blockers)
    elif args.action == "recall":
        if args.json:
            recall_raw(args.query, args.n)
        else:
            recall(args.query, args.n)
    elif args.action == "list":
        list_all()
    elif args.action == "forget":
        forget(args.id)
    elif args.action == "stats":
        stats()
    elif args.action == "wrap-up":
        wrap_up(args.summary, args.tags, args.blockers, force=args.force,
                next_items=getattr(args, "next_items", None),
                facts=getattr(args, "facts", None),
                do_not_touch=getattr(args, "do_not_touch", None),
                closure_candidates=getattr(args, "closure_candidates", None),
                force_reboot=getattr(args, "force_reboot", False))
        # Billable projects: the summary becomes today's timesheet note and
        # the operator sees the day's time (operator 2026-10-23). Silent
        # otherwise; a timesheet failure never fails the wrap-up.
        try:
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from timesheet import wrap_up_report
            wrap_up_report(args.summary)
        except Exception as e:  # noqa: BLE001
            print(f"timesheet report skipped: {type(e).__name__}: {e}", file=sys.stderr)
    elif args.action == "last-session":
        last_session(args.quiet)
    elif args.action == "export":
        export_memories()
    elif args.action == "import":
        import_memories(args.file)
    elif args.action == "compact":
        compact()
    elif args.action == "scan-blockers":
        found = scan_blockers()
        sys.exit(1 if found else 0)
    elif args.action == "resolve-blocker":
        resolve_blocker(args.blocker, args.resolution, args.fix_type)


if __name__ == "__main__":
    for _stream in (sys.stdout, sys.stderr):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    main()

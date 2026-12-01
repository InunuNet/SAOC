#!/usr/bin/env python3
"""friction_scan.py - capture operator friction signals into friction.jsonl.

Deterministic, stdlib only, no model call. Reads a Claude Code transcript (JSONL) and the
floor_denials.jsonl log, appends redacted `athanor.friction/v1` rows to friction.jsonl, and keeps
a per-source cursor so reruns add nothing.

Usage:
  friction_scan.py [--transcript PATH] [--session ID] [--telemetry DIR]
  friction_scan.py --hook [--telemetry DIR]   # stdin {"transcript_path","session_id"}; exits 0 always

Signal kinds: floor_denial, repeat_tool_error, operator_correction, operator_bang, escalation_ask.
Env: ATHANOR_FRICTION_TELEMETRY (telemetry dir), ATHANOR_FRICTION_NO_SPAWN=1 (no scribe spawn),
ATHANOR_FRICTION_SCRIBE (executable run instead of friction_scribe.py), ATHANOR_FRICTION_TODAY.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import subprocess
import sys
from pathlib import Path

SCHEMA = "athanor.friction/v1"
ROOT = Path(__file__).resolve().parents[1]
DEFAULT_TELEMETRY = ".agent/memory/project/telemetry"
EXCERPT_MAX = 120
KEY_MAX = 100
SPAWN_MIN_SIGNALS = 10
REPEAT_THRESHOLD = 2
FLOOR_SOURCE = "floor_denials.jsonl"
ROWS_FILE = "friction.jsonl"
CURSOR_FILE = "friction_cursor.json"
STATE_FILE = "friction_scribe_state.json"
HOME = str(Path.home())

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
SECRET_RES = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\bghp_[A-Za-z0-9]{20,}"),
    re.compile(r"\bAKIA[A-Z0-9]{16}\b"),
    re.compile(r"(?=[A-Za-z0-9+/=]*\d)[A-Za-z0-9+/=]{32,}"),
)
REDACTED = "[redacted]"
PATH_RE = re.compile(r"(?:(?<=^)|(?<=[\s(\"'=:]))(?:~/|/)[^\s()\"',;]+")
NUMBER_RE = re.compile(r"\b[0-9a-f]{8,}\b|\d+")
BASH_INPUT_RE = re.compile(r"<bash-input>(.*?)</bash-input>", re.DOTALL)
CROSS_RE = re.compile(r"<cross-session-message\b[^>]*>(.*?)(?:</cross-session-message>|$)",
                      re.DOTALL)
IGNORED_PREFIXES = ("<bash-stdout>", "<bash-stderr>", "<local-command-", "<cross-session-message")
CORRECTION_RE = re.compile(
    r"\bno,|\b(?:stop|wrong)\b|\bwhy did you\b|\bi told you\b"
    r"|\b(?:damn|fuck|shit)(?:ing|ed|s|y)?\b", re.IGNORECASE)
ESCALATION_RE = re.compile(r"\b(?:allow|grant)\b|run it from your side", re.IGNORECASE)


def redact(text: str) -> str:
    """Strip emails, key shapes, long hex/base64 runs and the home directory."""
    if HOME and HOME != "/":
        text = text.replace(HOME, "~")
    text = EMAIL_RE.sub(REDACTED, text)
    for pattern in SECRET_RES:
        text = pattern.sub(REDACTED, text)
    return text


def squeeze(text: str) -> str:
    return " ".join(text.split())


def excerpt(text: str) -> str:
    return squeeze(redact(text))[:EXCERPT_MAX]


def normalise(text: str) -> str:
    """Stable cluster key: redacted, lowercase, paths and numbers collapsed, trimmed."""
    text = redact(text).lower()
    text = PATH_RE.sub("<path>", text)
    text = NUMBER_RE.sub("<n>", text)
    return squeeze(text)[:KEY_MAX]


def display_path(path: Path) -> str:
    resolved = path.resolve()
    try:
        return str(resolved.relative_to(Path.cwd().resolve()))
    except ValueError:
        return redact(str(resolved))


def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def today() -> str:
    return os.environ.get("ATHANOR_FRICTION_TODAY") or datetime.date.today().isoformat()


def parse_json(line: str):
    try:
        return json.loads(line)
    except ValueError:
        return None


def read_complete_lines(path: Path) -> list[str]:
    """Lines of a JSONL file; an unterminated last line counts only when it parses."""
    lines = path.read_bytes().decode("utf-8", errors="replace").split("\n")
    tail = lines.pop()
    if tail.strip() and parse_json(tail) is not None:
        lines.append(tail)
    return lines


def make_row(ts, session, kind, text, source) -> dict:
    return {"schema": SCHEMA, "ts": ts or now_iso(), "session": session, "kind": kind,
            "key": normalise(text), "excerpt": excerpt(text), "source": source}


def content_of(obj):
    if not isinstance(obj, dict) or obj.get("type") != "user" or obj.get("isMeta"):
        return None
    message = obj.get("message")
    return message.get("content") if isinstance(message, dict) else None


def block_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") for b in content
                         if isinstance(b, dict) and b.get("type") == "text"
                         and isinstance(b.get("text"), str))
    return ""


def operator_text(content):
    """Text the operator typed, or None for tool results and non-text content."""
    if isinstance(content, list) and any(
            isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
        return None
    text = block_text(content).strip()
    return text or None


def tool_error_texts(content) -> list[str]:
    if not isinstance(content, list):
        return []
    return [block_text(b.get("content")).strip() for b in content
            if isinstance(b, dict) and b.get("type") == "tool_result" and b.get("is_error") is True]


def operator_signal(text: str):
    """(kind, text) for one operator text, or None."""
    bang = BASH_INPUT_RE.search(text)
    if bang:
        cmd = bang.group(1).strip()
        return ("operator_bang", cmd) if cmd else None
    if text.startswith("<cross-session-message"):
        inner = CROSS_RE.search(text)
        body = inner.group(1).strip() if inner else ""
        return ("escalation_ask", body) if body and ESCALATION_RE.search(body) else None
    if text.startswith(IGNORED_PREFIXES):
        return None
    return ("operator_correction", text) if CORRECTION_RE.search(text) else None


def resolve_session(entries, hint, path: Path) -> str:
    if hint:
        return hint
    for _, obj in entries:
        if isinstance(obj, dict) and isinstance(obj.get("sessionId"), str) and obj["sessionId"]:
            return obj["sessionId"]
    return path.stem


def scan_transcript(path: Path, state: dict, session_hint, source: str):
    """Return (rows, new_state) for one transcript; state holds the line cursor and repeats."""
    lines = read_complete_lines(path)
    entries = [(i, parse_json(line)) for i, line in enumerate(lines)]
    session = resolve_session(entries, session_hint, path)
    start = int(state.get("lines", 0))
    emitted = set(state.get("repeat", []))
    seen: dict[str, int] = {}
    first_text: dict[str, str] = {}
    rows = []
    for idx, obj in entries:
        content = content_of(obj)
        if content is None:
            continue
        ts = obj.get("timestamp") if isinstance(obj.get("timestamp"), str) else None
        for text in tool_error_texts(content):
            key = normalise(text)
            if not key:
                continue
            seen[key] = seen.get(key, 0) + 1
            first_text.setdefault(key, text)
            if seen[key] == REPEAT_THRESHOLD and key not in emitted:
                emitted.add(key)
                rows.append(make_row(ts, session, "repeat_tool_error", first_text[key], source))
        if idx < start:
            continue
        text = operator_text(content)
        signal = operator_signal(text) if text else None
        if signal:
            rows.append(make_row(ts, session, signal[0], signal[1], source))
    return rows, {"lines": len(lines), "repeat": sorted(emitted)}


def scan_floor(path: Path, state: dict, session: str):
    lines = read_complete_lines(path)
    rows = []
    for obj in (parse_json(line) for line in lines[int(state.get("lines", 0)):]):
        reason = obj.get("reason") if isinstance(obj, dict) else None
        if isinstance(reason, str) and reason.strip():
            rows.append(make_row(obj.get("ts") if isinstance(obj.get("ts"), str) else None,
                                 session, "floor_denial", reason, FLOOR_SOURCE))
    return rows, {"lines": len(lines)}


def load_cursor(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        data = None
    if not isinstance(data, dict):
        sys.stderr.write("friction_scan: unreadable %s, starting a fresh cursor\n" % path.name)
        return {}
    return data


def save_cursor(path: Path, cursor: dict) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(cursor, indent=1, sort_keys=True), encoding="utf-8")
    os.replace(tmp, path)


def scan(telemetry: Path, transcript, session) -> int:
    """Scan inputs, append new rows, advance the cursor. Returns the number of rows added."""
    telemetry.mkdir(parents=True, exist_ok=True)
    cursor_path = telemetry / CURSOR_FILE
    cursor = load_cursor(cursor_path)
    rows = []
    floor_session = session or "unknown"
    if transcript is not None:
        source = display_path(transcript)
        new_rows, cursor[source] = scan_transcript(transcript, cursor.get(source, {}),
                                                   session, source)
        rows += new_rows
        if new_rows:
            floor_session = new_rows[0]["session"]
        elif not session:
            floor_session = transcript.stem
    floor_path = telemetry / FLOOR_SOURCE
    if floor_path.is_file():
        new_rows, cursor[FLOOR_SOURCE] = scan_floor(floor_path, cursor.get(FLOOR_SOURCE, {}),
                                                    floor_session)
        rows += new_rows
    if rows:
        with open(telemetry / ROWS_FILE, "a", encoding="utf-8") as handle:
            for row in rows:
                handle.write(json.dumps(row) + "\n")
    save_cursor(cursor_path, cursor)
    return len(rows)


def scribe_due(telemetry: Path, added: int) -> bool:
    if added >= SPAWN_MIN_SIGNALS:
        return True
    state_path = telemetry / STATE_FILE
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return True
    return not isinstance(state, dict) or state.get("last_run_date") != today()


def spawn_scribe(telemetry: Path) -> None:
    override = os.environ.get("ATHANOR_FRICTION_SCRIBE")
    if override:
        cmd = [override]
    else:
        script = Path(__file__).resolve().with_name("friction_scribe.py")
        if not script.is_file():
            return
        cmd = [sys.executable, str(script)]
    cmd += ["run", "--telemetry", str(telemetry)]
    kwargs = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL,
              "stderr": subprocess.DEVNULL, "cwd": str(ROOT)}
    if os.name == "nt":
        kwargs["creationflags"] = (getattr(subprocess, "DETACHED_PROCESS", 0)
                                   | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(cmd, **kwargs)


def telemetry_dir(arg) -> Path:
    chosen = arg or os.environ.get("ATHANOR_FRICTION_TELEMETRY")
    return Path(chosen) if chosen else ROOT / DEFAULT_TELEMETRY


def run_hook(args) -> None:
    try:
        data = json.loads(sys.stdin.read())
    except ValueError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    raw = args.transcript or data.get("transcript_path")
    transcript = Path(raw) if isinstance(raw, str) and raw else None
    if transcript is not None and not transcript.is_file():
        transcript = None
    session = args.session or data.get("session_id")
    session = session if isinstance(session, str) and session else None
    telemetry = telemetry_dir(args.telemetry)
    added = scan(telemetry, transcript, session)
    if os.environ.get("ATHANOR_FRICTION_NO_SPAWN") != "1" and scribe_due(telemetry, added):
        spawn_scribe(telemetry)


def run_cli(args) -> int:
    transcript = Path(args.transcript) if args.transcript else None
    if transcript is not None and not transcript.is_file():
        sys.stderr.write("friction_scan: transcript not found: %s\n" % args.transcript)
        return 2
    added = scan(telemetry_dir(args.telemetry), transcript, args.session)
    sys.stdout.write("friction_scan: %d new signal(s)\n" % added)
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Capture friction signals into friction.jsonl.")
    parser.add_argument("--transcript", help="Claude Code transcript JSONL to scan")
    parser.add_argument("--session", help="session id stamped on every row")
    parser.add_argument("--telemetry", help="telemetry directory (default project telemetry)")
    parser.add_argument("--hook", action="store_true", help="read hook JSON on stdin, exit 0")
    args = parser.parse_args(argv)
    if args.hook:
        try:
            run_hook(args)
        except Exception:  # hook mode must never break SessionEnd or PreCompact
            pass
        return 0
    return run_cli(args)


if __name__ == "__main__":
    sys.exit(main())

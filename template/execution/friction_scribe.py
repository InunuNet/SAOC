#!/usr/bin/env python3
"""friction_scribe.py - turn recurring friction clusters into improvement requests.

Reads friction.jsonl (written by friction_scan.py), clusters rows by (kind, key) and files each
cluster of 2 or more once: harness-shaped clusters become InunuNet/Athanor issues through gh,
project-shaped ones become `- [ ] ... (friction-scribe)` lines in the backlog TODO section.
Deterministic and stdlib only; an optional model reword runs only when ATHANOR_FRICTION_MODEL is set.

Usage:
  friction_scribe.py run [--dry-run] [--max N] [--telemetry DIR] [--backlog PATH]

Env: ATHANOR_FRICTION_TELEMETRY (telemetry dir), ATHANOR_GH (gh binary, default gh),
ATHANOR_FRICTION_TODAY (YYYY-MM-DD replacing the local date), ATHANOR_FRICTION_MODEL (claude model).
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_TELEMETRY = ".agent/memory/project/telemetry"
DEFAULT_BACKLOG = ".agent/memory/project/backlog.md"
ROWS_FILE = "friction.jsonl"
LEDGER_FILE = "friction_filed.jsonl"
STATE_FILE = "friction_scribe_state.json"
REPO = "InunuNet/Athanor"
DEFAULT_MAX = 3
MIN_CLUSTER = 2
TODO_HEADING = "## TODO"
MARKER = "(friction-scribe)"
FOOTER = "Filed by friction-scribe"
GH_TIMEOUT = 60
MODEL_TIMEOUT = 90
HARNESS_HINTS = ("execution/", ".claude/", ".agent/", "hook", "harness")
UNKNOWN = "unknown"


def today() -> str:
    return os.environ.get("ATHANOR_FRICTION_TODAY") or datetime.date.today().isoformat()


def now_iso() -> str:
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("T%H:%M:%SZ")
    return today() + stamp


def read_jsonl(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def build_clusters(rows: list[dict]) -> list[dict]:
    """Group signal rows by (kind, key); ordered by count descending then key ascending."""
    groups: dict[tuple, dict] = {}
    for row in rows:
        kind, key = row.get("kind"), row.get("key")
        if not isinstance(kind, str) or not isinstance(key, str) or not key:
            continue
        group = groups.setdefault((kind, key), {"kind": kind, "key": key, "count": 0,
                                                "excerpts": []})
        group["count"] += 1
        text = row.get("excerpt")
        if isinstance(text, str) and text and text not in group["excerpts"]:
            group["excerpts"].append(text)
    found = [g for g in groups.values() if g["count"] >= MIN_CLUSTER]
    return sorted(found, key=lambda g: (-g["count"], g["key"]))


def is_harness(cluster: dict) -> bool:
    if cluster["kind"] == "floor_denial":
        return True
    haystack = [cluster["key"].lower()] + [e.lower() for e in cluster["excerpts"]]
    return any(hint in text for text in haystack for hint in HARNESS_HINTS)


def run_gh(args: list[str]):
    """CompletedProcess, or None when gh is missing, hangs or cannot start."""
    binary = os.environ.get("ATHANOR_GH") or "gh"
    try:
        return subprocess.run([binary] + args, capture_output=True, text=True,
                              timeout=GH_TIMEOUT, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return None


def open_issue_state(key: str):
    """True when an open issue matches the key, False when none does, None when unknown."""
    done = run_gh(["issue", "list", "--repo", REPO, "--search", key, "--state", "open",
                   "--json", "number,title"])
    if done is None or done.returncode != 0:
        return None
    try:
        found = json.loads(done.stdout)
    except ValueError:
        return None
    return bool(found) if isinstance(found, list) else None


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


def harness_version() -> str:
    return read_text(ROOT / ".agent" / "version").strip() or UNKNOWN


def deterministic_text(cluster: dict) -> tuple[str, str]:
    """(title, what-happened paragraph) built without a model."""
    title = "Friction: " + cluster["key"]
    lines = ["Friction signal `%s` recurred %d times (kind `%s`)."
             % (cluster["key"], cluster["count"], cluster["kind"]), ""]
    lines += ["Example excerpts:"] + ["- " + e for e in cluster["excerpts"][:3]]
    return title, "\n".join(lines)


def model_text(cluster: dict, title: str, what: str):
    """Reworded (title, paragraph) from one claude call, or None on any failure."""
    model = os.environ.get("ATHANOR_FRICTION_MODEL")
    binary = shutil.which("claude") if model else None
    if not binary:
        return None
    prompt = ("Reword this recurring-friction report. Reply with only a JSON object "
              '{"title": "...", "what_happened": "..."}. Keep the exact phrase "%s" in the title.'
              "\n\nTitle: %s\n\n%s" % (cluster["key"], title, what))
    try:
        done = subprocess.run([binary, "-p", "--model", model], input=prompt, text=True,
                              capture_output=True, timeout=MODEL_TIMEOUT)
        data = json.loads(done.stdout)
        new_title, new_what = data["title"], data["what_happened"]
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        return None
    if done.returncode != 0 or not isinstance(new_title, str) or not isinstance(new_what, str):
        return None
    if not new_title.strip() or not new_what.strip() or cluster["key"] not in new_title.lower():
        return None
    return new_title.strip(), new_what.strip()


def issue_content(cluster: dict) -> tuple[str, str]:
    title, what = deterministic_text(cluster)
    title, what = model_text(cluster, title, what) or (title, what)
    body = "\n".join([
        "**Project:** " + ROOT.name,
        "**Platform:** " + platform.platform(),
        "**Harness version:** " + harness_version(),
        "",
        "## What happened",
        what,
        "",
        "## Expected behaviour",
        "This friction should not recur; the harness should handle it without operator "
        "intervention.",
        "",
        "## Reproduction steps",
        "Not captured. Cluster key `%s`, %d occurrences." % (cluster["key"], cluster["count"]),
        "",
        "---",
        FOOTER,
    ])
    return title, body


def file_issue(cluster: dict):
    """Issue reference on success, None when gh failed (nothing recorded, retried next run)."""
    title, body = issue_content(cluster)
    done = run_gh(["issue", "create", "--repo", REPO, "--title", title, "--body", body])
    if done is None or done.returncode != 0:
        return None
    lines = done.stdout.strip().splitlines()
    return lines[-1].strip() if lines else UNKNOWN


def insert_todo_line(text: str, line: str) -> str:
    """Add line as the last line of the TODO section, creating the heading when absent."""
    lines = text.splitlines()
    start = next((i for i, l in enumerate(lines) if l.strip().startswith(TODO_HEADING)), None)
    if start is None:
        while lines and not lines[-1].strip():
            lines.pop()
        lines += ([""] if lines else []) + [TODO_HEADING, line]
        return "\n".join(lines) + "\n"
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("## ")),
               len(lines))
    last = end
    while last > start + 1 and not lines[last - 1].strip():
        last -= 1
    lines.insert(last, line)
    return "\n".join(lines) + "\n"


def file_backlog(cluster: dict, backlog: Path) -> str:
    title, _ = deterministic_text(cluster)
    title = (model_text(cluster, title, "") or (title, ""))[0]
    line = "- [ ] %s %s" % (" ".join(title.split()), MARKER)
    tmp = backlog.with_name(backlog.name + ".tmp")
    tmp.write_text(insert_todo_line(read_text(backlog), line), encoding="utf-8")
    os.replace(tmp, backlog)
    return str(backlog)


def append_ledger(path: Path, cluster: dict, dest: str, ref: str) -> None:
    row = {"ts": now_iso(), "kind": cluster["kind"], "key": cluster["key"], "dest": dest,
           "ref": ref}
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(row) + "\n")


def write_state(path: Path) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps({"last_run_date": today()}), encoding="utf-8")
    os.replace(tmp, path)


def filed_today(ledger: list[dict]) -> int:
    return sum(1 for r in ledger if str(r.get("ts", "")).startswith(today()))


def run(args) -> int:
    telemetry = Path(args.telemetry or os.environ.get("ATHANOR_FRICTION_TELEMETRY")
                     or ROOT / DEFAULT_TELEMETRY)
    backlog = Path(args.backlog) if args.backlog else ROOT / DEFAULT_BACKLOG
    ledger_path = telemetry / LEDGER_FILE
    ledger = read_jsonl(ledger_path)
    done_keys = {(r.get("kind"), r.get("key")) for r in ledger}
    backlog_text = read_text(backlog).lower()
    budget = max(0, args.max - filed_today(ledger))
    filed = 0
    for cluster in build_clusters(read_jsonl(telemetry / ROWS_FILE)):
        if filed >= budget:
            break
        if (cluster["kind"], cluster["key"]) in done_keys or cluster["key"] in backlog_text:
            continue
        harness = is_harness(cluster)
        if harness and open_issue_state(cluster["key"]) is not False:
            continue
        if args.dry_run:
            sys.stdout.write("would file [%s] %s (%d)\n" % (
                "issue" if harness else "backlog", cluster["key"], cluster["count"]))
            filed += 1
            continue
        ref = file_issue(cluster) if harness else file_backlog(cluster, backlog)
        if ref is None:
            continue
        append_ledger(ledger_path, cluster, "issue" if harness else "backlog", ref)
        filed += 1
    if not args.dry_run:
        telemetry.mkdir(parents=True, exist_ok=True)
        write_state(telemetry / STATE_FILE)
    sys.stdout.write("friction_scribe: %d cluster(s) %s\n"
                     % (filed, "would be filed" if args.dry_run else "filed"))
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="File recurring friction clusters.")
    sub = parser.add_subparsers(dest="command", required=True)
    run_p = sub.add_parser("run", help="cluster friction.jsonl and file new clusters")
    run_p.add_argument("--dry-run", action="store_true", help="list, write nothing")
    run_p.add_argument("--max", type=int, default=DEFAULT_MAX, help="filings per calendar day")
    run_p.add_argument("--telemetry", help="telemetry directory")
    run_p.add_argument("--backlog", help="backlog.md path")
    args = parser.parse_args(argv)
    return run(args)


if __name__ == "__main__":
    sys.exit(main())

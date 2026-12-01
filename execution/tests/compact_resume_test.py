#!/usr/bin/env python3
"""compact-auto-resume golden: the herdr waiter sends /compact, then `resume` once the PostCompact
marker changes; nothing is sent for an unverified pane or when compaction is never confirmed."""
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COMPACT = ROOT / "execution" / "compact.py"
SANDBOX = ROOT / ".tmp" / "sandbox" / "compact-resume"
PANE = "p1"
CLAUDE_PID = 4242
FAKE = """#!/usr/bin/env python3
import json, os, sys, pathlib
a = sys.argv[1:]
if a[:2] == ["pane", "process-info"]:
    print(json.dumps({"result": {"process_info": {"foreground_processes": [
        {"pid": int(os.environ["FAKE_PANE_PID"])}]}}}))
elif a[:2] == ["agent", "wait"]:
    pass
elif a[:2] == ["pane", "run"]:
    with open(os.environ["FAKE_LOG"], "a") as f:
        f.write(a[3] + "\\n")
    if a[3] == "/compact" and os.environ.get("FAKE_WRITE_MARKER") == "1":
        pathlib.Path(".agent/memory/scratch/.post_compact_context.txt").write_text("done")
"""


def run_case(name, pane_pid, write_marker):
    work = SANDBOX / name
    (work / ".agent" / "memory" / "scratch").mkdir(parents=True)
    fake = work / "herdr"
    fake.write_text(FAKE)
    fake.chmod(0o755)
    log = work / "sent.log"
    env = dict(os.environ, HERDR_BIN_PATH=str(fake), FAKE_LOG=str(log),
               FAKE_PANE_PID=str(pane_pid), FAKE_WRITE_MARKER="1" if write_marker else "0",
               ATHANOR_COMPACT_RESUME_TIMEOUT_S="3")
    subprocess.run([sys.executable, str(COMPACT), "inject-when-idle", "--pane", PANE,
                    "--pid", str(CLAUDE_PID)], cwd=work, env=env, timeout=60,
                   capture_output=True, text=True)
    return log.read_text().split() if log.exists() else []


def main() -> int:
    shutil.rmtree(SANDBOX, ignore_errors=True)
    cases = [("verified", CLAUDE_PID, True, ["/compact", "resume"]),
             ("unverified", 1, True, []),
             ("no_marker", CLAUDE_PID, False, ["/compact"])]
    fail = 0
    try:
        for name, pid, marker, want in cases:
            got = run_case(name, pid, marker)
            if got != want:
                print(f"FAIL {name}: sent {got}, want {want}")
                fail = 1
    finally:
        shutil.rmtree(SANDBOX, ignore_errors=True)
    print("FAIL" if fail else "PASS: compact_resume")
    return fail


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""workspace-delete-no-prompt golden: `permission_gate.sh request` answers a permission prompt for
a single plain rm/rmdir whose every target lies inside the project (and outside .git, .agent,
.claude, .env*, .secrets and the root itself) with ALLOW, so deleting in your own workspace never
waits on the operator. Everything else is left exactly as before: no output when attended (the
normal prompt shows), DENY when UNATTENDED. The hook only decides; it must delete nothing."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HOOK = ROOT / "execution" / "hooks" / "permission_gate.sh"
CASES = (ROOT / ".agent" / "memory" / "project" / "specs" / "workspace-delete-no-prompt"
         / "goldens" / "cases.json")
WORK = ROOT / ".tmp" / "sandbox" / "perm-gate-delete-test"
PROJ = WORK / "proj"
OUT = WORK / "outside"
failures = []


def check(name, cond, detail=""):
    if cond:
        print("PASS %s" % name)
    else:
        failures.append(name)
        print("FAIL %s %s" % (name, detail))


def build_fixture():
    if WORK.exists():
        shutil.rmtree(WORK)
    for d in (".git/hooks", ".agent/memory/scratch", ".claude", ".secrets", "build",
              "dir with space", "emptydir", ".tmp/sandbox/a", ".tmp/sandbox/b"):
        (PROJ / d).mkdir(parents=True)
    for f in (".env", ".env.local", "build/out.o", "notes.txt", ".claude/settings.json",
              ".tmp/sandbox/a/f.txt"):
        (PROJ / f).write_text("x\n", encoding="utf-8")
    (OUT / "x").mkdir(parents=True)
    os.symlink(str(OUT), str(PROJ / "linkout"))


def snapshot():
    return sorted(str(p.relative_to(WORK)) for p in WORK.rglob("*")
                  if ".agent/memory/scratch" not in str(p))


def run(payload, unattended=False):
    marker = PROJ / ".agent" / "memory" / "scratch" / "UNATTENDED"
    if unattended:
        marker.write_text("test\n", encoding="utf-8")
    elif marker.exists():
        marker.unlink()
    data = payload if isinstance(payload, str) else json.dumps(payload)
    done = subprocess.run([shutil.which("bash"), str(HOOK), "request"], input=data,
                          capture_output=True, text=True, timeout=30, cwd=str(PROJ))
    return done.returncode, done.stdout.strip(), done.stderr


def verdict(out):
    if not out:
        return "none", ""
    try:
        decision = json.loads(out)["hookSpecificOutput"]["decision"]
        return decision.get("behavior", "?"), decision.get("message", "")
    except (ValueError, KeyError, TypeError):
        return "bad-json", out[:200]


def main():
    build_fixture()
    before = snapshot()
    try:
        cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
        for case in cases:
            command = case["command"].replace("{ROOT}", str(PROJ)).replace("{OUT}", str(OUT))
            cwd = case.get("cwd", "{ROOT}")
            if isinstance(cwd, str):
                cwd = cwd.replace("{ROOT}", str(PROJ)).replace("{OUT}", str(OUT))
            payload = {"hook_event_name": "PermissionRequest",
                       "tool_name": case.get("tool", "Bash"),
                       "tool_input": {"command": command}, "cwd": cwd}
            rc, out, err = run(payload, case.get("unattended", False))
            got, msg = verdict(out)
            check(case["id"], rc == 0 and got == case["want"],
                  "want=%s got=%s rc=%d %s %s" % (case["want"], got, rc, msg[:120], err[-200:]))
        for name, raw in (("malformed_json", "{not json"), ("empty_stdin", ""),
                          ("json_list", "[1, 2]"),
                          ("command_not_string", json.dumps(
                              {"tool_name": "Bash", "tool_input": {"command": ["rm", "-rf", "x"]}}))):
            rc, out, _ = run(raw)
            check(name, rc == 0 and verdict(out)[0] == "none", "rc=%d out=%s" % (rc, out[:120]))
        check("hook deleted nothing", snapshot() == before)
    finally:
        shutil.rmtree(WORK, ignore_errors=True)
    print("%d failure(s)" % len(failures))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

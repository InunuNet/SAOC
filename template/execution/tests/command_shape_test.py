#!/usr/bin/env python3
"""command_shape golden: every case in the small-commands goldens gets its verdict from the real
PreToolUse hook, fed the JSON Claude Code sends. allow = exit 0 and no deny; deny = blocked, with
a reason that tells the agent to split the command. Non-Bash tools and bad input always pass."""
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HOOK = ROOT / "execution" / "hooks" / "command_shape.sh"
CASES = ROOT / ".agent" / "memory" / "project" / "specs" / "small-commands" / "goldens" / "cases.json"
FALLBACK_CASES = [
    {"id": "fallback_allow", "verdict": "allow", "command": "git status --short"},
    {"id": "fallback_deny_cd", "verdict": "deny", "command": "cd execution; ls"},
    {"id": "fallback_deny_rm_chain", "verdict": "deny", "command": "ls && rm -f .tmp/sandbox/x"},
]
failures = []


def run(payload):
    bash = shutil.which("bash")
    data = payload if isinstance(payload, str) else json.dumps(payload)
    done = subprocess.run([bash, str(HOOK)], input=data, capture_output=True, text=True,
                          timeout=30, cwd=str(ROOT))
    return done.returncode, done.stdout, done.stderr


def verdict(rc, out, err):
    """deny when exit 2, or exit 0 with a PreToolUse permissionDecision of deny."""
    if rc == 2:
        return "deny", err
    if rc != 0:
        return "error rc=%d" % rc, err
    text = out.strip()
    if text:
        try:
            spec = json.loads(text).get("hookSpecificOutput", {})
        except ValueError:
            return "error bad json", text
        if spec.get("permissionDecision") == "deny":
            return "deny", spec.get("permissionDecisionReason", "")
    return "allow", ""


def check(name, cond, detail=""):
    if not cond:
        failures.append(name)
        print("FAIL %s %s" % (name, detail))


cases = json.loads(CASES.read_text())["cases"] if CASES.is_file() else FALLBACK_CASES
for case in cases:
    got, reason = verdict(*run({"tool_name": "Bash", "tool_input": {"command": case["command"]}}))
    check(case["id"], got == case["verdict"], "want %s got %s %r" % (case["verdict"], got, reason[:200]))
    if got == "deny":
        check(case["id"] + ": reason says split", "split" in reason.lower(), repr(reason[:200]))

for name, payload in [
    ("non-bash tool", {"tool_name": "Edit", "tool_input": {"file_path": "x", "old_string": "a", "new_string": "b"}}),
    ("empty stdin", ""),
    ("garbage stdin", "not json"),
    ("missing command", {"tool_name": "Bash", "tool_input": {}}),
]:
    got, reason = verdict(*run(payload))
    check(name + ": allowed", got == "allow", "%s %r" % (got, reason[:200]))

if failures:
    print("%d failure(s)" % len(failures))
    sys.exit(1)
print("PASS command_shape_test (%d cases)" % len(cases))

#!/usr/bin/env python3
"""qa-doctrine golden: every QA wrapper (codex, agy, claude, grok) sends the reviewer doctrine from
execution/qa_doctrine.md, verbatim, after the review body and before the verdict-format block, and
still returns PASS/0. With the doctrine file missing (ATHANOR_QA_DOCTRINE pointed at a path that
does not exist) each wrapper still reviews, PASS/0, and names the missing file on stderr. The CLIs
are stubs on PATH that log their argv (no network, no quota). Run outside the OS sandbox (via
host_guard.py run): the wrappers nest host_guard, which cannot see processes inside it."""
import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DOCTRINE = ROOT / "execution" / "qa_doctrine.md"
WORK = ROOT / ".tmp" / "sandbox" / "qa-doctrine-test"
WRAPPERS = ("codex_qa.sh", "agy_qa.sh", "claude_qa.sh", "grok_qa.sh")
BODY = "REVIEW-BODY-MARKER: review the change in foo.py"
FORMAT_MARK = "Respond with"
REQUIRED_PHRASES = ("file:line", "reproduce", "falsif", "proxy", "input class", "denial")
failures = []

STUB = r'''#!/usr/bin/env python3
import json, os, sys
name = os.path.basename(sys.argv[0])
args = sys.argv[1:]
with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"cli": name, "argv": args}) + "\n")
if "-o" in args:
    with open(args[args.index("-o") + 1], "w", encoding="utf-8") as out:
        out.write("PASS\n")
if name == "agy":
    if "/usage" in args:
        print("{}")
    else:
        print(json.dumps({"status": "SUCCESS", "finished_reason": "stop", "response": "",
                          "structured_output": {"verdict": "PASS", "findings": []},
                          "denied_actions": [], "usage": {}}))
else:
    print("PASS")
'''


def check(name, cond, detail=""):
    if cond:
        print("PASS %s" % name)
    else:
        failures.append(name)
        print("FAIL %s %s" % (name, detail))


def setup():
    if WORK.exists():
        shutil.rmtree(WORK)
    (WORK / "bin").mkdir(parents=True)
    for cli in ("codex", "agy", "claude", "grok"):
        path = WORK / "bin" / cli
        path.write_text(STUB, encoding="utf-8")
        path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def run_wrapper(wrapper, extra_env=None):
    log = WORK / "stub.log"
    log.write_text("", encoding="utf-8")
    env = dict(os.environ)
    env["PATH"] = str(WORK / "bin") + os.pathsep + env.get("PATH", "")
    env["STUB_LOG"] = str(log)
    env["ATHANOR_DISPATCH_LEDGER"] = str(WORK / "ledger.jsonl")
    env["QA_LOG_DIR"] = str(WORK / "qalogs")
    env.update(extra_env or {})
    done = subprocess.run(["bash", str(ROOT / "execution" / wrapper), BODY],
                          stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          timeout=120, cwd=str(ROOT), env=env)
    prompts = []
    for line in log.read_text(encoding="utf-8").splitlines():
        argv = json.loads(line)["argv"]
        prompts.extend(a for a in argv if BODY in a)
    return done, prompts


def main():
    check("doctrine file exists", DOCTRINE.is_file())
    if not DOCTRINE.is_file():
        print("%d failure(s)" % len(failures))
        return 1
    text = DOCTRINE.read_text(encoding="utf-8").strip()
    for phrase in REQUIRED_PHRASES:
        check("doctrine says %r" % phrase, phrase in text.lower())
    twin = ROOT / "template" / "execution" / "qa_doctrine.md"
    check("template twin identical", twin.is_file() and twin.read_bytes() == DOCTRINE.read_bytes())

    setup()
    try:
        for wrapper in WRAPPERS:
            done, prompts = run_wrapper(wrapper)
            tag = wrapper[:-3]
            check("%s PASS exit 0" % tag, done.returncode == 0,
                  "rc=%d out=%s err=%s" % (done.returncode, done.stdout[-200:], done.stderr[-300:]))
            check("%s line 1 PASS" % tag, done.stdout.splitlines()[:1] == ["PASS"], done.stdout[-200:])
            check("%s prompt captured" % tag, len(prompts) == 1, "prompts=%d" % len(prompts))
            if prompts:
                p = prompts[0]
                at = p.find(text)
                check("%s prompt has doctrine verbatim" % tag, at >= 0)
                check("%s doctrine after body" % tag, at > p.find(BODY) >= 0)
                fmt = p.find(FORMAT_MARK, max(at, 0))
                check("%s doctrine before verdict format" % tag, at >= 0 and fmt > at)

            missing = WORK / "no-such-doctrine.md"
            done, prompts = run_wrapper(wrapper, {"ATHANOR_QA_DOCTRINE": str(missing)})
            check("%s missing doctrine still PASS" % tag, done.returncode == 0,
                  "rc=%d err=%s" % (done.returncode, done.stderr[-300:]))
            check("%s missing doctrine named on stderr" % tag, str(missing) in done.stderr,
                  done.stderr[-300:])
            check("%s missing doctrine still reviewed" % tag, len(prompts) == 1)
    finally:
        shutil.rmtree(WORK, ignore_errors=True)
    print("%d failure(s)" % len(failures))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

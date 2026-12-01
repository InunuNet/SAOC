#!/usr/bin/env python3
"""research_monitor golden: fake CLIs on PATH and a temp root. Unchanged is silent, a version
change is reported, a missing pinned model warns, 31 days is DUE, `done` clears it. QA
regressions: one detached worker per claim, no spawn on an unwritable cache, a root override
outside the repo is refused, a corrupt cache is reprobed and rewritten."""
import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MONITOR = ROOT / "execution" / "research_monitor.py"
SB = ROOT / ".tmp" / "sandbox" / "research-monitor-test"
FAKE = """#!/bin/sh
case "$1" in
  --version) echo "$FAKE_VERSION" ;;
  models) printf '%s' "$FAKE_MODELS" ;;
esac
"""
AGY_MODELS = "gemini-4-hydrogen-high\tH\ngemini-4-carbon-high\tC\n"
GROK_MODELS = "Default model: x\n\nAvailable models:\n  - grok-4.7\n  * grok-4.7-build-fast (default)\n"
failures = []
ROOT_ENV = "ATHANOR_RESEARCH_MONITOR_ROOT"
CACHE = SB / ".agent/memory/scratch/research_monitor.json"
LAUNCH_LOG = SB / "launches.log"
SLOW_CLAUDE = f"""#!/bin/sh
echo launch >> "{LAUNCH_LOG}"
sleep 1
echo 1.0
"""
WORKER_WAIT_SECONDS = 20


def check(name, cond, detail=""):
    if not cond:
        failures.append(name)
        print(f"FAIL {name} {detail}")


def setup():
    shutil.rmtree(SB, ignore_errors=True)
    (SB / "bin").mkdir(parents=True)
    (SB / ".agent/providers").mkdir(parents=True)
    (SB / "execution").mkdir()
    for name in ("claude", "codex", "agy", "grok"):
        f = SB / "bin" / name
        f.write_text(FAKE)
        f.chmod(0o755)
    (SB / ".agent/providers/antigravity.json").write_text(json.dumps({
        "allowed_models": ["gemini-4-hydrogen-high", "gemini-4-carbon-high"],
        "model_map": {"apex": "gemini-4-carbon-high"}}))
    (SB / "execution/grok_qa.sh").write_text('STANDARD_MODEL="grok-4.7-build-fast"\nAPEX_MODEL="grok-4.7"\n')


def mon(*args, version="1.0", agy=AGY_MODELS, grok=GROK_MODELS):
    env = dict(os.environ, ATHANOR_RESEARCH_MONITOR_ROOT=str(SB), FAKE_VERSION=version,
               PATH=f"{SB / 'bin'}:/usr/bin:/bin")
    # one fake serves both model listings: pick by which CLI is called via a wrapper env
    for name, models in (("agy", agy), ("grok", grok)):
        (SB / "bin" / name).write_text(FAKE.replace("$FAKE_MODELS", models.replace("'", "'\\''")
                                                   .replace("%", "%%")))
    out = subprocess.run([sys.executable, str(MONITOR), *args], env=env, capture_output=True,
                         text=True, timeout=60)
    return out.stdout


def expire_check():
    path = SB / ".agent/memory/scratch/research_monitor.json"
    data = json.loads(path.read_text())
    data["last_check_ts"] = 0
    path.write_text(json.dumps(data))


def set_review(days_ago):
    path = SB / ".agent/memory/scratch/research_monitor.json"
    data = json.loads(path.read_text())
    data["last_review"] = (dt.date.today() - dt.timedelta(days=days_ago)).isoformat()
    path.write_text(json.dumps(data))


def boot_snippet():
    """The real research-monitor block from full_boot.sh, verbatim."""
    text = (ROOT / "execution/hooks/full_boot.sh").read_text(encoding="utf-8")
    start = text.index("if [ -f execution/research_monitor.py ]")
    return text[start:text.index("\nfi\n", start) + 4]


def case_boot_due():
    setup()
    (SB / "execution").mkdir(exist_ok=True)
    shutil.copy(MONITOR, SB / "execution/research_monitor.py")
    mon("check")
    set_review(31)
    env = dict(os.environ, PATH=f"{SB / 'bin'}:/usr/bin:/bin")
    env.pop(ROOT_ENV, None)
    out = subprocess.run(["bash", "-c", boot_snippet()], cwd=SB, env=env, capture_output=True,
                         text=True, timeout=60).stdout
    check("boot shows DUE", "research: DUE (31 days since last review)" in out, out)
    set_review(1)
    out = subprocess.run(["bash", "-c", boot_snippet()], cwd=SB, env=env, capture_output=True,
                         text=True, timeout=60).stdout
    check("boot silent when fresh", out == "", out)


def case_main():
    setup()
    mon("check")
    check("first check silent", mon("status") == "", mon("status"))
    expire_check()
    mon("check")
    check("unchanged silent", mon("status") == "")
    expire_check()
    mon("check", version="2.0")
    out = mon("status")
    check("version change reported", "claude 1.0 -> 2.0" in out, out)
    mon("check", version="3.0")
    check("24h cache: no re-check", "3.0" not in mon("status"))
    expire_check()
    mon("check", version="2.0", agy="gemini-4-hydrogen-high\tH\n")
    out = mon("status")
    check("missing agy pin warns", "agy pin gemini-4-carbon-high no longer offered" in out, out)
    expire_check()
    mon("check", version="2.0", grok="You are logged out.\n")
    out = mon("status")
    check("grok logged out is unverified", "grok models unverified" in out and "no longer" not in out, out)
    expire_check()
    mon("check", version="2.0", grok="Available models:\n  - grok-4.7\n")
    check("missing grok pin warns", "grok pin grok-4.7-build-fast no longer offered" in mon("status"))
    check("status at most 2 lines", len(mon("status").splitlines()) <= 2)
    set_review(31)
    check("31 days is DUE", "research: DUE (31 days since last review)" in mon("status"))
    mon("done", "--note", "reviewed")
    check("done clears DUE", "DUE" not in mon("status"))
    cache = json.loads((SB / ".agent/memory/scratch/research_monitor.json").read_text())
    check("seed review date", cache["last_review"] == dt.date.today().isoformat())

    setup()
    mon("check")
    check("seeded review 2026-12-01", json.loads(
    (SB / ".agent/memory/scratch/research_monitor.json").read_text())["last_review"] == "2026-12-01")


def launches():
    return len(LAUNCH_LOG.read_text().splitlines()) if LAUNCH_LOG.exists() else 0


def detach_env():
    (SB / "bin/claude").write_text(SLOW_CLAUDE)
    return dict(os.environ, ATHANOR_RESEARCH_MONITOR_ROOT=str(SB), FAKE_VERSION="1.0",
                PATH=f"{SB / 'bin'}:/usr/bin:/bin")


def run_raw(env, *args):
    return subprocess.run([sys.executable, str(MONITOR), *args], env=env, capture_output=True,
                          text=True, timeout=60)


def case_detach_once():
    setup()
    env = detach_env()
    run_raw(env, "check", "--detach")
    run_raw(env, "check", "--detach")
    deadline = time.time() + WORKER_WAIT_SECONDS
    while not CACHE.exists() and time.time() < deadline:
        time.sleep(0.2)
    time.sleep(0.5)
    check("two detached checks launch one worker", launches() == 1, f"launches={launches()}")
    check("worker wrote cache", CACHE.exists())

    setup()
    env = detach_env()
    CACHE.parent.mkdir(parents=True)
    CACHE.write_text(json.dumps({"last_check_ts": 0}))
    CACHE.chmod(0o444)
    try:
        run_raw(env, "check", "--detach")
        CACHE.parent.chmod(0o555)
        run_raw(env, "check", "--detach")
        time.sleep(2)
    finally:
        CACHE.parent.chmod(0o755)
        CACHE.chmod(0o644)
    check("unwritable cache launches nothing", launches() == 0, f"launches={launches()}")


def case_root_escape():
    setup()
    outside = ROOT.parent / f".research_monitor_escape_{os.getpid()}"
    env = dict(os.environ, ATHANOR_RESEARCH_MONITOR_ROOT=str(outside))
    traversal = dict(os.environ, ATHANOR_RESEARCH_MONITOR_ROOT=str(SB / ".." / ".." / ".." / ".."
                                                                    / outside.name))
    try:
        for label, e in (("absolute", env), ("traversal", traversal)):
            out = run_raw(e, "done", "--note", "x")
            check(f"{label} outside override refused", out.returncode != 0, out.stderr)
            check(f"{label} outside override writes nothing", not outside.exists())
    finally:
        shutil.rmtree(outside, ignore_errors=True)


def case_corrupt_cache():
    setup()
    CACHE.parent.mkdir(parents=True)
    for bad in ({"last_check_ts": "corrupt"}, {"last_check_ts": True, "findings": [1],
                                               "last_review": 5, "versions": "x"}):
        CACHE.write_text(json.dumps(bad))
        mon("status")
        check("corrupt status exits clean", run_raw(dict(os.environ, ATHANOR_RESEARCH_MONITOR_ROOT=
                                                         str(SB)), "status").stderr == "")
        mon("check")
        data = json.loads(CACHE.read_text())
        check("corrupt cache reprobed", isinstance(data.get("last_check_ts"), float), data)
        versions = data.get("versions") if isinstance(data.get("versions"), dict) else {}
        check("corrupt cache rewritten", versions.get("claude") == "1.0", data)


CASES = {"main": case_main, "boot_due": case_boot_due, "detach_once": case_detach_once,
         "root_escape": case_root_escape, "corrupt_cache": case_corrupt_cache}
for name in ([sys.argv[1]] if len(sys.argv) > 1 else list(CASES)):
    CASES[name]()
shutil.rmtree(SB, ignore_errors=True)
if failures:
    sys.exit(1)
print("PASS research_monitor_test")

#!/usr/bin/env python3
"""Golden test for execution/host_guard.py (InunuNet/Athanor#1527).

Usage: python3 execution/tests/host_guard_test.py <case>
Cases: check, check_json, passthrough, timeout_pgkill, signal_forward, no_ps, nested, nest_scope, gate_tree, heavy_reentrant, no_tmp, orphan_proof, sig_ign, heavy_fanout, wait_any, stale_registry, reap, semaphore, pressure_refuse
Exit 0 = PASS. POSIX only (uses sh/sleep); Windows paths are covered by code review.
HOST_GUARD_UNDER_TEST overrides the script path (red check against an old copy).
"""
import importlib.util
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
GUARD = os.environ.get("HOST_GUARD_UNDER_TEST", str(ROOT / "execution" / "host_guard.py"))
SANDBOX = ROOT / ".tmp" / "sandbox" / "host-guard-test"
OK_FAKE = json.dumps({"swap_pct": 10, "pressure": "normal", "disk_free_gb": 500})


def fail(msg):
    print(f"FAIL: {msg}")
    sys.exit(1)


def guard(args, env_extra=None, timeout=60):
    env = dict(os.environ)
    env["ATHANOR_LOCKS_DIR"] = str(SANDBOX / "locks")
    env.setdefault("ATHANOR_GUARD_FAKE", OK_FAKE)
    if env_extra:
        env.update(env_extra)
    return subprocess.run([sys.executable, GUARD, *args], env=env, capture_output=True,
                          text=True, timeout=timeout)


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    # a zombie still answers kill(0); treat it as dead
    st = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
    return bool(st.stdout.strip()) and not st.stdout.strip().startswith("Z")


def wait_dead(pid, secs=8):
    end = time.time() + secs
    while time.time() < end:
        if not alive(pid):
            return True
        time.sleep(0.2)
    return False


def read_pid(path, secs=5):
    end = time.time() + secs
    while time.time() < end:
        if path.exists() and path.read_text().strip():
            return int(path.read_text().strip())
        time.sleep(0.1)
    fail(f"pid file {path} never written")


def case_check():
    r = guard(["check"])
    if r.returncode != 0:
        fail(f"healthy fake should exit 0, got {r.returncode}: {r.stderr}")
    for fake, word in ((dict(swap_pct=90, pressure="warn"), "swap"),
                       (dict(swap_pct=90, pressure=None), "swap"),
                       (dict(swap_pct=10, pressure="critical"), "pressure"),
                       (dict(pressure="warn"), "pressure"),
                       (dict(pressure="critical"), "pressure"), (dict(disk_free_gb=5), "disk")):
        base = json.loads(OK_FAKE)
        base.update(fake)
        r = guard(["check"], {"ATHANOR_GUARD_FAKE": json.dumps(base)})
        if r.returncode != 3 or word not in r.stderr.lower():
            fail(f"{fake} should exit 3 naming {word}; got {r.returncode} {r.stderr!r}")
    r = guard(["check"], {"ATHANOR_GUARD_FAKE": json.dumps(dict(swap_pct=80, pressure="warn")),
                          "ATHANOR_GUARD_SWAP_PCT": "85"})
    if "swap" in r.stderr.lower():
        fail("ATHANOR_GUARD_SWAP_PCT=85 should let swap 80 pass")
    r = guard(["check"], {"ATHANOR_GUARD_FAKE": json.dumps(dict(swap_pct=90, pressure="normal"))})
    if r.returncode != 0:
        fail(f"swap 90 with normal pressure must not breach; got {r.returncode} {r.stderr!r}")
    r = guard(["check"], {"ATHANOR_GUARD_FAKE": json.dumps(dict(swap_pct=90, pressure="warn"))})
    if r.returncode != 3 or "swap" not in r.stderr.lower() or "pressure" not in r.stderr.lower():
        fail(f"swap 90 + warn should breach on swap and pressure; got {r.returncode} {r.stderr!r}")


def case_check_json():
    env = dict(os.environ)
    env.pop("ATHANOR_GUARD_FAKE", None)
    r = subprocess.run([sys.executable, GUARD, "check", "--json"], env=env, capture_output=True,
                       text=True, timeout=30)
    if r.returncode not in (0, 3):
        fail(f"real-metrics check exit {r.returncode}: {r.stderr}")
    data = json.loads(r.stdout)
    for key in ("swap_pct", "pressure", "disk_free_gb", "ok", "breaches"):
        if key not in data:
            fail(f"--json missing {key}: {data}")
    if data["ok"] != (r.returncode == 0):
        fail(f"ok={data['ok']} disagrees with exit {r.returncode}")
    if not isinstance(data["disk_free_gb"], (int, float)) or data["disk_free_gb"] <= 0:
        fail(f"disk_free_gb not read on this host: {data}")
    # macOS and Linux always expose swap and pressure; "unreadable" there is a parser bug
    # (2026-11-24: decimal-comma locale "total = 0,00M" and zero swap total blanked both)
    if sys.platform in ("darwin", "linux"):
        if data.get("unreadable"):
            fail(f"metrics unreadable on {sys.platform}: {data['unreadable']} ({r.stderr.strip()})")
        if not isinstance(data["swap_pct"], (int, float)) or data["pressure"] not in (
                "normal", "warn", "critical"):
            fail(f"swap_pct/pressure not read: {data}")


def case_passthrough():
    r = guard(["run", "--", "sh", "-c", "echo out-line; echo err-line >&2; exit 7"])
    if r.returncode != 7:
        fail(f"exit code not passed through: {r.returncode}")
    if "out-line" not in r.stdout or "err-line" not in r.stderr:
        fail(f"stdio not passed through: {r.stdout!r} {r.stderr!r}")


def case_timeout_pgkill():
    pidf = SANDBOX / "grandchild.pid"
    t0 = time.time()
    r = guard(["run", "--timeout", "2", "--", "sh", "-c", f"sleep 300 & echo $! > {pidf}; wait"])
    took = time.time() - t0
    if r.returncode != 124:
        fail(f"timeout should exit 124, got {r.returncode}: {r.stderr}")
    if "timeout" not in r.stderr.lower():
        fail(f"no timeout line on stderr: {r.stderr!r}")
    if took > 15:
        fail(f"timeout took {took:.1f}s")
    gc = read_pid(pidf)
    if not wait_dead(gc):
        os.kill(gc, 9)
        fail(f"grandchild {gc} survived the timeout (only the shell was killed)")


def case_signal_forward():
    """A guard killed by SIGHUP/SIGTERM takes the child group with it (QA round 1, #1527)."""
    import signal as sig
    for signum, want in ((sig.SIGHUP, 129), (sig.SIGTERM, 143)):
        pidf = SANDBOX / f"sig{signum}.pid"
        env = dict(os.environ, ATHANOR_LOCKS_DIR=str(SANDBOX / "locks"), ATHANOR_GUARD_FAKE=OK_FAKE)
        g = subprocess.Popen([sys.executable, GUARD, "run", "--", "sh", "-c",
                              f"sleep 300 & echo $! > {pidf}; wait"], env=env)
        child = read_pid(pidf)
        g.send_signal(signum)
        rc = g.wait(timeout=20)
        if rc != want:
            fail(f"guard exit {rc} after signal {signum}, want {want}")
        if not wait_dead(child):
            os.kill(child, 9)
            fail(f"child {child} survived signal {signum} to the guard")


def case_no_ps():
    """ps missing or denied must not stop the SIGKILL escalation or the exit-code passthrough
    (apex QA round 2, codex)."""
    bindir = SANDBOX / "bin"
    bindir.mkdir()
    (bindir / "python3").symlink_to(sys.executable)
    env = dict(os.environ, PATH=str(bindir), ATHANOR_LOCKS_DIR=str(SANDBOX / "locks"),
               ATHANOR_GUARD_FAKE=OK_FAKE)
    pidf = SANDBOX / "stubborn.pid"
    stubborn = ("import os,signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                f"open({str(pidf)!r},'w').write(str(os.getpid())); time.sleep(30)")
    t0 = time.time()
    r = subprocess.run([sys.executable, GUARD, "run", "--timeout", "1", "--", sys.executable, "-c",
                        stubborn], env=env, capture_output=True, text=True, timeout=60)
    if r.returncode != 124:
        fail(f"no-ps timeout exit {r.returncode}, want 124: {r.stderr[-300:]}")
    child = read_pid(pidf)
    if not wait_dead(child):
        os.kill(child, 9)
        fail(f"SIGTERM-ignoring child {child} survived the timeout without ps")
    if time.time() - t0 > 20:
        fail("no-ps timeout took too long")
    r = subprocess.run([sys.executable, GUARD, "run", "--", sys.executable, "-c", "raise SystemExit(7)"],
                       env=env, capture_output=True, text=True, timeout=30)
    if r.returncode != 7:
        fail(f"no-ps passthrough exit {r.returncode}, want 7: {r.stderr[-300:]}")


def case_nested():
    """An outer guard's cleanup must not orphan an inner guard's child (apex QA round 3, codex):
    the outer reap SIGKILLed the inner guard mid-grace while the inner group survived."""
    for outer_args, sleep_s in ((["run"], "0.4"), (["run", "--timeout", "1"], "60")):
        marker = SANDBOX / "survived.marker"
        if marker.exists():
            marker.unlink()
        inner = ("import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(3); "
                 f"open({str(marker)!r}, 'w').write('x')")
        script = f"{sys.executable} {GUARD} run -- {sys.executable} -c \"{inner}\" & sleep {sleep_s}"
        r = guard([*outer_args, "--", "sh", "-c", script], timeout=90)
        time.sleep(5)
        if marker.exists():
            fail(f"inner guard's child survived the outer guard {outer_args} (rc {r.returncode})")


def case_nest_scope():
    """Apex QA round 4: nested cleanup is scoped to the guard's own descendants.
    Siblings survive, a 3-deep nest exits cleanly, a nested reap counts once, signals reach the child."""
    # 1. a finishing sibling must not kill a running sibling
    marker = SANDBOX / "sibling.done"
    script = (f"{sys.executable} {GUARD} run -- sh -c 'sleep 3; touch {marker}' & p=$!; sleep 1; "
              f"{sys.executable} {GUARD} run -- true; wait $p")
    r = guard(["run", "--", "sh", "-c", script], timeout=60)
    if r.returncode != 0 or not marker.exists():
        fail(f"sibling killed by a finishing sibling (rc {r.returncode}): {r.stderr[-300:]}")
    # 2. three levels deep, trivially true, exits 0 fast
    t0 = time.time()
    r = guard(["run", "--", sys.executable, GUARD, "run", "--", sys.executable, GUARD, "run", "--", "true"])
    if r.returncode != 0 or time.time() - t0 > 3:
        fail(f"3-deep nest rc {r.returncode} in {time.time() - t0:.1f}s, want 0 fast: {r.stderr[-300:]}")
    # 3. a nested reap reports its own stray once
    pidf = SANDBOX / "nstray.pid"
    r = guard(["run", "--", sys.executable, GUARD, "run", "--", "sh", "-c",
               f"sleep 300 > /dev/null 2>&1 & echo $! > {pidf}; exit 0"])
    stray = read_pid(pidf)
    if not wait_dead(stray):
        os.kill(stray, 9)
        fail("nested stray not reaped")
    if "reaped 2" in r.stderr:
        fail(f"nested reap double-counted: {r.stderr!r}")
    # 4. the child's signal mask is clean: a child that SIGTERMs itself dies of it
    r = guard(["run", "--", sys.executable, "-c", "import os,signal; os.kill(os.getpid(), signal.SIGTERM)"])
    if r.returncode != 143:
        fail(f"child SIGTERM to itself gave rc {r.returncode}, want 143 (blocked signal mask inherited?)")


def _probe_contract(path, command):
    path.write_text(
        "schema: athanor.contract/v1\nslug: host-guard-tree-probe\n"
        "goal: probe that guard and gate kill each other's check trees on timeout.\n"
        "created_at: '2026-11-25'\nfeatures:\n  - id: F1\n    name: probe\n    status: pending\n"
        "assertions:\n  phase: 4\n  checks:\n    - id: A1\n      description: probe\n"
        "      command: %s\n" % json.dumps(command))


def case_gate_tree():
    """Apex QA round 5: guard <-> contract.py gate, killed from either side, leaves no check alive."""
    contract = str(ROOT / "execution" / "contract.py")
    # 1. guard times out a gate: the gate's running check dies with it
    marker = SANDBOX / "gate-check.ran"
    yaml = SANDBOX / "tree1.yaml"
    _probe_contract(yaml, "sleep 6; touch %s" % marker)
    r = guard(["run", "--timeout", "2", "--", sys.executable, contract, "gate", str(yaml)], timeout=60)
    if r.returncode != 124:
        fail(f"guard over gate rc {r.returncode}, want 124: {r.stderr[-300:]}")
    time.sleep(7)
    if marker.exists():
        fail("gate's check survived the guard timeout (orphaned check group)")
    # 2. gate times out a check that runs a guard whose child ignores SIGTERM
    marker2 = SANDBOX / "inner-child.ran"
    yaml2 = SANDBOX / "tree2.yaml"
    child = ("import signal,time,pathlib; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
             "time.sleep(6); pathlib.Path(%r).touch()" % str(marker2))
    _probe_contract(yaml2, "%s %s run -- %s -c %s" % (sys.executable, GUARD, sys.executable,
                                                      shlex.quote(child)))
    env = dict(os.environ, ATHANOR_LOCKS_DIR=str(SANDBOX / "locks"), ATHANOR_GUARD_FAKE=OK_FAKE)
    subprocess.run([sys.executable, contract, "gate", str(yaml2), "--timeout-seconds", "2"],
                   env=env, capture_output=True, text=True, timeout=60)
    time.sleep(7)
    if marker2.exists():
        fail("gate timeout orphaned a SIGTERM-ignoring child of a guarded check")


def case_heavy_reentrant():
    """Apex QA round 5: a --heavy run nested inside a --heavy run reuses the ancestor's slot."""
    env = {"ATHANOR_MAX_HEAVY_BUILDS": "1", "ATHANOR_GUARD_WAIT": "1"}
    r = guard(["run", "--heavy", "--", sys.executable, GUARD, "run", "--heavy", "--", "true"], env_extra=env)
    if r.returncode != 0:
        fail(f"nested --heavy rc {r.returncode}, want 0 (slot not re-entrant): {r.stderr[-300:]}")
    r = guard(["run", "--heavy", "--", "bash", str(ROOT / "execution" / "heartbeat_wrap.sh"), "true"], env_extra=env)
    if r.returncode != 0:
        fail(f"--heavy over heartbeat_wrap rc {r.returncode}, want 0: {r.stderr[-300:]}")


def case_no_tmp():
    """Apex QA round 5: an unwritable TMPDIR must not crash the guard before it runs the command."""
    r = guard(["run", "--", "sh", "-c", "exit 7"], env_extra={"TMPDIR": "/nonexistent-athanor"})
    if r.returncode != 7:
        fail(f"TMPDIR unwritable: rc {r.returncode}, want 7 passthrough: {r.stderr[-300:]}")


def case_orphan_proof():
    """Apex QA round 6: a supervisor that SIGKILLs the guard's group (not a registry reader) must
    not orphan the command, directly or through heartbeat_wrap."""
    env = dict(os.environ, ATHANOR_LOCKS_DIR=str(SANDBOX / "locks"), ATHANOR_GUARD_FAKE=OK_FAKE)
    for label, argv in (("guard", [sys.executable, GUARD, "run", "--"]),
                        ("heartbeat_wrap", ["bash", str(ROOT / "execution" / "heartbeat_wrap.sh")])):
        pidf = SANDBOX / ("orphan-%s.pid" % label)
        p = subprocess.Popen(argv + ["sh", "-c", "echo $$ > %s; exec sleep 300" % pidf],
                             env=env, start_new_session=True,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        child = read_pid(pidf)
        time.sleep(0.5)
        os.killpg(p.pid, signal.SIGKILL)
        p.wait()
        if not wait_dead(child, secs=8):
            os.kill(child, signal.SIGKILL)
            fail("%s: SIGKILL of the supervisor's group orphaned the command" % label)


def case_sig_ign():
    """Apex QA round 6: signals inherited as ignored (nohup, background jobs) stay ignored by the
    guard and by contract.py gate."""
    def ign():
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
    env = dict(os.environ, ATHANOR_LOCKS_DIR=str(SANDBOX / "locks"), ATHANOR_GUARD_FAKE=OK_FAKE)
    p = subprocess.Popen([sys.executable, GUARD, "run", "--", "sh", "-c", "sleep 2; exit 0"],
                         env=env, preexec_fn=ign, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.8)
    p.send_signal(signal.SIGHUP)
    p.send_signal(signal.SIGINT)
    if p.wait(timeout=30) != 0:
        fail("guard with SIGHUP/SIGINT ignored died on them (rc %s), want 0" % p.returncode)
    yaml = SANDBOX / "ign.yaml"
    _probe_contract(yaml, "sleep 2")
    p = subprocess.Popen([sys.executable, str(ROOT / "execution" / "contract.py"), "gate", str(yaml)],
                         env=env, preexec_fn=ign, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.8)
    p.send_signal(signal.SIGHUP)
    if p.wait(timeout=60) != 0:
        fail("gate with SIGHUP ignored aborted on it (rc %s), want 0" % p.returncode)


def case_heavy_fanout():
    """Apex QA round 7: re-entrancy covers one serial nested --heavy call only. A nested --heavy
    still checks pressure, and parallel heavy siblings under one held slot still compete for slots."""
    crit = json.dumps({"swap_pct": 10, "pressure": "critical", "disk_free_gb": 500})
    env = {"ATHANOR_MAX_HEAVY_BUILDS": "1", "ATHANOR_GUARD_WAIT": "0"}
    inner = "ATHANOR_GUARD_FAKE='%s' %s %s run --heavy --wait 0 -- true; echo rc=$?" % (crit, sys.executable, GUARD)
    r = guard(["run", "--heavy", "--", "sh", "-c", inner], env_extra=env)
    if "rc=75" not in r.stdout:
        fail(f"nested --heavy under critical pressure was not refused: {r.stdout!r} {r.stderr[-200:]!r}")
    sib = "%s %s run --heavy --wait 0 -- sleep 2; echo rc=$?" % (sys.executable, GUARD)
    r = guard(["run", "--heavy", "--", "sh", "-c", "(%s) & (%s) & wait" % (sib, sib)], env_extra=env)
    rcs = sorted(x for x in r.stdout.split() if x.startswith("rc="))
    if rcs != ["rc=0", "rc=75"]:
        fail(f"two parallel heavy siblings under one held slot (max 1): got {rcs}, want one run + one refusal")


def case_wait_any():
    """Apex QA round 7: the command has no hidden child, so os.wait() in it fails at once."""
    t0 = time.time()
    r = guard(["run", "--timeout", "20", "--", sys.executable, "-c", "import os; os.wait()"])
    took = time.time() - t0
    if r.returncode == 124 or took > 5:
        fail(f"os.wait() in the command blocked (rc {r.returncode}, {took:.1f}s): the watchdog is its child")


def _load_guard():
    spec = importlib.util.spec_from_file_location("host_guard_under_test", GUARD)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def case_stale_registry():
    """Apex QA round 7: a registry entry whose recorded leader identity (pid + start time) does not
    match the live leader is a recycled pid. Plants one for an unrelated live session-leader sleep
    with a wrong start time (must survive, and the guard must say it is stale) and one with the
    right start time (must die, so the survival is not a parse failure)."""
    host = _load_guard()
    stale = subprocess.Popen(["sleep", "299"], start_new_session=True)
    ours = subprocess.Popen(["sleep", "298"], start_new_session=True)
    try:
        status, start = host.process_start(ours.pid)
        if status != "ok":
            fail("cannot read the start time of a live process")
        plant = ('echo "%d:Mon_Jan__1_00:00:00_1990" >> "${ATHANOR_GUARD_REGISTRIES##*:}"; '
                 'echo "%d:%s" >> "${ATHANOR_GUARD_REGISTRIES##*:}"; sleep 30 & exit 0'
                 % (stale.pid, ours.pid, start))
        r = guard(["run", "--", "sh", "-c", plant])
        if r.returncode != 0:
            fail(f"planting run rc {r.returncode}: {r.stderr[-300:]}")
        if not wait_dead(ours.pid):
            fail("an entry with the right leader identity was not signalled (control)")
        if stale.poll() is not None:
            fail("a stale registry entry (wrong start time) got an unrelated group killed")
        if "stale" not in r.stderr:
            fail(f"guard did not report the stale entry: {r.stderr[-300:]!r}")
    finally:
        for proc in (stale, ours):
            if proc.poll() is None:
                proc.kill()
            proc.wait()


def case_reap():
    pidf = SANDBOX / "stray.pid"
    r = guard(["run", "--", "sh", "-c", f"sleep 300 > /dev/null 2>&1 & echo $! > {pidf}; exit 0"])
    if r.returncode != 0:
        fail(f"reap run exit {r.returncode}: {r.stderr}")
    stray = read_pid(pidf)
    if not wait_dead(stray):
        os.kill(stray, 9)
        fail(f"stray {stray} outlived its parent and was not reaped")
    if "reaped 1" not in r.stderr:
        fail(f"no 'reaped 1' line: {r.stderr!r}")


def case_semaphore():
    env = dict(os.environ, ATHANOR_LOCKS_DIR=str(SANDBOX / "locks"), ATHANOR_GUARD_FAKE=OK_FAKE,
               ATHANOR_MAX_HEAVY_BUILDS="1")
    holder = subprocess.Popen([sys.executable, GUARD, "run", "--heavy", "--", "sleep", "4"], env=env)
    time.sleep(1.5)
    r = guard(["run", "--heavy", "--wait", "0", "--", "true"], {"ATHANOR_MAX_HEAVY_BUILDS": "1"})
    if r.returncode != 75 or "slot" not in r.stderr.lower():
        holder.kill()
        fail(f"second heavy run should exit 75 'build slot busy', got {r.returncode} {r.stderr!r}")
    r = guard(["run", "--", "true"], {"ATHANOR_MAX_HEAVY_BUILDS": "1"})
    if r.returncode != 0:
        holder.kill()
        fail("a non-heavy run must not need a build slot")
    r = guard(["run", "--heavy", "--wait", "20", "--", "true"], {"ATHANOR_MAX_HEAVY_BUILDS": "1"})
    holder.wait(timeout=20)
    if r.returncode != 0:
        fail(f"heavy run should get the slot once freed, got {r.returncode} {r.stderr!r}")


def case_pressure_refuse():
    bad = json.dumps({"swap_pct": 95, "pressure": "warn", "disk_free_gb": 500})
    marker = SANDBOX / "ran.marker"
    r = guard(["run", "--heavy", "--wait", "0", "--", "touch", str(marker)],
              {"ATHANOR_GUARD_FAKE": bad})
    if r.returncode != 75 or "swap" not in r.stderr.lower():
        fail(f"heavy run under swap pressure should exit 75 naming swap, got {r.returncode} {r.stderr!r}")
    if marker.exists():
        fail("command ran despite the refusal")


CASES = {n[5:]: f for n, f in globals().items() if n.startswith("case_")}

if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in CASES:
        print(f"usage: {sys.argv[0]} {{{'|'.join(CASES)}}}")
        sys.exit(2)
    if SANDBOX.exists():
        shutil.rmtree(SANDBOX)
    (SANDBOX / "locks").mkdir(parents=True)
    try:
        CASES[sys.argv[1]]()
    finally:
        shutil.rmtree(SANDBOX, ignore_errors=True)
    print(f"PASS: {sys.argv[1]}")

#!/usr/bin/env python3
"""Host guard: refuse heavy work under memory/disk pressure, kill and reap whole process groups.

    host_guard.py check [--json]
    host_guard.py run [--timeout SECS] [--heavy] [--wait SECS] -- CMD...

Exit codes: 0 ok, 3 check breach, 75 heavy run refused, 124 timeout, 128+n killed by signal n.
Stdlib only; macOS, Linux and Windows (x64 and ARM64). See docs/harness/HOST_GUARD.md.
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
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

EXIT_BREACH = 3
EXIT_REFUSED = 75
EXIT_TIMEOUT = 124
SIGNAL_EXIT_BASE = 128

DEFAULT_SWAP_PCT = 75
DEFAULT_MIN_DISK_GB = 20
DEFAULT_MAX_HEAVY_BUILDS = 2
DEFAULT_WAIT_SECONDS = 600
POLL_SECONDS = 5
KILL_GRACE_SECONDS = 5
REAP_GRACE_SECONDS = 2
NESTED_GRACE_SECONDS = 1
REGISTRIES_ENV = "ATHANOR_GUARD_REGISTRIES"
HEAVY_HELD_ENV = "ATHANOR_GUARD_HEAVY_HELD"
WIN_WARN_LOAD = 90
WIN_CRITICAL_LOAD = 95
LINUX_WARN_AVAIL_PCT = 10
LINUX_CRITICAL_AVAIL_PCT = 5
MACOS_PRESSURE = {1: "normal", 2: "warn", 4: "critical"}
BYTES_PER_GB = 1024 ** 3
SUBPROCESS_TIMEOUT = 10
LOCK_DEADLINE_SECONDS = 120
LOCK_POLL_SECONDS = 0.05
IS_WINDOWS = os.name == "nt"
FORWARDED_SIGNALS = ("SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT")
WATCHDOG_HANDSHAKE_SECONDS = 10
WATCHDOG_STOP_SECONDS = 3
WATCHDOG_GRACE_SECONDS = 1
WATCHDOG_DONE = b"d"
WAIT_SLICE_SECONDS = 0.5  # short waits so Ctrl-C reaches Python on Windows
UNKNOWN_START = "?"
HELD_SLOT_RE = re.compile(r"^build-slot-\d+\.lock(\.nested)*$")
# Runs as the session leader: double-forks the watchdog (same session and process group, but
# reparented to init, so it is never the command's child), then execs the command in place so
# the command keeps the leader's pid. argv: read-fd ack-fd cmd...
LAUNCHER_SRC = """\
import os, signal, sys, time
rfd, afd = int(sys.argv[1]), int(sys.argv[2])
cmd = sys.argv[3:]


def watchdog():
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, signal.SIG_IGN)
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    os.write(afd, b"%d\\n" % os.getpid())
    while True:
        try:
            data = os.read(rfd, 1)
            break
        except InterruptedError:
            continue
    if data != b"d":
        os.killpg(os.getpgrp(), signal.SIGTERM)
        time.sleep(@GRACE@)
        os.killpg(os.getpgrp(), signal.SIGKILL)
    os._exit(0)


mid = os.fork()
if mid == 0:
    if os.fork() == 0:
        watchdog()
    os._exit(0)
os.waitpid(mid, 0)
os.close(rfd)
os.close(afd)
for name in ("SIGPIPE", "SIGXFSZ"):
    if hasattr(signal, name):
        signal.signal(getattr(signal, name), signal.SIG_DFL)
try:
    os.execvp(cmd[0], cmd)
except OSError as exc:
    sys.stderr.write("host_guard: cannot start %s: %s\\n" % (cmd[0], type(exc).__name__))
    os._exit(127)
""".replace("@GRACE@", str(WATCHDOG_GRACE_SECONDS))


def log(msg: str) -> None:
    sys.stderr.write("host_guard: %s\n" % msg)
    sys.stderr.flush()


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        return int(raw)
    except ValueError:
        raise SystemExit("host_guard: %s must be an integer, got %r" % (name, raw))


# --- locks (idiom copied from pulse_dispatcher.py) -------------------------------------

def _lock_fd(fd, blocking=True, label="lock"):
    """Exclusive lock on fd: flock on POSIX, msvcrt.locking on Windows."""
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


def locks_dir() -> Path:
    override = os.environ.get("ATHANOR_LOCKS_DIR")
    base = Path(override).expanduser() if override else (Path.home() / ".athanor" / "locks")
    base.mkdir(parents=True, exist_ok=True)
    return base


def acquire_build_slot(max_slots: int):
    """Return (locked fd, lock name) of a free build-slot-<i>.lock, or None when all are held."""
    base = locks_dir()
    for i in range(max(1, max_slots)):
        slot = base / ("build-slot-%d.lock" % i)
        fd = os.open(str(slot), os.O_WRONLY | os.O_CREAT, 0o644)
        try:
            _lock_fd(fd, blocking=False, label=str(slot))
        except OSError:
            os.close(fd)
            continue
        return fd, slot.name
    return None


def acquire_nested_slot(held: str):
    """Sub-lock on the slot an ancestor holds: one serial nested --heavy call at a time. Returns
    (fd, lock name) or None when a sibling has it (the caller then competes for a normal slot)."""
    name = held + ".nested"
    fd = os.open(str(locks_dir() / name), os.O_WRONLY | os.O_CREAT, 0o644)
    try:
        _lock_fd(fd, blocking=False, label=name)
    except OSError:
        os.close(fd)
        return None
    return fd, name


def held_slot() -> str:
    """The slot lock name an ancestor guard exported, or "" (unset or malformed)."""
    raw = os.environ.get(HEAVY_HELD_ENV, "")
    return raw if HELD_SLOT_RE.match(raw) else ""


def release_build_slot(fd) -> None:
    try:
        _unlock_fd(fd)
        os.close(fd)
    except OSError:
        pass


# --- metrics ---------------------------------------------------------------------------

def _sysctl(name: str):
    out = subprocess.run(["sysctl", "-n", name], capture_output=True, text=True,
                         timeout=SUBPROCESS_TIMEOUT, check=True)
    return out.stdout.strip()


def _macos_swap_pct():
    # "total = 2048.00M  used = 1024.00M  free = 1024.00M  (encrypted)"
    fields = _sysctl("vm.swapusage").replace("=", " ").split()
    units = {"K": 1 / 1024, "M": 1, "G": 1024}

    def mb(key):
        raw = fields[fields.index(key) + 1]
        # sysctl prints the locale decimal separator ("0,00M")
        return float(raw[:-1].replace(",", ".")) * units[raw[-1].upper()]

    total, used = mb("total"), mb("used")
    return 0.0 if total <= 0 else round(100.0 * used / total, 1)


def _macos_pressure():
    return MACOS_PRESSURE.get(int(_sysctl("kern.memorystatus_vm_pressure_level")), "normal")


def _linux_meminfo():
    info = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        key, _, rest = line.partition(":")
        info[key] = int(rest.split()[0])
    return info


def _linux_swap_pct(info):
    total = info["SwapTotal"]
    return 0.0 if total <= 0 else round(100.0 * (total - info["SwapFree"]) / total, 1)


def _linux_pressure(info):
    avail_pct = 100.0 * info["MemAvailable"] / info["MemTotal"]
    if avail_pct < LINUX_CRITICAL_AVAIL_PCT:
        return "critical"
    return "warn" if avail_pct < LINUX_WARN_AVAIL_PCT else "normal"


def _windows_status():
    import ctypes

    class MemStatus(ctypes.Structure):
        _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

    st = MemStatus()
    st.dwLength = ctypes.sizeof(MemStatus)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
        raise OSError("GlobalMemoryStatusEx failed")
    # page file includes physical RAM backing; use the portion beyond RAM as swap
    swap_total = max(st.ullTotalPageFile - st.ullTotalPhys, 0)
    swap_used = max((st.ullTotalPageFile - st.ullAvailPageFile) - (st.ullTotalPhys - st.ullAvailPhys), 0)
    swap_pct = 0.0 if swap_total == 0 else round(100.0 * min(swap_used, swap_total) / swap_total, 1)
    if st.dwMemoryLoad >= WIN_CRITICAL_LOAD:
        pressure = "critical"
    else:
        pressure = "warn" if st.dwMemoryLoad >= WIN_WARN_LOAD else "normal"
    return swap_pct, pressure


def read_metrics() -> dict:
    """Return swap_pct, pressure, disk_free_gb (None when unreadable) and an unreadable list."""
    fake = os.environ.get("ATHANOR_GUARD_FAKE")
    if fake:
        data = json.loads(fake)
        return {"swap_pct": data.get("swap_pct", 0), "pressure": data.get("pressure", "normal"),
                "disk_free_gb": data.get("disk_free_gb", 10 ** 6), "unreadable": []}
    m = {"swap_pct": None, "pressure": None, "disk_free_gb": None, "unreadable": []}
    if sys.platform == "darwin":
        readers = {"swap": _macos_swap_pct, "pressure": _macos_pressure}
    elif IS_WINDOWS:
        readers = {"swap": lambda: _windows_status()[0], "pressure": lambda: _windows_status()[1]}
    else:
        readers = {"swap": lambda: _linux_swap_pct(_linux_meminfo()),
                   "pressure": lambda: _linux_pressure(_linux_meminfo())}
    for name, reader in readers.items():
        key = "swap_pct" if name == "swap" else "pressure"
        try:
            m[key] = reader()
        except (OSError, ValueError, KeyError, IndexError, ZeroDivisionError,
                subprocess.SubprocessError, AttributeError) as exc:
            log("%s source unreadable (%s), treating as ok" % (name, type(exc).__name__))
            m["unreadable"].append(name)
    try:
        m["disk_free_gb"] = round(shutil.disk_usage(os.getcwd()).free / BYTES_PER_GB, 1)
    except OSError as exc:
        log("disk source unreadable (%s), treating disk as ok" % type(exc).__name__)
        m["unreadable"].append("disk")
    return m


def evaluate(m: dict) -> list:
    breaches = []
    swap_max = env_int("ATHANOR_GUARD_SWAP_PCT", DEFAULT_SWAP_PCT)
    disk_min = env_int("ATHANOR_GUARD_MIN_DISK_GB", DEFAULT_MIN_DISK_GB)
    # macOS keeps swap allocated after memory is freed: high swap alone is not a breach, only
    # alongside warn/critical pressure or when pressure is unreadable (fail safe).
    swap_counts = m["pressure"] in ("warn", "critical", None)
    if m["swap_pct"] is not None and m["swap_pct"] > swap_max and swap_counts:
        breaches.append("swap %s%% used exceeds %d%%" % (m["swap_pct"], swap_max))
    if m["pressure"] in ("warn", "critical"):
        breaches.append("pressure %s" % m["pressure"])
    if m["disk_free_gb"] is not None and m["disk_free_gb"] < disk_min:
        breaches.append("disk %s GB free below %d GB" % (m["disk_free_gb"], disk_min))
    return breaches


def cmd_check(args) -> int:
    m = read_metrics()
    breaches = evaluate(m)
    if args.json:
        print(json.dumps({"swap_pct": m["swap_pct"], "pressure": m["pressure"],
                          "disk_free_gb": m["disk_free_gb"], "ok": not breaches,
                          "breaches": breaches, "unreadable": m["unreadable"]}))
    for line in breaches:
        log(line)
    return EXIT_BREACH if breaches else 0


# --- process group control -------------------------------------------------------------

def group_members(pgid: int):
    """PIDs alive (not zombie) in process group pgid, or None when ps is unavailable. POSIX."""
    try:
        out = subprocess.run(["ps", "-A", "-o", "pid=,pgid=,stat="], capture_output=True,
                             text=True, timeout=SUBPROCESS_TIMEOUT, check=True)
    except (OSError, subprocess.SubprocessError):
        return None
    pids = []
    for line in out.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[1] == str(pgid) and not parts[2].startswith("Z"):
            pids.append(int(parts[0]))
    return pids


def group_alive(pgid: int) -> bool:
    """True while the group can still be signalled; needs no external tool."""
    try:
        os.killpg(pgid, 0)
    except (ProcessLookupError, PermissionError):
        # ESRCH: gone. macOS EPERM: only an unreaped zombie is left
        return False
    return True


def _killpg(pgid: int, sig: int) -> None:
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        # macOS answers EPERM for a group holding only an unreaped zombie: nothing left to kill
        pass


def _taskkill(pid: int) -> None:
    try:
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)], capture_output=True,
                       timeout=SUBPROCESS_TIMEOUT)
    except (OSError, subprocess.SubprocessError) as exc:
        log("taskkill failed (%s), the process tree may survive" % type(exc).__name__)


def process_start(pid: int):
    """Identity of a live process: ("ok", start time string), ("gone", None) or ("unknown", None)
    when it cannot be read (no ps). The start time with the pid pins one process lifetime."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return "gone", None
    except PermissionError:
        pass  # alive, owned by someone else
    if sys.platform.startswith("linux"):
        try:
            fields = Path("/proc/%d/stat" % pid).read_text().rsplit(")", 1)[1].split()
            return "ok", fields[19]  # field 22: start time in clock ticks since boot
        except FileNotFoundError:
            return "gone", None
        except (OSError, IndexError):
            return "unknown", None
    try:
        out = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True,
                             text=True, timeout=SUBPROCESS_TIMEOUT,
                             env=dict(os.environ, LC_ALL="C"))
    except (OSError, subprocess.SubprocessError):
        return "unknown", None
    text = "_".join(out.stdout.split())
    return ("ok", text) if text else ("gone", None)


class Registry:
    """Process groups of nested guards' children, so a guard can reach its own descendants.

    A nested guard's child lives in its own session, out of the outer killpg's reach, and the
    inner guard itself may be SIGKILLed first. Every guard owns a fresh file for its subtree
    and exports REGISTRIES_ENV = ancestors' files + its own. When a guard starts its child it
    appends "<pgid>:<leader start time>" to every ANCESTOR file (never its own) and "-<pgid>"
    once done (a tombstone). A guard's cleanup reads only its own file, so siblings are
    untouched. Before signalling an entry the leader's identity is checked: a live leader with
    a different start time is a recycled pid (stale, skipped); a leader that is gone while the
    group lives is ours (a pid is not reused while its group exists); an identity that cannot be
    read is not signalled. POSIX only.
    """

    def __init__(self):
        inherited = os.environ.get(REGISTRIES_ENV, "")
        self.previous = inherited
        self.ancestors = [p for p in inherited.split(os.pathsep) if p]
        fd, self.path = tempfile.mkstemp(prefix="host-guard-", suffix=".pgids")
        os.close(fd)
        os.environ[REGISTRIES_ENV] = os.pathsep.join(self.ancestors + [self.path])
        self._logged = set()

    def _append_to_ancestors(self, token: str) -> None:
        for path in self.ancestors:
            try:
                with open(path, "a") as fh:
                    fh.write("%s\n" % token)
            except OSError as exc:
                log("registry write failed (%s), nested cleanup may miss a group"
                    % type(exc).__name__)

    def register(self, pgid: int) -> None:
        status, start = process_start(pgid)
        self._append_to_ancestors("%d:%s" % (pgid, start if status == "ok" else UNKNOWN_START))

    def done(self, pgid: int) -> None:
        self._append_to_ancestors("-%d" % pgid)

    def _log_once(self, pgid: int, why: str) -> None:
        if (pgid, why) not in self._logged:
            self._logged.add((pgid, why))
            log("registry entry for group %d %s, not signalled" % (pgid, why))

    def _entries(self) -> dict:
        try:
            tokens = Path(self.path).read_text().split()
        except OSError:
            return {}
        active = {}
        for tok in tokens:
            head, _, start = tok.partition(":")
            try:
                n = int(head)
            except ValueError:
                log("ignoring malformed registry entry %r" % tok[:40])
                continue
            if n < 0:
                active.pop(-n, None)
            else:
                active[n] = start or UNKNOWN_START
        return active

    def _is_ours(self, pgid: int, recorded: str) -> bool:
        status, now = process_start(pgid)
        if status == "gone":
            return True  # group alive without its leader: the leader had that pid, so it is ours
        if status == "unknown" or recorded == UNKNOWN_START:
            self._log_once(pgid, "has an unverifiable leader identity")
            return False
        if now != recorded:
            self._log_once(pgid, "is stale (the leader's start time differs)")
            return False
        return True

    def live_groups(self) -> list:
        return [pg for pg, start in sorted(self._entries().items())
                if group_alive(pg) and self._is_ours(pg, start)]

    def close(self) -> None:
        if self.previous:
            os.environ[REGISTRIES_ENV] = self.previous
        else:
            os.environ.pop(REGISTRIES_ENV, None)
        try:
            os.unlink(self.path)
        except OSError:
            pass


def _members_without_watchdog(pgid: int, wd):
    """Live pids in the group except the watchdog; None when ps is unavailable. Without ps the
    watchdog cannot be told from a stray, so it is stopped (the backstop ends early)."""
    members = group_members(pgid)
    if wd is None:
        return members
    if members is None or wd.pid is None:
        wd.stop()
        return members
    return [p for p in members if p != wd.pid]


def _group_busy(pgid: int, wd) -> bool:
    members = _members_without_watchdog(pgid, wd)
    return group_alive(pgid) if members is None else bool(members)


def terminate(proc: subprocess.Popen, registry, grace: float, wd=None) -> None:
    """SIGTERM the command's group and every registered nested group together, then SIGKILL
    whatever is left: nested groups after NESTED_GRACE_SECONDS, the rest after `grace`. The
    watchdog ignores SIGTERM, stays as the backstop and is not waited for; the final SIGKILL
    takes it too."""
    nested = registry.live_groups() if registry else []
    for pgid in [proc.pid] + nested:
        _killpg(pgid, signal.SIGTERM)
    start = time.monotonic()
    nested_killed = False
    while time.monotonic() - start < grace:
        if not nested_killed and time.monotonic() - start >= min(grace, NESTED_GRACE_SECONDS):
            for pgid in nested:
                _killpg(pgid, signal.SIGKILL)
            nested_killed = True
        proc.poll()  # reap the direct child: a zombie group leader keeps killpg(0) true on Linux
        if not _group_busy(proc.pid, wd) and not any(group_alive(pg) for pg in nested):
            break
        time.sleep(0.1)
    for pgid in [proc.pid] + nested:
        _killpg(pgid, signal.SIGKILL)


def kill_group(proc: subprocess.Popen, registry=None, wd=None) -> None:
    """Terminate the command's whole tree: SIGTERM, grace period, SIGKILL."""
    if IS_WINDOWS:
        _taskkill(proc.pid)
        return
    terminate(proc, registry, KILL_GRACE_SECONDS, wd)


def reap_group(proc: subprocess.Popen, registry=None, wd=None) -> None:
    """Kill every process still in the command's group (and nested guards' groups) after it exited."""
    if IS_WINDOWS:
        # Best effort: taskkill /T follows the parent chain, which is gone once the root exits,
        # so orphans reparented away from the root cannot be found (documented limit).
        _taskkill(proc.pid)
        return
    nested = registry.live_groups() if registry else []
    strays = _members_without_watchdog(proc.pid, wd)
    busy = group_alive(proc.pid) if strays is None else bool(strays)
    if not busy and not nested:
        return
    terminate(proc, registry, REAP_GRACE_SECONDS, wd)
    if strays is None:
        log("reaped stray process(es), count unknown (ps unavailable)")
    elif strays or nested:
        log("reaped %d stray process(es)" % (len(strays) + len(nested)))


def exit_code_of(returncode: int) -> int:
    return SIGNAL_EXIT_BASE - returncode if returncode < 0 else returncode


# --- run -------------------------------------------------------------------------------

def wait_for_heavy_slot(wait_secs: int, held: str = ""):
    """Return ((slot_fd, lock name), None) once healthy and a slot is free, else (None, reason).
    Under an ancestor's slot (`held`) the pressure check still runs, then one serial nested call
    takes the sub-lock on that slot; a busy sub-lock falls back to a normal host slot."""
    max_slots = env_int("ATHANOR_MAX_HEAVY_BUILDS", DEFAULT_MAX_HEAVY_BUILDS)
    deadline = time.monotonic() + wait_secs
    while True:
        breaches = evaluate(read_metrics())
        if breaches:
            reason = breaches[0]
        else:
            got = acquire_nested_slot(held) if held else None
            got = got or acquire_build_slot(max_slots)
            if got is not None:
                return got, None
            reason = "build slot busy (%d of %d held)" % (max_slots, max_slots)
        if time.monotonic() >= deadline:
            return None, reason
        time.sleep(min(POLL_SECONDS, max(deadline - time.monotonic(), 0.05)))


class Watchdog:
    """Backstop in the command's process group: if the guard dies without saying done (SIGKILLed
    by a supervisor), the pipe reaches EOF and the watchdog kills the group. Only the guard holds
    the write end; the launcher closes the read end before exec so the command never holds it.
    POSIX only; Windows has no equivalent here (documented gap)."""

    def __init__(self):
        self.pid = None
        self._wfd = None
        self._ack = None

    def spawn(self, cmd: list) -> subprocess.Popen:
        rfd, self._wfd = os.pipe()
        self._ack, afd = os.pipe()
        try:
            proc = subprocess.Popen([sys.executable, "-c", LAUNCHER_SRC, str(rfd), str(afd)] + cmd,
                                    start_new_session=True, pass_fds=(rfd, afd))
        finally:
            os.close(rfd)
            os.close(afd)
        self._handshake()
        return proc

    def _handshake(self) -> None:
        ready, _, _ = select.select([self._ack], [], [], WATCHDOG_HANDSHAKE_SECONDS)
        line = os.read(self._ack, 32) if ready else b""
        if line.strip().isdigit():
            self.pid = int(line.strip())
        else:
            log("watchdog did not start, the command is not orphan-proof")

    def abandon(self) -> None:
        """Close the pipe without "done": the watchdog treats it as a dead guard and kills the
        group. For an unexpected crash, where the command's tree was not reaped."""
        if self._wfd is not None:
            os.close(self._wfd)
            self._wfd = None
        if self._ack is not None:
            os.close(self._ack)
            self._ack = None

    def stop(self) -> None:
        """Tell the watchdog the guard is done and wait until it has exited."""
        if self._wfd is None:
            return
        try:
            os.write(self._wfd, WATCHDOG_DONE)
        except OSError:
            pass
        os.close(self._wfd)
        self._wfd = None
        try:
            select.select([self._ack], [], [], WATCHDOG_STOP_SECONDS)  # EOF: watchdog exited
        finally:
            os.close(self._ack)
            self._ack = None


def spawn(cmd: list, wd=None) -> subprocess.Popen:
    if IS_WINDOWS:
        return subprocess.Popen(cmd, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
    return wd.spawn(cmd) if wd else subprocess.Popen(cmd, start_new_session=True)


class _Signals:
    """Forward termination signals to the child tree; one that lands before the child exists
    is held and acted on right after the spawn, so the child starts with a clean signal mask."""

    def __init__(self, registry, wd=None):
        self.registry = registry
        self.wd = wd
        self.proc = None
        self.pending = None
        self.previous = {}

    def install(self) -> None:
        for name in FORWARDED_SIGNALS:
            sig = getattr(signal, name)
            if signal.getsignal(sig) == signal.SIG_IGN:
                continue  # nohup semantics: inherited as ignored, stays ignored
            self.previous[sig] = signal.signal(sig, self._handle)

    def _handle(self, signum, _frame) -> None:
        if self.proc is None:
            self.pending = signum
            return
        kill_group(self.proc, self.registry, self.wd)
        raise SystemExit(SIGNAL_EXIT_BASE + signum)

    def attach(self, proc) -> None:
        self.proc = proc
        if self.pending is not None:
            kill_group(proc, self.registry, self.wd)
            raise SystemExit(SIGNAL_EXIT_BASE + self.pending)

    def restore(self) -> None:
        for sig, handler in self.previous.items():
            signal.signal(sig, handler)


def _wait_sliced(proc, timeout) -> None:
    """proc.wait(timeout) in short slices so Ctrl-C is delivered promptly on Windows."""
    deadline = None if timeout is None else time.monotonic() + timeout
    while True:
        try:
            proc.wait(timeout=WAIT_SLICE_SECONDS)
            return
        except subprocess.TimeoutExpired:
            if deadline is not None and time.monotonic() >= deadline:
                raise


def _wait_for(proc, args, registry, wd=None) -> int:
    try:
        _wait_sliced(proc, args.timeout)
        code = exit_code_of(proc.returncode)
    except subprocess.TimeoutExpired:
        kill_group(proc, registry, wd)
        proc.wait()
        log("timeout after %ds, killed process group" % args.timeout)
        code = EXIT_TIMEOUT
    except KeyboardInterrupt:
        # Windows has no signal forwarding here: kill the tree before the slot is released
        kill_group(proc, registry, wd)
        return SIGNAL_EXIT_BASE + signal.SIGINT
    reap_group(proc, registry, wd)
    return code


def cmd_run(args) -> int:
    cmd = args.cmd[1:] if args.cmd[:1] == ["--"] else args.cmd
    if not cmd:
        raise SystemExit("host_guard: run needs a command after --")
    slot = None
    held_before = os.environ.get(HEAVY_HELD_ENV)
    if args.heavy:
        got, reason = wait_for_heavy_slot(args.wait, held_slot())
        if got is None:
            log("refused, %s" % reason)
            return EXIT_REFUSED
        slot, slot_name = got
        os.environ[HEAVY_HELD_ENV] = slot_name  # one serial nested --heavy call may sub-lock it
    registry = None
    if not IS_WINDOWS:
        try:
            registry = Registry()
        except OSError as exc:
            log("no nested-group registry (%s: temp dir unwritable), running without it"
                % type(exc).__name__)
    wd = None if IS_WINDOWS else Watchdog()
    sigs = None if IS_WINDOWS else _Signals(registry, wd)
    proc = None
    try:
        if sigs:
            sigs.install()
        if sigs and sigs.pending is not None:
            return SIGNAL_EXIT_BASE + sigs.pending  # signalled before anything started
        try:
            proc = spawn(cmd, wd)
        except OSError as exc:
            log("cannot start %s: %s" % (cmd[0], type(exc).__name__))
            return 127
        if registry:
            registry.register(proc.pid)
        if sigs:
            sigs.attach(proc)
        return _wait_for(proc, args, registry, wd)
    except Exception:
        if wd:
            wd.abandon()  # unexpected crash: let the watchdog reap the tree
        raise
    finally:
        if wd:
            wd.stop()
        if sigs:
            sigs.restore()
        if registry:
            if proc is not None:
                registry.done(proc.pid)
            registry.close()
        if slot is not None:
            release_build_slot(slot)
            if held_before is None:
                os.environ.pop(HEAVY_HELD_ENV, None)
            else:
                os.environ[HEAVY_HELD_ENV] = held_before


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="mode", required=True)
    check = sub.add_parser("check", help="exit 3 when swap, pressure or disk breach thresholds")
    check.add_argument("--json", action="store_true")
    run = sub.add_parser("run", help="run a command in its own process group")
    run.add_argument("--timeout", type=int, default=None, help="kill the group after SECS")
    run.add_argument("--heavy", action="store_true", help="wait for a healthy host and a slot")
    run.add_argument("--wait", type=int, default=env_int("ATHANOR_GUARD_WAIT", DEFAULT_WAIT_SECONDS),
                     help="max seconds to wait for --heavy (env ATHANOR_GUARD_WAIT, default %d)"
                     % DEFAULT_WAIT_SECONDS)
    run.add_argument("cmd", nargs=argparse.REMAINDER, help="-- CMD...")
    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return cmd_check(args) if args.mode == "check" else cmd_run(args)


if __name__ == "__main__":
    sys.exit(main())

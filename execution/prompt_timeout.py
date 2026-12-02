#!/usr/bin/env python3
"""prompt_timeout.py: dismiss a permission prompt or question nobody answers, so no session hangs.

    prompt_timeout.py watch --pane <pane> [--kind permission|question]
                                             watch one herdr pane in the foreground
    prompt_timeout.py start --pane <pane> [--kind permission|question]
                                             start `watch` detached and return at once

`--kind question` (GH #1528) watches an AskUserQuestion dialog. `permission_gate.sh question`
writes the pane's marker question_request.<pane, unsafe chars as _>.json and runs
`start --kind question`; `permission_gate.sh answered` and `attended` remove that pane's marker.
The question watcher reads only its own pane's marker. It waits up to
ATHANOR_QUESTION_ARM_SECONDS for the pane to become blocked, leaves at once when the marker is
gone or rewritten (answered, or a newer question; checked again after every herdr read), keeps
polling with its timer cleared while the pane is briefly not blocked and leaves only after a whole
arm window not blocked, restarts its timer on a state_change_seq change, and after a whole timeout
blocked on the same question sends Escape and then a message telling the session to decide for
itself. It holds its own lock (prompt_timeout.question.<pane>.lock) and retries it inside the arm
window.

`permission_gate.sh notify` runs `start` when HERDR_PANE_ID is set. The watcher polls
`herdr agent get <pane>`; a pane of this project's own claude session that stays `blocked` on one
prompt (unchanged state_change_seq) for the whole timeout gets Escape (a denial), then a message
saying the prompt was dismissed. A seq change while still blocked restarts the timer only when
the PermissionRequest hook rewrote permission_request.json (a new permission prompt); otherwise
the pane is on a question or plan dialog and the watcher leaves at once. It only ever dismisses,
never approves. Outside herdr it is a no-op (named gap). The exit code is always 0 and nothing
escapes as an exception.

Env: ATHANOR_PROMPT_TIMEOUT_SECONDS (default 180, float, <= 0 disables),
     ATHANOR_QUESTION_TIMEOUT_SECONDS (question kind; falls back to the prompt variable),
     ATHANOR_QUESTION_ARM_SECONDS (default 30, float),
     ATHANOR_PROMPT_TIMEOUT_POLL (default 5), HERDR_BIN_PATH (else `herdr` on PATH).
"""
import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import unicodedata
import uuid
from pathlib import Path

DEFAULT_TIMEOUT_SECONDS = 180.0
DEFAULT_POLL_SECONDS = 5.0
MIN_POLL_SECONDS = 0.01
MAX_POLL_SECONDS = 60.0
HERDR_CALL_TIMEOUT = 20
HERDR_WAIT_MS = 15000
HERDR_WAIT_CALL_TIMEOUT = 30
LOCK_STALE_SECONDS = 15.0
LOCK_HEARTBEAT_SECONDS = 2.0
DETAIL_MAX = 300
MARKER_RE = re.compile(r"ATHANOR[\W_]*MSG", re.IGNORECASE)
DEFUSED_MARKER = "[defused marker]"
PANE_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$")
SCRATCH = Path(".agent") / "memory" / "scratch"
REQUEST_FILE = SCRATCH / "permission_request.json"
DEFAULT_ARM_SECONDS = 30.0
KIND_PERMISSION = "permission"
KIND_QUESTION = "question"
QUESTION_TAG = "question: "
TIMEOUT_LOG = SCRATCH / "prompt_timeout.log"
DENIALS_LOG = SCRATCH / "permission_denials.log"
MESSAGE_PREFIX = "[ATHANOR MSG from harness]"
WINDOWS_DETACHED = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP


def env_float(name, default):
    """A finite float from the environment; unset, unparseable, nan or +-inf give the default."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if math.isfinite(value) else default


def timeout_seconds():
    """The prompt timeout in seconds; a value <= 0 disables the watcher."""
    return env_float("ATHANOR_PROMPT_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS)


def question_timeout_seconds():
    """The question timeout: its own variable, else the prompt one, else the default."""
    return env_float("ATHANOR_QUESTION_TIMEOUT_SECONDS", timeout_seconds())


def poll_seconds():
    """The poll interval, clamped so time.sleep never overflows or spins."""
    poll = env_float("ATHANOR_PROMPT_TIMEOUT_POLL", DEFAULT_POLL_SECONDS)
    return min(max(poll, MIN_POLL_SECONDS), MAX_POLL_SECONDS)


def append_line(path, text):
    """Append one line inside the project; a symlink or I/O failure is silently skipped."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_symlink():
            return
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(text + "\n")
    except OSError:
        pass


def log_outcome(pane, outcome):
    append_line(TIMEOUT_LOG, "%s\t%s\t%s" % (time.strftime("%Y-%m-%dT%H:%M:%S%z"), pane, outcome))


def find_herdr():
    """Path of the herdr binary, or None (then the watcher is a no-op)."""
    given = os.environ.get("HERDR_BIN_PATH", "").strip()
    if given:
        return given if os.path.isfile(given) and os.access(given, os.X_OK) else None
    return shutil.which("herdr")


def run_herdr(herdr, args, timeout):
    """Run herdr; returns the CompletedProcess or None on a spawn failure or timeout."""
    try:
        return subprocess.run([herdr] + args, capture_output=True, text=True, timeout=timeout,
                              stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return None


def get_agent(herdr, pane):
    """result.agent of `herdr agent get <pane>` as a dict, or None on any failure."""
    done = run_herdr(herdr, ["agent", "get", pane], HERDR_CALL_TIMEOUT)
    if done is None or done.returncode != 0:
        return None
    try:
        agent = json.loads(done.stdout)["result"]["agent"]
    except (ValueError, KeyError, TypeError):
        return None
    return agent if isinstance(agent, dict) else None


def is_own_pane(agent, root):
    """Only this project's own claude session is ever touched."""
    cwd = agent.get("cwd")
    if agent.get("agent") != "claude" or not isinstance(cwd, str) or not cwd:
        return False
    return os.path.realpath(cwd) == root


def seq_of(agent):
    """state_change_seq as an int, or None when missing or not an int (a bool is not one)."""
    seq = agent.get("state_change_seq")
    if isinstance(seq, bool) or not isinstance(seq, int):
        return None
    return seq


def request_stamp(path=REQUEST_FILE):
    """Identity of the hook's request file (mtime_ns, size, sha256), or None when missing."""
    try:
        if path.is_symlink():
            return None
        info = path.stat()
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None
    return (info.st_mtime_ns, info.st_size, digest)


def request_rewritten(since):
    """True when the request file exists and differs from the stamp taken at `since`."""
    now = request_stamp()
    return now is not None and now != since


def one_line(text):
    """Request-file text as data: control/format characters become spaces, markers defused."""
    flat = "".join(" " if unicodedata.category(ch)[0] == "C"
                   or unicodedata.category(ch) in ("Zl", "Zp") else ch for ch in text)
    return MARKER_RE.sub(DEFUSED_MARKER, flat)


def waiting_note():
    """What the prompt was waiting on, from the hook's request file ('' when unreadable)."""
    try:
        if REQUEST_FILE.is_symlink():
            return ""
        waiting = json.loads(REQUEST_FILE.read_text(encoding="utf-8"))
        tool = str(waiting["tool"])[:DETAIL_MAX]
        detail = str(waiting["detail"])[:DETAIL_MAX]
    except (OSError, ValueError, KeyError, TypeError):
        return ""
    return " It was waiting for: %s." % one_line("%s %s" % (tool, detail))


def dismissal_message(timeout):
    return ("%s The permission prompt waited %d s with nobody answering and was dismissed "
            "(denied).%s Do not retry that command. Take a route that needs no approval "
            "(project-relative paths, .tmp/sandbox/), or skip the step and list it for the "
            "operator in your report, then carry on." % (MESSAGE_PREFIX, int(timeout),
                                                          waiting_note()))


def safe_pane(pane):
    """The pane id as a file-name component: every char outside [A-Za-z0-9_.-] becomes `_`."""
    return re.sub(r"[^A-Za-z0-9_.-]", "_", pane)


def question_file(pane):
    """This pane's question marker (QA round 1: one shared marker mixed up two sessions)."""
    return SCRATCH / ("question_request.%s.json" % safe_pane(pane))


def question_note(path):
    """What the question asked, from the pane's marker, as data ('' when blank)."""
    try:
        if path.is_symlink():
            return ""
        asked = str(json.loads(path.read_text(encoding="utf-8"))["question"])
    except (OSError, ValueError, KeyError, TypeError):
        return ""
    asked = one_line(asked)[:DETAIL_MAX].strip()
    return ' It asked: "%s".' % asked if asked else ""


def question_message(timeout, path):
    return ("%s The question waited %d s with nobody answering and was dismissed.%s Do not ask "
            "it again. Decide yourself: take the reversible, non-destructive option, act, and "
            "report what you chose; if every option is destructive or irreversible, skip that "
            "step and list it for the operator, then carry on."
            % (MESSAGE_PREFIX, int(timeout), question_note(path)))


def working_own_pane(herdr, pane, root):
    """True when the pane is this project's claude session and it is running a turn."""
    agent = get_agent(herdr, pane)
    return (agent is not None and is_own_pane(agent, root)
            and agent.get("agent_status") == "working")


def dismiss(herdr, pane, timeout, root, message=None, tag=""):
    """Escape, wait for idle, tell the session. Each step runs only if the one before it worked.
    A session that is not idle in time because it is already working again (a queued message
    started the next turn) still gets the message: it queues behind the running turn.
    `message` defaults to the permission-prompt text; `tag` prefixes every logged outcome."""
    if message is None:
        message = dismissal_message(timeout)
    esc = run_herdr(herdr, ["agent", "send-keys", pane, "esc"], HERDR_CALL_TIMEOUT)
    if esc is None or esc.returncode != 0:
        log_outcome(pane, tag + "dismiss-failed: esc")
        return
    wait = run_herdr(herdr, ["agent", "wait", pane, "--until", "idle", "--until", "done",
                             "--timeout", str(HERDR_WAIT_MS)], HERDR_WAIT_CALL_TIMEOUT)
    idle = wait is not None and wait.returncode == 0
    if not idle and not working_own_pane(herdr, pane, root):
        log_outcome(pane, tag + "dismissed: esc sent, session not idle, message not sent")
    else:
        told = run_herdr(herdr, ["agent", "prompt", pane, message], HERDR_CALL_TIMEOUT)
        sent = told is not None and told.returncode == 0
        log_outcome(pane, tag + ("dismissed" if sent else "dismissed: message not delivered"))
    append_line(DENIALS_LOG, "%s\tprompt_timeout\t%s %sdismissed after %d s" % (
        time.strftime("%Y-%m-%dT%H:%M:%S%z"), pane, tag, int(timeout)))


class PaneLock:
    """One watcher per pane: an O_EXCL lock file holding the owner's token. A heartbeat thread
    touches it every LOCK_HEARTBEAT_SECONDS for the watcher's whole life, herdr calls included,
    so only a lock untouched for LOCK_STALE_SECONDS (a dead watcher) is taken over, and a
    watcher only ever removes a lock that still holds its own token."""

    def __init__(self, pane, stem="prompt_timeout"):
        self.path = SCRATCH / ("%s.%s.lock" % (stem, safe_pane(pane)))
        self.token = "%d-%s" % (os.getpid(), uuid.uuid4().hex)
        self._stop = threading.Event()
        self._beat = None

    def _create(self):
        fd = os.open(str(self.path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        with os.fdopen(fd, "w") as fh:
            fh.write(self.token)
        return True

    def acquire(self):
        """Take the pane, or False when a live watcher holds it."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        for _ in range(2):
            try:
                self._create()
            except FileExistsError:
                try:
                    if time.time() - self.path.stat().st_mtime <= LOCK_STALE_SECONDS:
                        return False
                    self.path.unlink()
                except FileNotFoundError:
                    pass
                continue
            self._beat = threading.Thread(target=self._heartbeat, daemon=True)
            self._beat.start()
            return True
        return False

    def owned(self):
        try:
            return self.path.read_text(encoding="utf-8") == self.token
        except OSError:
            return False

    def _heartbeat(self):
        while not self._stop.wait(LOCK_HEARTBEAT_SECONDS):
            if not self.owned():
                return
            try:
                os.utime(str(self.path), None)
            except OSError:
                pass

    def release(self):
        self._stop.set()
        if self.owned():
            try:
                self.path.unlink()
            except OSError:
                pass


def watch_loop(herdr, pane, timeout, poll, lock):
    """Poll until the pane is answered, left alone, or has been blocked for the whole timeout."""
    root = os.path.realpath(os.getcwd())
    last_seq, started, stamp = None, None, None
    while True:
        if not lock.owned():
            log_outcome(pane, "no-op: lock taken over by another watcher")
            return
        agent = get_agent(herdr, pane)
        if agent is None:
            log_outcome(pane, "no-op: herdr state unreadable")
            return
        if not is_own_pane(agent, root):
            log_outcome(pane, "no-op: not this project's claude pane")
            return
        if agent.get("agent_status") != "blocked":
            log_outcome(pane, "no-op: not blocked (answered or never blocked)")
            return
        seq = seq_of(agent)
        if seq is None:
            log_outcome(pane, "no-op: state_change_seq missing or not an integer")
            return
        if started is None:
            last_seq, started, stamp = seq, time.time(), request_stamp()
        elif seq != last_seq:
            if not request_rewritten(stamp):
                log_outcome(pane, "no-op: blocked on a dialog that is not a permission prompt")
                return
            last_seq, started, stamp = seq, time.time(), request_stamp()
        if time.time() - started >= timeout:
            dismiss(herdr, pane, timeout, root)
            return
        time.sleep(poll)


def question_poll(herdr, pane, root, lock, question):
    """One question-watcher poll. Returns (agent, None) to go on, or (None, outcome) to leave.
    `question` is (marker path, stamp). The marker is checked before the herdr read and again
    after it (QA round 1: an answer landing during the read must never get an Escape)."""
    marker, stamp = question
    if not lock.owned():
        return None, "no-op: lock taken over by another watcher"
    if request_stamp(marker) != stamp:
        return None, "no-op: question answered or replaced by a newer one"
    agent = get_agent(herdr, pane)
    if agent is None:
        return None, "no-op: herdr state unreadable"
    if not is_own_pane(agent, root):
        return None, "no-op: not this project's claude pane"
    if request_stamp(marker) != stamp:
        return None, "no-op: question answered or replaced during the herdr read"
    return agent, None


def dismiss_question(herdr, pane, timeout, root, question):
    """Dismiss the question, then remove its marker when it is still the one being watched."""
    marker, stamp = question
    dismiss(herdr, pane, timeout, root, question_message(timeout, marker), QUESTION_TAG)
    if request_stamp(marker) == stamp:
        try:
            marker.unlink()
        except OSError:
            pass


def question_loop(herdr, pane, timeout, poll, lock, question, arm):
    """Poll until the question is answered, left alone, or the pane has been blocked on it for
    the whole timeout; then dismiss it. Never answers. `arm` is (window seconds, deadline of the
    first window). "Answered" is the marker going away, not the pane leaving `blocked` (QA round
    1: a parallel permission prompt answered first unblocks the pane for a moment): while not
    blocked the timer is cleared, and the watcher leaves only after a whole arm window unblocked."""
    root = os.path.realpath(os.getcwd())
    window, unblocked_until = arm
    blocked_once, last_seq, started = False, None, None
    while True:
        agent, outcome = question_poll(herdr, pane, root, lock, question)
        if outcome is None and agent.get("agent_status") != "blocked":
            if started is not None:
                unblocked_until = time.time() + window
            last_seq, started = None, None
            if time.time() >= unblocked_until:
                outcome = ("no-op: not blocked for a whole arm window" if blocked_once
                           else "no-op: never blocked inside the arm window")
        elif outcome is None:
            blocked_once, seq = True, seq_of(agent)
            if seq is None:
                outcome = "no-op: state_change_seq missing or not an integer"
            elif seq != last_seq:
                last_seq, started = seq, time.time()
        if outcome is not None:
            log_outcome(pane, QUESTION_TAG + outcome)
            return
        if started is not None and time.time() - started >= timeout:
            dismiss_question(herdr, pane, timeout, root, question)
            return
        time.sleep(poll)


def acquire_within(lock, deadline, poll):
    """Take the lock, retrying until `deadline`: a newer question must not go unwatched because
    the previous question's watcher has not yet noticed it is over."""
    while not lock.acquire():
        if time.time() >= deadline:
            return False
        time.sleep(poll)
    return True


def cmd_watch_question(pane):
    timeout = question_timeout_seconds()
    if timeout <= 0:
        return
    herdr = find_herdr()
    if herdr is None:
        log_outcome(pane, QUESTION_TAG + "no-op: herdr not found")
        return
    marker = question_file(pane)
    stamp = request_stamp(marker)
    if stamp is None:
        log_outcome(pane, QUESTION_TAG + "no-op: no question request file")
        return
    poll = poll_seconds()
    window = max(env_float("ATHANOR_QUESTION_ARM_SECONDS", DEFAULT_ARM_SECONDS), 0.0)
    arm_deadline = time.time() + window
    lock = PaneLock(pane, "prompt_timeout.question")
    if not acquire_within(lock, arm_deadline, poll):
        log_outcome(pane, QUESTION_TAG + "no-op: lock held by a live watcher")
        return
    try:
        question_loop(herdr, pane, timeout, poll, lock, (marker, stamp), (window, arm_deadline))
    finally:
        lock.release()


def cmd_watch(pane, kind=KIND_PERMISSION):
    if kind == KIND_QUESTION:
        cmd_watch_question(pane)
        return
    timeout = timeout_seconds()
    if timeout <= 0:
        return
    herdr = find_herdr()
    if herdr is None:
        log_outcome(pane, "no-op: herdr not found")
        return
    lock = PaneLock(pane)
    if not lock.acquire():
        return
    try:
        watch_loop(herdr, pane, timeout, poll_seconds(), lock)
    finally:
        lock.release()


def cmd_start(pane, kind=KIND_PERMISSION):
    """Start `watch` detached from this process and return without waiting for it."""
    kwargs = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL,
              "stderr": subprocess.DEVNULL, "close_fds": True}
    if os.name == "nt":
        kwargs["creationflags"] = WINDOWS_DETACHED
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "watch", "--pane", pane,
                      "--kind", kind], **kwargs)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("command", choices=("watch", "start"))
    parser.add_argument("--pane", required=True)
    parser.add_argument("--kind", choices=(KIND_PERMISSION, KIND_QUESTION),
                        default=KIND_PERMISSION)
    args = parser.parse_args(argv)
    if not PANE_RE.match(args.pane):
        return
    if args.command == "watch":
        cmd_watch(args.pane, args.kind)
    else:
        cmd_start(args.pane, args.kind)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        pass
    except Exception as exc:  # never raise: a failed watcher must not disturb the session
        log_outcome("-", "error: %s" % type(exc).__name__)
    sys.exit(0)

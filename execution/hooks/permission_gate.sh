#!/usr/bin/env bash
# permission_gate.sh <request|notify|attended|question|answered> — a permission prompt must not
# freeze an unattended session silently.
#
# A native ask-prompt waits forever: the Bash timeout only starts once a
# command runs, and a command at a prompt never started. Left overnight, the
# session stops at the first ask and nothing says so (backlog P1, 2026-09-18).
#
#   request   PermissionRequest. ALLOWS exactly one thing: a single plain `rm` or `rmdir`
#             (no chaining, expansion, redirection or glob outside the last path
#             component) whose every operand resolves strictly inside the project root
#             and not under .git, .agent, .claude, .secrets or .env*. Brad 2026-12-02:
#             "The floor should never stop you from deleting files in your own
#             workspace. The workspace is your sandbox and is yours to manage." This
#             holds in UNATTENDED mode too. The hook never deletes anything itself.
#             Everything else: in UNATTENDED mode, DENY at once with a reason the agent
#             can act on, and log it; otherwise print nothing, so the normal prompt
#             shows. Any error in the allow logic falls through to that behaviour.
#   notify    Notification/permission_prompt (a prompt has waited ~6s with no
#             keystroke). Write a pending marker and post one comms.md block,
#             rate-limited, so a stuck session is visible from outside it. With
#             HERDR_PANE_ID set it also starts execution/prompt_timeout.py, which
#             dismisses a prompt nobody answers after 180 s.
#   attended  UserPromptSubmit. The operator typed, so they are here: clear
#             UNATTENDED, the pending marker and the question request.
#   question  PreToolUse/AskUserQuestion (GH #1528). In UNATTENDED mode the question is
#             REFUSED: exit 2, one message on stderr telling the agent to decide itself, one
#             line in permission_denials.log; the refusal holds even when python fails.
#             Otherwise it is allowed: write this pane's marker (id, ts, question) and, with a
#             valid HERDR_PANE_ID, start `prompt_timeout.py start --kind question`, which
#             dismisses a question nobody answers after ATHANOR_QUESTION_TIMEOUT_SECONDS.
#             The marker is question_request.<pane, unsafe chars as _>.json with a valid
#             HERDR_PANE_ID, else question_request.json (no watcher).
#   answered  PostToolUse/AskUserQuestion. Remove this pane's marker.
#
# UNATTENDED mode = .agent/memory/scratch/UNATTENDED exists. The agent writes it
# when the operator says they are away; the operator's next prompt removes it.
#
# Never fails a tool call except one path: the UNATTENDED refusal of `question` exits 2.
# Every other error path exits 0 silently, which leaves the flow exactly as it would be
# without this hook.
set -u

MODE="${1:-}"
SCRATCH=".agent/memory/scratch"
UNATTENDED="$SCRATCH/UNATTENDED"
PENDING="$SCRATCH/permission_pending.json"
DENIALS="$SCRATCH/permission_denials.log"
REQUEST="$SCRATCH/permission_request.json"
COMMS_WINDOW_SECONDS=1800
# The question marker is per pane (QA round 1: two sessions of one project shared one file).
# An invalid HERDR_PANE_ID counts as no pane: plain marker, no watcher.
PANE_RE='^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$'
QUESTION_PANE=""
QUESTION_REQUEST="$SCRATCH/question_request.json"
if [[ "${HERDR_PANE_ID:-}" =~ $PANE_RE ]]; then
    QUESTION_PANE="$HERDR_PANE_ID"
    QUESTION_REQUEST="$SCRATCH/question_request.${QUESTION_PANE//[^A-Za-z0-9_.-]/_}.json"
fi
CR=$'\r'
QUESTION_REFUSAL="UNATTENDED: the operator is away, so this question was not shown. Do not ask \
it again. Decide yourself: take the reversible, non-destructive option, act and report what you \
chose; if every option is destructive or irreversible, skip that step and list it for the \
operator. Logged to .agent/memory/scratch/permission_denials.log."

INPUT="$(cat 2>/dev/null || true)"

case "$MODE" in
request)
    UNATT=0; [ -f "$UNATTENDED" ] && UNATT=1
    HOOK_INPUT="$INPUT" python3 - "$DENIALS" "$REQUEST" "$UNATT" <<'PY' 2>/dev/null || exit 0
import json, os, re, shlex, sys, time, unicodedata
try:
    data = json.loads(os.environ["HOOK_INPUT"])
except Exception:  # malformed or absurdly nested: still answer the prompt below
    data = {}
if not isinstance(data, dict):
    data = {}
MASKS = (
    (r"(?i)([A-Za-z0-9_]*(?:key|token|secret|pass[a-z]*|auth[a-z]*)=)\S+", r"\1***"),
    (r"(?i)(bearer|basic|token)\s+\S+", r"\1 ***"),
    (r"://[^/@\s]+:[^@\s]+@", "://***@"),
    (r"(?i)(--(?:password|token|secret|api-key)[ =])\S+", r"\1***"),
    (r"xox[a-z]-\S+", "***"),
    (r"sk-[A-Za-z0-9_-]{8,}", "***"),
    (r"gh[a-z]_[A-Za-z0-9]{8,}", "***"),
)
DETAIL_MAX = 300
MASK_MAX_DEPTH = 20
DETAIL_WITHHELD = "(detail withheld)"
SECRET_KEY = re.compile(r"(?i)key|token|secret|pass|auth|credential")


def safe_write(path, text, append):
    """Write inside the project only. Every directory is opened O_NOFOLLOW relative to the
    verified parent fd, and the file likewise, so a symlink swapped in at any point is
    refused, never followed. Failure is silent: it must not change the decision."""
    try:
        parts = os.path.normpath(path).split(os.sep)
        fd = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
        for part in parts[:-1]:
            try:
                os.mkdir(part, 0o755, dir_fd=fd)
            except FileExistsError:
                pass
            fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        flags = os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | (os.O_APPEND if append else os.O_TRUNC)
        out = os.open(parts[-1], flags, 0o644, dir_fd=fd)
        with os.fdopen(out, "w") as fh:
            fh.write(text)
    except (OSError, ValueError):
        pass


def mask_structured(value, depth=0):
    """Mask the value of any credential-looking key; a subtree below the bound is dropped."""
    if depth > MASK_MAX_DEPTH:
        return "***"
    if isinstance(value, dict):
        return {k: "***" if SECRET_KEY.search(str(k)) else mask_structured(v, depth + 1)
                for k, v in value.items()}
    if isinstance(value, list):
        return [mask_structured(v, depth + 1) for v in value]
    return value


# "\r" and NUL: shlex splits on "\r" and keeps NUL, a shell does neither the same way.
SHELL_METACHARS = set("\n\r\0;&|<>$`(){}\\")
# zsh EXTENDED_GLOB adds ^ # ~ as pattern characters (it may be set in the user's zshrc).
GLOB_CHARS = "*?[^#~"
EXPANDING_PREFIXES = ("~", "=")  # tilde expansion; zsh "=cmd" expands to a path on $PATH
DELETE_COMMANDS = ("rm", "rmdir")
PROTECTED_TOP = (".git", ".agent", ".claude", ".secrets")
ENV_PREFIX = ".env"
WIN_TRAILING = " ."  # Windows drops trailing dots and spaces: ".git." is ".git"
WIN_SHORT_NAME = "~"  # an 8.3 short name ("GIT~1") can alias a protected directory


def is_protected(root, full):
    top = full[len(root) + 1:].split(os.sep)[0]
    # Fold the way case-insensitive file systems do: NFKC + casefold (".ſecrets" is
    # ".secrets" on APFS), drop format characters HFS+ ignores (".g‌it" is ".git").
    top = "".join(c for c in unicodedata.normalize("NFKC", top)
                  if unicodedata.category(c) != "Cf").casefold().rstrip(WIN_TRAILING)
    return (top in PROTECTED_TOP or top.startswith(ENV_PREFIX)
            or WIN_SHORT_NAME in top)


def inside_target(root, base, path, follow):
    """Absolute, strictly-inside-root, unprotected resolution of path (relative paths join
    base, the shell's cwd), or None. ".." is never collapsed lexically: realpath resolves the
    un-normalised path in kernel order (a symlink first, then its ".."). The parent is
    resolved and the last component kept literal (rm removes a symlink itself); follow=True
    resolves the last component too: a glob directory is entered, a trailing "/" or "/."
    makes rm follow a symlinked directory, and a last component "." or ".." names a directory."""
    raw = path if os.path.isabs(path) else os.path.join(base, path)
    head, name = os.path.split(raw)
    if follow or name in ("", ".", ".."):
        full = os.path.realpath(raw)
    else:
        full = os.path.join(os.path.realpath(head), name)
    if full != os.path.normpath(full):
        return None  # realpath gave up (symlink loop) and left ".." or "." unresolved
    if not full.startswith(root + os.sep):
        return None
    return None if is_protected(root, full) else full


def shell_cwd(root, data):
    """The shell's real directory from the payload (default: root), or None if unusable."""
    if "cwd" not in data:
        return root
    given = data["cwd"]
    if not isinstance(given, str) or not os.path.isabs(given):
        return None
    real = os.path.realpath(given)
    if real == root:
        return root
    if not real.startswith(root + os.sep) or is_protected(root, real):
        return None
    return real


def operand_in_workspace(root, base, operand):
    if not operand or operand.startswith(EXPANDING_PREFIXES):
        return False
    glob_at = min((operand.find(c) for c in GLOB_CHARS if c in operand), default=-1)
    if glob_at < 0:
        return inside_target(root, base, operand, False) is not None
    if "/" in operand[glob_at:] or "**" in operand:
        return False  # a glob only in the last component; "**" may recurse through symlinks
    directory = operand[:glob_at].rpartition("/")[0]
    if not directory:
        return False  # would expand at the project root or in the cwd itself
    return inside_target(root, base, directory, True) is not None


def workspace_delete(tool_name, tool_input, data):
    """True only for one plain rm/rmdir whose every operand lies inside the project."""
    try:
        command = tool_input.get("command") if isinstance(tool_input, dict) else None
        if tool_name != "Bash" or not isinstance(command, str):
            return False
        if SHELL_METACHARS & set(command):
            return False
        argv = shlex.split(command)
        if not argv or argv[0] not in DELETE_COMMANDS:
            return False
        # BSD/POSIX rm stops option parsing at the first operand: every later token is a
        # path even if it starts with "-". A lone "-" is an operand too.
        operands, options_done = [], False
        for token in argv[1:]:
            if options_done or token == "-" or not token.startswith("-"):
                operands.append(token)
                options_done = True
            elif token == "--":
                options_done = True
        root = os.path.realpath(os.getcwd())
        base = shell_cwd(root, data)
        if base is None or not operands:
            return False
        return all(operand_in_workspace(root, base, o) for o in operands)
    except Exception:  # any doubt: fall through to today's behaviour
        return False


tool = data.get("tool_name")
tin = data.get("tool_input")
allow_delete = workspace_delete(tool, tin, data)
if not isinstance(tool, str):
    tool = "?"
tool = tool[:DETAIL_MAX]
if not isinstance(tin, dict):
    tin = {}
try:
    detail = json.dumps(mask_structured(tin))
    for pattern, repl in MASKS:
        detail = re.sub(pattern, repl, detail)
    detail = detail[:DETAIL_MAX]
except Exception:  # whatever it was, never store it and never skip the decision
    detail = DETAIL_WITHHELD
# The Notification that follows carries only a message: remember what is waiting.
safe_write(sys.argv[2], json.dumps({"tool": tool, "detail": detail}), False)
if allow_delete:
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}}))
    sys.exit(0)
if sys.argv[3] != "1":
    sys.exit(0)  # attended: print nothing so the normal prompt shows
safe_write(sys.argv[1], f"{time.strftime('%Y-%m-%dT%H:%M:%S%z')}\t{tool}\t{detail}\n", True)
print(json.dumps({"hookSpecificOutput": {
    "hookEventName": "PermissionRequest",
    "decision": {
        "behavior": "deny",
        "message": (
            "UNATTENDED: the operator is away, so this permission prompt was "
            "denied instead of waiting on nobody. Do not retry it. Use a route "
            "that needs no approval (project-relative paths, .tmp/sandbox/, "
            "execution/safe_delete.py), or skip this step and list it for the "
            "operator in your report. Logged to "
            ".agent/memory/scratch/permission_denials.log."),
    },
}}))
PY
    ;;
notify)
    # Inside herdr, start the timeout watcher detached (it returns at once): an unanswered
    # prompt is dismissed as a denial after ATHANOR_PROMPT_TIMEOUT_SECONDS. See prompt_timeout.py.
    if [ -n "${HERDR_PANE_ID:-}" ] && [ -f execution/prompt_timeout.py ]; then
        python3 execution/prompt_timeout.py start --pane "$HERDR_PANE_ID" \
            </dev/null >/dev/null 2>&1 || true
    fi
    HOOK_INPUT="$INPUT" python3 - "$PENDING" "$COMMS_WINDOW_SECONDS" "$REQUEST" <<'PY' 2>/dev/null || exit 0
import fcntl, json, os, sys, time
from pathlib import Path
pending, window = Path(sys.argv[1]), int(sys.argv[2])
try:
    if Path(sys.argv[3]).is_symlink():
        raise OSError("request file is a symlink")
    waiting = json.loads(Path(sys.argv[3]).read_text())
    waiting_note = f" Waiting: {waiting['tool']} {waiting['detail']}"
except (OSError, ValueError, KeyError):
    waiting_note = ""
pending.parent.mkdir(parents=True, exist_ok=True)
# Concurrent prompts (subagents) fire notify together; serialise the
# read-check-append so the window really yields one notice (Codex QA).
lock = open(str(pending) + ".lock", "a")
fcntl.flock(lock, fcntl.LOCK_EX)
try:
    data = json.loads(os.environ["HOOK_INPUT"])
except Exception:
    data = {}
now = time.time()
previous = None
try:
    previous = json.loads(pending.read_text()).get("posted_at")
except Exception:
    pass
if not isinstance(previous, (int, float)) or isinstance(previous, bool):
    previous = None  # a corrupt marker must not silence the notice
message = str(data.get("message", "a permission prompt"))[:200]
record = {"since": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "message": message,
          "posted_at": previous}
if previous is None or now - previous > window:
    try:
        project = Path("WORKSPACE").read_text().strip() or "project"
    except OSError:
        project = "project"
    with open("comms.md", "a") as fh:
        fh.write(f"\n## [{project} -> OPERATOR] {time.strftime('%Y-%m-%d %H:%M')} — "
                 f"session waiting on a permission prompt\n\n"
                 f"{message}.{waiting_note} Nothing proceeds until someone answers it in the "
                 f"terminal. (permission_gate.sh; one notice per "
                 f"{window // 60} min)\n")
    record["posted_at"] = now
pending.write_text(json.dumps(record))
PY
    ;;
attended)
    # Peer messages, task notifications and loop ticks arrive as UserPromptSubmit too, but
    # the operator did not type them: leave the state files alone. Any doubt clears, as before.
    KEEP="$(HOOK_INPUT="$INPUT" python3 - <<'PY' 2>/dev/null || true
import json, os
# Must equal execution/timesheet.py NOT_OPERATOR. Duplicated on purpose: importing timesheet
# from a fail-safe hook would silently fall back to clearing the files if the import broke.
NOT_OPERATOR = ("<cross-session-message", "<task-notification",
                "[SYSTEM NOTIFICATION", "<<autonomous-loop", "<system-reminder", "[ATHANOR MSG from")
try:
    data = json.loads(os.environ["HOOK_INPUT"])
except Exception:  # malformed or absurdly nested: treat as an operator prompt
    data = {}
if not isinstance(data, dict):
    data = {}
prompt = data.get("prompt")
if isinstance(prompt, str) and prompt.lstrip().startswith(NOT_OPERATOR):
    print("keep")
PY
)"
    KEEP="${KEEP%"$CR"}"
    if [ "$KEEP" != "keep" ]; then
        rm -f "$UNATTENDED" "$PENDING" "$PENDING.lock" "$REQUEST" "$QUESTION_REQUEST"
    fi
    ;;
question)
    # PreToolUse/AskUserQuestion. The python step prints LOGGED (UNATTENDED, denial logged),
    # START (marker written) or nothing on any error. The UNATTENDED refusal does not depend on
    # it (QA round 1): it is decided here in bash. Only the refusal exits non-zero.
    UNATT=0; [ -f "$UNATTENDED" ] && UNATT=1
    VERDICT="$(HOOK_INPUT="$INPUT" python3 - "$DENIALS" "$QUESTION_REQUEST" "$UNATT" <<'PY' 2>/dev/null || true
import json, os, sys, time, unicodedata, uuid
QUESTION_MAX = 300
NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)


def first_question(raw):
    """The first question's text as one capped line ('' when the input has none)."""
    try:
        data = json.loads(raw)
        text = data["tool_input"]["questions"][0]["question"]
    except Exception:  # malformed, empty, wrong shape: no text, the question still shows
        return ""
    if not isinstance(text, str):
        return ""
    flat = "".join(" " if unicodedata.category(c)[0] == "C"
                   or unicodedata.category(c) in ("Zl", "Zp") else c for c in text)
    return flat[:QUESTION_MAX]


def write_request(path, question):
    """Atomic write of the request file; a symlinked target is an error, never written through."""
    if os.path.islink(path):
        raise OSError("request file is a symlink")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW, 0o644)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"id": uuid.uuid4().hex, "ts": time.time(), "question": question}, fh)
        os.replace(tmp, path)
    finally:
        if os.path.lexists(tmp):
            os.unlink(tmp)


def log_denial(path, question):
    if os.path.islink(path):
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write("%s\tAskUserQuestion\t%s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S%z"), question))


question = first_question(os.environ.get("HOOK_INPUT", ""))
if sys.argv[3] == "1":
    log_denial(sys.argv[1], question)
    print("LOGGED")
else:
    write_request(sys.argv[2], question)
    print("START")
PY
)"
    VERDICT="${VERDICT%"$CR"}"
    if [ "$UNATT" = 1 ]; then
        if [ "$VERDICT" != "LOGGED" ] && [ ! -L "$DENIALS" ]; then
            # python could not log it: record the refusal without the question text
            mkdir -p "$SCRATCH" 2>/dev/null
            printf '%s\tAskUserQuestion\t\n' "$(date +%Y-%m-%dT%H:%M:%S%z)" \
                2>/dev/null >>"$DENIALS"
        fi
        printf '%s\n' "$QUESTION_REFUSAL" >&2
        exit 2
    fi
    if [ "$VERDICT" = "START" ] && [ -n "$QUESTION_PANE" ] && [ -f execution/prompt_timeout.py ]
    then
        python3 execution/prompt_timeout.py start --pane "$QUESTION_PANE" --kind question \
            </dev/null >/dev/null 2>&1 || true
    fi
    ;;
answered)
    # PostToolUse/AskUserQuestion: the question was answered, so its watcher has nothing to do.
    rm -f "$QUESTION_REQUEST"
    ;;
esac
exit 0

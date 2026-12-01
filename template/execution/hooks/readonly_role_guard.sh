#!/usr/bin/env bash
# PreToolUse(Bash) guard: read-only roles (analyst, Explore, Plan, lead) may not build, serve or
# fan out gates (InunuNet/Athanor#1527 F3). A lexical tripwire, not a shell parser: the command is
# split into lower-case words and denied when a build pattern appears anywhere in the stream.
# Exit 2 + a stderr line denies; every other outcome (no agent_type, other roles, bad JSON, python
# missing or crashing) exits 0, because execution/host_guard.py is the host-level backstop.
IFS= read -r -d '' PYSRC <<'PY'
import json
import re
import sys

READONLY_ROLES = {"analyst", "Explore", "Plan", "lead"}
WORD_SPLIT_RE = re.compile(r"[\s'\";&|()<>${}\[\]`\\=,]+")
PART_SPLIT_RE = re.compile(r"[:-]+")
STRIPPED_EXTENSIONS = (".py", ".sh")
ALLOWED_DOT_DIRS = {".", "..", ".bin"}
SERVER_SCRIPT = "server.js"
BUILDER_WORDS = {"xcodebuild", "gradle", "gradlew", "webpack", "vite", "make", "gmake",
                 "parallel", "gate_sweep", "tsc", "ninja", "esbuild", "rollup", "http-server",
                 "live-server", "webpack-dev-server"}
PM_VERBS = {"build", "dev", "start", "serve", "watch", "preview"}
TOOL_VERBS = {
    "next": {"build", "dev", "start"},
    "cargo": {"build", "run", "test", "bench", "b", "r", "t", "c", "check", "clippy", "doc",
              "install", "tauri"},
    "firebase": {"emulators", "serve", "deploy"},
    "swift": {"build", "run", "test"},
    "go": {"build", "run", "test"},
    "cmake": {"build"},
    "dotnet": {"build", "run", "test", "watch"},
    "mvn": {"compile", "package", "install", "verify", "test"},
    "bazel": {"build", "run", "test"},
    "deno": {"task", "serve"},
    "ng": {"build", "serve"},
    "astro": {"build", "dev"},
    "contract": {"gate"},
    "host_guard": {"run"},
    "docker": {"build", "bake", "run"},
    "tauri": {"dev", "build"},
    "php": {"-s"},
    "node": {SERVER_SCRIPT},
    "react-scripts": {"build", "start"},
}
for _mono in ("turbo", "nx", "lerna"):
    TOOL_VERBS[_mono] = {"build", "dev", "start", "serve", "many"}
for _pm in ("npm", "pnpm", "yarn", "bun", "npx", "bunx"):
    TOOL_VERBS[_pm] = PM_VERBS
PROCS_RE = re.compile(r"^-[0-9oprtvxn]*P(\d*)$")
RAW_SPLIT_RE = re.compile(r"[\s()`$<>='\"\\]+")
SEGMENT_SPLIT_RE = re.compile(r"[|;&\n]+")
XARGS_NAMES = {"xargs", "gxargs"}
COMPOSE_VERBS = {"up", "build", "run", "start", "watch"}
PM_WORDS = {"npm", "pnpm", "yarn", "bun"}
PYTHON_WORDS = {"python", "python3"}
HTTP_SERVER_WORDS = {"http", "server"}


def segment_tokens(segment):
    return [t for t in RAW_SPLIT_RE.split(segment) if t]


def xargs_parallel(tokens):
    """True when a token after xargs asks for -P/--max-procs with a count other than 1."""
    for i, tok in enumerate(tokens):
        m = PROCS_RE.match(tok)
        if m and m.group(1):
            value = m.group(1)
        elif m or tok == "--max-procs":
            value = tokens[i + 1] if i + 1 < len(tokens) else ""
        else:
            continue
        if value != "1":
            return True
    return False


def raw_pattern(command):
    """Checks on raw tokens in original case: bare `next`, xargs -P/--max-procs per segment."""
    for segment in SEGMENT_SPLIT_RE.split(command.replace("\\\n", " ")):
        tokens = segment_tokens(segment)
        if any(t.split("@", 1)[0].rsplit("/", 1)[-1] == "next" for t in tokens):
            return "next"
        for i, tok in enumerate(tokens):
            if tok.rsplit("/", 1)[-1] in XARGS_NAMES:
                if xargs_parallel(tokens[i + 1:]):
                    return "xargs -P"
                break
    return None


def tool_name(token):
    """The tool a raw token names: its basename, or None for a fragment of a path or filename."""
    segments = token.split("@", 1)[0].split("/")
    base = segments[-1]
    hidden_dir = any(seg.startswith(".") and seg not in ALLOWED_DOT_DIRS for seg in segments[:-1])
    if not base or hidden_dir:
        return None
    for ext in STRIPPED_EXTENSIONS:
        if base.endswith(ext):
            base = base[:-len(ext)]
    return None if "." in base else base


def word_stream(command):
    """Lower-case raw tokens; the dotted module after `-m` becomes separate tokens."""
    tokens = [t for t in WORD_SPLIT_RE.split(command.lower().replace("\\\n", " ")) if t]
    out = []
    for i, tok in enumerate(tokens):
        if i and tokens[i - 1] == "-m":
            out.extend(part for part in tok.split(".") if part)
        else:
            out.append(tok)
    return out


def find_pattern(tokens):
    """One linear pass from the end; `later` holds every verb/tool word seen after the token."""
    later, pm_run_later = set(), False
    for i in range(len(tokens) - 1, -1, -1):
        tok = tokens[i]
        w = tool_name(tok)
        if w in BUILDER_WORDS:
            return w
        if w in TOOL_VERBS and TOOL_VERBS[w] & later:
            return f"{w} {sorted(TOOL_VERBS[w] & later)[0]}"
        if w in ("docker", "docker-compose") and (w == "docker-compose" or "compose" in later) \
                and COMPOSE_VERBS & later:
            return "docker compose " + sorted(COMPOSE_VERBS & later)[0]
        if w in PYTHON_WORDS and HTTP_SERVER_WORDS <= later:
            return "python http.server"
        if w in ("xargs", "gxargs") and pm_run_later:
            return "xargs <pm> run"
        if w in PM_WORDS and "run" in later:
            pm_run_later = True
        later.add(tok)
        later.update(part for part in PART_SPLIT_RE.split(tok) if part)
        if w:
            later.add(w)
        if tok.rsplit("/", 1)[-1] == SERVER_SCRIPT:
            later.add(SERVER_SCRIPT)
    return None


def main():
    data = json.loads(sys.stdin.read())
    role = data.get("agent_type")
    if role not in READONLY_ROLES or data.get("tool_name", "Bash") != "Bash":
        return 0
    command = data["tool_input"]["command"]
    hit = raw_pattern(command) or find_pattern(word_stream(command))
    if hit:
        print(f"readonly_role_guard: read-only role: {role} may not build/serve/fan out gates "
              f"('{hit}'); rephrase (grep 'next.build') or hand the run to the lead/dev",
              file=sys.stderr)
        return 2
    return 0


try:
    sys.exit(main())
except Exception:
    sys.exit(0)
PY
python3 -c "$PYSRC"
[ $? -eq 2 ] && exit 2
exit 0

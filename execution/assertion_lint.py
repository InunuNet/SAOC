#!/usr/bin/env python3
"""assertion_lint.py -- lint rules for contract assertion shell commands.

Three error rules and one advisory. The error rules are about assertions
whose recorded verdict does not actually depend on the thing they claim to
test:

  vacuous-exit           An assertion's top-level control flow can only ever
                          reach a constant-success statement (echo/printf/
                          true/:), regardless of what its real test evaluates
                          to -- so contract.py's returncode-only verdict
                          always records a pass.
  self-referential-grep  An assertion reads a verifier script's own source
                          (grep/egrep/fgrep/awk/sed/cat) instead of executing
                          it, proving a string is present in a file rather
                          than that the verifier passes.

lint_command(cmd) -> list[dict] is the only public entry point. Each finding
is {"rule": <rule-name>, "message": <human-readable explanation>}.

Both rules parse the shell command with a small quote/`$( )`-aware scanner
(see `_split_top_level`) rather than a regex, so a `&&`/`||`/`|` that occurs
inside a quoted string or a command substitution is never mistaken for a
top-level control operator.
"""
import re
import shlex

RULE_VACUOUS = "vacuous-exit"
RULE_SELF_REF = "self-referential-grep"
RULE_AWK_NL = "awk-newline-regex"
RULE_BRITTLE_COUNT = "brittle-exact-count"

# Commands whose exit status is a compile-time constant (0), independent of
# their arguments -- the shapes seen wrapping a real test in the corpus.
CONST_SUCCESS_CMDS = {"echo", "printf", "true", ":"}

# Commands that READ a file's content rather than execute it.
READER_CMDS = {"grep", "egrep", "fgrep", "awk", "sed", "cat"}

AWK_CMDS = {"awk", "gawk", "mawk", "nawk"}

# awk options that consume the following token, so it is not the program.
AWK_ARG_FLAGS = {"-v", "-F", "-f", "-e", "-i", "-E"}

# A regex literal may only start where an operand is expected; after one of
# these characters a `/` is division instead.
AWK_OPERAND_END = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_)]$")

# `grep -c ...` inside a command substitution, compared for exact equality
# against a non-zero literal. Zero is excluded: "no match" is stable.
BRITTLE_COUNT_RE = re.compile(
    r"grep(?=\s)[^)]*?(?:\s-[A-Za-z]*c[A-Za-z]*|\s--count)\b[^)]*\)[\"']?\s*"
    r"(?:-eq|==?)\s*(?!0\b)\d+"
)


def _tokenize(text):
    """Best-effort shell word-splitting. Falls back to a quote-aware regex
    when shlex chokes on unbalanced/unusual quoting rather than raising --
    lint_command must never crash on a live corpus command."""
    try:
        return shlex.split(text, posix=True)
    except ValueError:
        return re.findall(r"""'[^']*'|"[^"]*"|\S+""", text)


def _split_top_level(cmd, ops):
    """Split `cmd` into a list of (text, preceding_operator) pairs, splitting
    only on operators in `ops` (a subset of {'&&', '||', ';', '|'}; ';' also
    matches a bare newline) that occur OUTSIDE any quoting or `$( )` nesting.

    Quoting rules mirror POSIX shell closely enough for the corpus this lints:
      - single quotes are fully literal (no operator, no `$( )`, no escape)
        UNLESS we are directly inside a double-quoted string, where a bare
        `'` is itself just a literal character (real bash semantics -- `'`
        has no special meaning inside "...").
      - `$( )` opens a fresh parsing context even when nested inside an outer
        double-quoted string (real bash: command substitution content is
        re-parsed from scratch), so quotes/operators inside it behave as if
        top-level again.
    """
    stack = []  # entries: 'squote' | 'dquote' | 'paren'
    buf = []
    op = None
    segs = []
    i, n = 0, len(cmd)
    while i < n:
        c = cmd[i]
        top = stack[-1] if stack else None

        if top == "squote":
            buf.append(c)
            if c == "'":
                stack.pop()
            i += 1
            continue

        if c == "\\" and i + 1 < n:
            buf.append(c)
            buf.append(cmd[i + 1])
            i += 2
            continue

        if c == "'" and top != "dquote":
            stack.append("squote")
            buf.append(c)
            i += 1
            continue

        if c == "$" and i + 1 < n and cmd[i + 1] == "(":
            stack.append("paren")
            buf.append("$(")
            i += 2
            continue

        if c == '"':
            if top == "dquote":
                stack.pop()
            else:
                stack.append("dquote")
            buf.append(c)
            i += 1
            continue

        if c == ")" and top == "paren":
            stack.pop()
            buf.append(c)
            i += 1
            continue

        if not stack:
            if "&&" in ops and cmd[i:i + 2] == "&&":
                segs.append(("".join(buf).strip(), op)); buf = []; op = "&&"; i += 2; continue
            if "||" in ops and cmd[i:i + 2] == "||":
                segs.append(("".join(buf).strip(), op)); buf = []; op = "||"; i += 2; continue
            if ";" in ops and c in (";", "\n"):
                segs.append(("".join(buf).strip(), op)); buf = []; op = ";"; i += 1; continue
            if "|" in ops and c == "|" and cmd[i:i + 2] != "||":
                segs.append(("".join(buf).strip(), op)); buf = []; op = "|"; i += 1; continue

        buf.append(c)
        i += 1

    segs.append(("".join(buf).strip(), op))
    return [s for s in segs if s[0]]


def _pipeline_tail(clause):
    """The last stage of a top-level `|` pipeline -- the stage whose exit
    status the pipeline as a whole reports."""
    stages = _split_top_level(clause, {"|"})
    return stages[-1][0] if stages else clause


def _is_const_success_stage(text):
    """True iff the pipeline stage's own command name is a constant-success
    builtin (echo/printf/true/:)."""
    toks = _tokenize(text)
    return bool(toks) and toks[0] in CONST_SUCCESS_CMDS


def _lint_vacuous(cmd):
    """Find the top-level clause that necessarily determines the whole
    command's exit status, and flag it when that clause can only ever
    resolve to a constant-success command.

      - `;`/newline-separated statements run unconditionally in sequence, so
        a trailing constant-success statement always runs last and always
        masks whatever ran before it.
      - within the LAST such statement, `A && B || C` (or a bare `X || Y`)
        masks a real failure once the final `||` fallback resolves to a
        constant-success pipeline tail: whichever of B/C actually runs, the
        reported status is 0.
      - `A && B` alone is NOT vacuous: when A fails, B never runs, and A's
        own (real) exit status propagates untouched.
    """
    clauses = _split_top_level(cmd, {";"})
    if not clauses:
        return None
    last_text, _ = clauses[-1]

    and_or = _split_top_level(last_text, {"&&", "||"})
    if len(and_or) == 1:
        # A trailing constant-success statement only MASKS a real failure
        # when something ran before it. A bare, single, unconditional
        # "true"/"echo x"/":" -- with no `;`/`&&`/`||` anywhere in the
        # command at all -- is a deliberate always-pass placeholder (e.g. a
        # fixture contract used only to exercise unrelated tooling), not a
        # real test whose result is being thrown away.
        if len(clauses) > 1 and _is_const_success_stage(_pipeline_tail(and_or[0][0])):
            return f"trailing statement {and_or[0][0]!r} always runs and always succeeds"
        return None

    last_op = and_or[-1][1]
    tail_text = and_or[-1][0]
    if last_op == "||" and _is_const_success_stage(_pipeline_tail(tail_text)):
        return f'"{last_op} {tail_text}" always succeeds, masking a real failure'
    return None


def _reader_file_operands(cmd_name, args):
    """Extract the FILE operands (not flags, and for the grep family, not
    the search pattern) from a reader command's argument list."""
    non_flags = []
    skip_next = False
    for a in args:
        if skip_next:
            skip_next = False
            continue
        if a.startswith("-") and a != "-":
            if a in ("-e", "-f") and cmd_name in ("grep", "egrep", "fgrep"):
                skip_next = True
            continue
        non_flags.append(a)

    if cmd_name in ("grep", "egrep", "fgrep"):
        return non_flags[1:]  # first non-flag token is the search PATTERN
    if cmd_name == "awk":
        return non_flags[1:]  # first non-flag token is the awk program
    if cmd_name == "sed":
        return non_flags[1:]  # first non-flag token is the sed script
    if cmd_name == "cat":
        return non_flags
    return []


def _is_scoped_verifier_source(path):
    """True iff `path` names a verify_*.py or verify_*.sh file that lives
    under execution/checks/ or any goldens/ directory -- the only places a
    read-instead-of-execute is a genuine self-check rather than an ordinary
    source assertion (execution/verify_agents.sh is a production script that
    merely happens to be named verify_*, and is out of scope)."""
    p = path.strip("'\"")
    if "$" in p:
        return False  # can't resolve a variable reference statically
    name = p.rsplit("/", 1)[-1]
    if not (name.startswith("verify_") and (name.endswith(".py") or name.endswith(".sh"))):
        return False
    return "execution/checks/" in p or p.startswith("goldens/") or "/goldens/" in p


def _lint_self_ref(cmd, depth=0):
    findings = []
    if depth > 4:
        return findings
    clauses = _split_top_level(cmd, {"&&", "||", ";"})
    for text, _op in clauses:
        stages = _split_top_level(text, {"|"})
        for stage_text, _pop in stages:
            toks = _tokenize(stage_text)
            if not toks:
                continue
            # Scan for the reader/wrapper command anywhere in the stage --
            # not just the first token -- so a shell keyword prefix (`do`,
            # `then`, a leading `!` negation) does not hide it.
            i = 0
            while i < len(toks):
                name = toks[i].split("/")[-1]

                if name in ("bash", "sh") and "-c" in toks[i:]:
                    ci = toks.index("-c", i)
                    if ci + 1 < len(toks):
                        findings.extend(_lint_self_ref(toks[ci + 1], depth + 1))
                    i = ci + 2
                    continue

                if name in READER_CMDS:
                    args = toks[i + 1:]
                    for path in _reader_file_operands(name, args):
                        if _is_scoped_verifier_source(path):
                            findings.append({
                                "rule": RULE_SELF_REF,
                                "message": (
                                    f"reads verifier source {path!r} with {name} instead of "
                                    f"executing it -- run it directly (python3/bash {path}) "
                                    "and assert on its own exit code"
                                ),
                            })
                    i = len(toks)  # the rest of the stage is this command's args
                    continue

                i += 1
    return findings


def _awk_program_regexes(prog):
    """Yield (regex_body) for every regex literal in an awk program, telling
    them apart from string literals ("...\\n" is a string, not a regex) and
    from division. Only PATTERN-position regexes (brace depth 0: rule
    patterns and range operands) are yielded -- one inside an action body
    `{...}` (split/match/sub/gsub/`~` on a string) can legitimately match a
    newline. A real newline inside a literal ends the scan of it and is
    reported as part of the body, since awk rejects or never matches it."""
    i, n = 0, len(prog)
    prev = ""  # previous non-space character outside strings/regexes
    depth = 0
    while i < n:
        c = prog[i]
        if c == '"':
            i += 1
            while i < n and prog[i] != '"':
                i += 2 if prog[i] == "\\" else 1
            prev = '"'
            i += 1
        elif c == "#":
            while i < n and prog[i] != "\n":
                i += 1
        elif c == "/" and prev not in AWK_OPERAND_END and prev != '"':
            j, in_class = i + 1, False
            while j < n:
                if prog[j] == "\\":
                    j += 2
                    continue
                if prog[j] == "[":
                    in_class = True
                elif prog[j] == "]":
                    in_class = False
                elif (prog[j] == "/" and not in_class) or prog[j] == "\n":
                    break
                j += 1
            if depth == 0:
                yield prog[i + 1:j + 1] if j < n and prog[j] == "\n" else prog[i + 1:j]
            prev = "/"
            i = j + 1
        else:
            if c == "{":
                depth += 1
            elif c == "}":
                depth = max(0, depth - 1)
            if not c.isspace():
                prev = c
            i += 1


def _awk_invocation(toks):
    """Split an awk token list (everything after the awk word) into
    (program, rs_changed). The program is the first non-option token."""
    prog, rs_changed, i = None, False, 0
    while i < len(toks):
        t = toks[i]
        if t in ("-e", "--source") and i + 1 < len(toks):
            prog = toks[i + 1]
            break
        if t.startswith("--source="):
            prog = t[len("--source="):]
            break
        if t in AWK_ARG_FLAGS and i + 1 < len(toks):
            if t == "-v" and re.match(r"RS=", toks[i + 1]):
                rs_changed = True
            if t == "-f":
                return None, True  # program lives in a file; cannot judge it
            i += 2
            continue
        if t.startswith("-v") and t[2:].startswith("RS="):
            rs_changed = True
        elif t.startswith("-") and t != "-":
            pass
        else:
            prog = t
            break
        i += 1
    if prog is not None and re.search(r"\bRS\s*=(?!=)", prog):
        rs_changed = True
    return prog, rs_changed


def _lint_awk_newline(cmd, depth=0):
    findings = []
    if depth > 4:
        return findings
    for text, _op in _split_top_level(cmd, {"&&", "||", ";"}):
        for stage_text, _pop in _split_top_level(text, {"|"}):
            toks = _tokenize(stage_text)
            for i, tok in enumerate(toks):
                name = tok.split("/")[-1]
                if name in ("bash", "sh") and "-c" in toks[i:]:
                    ci = toks.index("-c", i)
                    if ci + 1 < len(toks):
                        findings.extend(_lint_awk_newline(toks[ci + 1], depth + 1))
                    break
                if name not in AWK_CMDS:
                    continue
                prog, rs_changed = _awk_invocation(toks[i + 1:])
                if prog is None or rs_changed:
                    break
                for body in _awk_program_regexes(prog):
                    if "\\n" in body or "\n" in body:
                        findings.append({
                            "rule": RULE_AWK_NL,
                            "message": (
                                f"awk regex /{body.strip()[:40]}/ contains a newline -- awk is "
                                "line-oriented, so it can never match a record and a range "
                                "`/start/,/end\\n.../` never terminates (runs to EOF); use "
                                "sed -n '/a/,/b/p' or an anchored single-line end pattern, "
                                "or set RS"
                            ),
                        })
                        break
                break
    return findings


def lint_command(cmd):
    """Lint a single assertion shell command. Returns a list of
    {"rule": str, "message": str} findings; empty when clean."""
    findings = []
    if not cmd or not cmd.strip():
        return findings
    msg = _lint_vacuous(cmd)
    if msg:
        findings.append({"rule": RULE_VACUOUS, "message": msg})
    findings.extend(_lint_self_ref(cmd))
    findings.extend(_lint_awk_newline(cmd))
    return findings


def advise_command(cmd):
    """Advisory findings for a shell command: same shape as lint_command, but
    a caller must report them as warnings and never reject on them."""
    if not cmd or not BRITTLE_COUNT_RE.search(cmd):
        return []
    return [{
        "rule": RULE_BRITTLE_COUNT,
        "message": (
            "grep -c compared for exact equality breaks on any harmless refactor "
            "that adds or removes a matching line; use -ge N unless the exact "
            "count is the point"
        ),
    }]


# ---------------------------------------------------------------------------
# Behaviour classifier: does a shell check EXECUTE anything, or only inspect
# files? `contract.py validate --strict` refuses a contract of proxies only.
# ---------------------------------------------------------------------------

# Command words that only read or compare files and print; a check built
# solely from these proves a string is present, never that code ran.
STATIC_INSPECTION_CMDS = {
    "test", "[", "[[", "grep", "egrep", "fgrep", "rg", "cat", "head", "tail", "wc", "ls",
    "stat", "find", "file", "cmp", "diff", "true", ":", "echo", "printf", "jq", "awk", "sed",
    "sort", "uniq", "cut", "tr",
}

# Words that lead a clause but run nothing themselves; the next word is the command.
_TRANSPARENT_WORDS = {"!", "{", "if", "then", "do", "else", "elif", "while", "until"}
# Words that close or open a compound statement and carry no command of their own.
_SKIP_CLAUSE_WORDS = {"fi", "done", "esac", "}", "for", "case", "select"}
# Wrappers that run the word after their options; value = options taking an argument.
_WRAPPER_ARG_FLAGS = {
    "command": set(), "builtin": set(), "nohup": set(), "time": set(),
    "exec": {"-a"}, "nice": {"-n"}, "timeout": {"-s", "-k"}, "env": {"-u", "-C"},
    "xargs": {"-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a"},
}
_FIND_EXEC_FLAGS = {"-exec", "-execdir", "-ok", "-okdir"}
_ASSIGNMENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_HEREDOC_RE = re.compile(r"(?<!<)<<(?!<)-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")
_REDIRECT_TOKENS = {"<", ">", "<<", ">>", ">&", "<&", ">|", "&>", "<>", "<<<", ">>&"}


def _strip_heredocs(cmd):
    """Drop heredoc bodies: they are data fed to a command, never commands."""
    out, pending = [], None
    for line in cmd.split("\n"):
        if pending is not None:
            if line.strip() == pending:
                pending = None
            continue
        out.append(line)
        found = _HEREDOC_RE.search(line)
        if found:
            pending = found.group(2)
    return "\n".join(out)


def _matching_paren(text, start):
    """Index of the `)` closing the `$(` whose body begins at `start`, or -1.
    Quotes follow bash: `'` is literal inside double quotes, where a nested
    `$(` still opens a substitution."""
    depth, i, n, in_dq = 1, start, len(text), False
    while i < n:
        c = text[i]
        if c == "\\":
            i += 2
            continue
        if c == '"':
            in_dq = not in_dq
        elif c == "'" and not in_dq:
            end = text.find("'", i + 1)
            if end < 0:
                return -1
            i = end + 1
            continue
        elif in_dq:
            if c == "$" and text[i + 1:i + 2] == "(":
                end = _matching_paren(text, i + 2)
                if end < 0:
                    return -1
                i = end
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _ansi_c_end(text, start):
    """Index of the `'` closing the `$'...'` whose body begins at `start`
    (backslash escapes, so `\\'` does not close it). Raises ValueError."""
    i, n = start, len(text)
    while i < n:
        if text[i] == "\\":
            i += 2
        elif text[i] == "'":
            return i
        else:
            i += 1
    raise ValueError("unterminated $'")


def _extract_substitutions(text):
    """Return (outer_text, [inner_command_strings]) with every `$(...)` and
    backtick substitution replaced by a placeholder. Raises ValueError when
    one is unterminated."""
    outer, inners = [], []
    i, n, in_dq = 0, len(text), False
    while i < n:
        c = text[i]
        if c == "\\" and i + 1 < n:
            outer.append(text[i:i + 2])
            i += 2
        elif c == '"':
            in_dq = not in_dq
            outer.append(c)
            i += 1
        elif c == "$" and text[i + 1:i + 2] == "'" and not in_dq:
            outer.append("X")
            i = _ansi_c_end(text, i + 2) + 1
        elif c == "'" and not in_dq:
            end = text.find("'", i + 1)
            if end < 0:
                raise ValueError("unterminated single quote")
            outer.append(text[i:end + 1])
            i = end + 1
        elif c == "$" and text[i + 1:i + 2] == "(" and text[i + 2:i + 3] != "(":
            end = _matching_paren(text, i + 2)
            if end < 0:
                raise ValueError("unterminated $(")
            inners.append(text[i + 2:end])
            outer.append("X")
            i = end + 1
        elif c == "`":
            end = text.find("`", i + 1)
            if end < 0:
                raise ValueError("unterminated backtick")
            inners.append(text[i + 1:end])
            outer.append("X")
            i = end + 1
        else:
            outer.append(c)
            i += 1
    return "".join(outer), inners


def _clause_commands(tokens):
    """Split one clause's shlex tokens (punctuation_chars=True) into simple
    commands, dropping redirections and their targets."""
    commands, current, skip = [], [], False
    for tok in tokens:
        if skip:
            skip = False
            continue
        if tok in _REDIRECT_TOKENS:
            skip = True
        elif tok and set(tok) <= set(";&|()"):
            commands.append(current)
            current = []
        else:
            current.append(tok)
    commands.append(current)
    return [c for c in commands if c]


def _skip_wrapper(words, i):
    """Index of the word the wrapper at `words[i]` runs: past its options,
    env's VAR=x assignments and timeout's duration."""
    wrapper, arg_flags = words[i], _WRAPPER_ARG_FLAGS[words[i]]
    i += 1
    while i < len(words):
        tok = words[i]
        if tok == "--":
            i += 1
            break
        if tok.startswith("-"):
            i += 2 if tok in arg_flags else 1
        elif wrapper == "env" and _ASSIGNMENT_RE.match(tok):
            i += 1
        else:
            break
    if wrapper == "timeout" and i < len(words):
        i += 1
    return i


def _command_word(words):
    """The word a simple command runs, or None when it runs nothing.
    Also returns extra command words hidden in find -exec / awk system()."""
    i, extra = 0, []
    while i < len(words):
        w = words[i]
        if w in _SKIP_CLAUSE_WORDS and i == 0:
            return None, extra
        if w in _TRANSPARENT_WORDS or _ASSIGNMENT_RE.match(w):
            i += 1
        elif w in _WRAPPER_ARG_FLAGS:
            i = _skip_wrapper(words, i)
        else:
            break
    if i >= len(words):
        return None, extra
    word = words[i].rsplit("/", 1)[-1] if "/" in words[i] else words[i]
    rest = words[i + 1:]
    if word == "find":
        for j, t in enumerate(rest):
            if t in _FIND_EXEC_FLAGS and j + 1 < len(rest):
                extra.append(rest[j + 1])
    if word in AWK_CMDS and any("system(" in t or "getline" in t for t in rest):
        extra.append("awk-system")
    return word, extra


def _command_words(cmd, depth=0):
    """Every command word `cmd` would run. Raises ValueError if unparseable."""
    if depth > 6:
        raise ValueError("substitution nesting too deep")
    outer, inners = _extract_substitutions(_strip_heredocs(cmd))
    words = []
    for inner in inners:
        words.extend(_command_words(inner, depth + 1))
    for clause, _op in _split_top_level(outer, {";"}):
        lexer = shlex.shlex(clause, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        for simple in _clause_commands(list(lexer)):
            word, extra = _command_word(simple)
            if word is not None:
                words.append(word)
            words.extend(extra)
    return words


def classify_command(cmd):
    """'proxy' when every command word is static file inspection, else
    'behavioural'. Unparseable input is behavioural: never a false refusal."""
    try:
        words = _command_words(cmd)
    except ValueError:
        return "behavioural"
    if all(w in STATIC_INSPECTION_CMDS for w in words):
        return "proxy"
    return "behavioural"

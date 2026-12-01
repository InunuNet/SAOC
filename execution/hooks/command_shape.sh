#!/usr/bin/env bash
# command_shape.sh -- PreToolUse(Bash) helper: denies command shapes that make Claude Code show the
# operator a permission prompt he cannot verify (cd, rm in a chain or with a variable, long chains,
# write loops, assigned variables used in writes) and tells the agent to split the command.
# Fails open: unparseable input, a non-Bash tool or no python all exit 0 silently. The floor hook
# check_autonomy.sh stays the guard; this one only keeps the operator out of prompts.
# Compound commands (if/case/loops, { }, ( ), $( ), [[ ]], (( ))) count as ONE top-level command.
# Bash 3.2 native (execution/tests/layer1_static/test_bash32_compat.sh). Verdict: JSON deny, exit 0.

PY=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -c 'import sys' >/dev/null 2>&1; then
    PY="$cand"
    break
  fi
done
[ -n "$PY" ] || exit 0

IFS= read -r -d '' SCRIPT <<'PYEOF' || true
import json
import os
import re
import sys

WRITERS = {"cp", "mv", "rm", "mkdir", "tee"}
OPENERS = {"if": "fi", "case": "esac", "for": "done", "select": "done", "while": "done",
           "until": "done", "{": "}"}
CMD_AFTER = {"if", "while", "until", "{"}
CLOSERS = {"fi", "esac", "done", "}"}
PREFIXES = {"then", "else", "elif", "do", "!", "time"}
WRAPPERS = {"command", "env", "nohup", "sudo"}
OPAQUE = {"]]", "))"}
SINKS = {"/dev/null", "/dev/stdout", "/dev/stderr"}
MAX_UNITS = 3
BEFORE = " \t\n;&|()"
AFTER = BEFORE + "<>"
WORD_STOP = AFTER + "'\"`$\\"
HEREDOC = re.compile(r"(?<!<)<<(?!<)(-?)[ \t]*(?:\\([^\s;&|<>()]+)|'([^'\n]*)'"
                     r"|\"([^\"\n]*)\"|([^\s;&|<>()'\"]+))")
ASSIGN = re.compile(r"^([A-Za-z_]\w*)\+?=")
VAR = re.compile(r"\$(?:\{(\w+)|(\w+))")
SAFE_QUOTED = re.compile(r"^[\w./-]+$")
REDIRECT = re.compile(r"(?<![<>])(?:&|\d+)?>>?(?!&)\s*(\S+)")
HINT = ("split this into one plain command per Bash call (parallel calls for independent reads; "
        "Edit/Write for file content; a lone literal rm or execution/safe_delete.py for "
        "deletes). The operator cannot verify a chain either.")


def strip_heredocs(text):
    """Drop heredoc bodies; an unterminated body runs to the end of the text."""
    out, pending = [], []
    for line in text.split("\n"):
        if pending:
            term, dash = pending[0]
            if (line.lstrip("\t") if dash else line) == term:
                pending.pop(0)
            continue
        out.append(line)
        for match in HEREDOC.finditer(line):
            term = next(g for g in match.groups()[1:] if g is not None)
            pending.append((term, match.group(1) == "-"))
    return "\n".join(out)


class Part:
    """One simple command: its code with quotes collapsed, and what the scanner saw in it."""

    def __init__(self, code, scan):
        self.code, self.names, self.dollar = code, set(scan.names), scan.dollar
        self.cmds, self.assigned = list(scan.cmds), set(scan.assigned)
        self.in_loop, self.unit = scan.in_loop, scan.unit
        plain = [c for c in self.cmds if c not in WRAPPERS]
        self.cmd = (plain or self.cmds or [None])[0]

    def writes(self):
        if self.cmd in WRITERS:
            return True
        targets = (t.rstrip(")\"'") for t in REDIRECT.findall(self.code))
        return any(t and t not in SINKS for t in targets)


class Scanner:
    """Split a command into Parts; separators split top-level units only outside nesting."""

    def __init__(self, text):
        self.text, self.size = text, len(text)
        self.parts, self.stack, self.unit = [], [], 0
        self.quote, self.ansi, self.q_cmd, self.qbuf = None, False, False, []
        self.cmd_pos, self.wrapped = True, False
        self._reset_part()

    def run(self):
        i = 0
        while i < self.size:
            i = self._step(i)
        if self.quote or self.stack:
            return None
        self._end_part()
        return self.parts

    def _reset_part(self):
        self.code, self.names, self.dollar = [], set(), False
        self.cmds, self.assigned = [], set()
        self.in_loop = any(f[0] == "done" for f in self.stack)
        self.wrapped = False

    def _end_part(self):
        code = "".join(self.code).strip()
        if code or self.cmds or self.assigned:
            self.parts.append(Part(code, self))
        self._reset_part()

    def _top(self):
        return self.stack[-1] if self.stack else None

    def _opaque(self):
        return any(f[0] in OPAQUE for f in self.stack)

    def _emit(self, s):
        if not self._opaque():
            self.code.append(s)

    def _push(self, closer, saved=False, mode=None):
        self.stack.append([closer, saved, mode])
        if closer == "done":
            self.in_loop = True

    def _boundary_before(self, i):
        return i == 0 or self.text[i - 1] in BEFORE

    def _glued(self, i):
        return self.cmd_pos and not self._boundary_before(i)

    def _in_case_pattern(self):
        top = self._top()
        return bool(top) and top[0] == "esac" and top[2] == "pat"

    def _step(self, i):
        c = self.text[i]
        if self.quote:
            return self._in_quote(i, c)
        if c in "'\"":
            return self._open_quote(i, c)
        if c == "\\":
            if self.text[i + 1:i + 2] == "\n":
                self._emit(" ")
            return i + 2
        if c == "#" and self._boundary_before(i):
            end = self.text.find("\n", i)
            return self.size if end < 0 else end
        if self._opaque():
            return self._opaque_step(i, c)
        if c == "$":
            return self._dollar(i)
        if c == "`":
            return self._backtick(i)
        if c in ";\n&|":
            return self._separator(i, c)
        if c == "(":
            return self._open_paren(i)
        if c == ")":
            return self._close_paren(i)
        if c in " \t<>":
            self._emit(c)
            return i + 1
        return self._word(i)

    def _open_quote(self, i, c):
        self.quote, self.qbuf = c, []
        self.ansi = c == "'" and self.text[i - 1:i] == "$" and i > 0
        self.q_cmd = self.cmd_pos and self._boundary_before(i) and not self._opaque()
        return i + 1

    def _in_quote(self, i, c):
        if c == "\\" and (self.quote == '"' or self.ansi):
            self.qbuf.append(self.text[i:i + 2])
            return i + 2
        if c != self.quote:
            if self.quote == '"' and c == "$":
                self._note_dollar(i)
            elif self.quote == '"' and c == "`":
                self.dollar = True
            self.qbuf.append(c)
            return i + 1
        content = "".join(self.qbuf)
        safe = bool(SAFE_QUOTED.match(content))
        self._emit(content if safe else "Q")
        self.quote, self.ansi = None, False
        if self.q_cmd:
            if safe:
                self._handle_word(content, True)
            else:
                self.cmd_pos = False
        return i + 1

    def _note_dollar(self, i):
        self.dollar = True
        found = VAR.match(self.text, i)
        if found:
            self.names.add(found.group(1) or found.group(2))

    def _dollar(self, i):
        nxt = self.text[i + 1:i + 2]
        if nxt == "(":
            self.dollar = True
            arith = self.text[i + 2:i + 3] == "("
            self._emit("$((" if arith else "$(")
            self._push("))" if arith else ")", saved=self._glued(i))
            self.cmd_pos = not arith
            return i + (3 if arith else 2)
        if nxt == "{":
            end = self.text.find("}", i)
            end = self.size if end < 0 else end + 1
            self._note_dollar(i)
            self._emit(self.text[i:end])
            return end
        if nxt not in ("'", '"'):
            self._note_dollar(i)
        if self.cmd_pos and self._boundary_before(i):
            self.cmd_pos = False
        self._emit("$")
        return i + 1

    def _backtick(self, i):
        top = self._top()
        self.dollar = True
        self._emit("`")
        if top and top[0] == "`":
            self.stack.pop()
            self.cmd_pos = top[1]
        else:
            self._push("`", saved=self._glued(i))
            self.cmd_pos = True
        return i + 1

    def _separator(self, i, c):
        two = self.text[i:i + 2]
        top = self._top()
        if two in (";;", ";&") and top and top[0] == "esac":
            top[2] = "pat"
            self._end_part()
            return i + (3 if self.text[i + 2:i + 3] == "&" else 2)
        if c == "&" and ((i > 0 and self.text[i - 1] in "<>") or two == "&>"):
            self._emit(c)
            return i + 1
        self.cmd_pos = True
        if c == "|" and two != "||":
            self._end_part()
            return i + (2 if two == "|&" else 1)
        self._end_part()
        if not self.stack:
            self.unit += 1
        return i + (2 if two in ("&&", "||") else 1)

    def _open_paren(self, i):
        if self._in_case_pattern():
            return i + 1
        nxt = self.text[i + 1:i + 2]
        if nxt == "(":
            self._emit("((")
            self._push("))")
            return i + 2
        if nxt == ")":
            self._emit("()")
            self.cmd_pos = True
            return i + 2
        prev = self.text[i - 1:i] if i else ""
        inner = (self.cmd_pos and self._boundary_before(i)) or prev in ("<", ">")
        self._emit("(")
        self._push(")")
        self.cmd_pos = inner
        return i + 1

    def _close_paren(self, i):
        top = self._top()
        if self._in_case_pattern():
            top[2] = "body"
            self.cmd_pos = True
            return i + 1
        self._emit(")")
        if top and top[0] == ")":
            self.stack.pop()
            self.cmd_pos = top[1]
        return i + 1

    def _opaque_step(self, i, c):
        top = self.stack[-1]
        if c == "(":
            self._push(")")
        elif c == ")" and top[0] == ")":
            self.stack.pop()
        elif c == ")" and top[0] == "))" and self.text[i + 1:i + 2] == ")":
            self.stack.pop()
            self._emit("))")
            self.cmd_pos = top[1]
            return i + 2
        elif top[0] == "]]" and self.text.startswith("]]", i) and self._boundary_before(i):
            self.stack.pop()
            self._emit("]]")
            self.cmd_pos = False
            return i + 2
        elif c == "$":
            self._note_dollar(i)
        return i + 1

    def _word(self, i):
        j = i
        while j < self.size and self.text[j] not in WORD_STOP:
            j += 1
        if j == i:
            self._emit(self.text[i])
            return i + 1
        word = self.text[i:j]
        self._emit(word)
        if self._boundary_before(i):
            self._handle_word(word, j == self.size or self.text[j] in AFTER)
        return j

    def _handle_word(self, word, whole):
        top = self._top()
        if top and top[0] == "esac" and top[2] != "body":
            if top[2] == "head" and word == "in":
                top[2] = "pat"
            elif top[2] == "pat" and whole and word == "esac":
                self.stack.pop()
                self.cmd_pos = False
            return
        if self.cmd_pos:
            self._command_word(word if whole else None, word, top)

    def _command_word(self, kw, word, top):
        if kw in OPENERS:
            self._push(OPENERS[kw], mode="head" if kw == "case" else None)
            self.cmd_pos = kw in CMD_AFTER
        elif kw == "[[":
            self._push("]]")
        elif kw in CLOSERS and top and top[0] == kw:
            self.stack.pop()
            self.cmd_pos = False
        elif kw in PREFIXES:
            return
        elif ASSIGN.match(word):
            self.assigned.add(ASSIGN.match(word).group(1))
        elif not (self.wrapped and word.startswith("-")):
            name = os.path.basename(word)
            self.cmds.append(name)
            self.wrapped = name in WRAPPERS
            self.cmd_pos = self.wrapped


def judge(command):
    parts = Scanner(strip_heredocs(command)).run()
    if not parts:
        return None
    units = len({p.unit for p in parts})
    if any(name == "cd" for p in parts for name in p.cmds):
        return "cd is a command the operator cannot verify"
    for part in parts:
        if part.cmd == "rm" and (units > 1 or part.dollar):
            return "rm in a chain or with a variable or substitution operand"
    if units > MAX_UNITS and not all(p.cmd == "git" for p in parts):
        return "more than %d chained commands" % MAX_UNITS
    if any(p.in_loop and p.writes() for p in parts):
        return "loop whose body writes"
    assigned = set().union(*(p.assigned for p in parts))
    if any(p.writes() and p.names & assigned for p in parts):
        return "assigned variable used in a writing command"
    return None


def main():
    try:
        payload = json.loads(sys.stdin.read())
        if payload.get("tool_name") != "Bash":
            return
        command = (payload.get("tool_input") or {}).get("command")
        if not isinstance(command, str) or not command.strip():
            return
        rule = judge(command)
    except Exception:
        return
    if rule:
        reason = "command_shape: %s -- %s" % (rule, HINT)
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": "deny",
            "permissionDecisionReason": reason}}))


main()
PYEOF

"$PY" -c "$SCRIPT"
exit 0

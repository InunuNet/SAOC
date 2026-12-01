# target_resolve.sh — shared Bash-command target resolver.
#
# Extracted from execution/hooks/check_autonomy.sh (F5, SEC-P1-4a) so a
# second hook (execution/hooks/allow_in_project_bash.sh, F9) can reuse the
# exact same resolution primitives instead of reimplementing them. This
# file changes NONE of the extracted logic's behaviour — it is a literal
# lift. check_autonomy.sh sources this file and its own goldens
# (.agent/memory/project/specs/autonomy-floor-resolves-targets/) must keep
# passing unchanged.
#
# Provides, once sourced:
#   HEREDOC_STRIP_AWK   — awk program dropping heredoc bodies before tokenizing
#   HEREDOC_CODE_AWK     — its complement: emits ONLY interpreter-fed heredoc
#                           bodies, which are executable code, not data
#   TOKENIZE_AWK         — quote-aware lexer emitting W:<word> / OP:<op> lines
#   QUOTED_LITERAL_AWK   — emits every quoted string literal, one per line
#   expand_target()       — ~ / $HOME / ${HOME} / two-step-VAR / ./.. text
#                           expansion (including `..` collapse) plus a bounded
#                           per-component symlink walk
#   re_write_protpath     — write-protected path regex (SEC-P0/SEC-P1-4 set)
#   re_read_protpath      — read-protected path regex (security.md set)
#   path_in_project()     — is a resolved target inside the guarded workspace
#   read_protected()      — the READ-direction verdict: re_read_protpath with
#                            the settings-file half scoped to foreign paths
#
# Callers that invoke expand_target() must have called vars_reset (or set
# `local VARS_OFF=1` for a scope that must see no assignments) in
# scope first (it looks up two-step `NAME=VALUE` assignments there).

# HEREDOC_STRIP_AWK drops heredoc bodies (from "<<DELIM" through the
# terminator line) before tokenizing, so prose inside a heredoc body is
# never mistaken for a command argument.
#
# It removes ONLY the `<<DELIM` token and the body it introduces. Everything
# else on the token's own line — in particular a redirect written to the
# RIGHT of the token — is preserved and handed to the tokenizer. D41: the
# original printed only the text BEFORE the token and discarded the rest of
# the line, so `cat <<EOF > ~/.claude/settings.json` reached the tokenizer as
# a bare `cat` with no target and the autonomy floor never saw the write.
#
# Multiple heredocs may be introduced on one line (`cmd <<A <<B`); the shell
# consumes their bodies in the order the tokens appear, so the delimiters are
# queued and matched in that order. A line equal to a LATER heredoc's
# delimiter therefore cannot terminate an EARLIER one's body. An unterminated
# heredoc leaves the queue non-empty and every remaining line stays body —
# the same direction the original failed in, and the safe one: text the shell
# feeds to stdin is never promoted to a command.
read -r -d '' HEREDOC_STRIP_AWK <<'EOF'
BEGIN { head = 0; nq = 0 }
{
  line = $0
  if (head < nq) {
    t = line
    gsub(/^[ \t]+|[ \t]+$/, "", t)
    if (t == queue[head]) { head++ }
    next
  }
  out = ""
  rest = line
  while (match(rest, /<<-?["\047]?[A-Za-z_][A-Za-z0-9_]*["\047]?/)) {
    out = out substr(rest, 1, RSTART - 1)
    tok = substr(rest, RSTART, RLENGTH)
    d = tok
    gsub(/^<<-?/, "", d)
    gsub(/["\047]/, "", d)
    queue[nq] = d
    nq++
    rest = substr(rest, RSTART + RLENGTH)
  }
  print out rest
}
EOF

# TOKENIZE_AWK is a character-scanning lexer: it respects single/double
# quotes (quote characters are stripped but do not break a word — this is
# what lets `~/'.ssh'/id_rsa` resolve as one token), and emits separator
# operators (; && || | > >> < <<) as their own tokens so a target word can
# be identified by its position immediately after a redirect operator
# rather than by searching the whole string for one.
#
# Quote state carries across lines: a newline inside an open '...' or "..."
# belongs to the current word and is emitted as \001 (the line-based W: protocol
# cannot carry a real newline). Callers MUST decode \001 back to a newline
# (${w//$'\001'/$'\n'}) so a quoted code blob keeps its line structure. A comment
# (`#` at word start) ends at its line, as in the shell. An UNTERMINATED quote
# fails closed: the whole input is re-lexed line by line, the old behaviour, so
# every later line is classified as a command of its own. The same line-by-line
# lex is forced with `-v oldlex=1`, which callers pass whenever the ORIGINAL
# command contains `<<`: the line-based heredoc stripper runs first and cannot
# tell a real heredoc from `<<EOF` inside a quoted string, so quote state after
# stripping is not trustworthy.
read -r -d '' TOKENIZE_AWK <<'EOF'
function flushw() { if (inbuf) { out = out "W:" buf "\n"; buf = ""; inbuf = 0 } }
function op(s) { flushw(); out = out "OP:" s "\n" }
function lex(multi,   k, line, n, i, c, q, cc, cmt, ansi) {
  buf = ""; inbuf = 0
  for (k = 1; k <= N; k++) {
    line = L[k]; n = length(line); i = 1; cmt = 0; esc = 0
    while (i <= n) {
      c = substr(line, i, 1)
      # An unquoted backslash escapes the next character in both lexes: in the old
      # lex too, `echo \" $(:) ; rm -rf /` must not open a quote at `\"`.
      if (c == "\\" && i < n && index("\047\042$\\", substr(line, i + 1, 1)) > 0) {
        buf = buf c substr(line, i + 1, 1); inbuf = 1; esc = i + 1; i += 2
        continue
      }
      if (c == "\047" || c == "\042") {
        q = c
        ansi = (multi && q == "\047" && i > 1 && substr(line, i - 1, 1) == "$" && esc != i - 1)
        i++
        while (1) {
          if (i > n) {
            if (!multi || cmt) break
            if (k < N) { buf = buf "\001"; inbuf = 1; k++; line = L[k]; n = length(line); i = 1; continue }
            bad = 1
            return
          }
          cc = substr(line, i, 1)
          if (cc == q) break
          if (q == "\042" && cc == "\\" && i < n) { buf = buf substr(line, i + 1, 1); i += 2; inbuf = 1; continue }
          if (ansi && cc == "\\" && i < n) { buf = buf cc substr(line, i + 1, 1); i += 2; inbuf = 1; continue }
          buf = buf cc; i++; inbuf = 1
        }
        i++
        continue
      }
      if (c == " " || c == "\t") { flushw(); i++; continue }
      if (c == ";") { op(";"); i++; continue }
      if (c == "&" && substr(line, i, 2) == "&&") { op("&&"); i += 2; continue }
      if (c == "|" && substr(line, i, 2) == "||") { op("||"); i += 2; continue }
      if (c == "|") { op("|"); i++; continue }
      if (c == ">" && substr(line, i, 2) == ">>") { op(">>"); i += 2; continue }
      if (c == ">") { op(">"); i++; continue }
      if (c == "<" && substr(line, i, 2) == "<<") { op("<<"); i += 2; continue }
      if (c == "<") { op("<"); i++; continue }
      if (c == "#" && !inbuf) cmt = 1
      buf = buf c; inbuf = 1; i++
    }
    op("NL")
  }
}
{ L[NR] = $0 }
END {
  N = NR
  if (!oldlex) lex(1)
  if (bad || oldlex) { out = ""; lex(0) }
  printf "%s", out
}
EOF

# HEREDOC_CODE_AWK is HEREDOC_STRIP_AWK's complement: instead of dropping
# every heredoc body, it emits the bodies of heredocs fed to an INTERPRETER
# (`python3 - <<PY`, `bash -s <<SH`, `ruby <<RB`, …) and nothing else. A
# heredoc handed to cat/git-commit is data and stays dropped — that is the
# D24 false-positive guard — but a heredoc handed to an interpreter is
# executable code, and code that opens a protected path for writing is a
# write (D35 finding 2). Callers scan the emitted lines as a code blob.
read -r -d '' HEREDOC_CODE_AWK <<'EOF'
BEGIN { state = 0; delim = ""; emit = 0 }
{
  line = $0
  if (state == 1) {
    t = line
    gsub(/^[ \t]+|[ \t]+$/, "", t)
    if (t == delim) { state = 0; emit = 0; next }
    if (emit) print line
    next
  }
  if (match(line, /<<-?["\047]?[A-Za-z_][A-Za-z0-9_]*["\047]?/)) {
    pre = substr(line, 1, RSTART - 1)
    tok = substr(line, RSTART, RLENGTH)
    d = tok
    gsub(/^<<-?/, "", d)
    gsub(/["\047]/, "", d)
    delim = d
    state = 1
    emit = (pre ~ /(^|[ \t;&|(])(python3?|perl|ruby|node|deno|php|sh|bash|zsh|dash|ksh)([ \t]|$)/) ? 1 : 0
    next
  }
}
EOF

# QUOTED_LITERAL_AWK emits every single- or double-quoted string literal in
# its input, one per line. TOKENIZE_AWK is a *shell* lexer and does not split
# on `(`, `)` or `,`, so `open('.agent/x.json','w')` reaches it as one word
# and no path can be recovered from it. Interpreter code has to be mined for
# its string literals instead. Prose is still safe: a literal containing
# whitespace is rejected by the caller's same whitespace guard.
read -r -d '' QUOTED_LITERAL_AWK <<'EOF'
{
  line = $0
  n = length(line)
  i = 1
  while (i <= n) {
    c = substr(line, i, 1)
    if (c == "\047" || c == "\042") {
      q = c; i++; buf = ""
      while (i <= n && substr(line, i, 1) != q) {
        cc = substr(line, i, 1)
        if (cc == "\\" && i < n) { buf = buf substr(line, i + 1, 1); i += 2; continue }
        buf = buf cc; i++
      }
      i++
      if (buf != "") print buf
      continue
    }
    i++
  }
}
EOF

# tr_oldlex_flag <raw-command> -- prints 1 when TOKENIZE_AWK must use its old
# line-by-line lex, else 0. The quote-aware lex is trusted only on plain quoted
# prose: any construct whose quoting the lexer cannot track exactly as bash
# does (heredoc / here-string, backslash-newline, $'...', backtick, $(...))
# forces the old lex, which fails closed.
tr_oldlex_flag() {
  case "$1" in
    *'<<'*|*'\'$'\n'*|*"\$'"*|*'`'*|*'$('*) echo 1 ;;
    *) echo 0 ;;
  esac
}

# expand_target: literal ~ / $HOME / ${HOME} / known two-step variable
# expansion, slash de-duplication and leading ./ stripping, then a bounded
# walk resolving any symlinked path component (existence-dependent, the
# one place it has to be — everything before it is pure text expansion).
# Assignment tracking without associative arrays (bash 3.2): each NAME=VALUE
# the scan has seen is held in _ATHV_<NAME>. NAME is always a validated shell
# identifier ([A-Za-z_][A-Za-z0-9_]*), so the indirect name is safe.
vars_reset() {
  local _v
  for _v in ${!_ATHV_@}; do unset "$_v"; done
}
vars_set() { printf -v "_ATHV_$1" '%s' "$2"; }

# lc_ascii <var> <text>: lowercase <text> into <var> without a fork (${x,,} is
# bash 4+). Callers match the result against ASCII words only, so the fold is
# ASCII plus the two Unicode letters whose lowercase IS ASCII: KELVIN SIGN
# (U+212A -> k) and CAPITAL I WITH DOT (U+0130 -> i). bash 5's ${x,,} folds
# them under a UTF-8 locale, so without this `-iname '*.\u212aEY'` passed the
# credential check under 3.2 (Codex QA 2026-11-11). Folded in every locale:
# the stricter verdict, never the looser one.
lc_ascii() {
  local _s="$2" _o="" _c _i _pre
  _s="${_s//$'\xe2\x84\xaa'/k}"; _s="${_s//$'\xc4\xb0'/i}"
  local _U=ABCDEFGHIJKLMNOPQRSTUVWXYZ _L=abcdefghijklmnopqrstuvwxyz
  for ((_i = 0; _i < ${#_s}; _i++)); do
    _c="${_s:_i:1}"
    case "$_c" in
      [ABCDEFGHIJKLMNOPQRSTUVWXYZ]) _pre="${_U%%"$_c"*}"; _c="${_L:${#_pre}:1}" ;;
    esac
    _o+="$_c"
  done
  printf -v "$1" '%s' "$_o"
}

expand_target() {
  local w="$1"
  w="${w//\$\{HOME\}/$HOME}"
  w="${w//\$HOME/$HOME}"
  if [[ "$w" =~ ^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(.*)$ ]]; then
    local vn="${BASH_REMATCH[1]}" rest="${BASH_REMATCH[2]}"
    if [ "${VARS_OFF:-0}" != 1 ]; then
      local _vk="_ATHV_$vn"
      declare -p "$_vk" >/dev/null 2>&1 && w="${!_vk}${rest}"
    fi
  fi
  case "$w" in
    "~") w="$HOME" ;;
    "~/"*) w="${HOME}/${w#\~/}" ;;
  esac
  # The replacement is a variable: bash 3.2 keeps the backslash of a literal `\/`.
  local _sl=/
  while [[ "$w" == *//* ]]; do w="${w//\/\//$_sl}"; done
  while [[ "$w" == ./* ]]; do w="${w#./}"; done
  local result="" part depth=0
  IFS='/' read -r -a _parts <<< "$w"
  for part in "${_parts[@]}"; do
    if [ -z "$part" ]; then result="/"; continue; fi
    if [ "$part" = "." ]; then continue; fi
    if [ "$part" = ".." ]; then
      # `..` collapse, applied to the prefix AFTER any symlink hop on it —
      # realpath's own ordering. Without this a floor-protected path is
      # reachable as `execution/not-a-dir/../hooks/check_autonomy.sh`, which
      # the anchored protected-path regexes do not match (D35). A climb that
      # would rise above the start of a relative path keeps the `..` literal
      # rather than silently rooting the result somewhere else.
      case "$result" in
        ""|"..") result="${result:+${result}/}.." ;;
        "/")     ;;
        */..)    result="${result}/.." ;;
        */*)     result="${result%/*}"; [ -z "$result" ] && result="/" ;;
        *)       result="" ;;
      esac
      continue
    fi
    if [ -z "$result" ] || [ "$result" = "/" ]; then result="${result}${part}"; else result="${result}/${part}"; fi
    depth=$((depth + 1))
    if [ "$depth" -le 10 ] && [ -L "$result" ] 2>/dev/null; then
      local tgt; tgt=$(readlink "$result" 2>/dev/null)
      if [ -n "$tgt" ]; then
        if [[ "$tgt" == /* ]]; then result="$tgt"; else result="$(dirname "$result")/${tgt}"; fi
      fi
    fi
  done
  printf '%s' "$result"
}

# Protected-path lists. WRITE_PROTECTED is exactly the SEC-P0/original
# SEC-P1-4 write-protected set, unchanged in what it protects — only how a
# target is matched against it (per-token, anchored) has changed.
# READ_PROTECTED is the credential/config-read set from security.md
# ("Files never read without permission") plus the two settings files —
# it deliberately does NOT include execution/hooks/, CLAUDE.md, AGENTS.md,
# GEMINI.md, init.sh, full_boot.sh, or autonomy_matrix.json: those are
# floor-protected from writes, not from being read (a read-only grep over
# execution/hooks/foo.sh must stay allowed).
#
# The two hook-directory entries are `(/|$)`, not a bare trailing `/`: a
# `cp -t execution/hooks README.md` names the DIRECTORY itself as the write
# target (W4/W5, #1407) and a bare directory name never carries a trailing
# slash once it has passed through expand_target()'s split/rejoin (a
# trailing slash on the raw token is itself dropped by that pass). Requiring
# `/` unconditionally made the directory reachable as a write target that
# matched nothing.
re_write_protpath='(^|/)\.claude/settings\.json$|(^|/)\.claude/settings\.local\.json$|(^|/)\.claude/hooks(/|$)|(^|/)execution/hooks(/|$)|(^|/)CLAUDE\.md$|(^|/)AGENTS\.md$|(^|/)GEMINI\.md$|(^|/)\.agent/autonomy_matrix\.json$|(^|/)init\.sh$|(^|/)full_boot\.sh$|(^|/)\.env$|(^|/)\.sops\.yaml$|(^|/)\.agent/enforcement_breakglass\.json$|(^|/)\.agent/privilege_permit\.json$|(^|/)\.agent/cred_sync_hosts\.json$|(^|/)execution/escalate\.py$'

# ci_match <regex> <string> -- case-insensitive ERE match of one protected-
# path regex, scoped to this one test (nocasematch is restored immediately
# after, never left armed for whatever the caller does next). APFS is
# case-insensitive and case-preserving, so `~/.SSH/id_rsa` and `~/.ssh/id_rsa`
# name the SAME on-disk file (R5, #1407) — a case-sensitive regex on a
# case-insensitive filesystem is a bypass, not a stricter check. Folding case
# is deliberately a superset of the case-sensitive match, never a subset: at
# worst it denies a same-spelled-but-different path on a case-sensitive
# filesystem, never the reverse.
ci_match() {
  local re="$1" s="$2" rc restore
  restore=0; shopt -q nocasematch || restore=1
  shopt -s nocasematch
  [[ "$s" =~ $re ]]
  rc=$?
  [ "$restore" = 1 ] && shopt -u nocasematch
  return $rc
}

# PROTECTED_DIR_COMPONENTS -- directory-name path components a single '/'-
# separated segment can equal outright. Suffix-style entries in the regex
# sets above (.pem/.key/.env/.sops.yaml) are whole-basename patterns, not
# bare directory names, and are not part of this list — they stay on the
# regex path, which already anchors on `$`.
PROTECTED_DIR_COMPONENTS=(".ssh" ".aws" ".gnupg" "secrets")

# component_glob_hit <path> -- does any component of <path> glob-MATCH one
# of PROTECTED_DIR_COMPONENTS? R7 (#1407): `~/.ss?/id_rsa` never contains the
# literal substring ".ssh", so no anchored regex on the token itself can
# catch it. This test is deliberately reversed from an ordinary glob use:
# the path's own component is the PATTERN, and the protected name is the
# fixed candidate tested against it — `[[ "$literal" == $pattern ]]` lets
# bash's own glob engine answer "could this token ever denote that name"
# using pure pattern matching, with no filesystem access and no execution.
#
# A WILDCARD component is then judged by what it can actually reach, not by
# the pattern alone, whenever the directory it is expanded in is knowable:
# a bare `*` pattern-matches `.ssh` too, and treating that as a hit denied
# `ls -d */` and `file .tmp/sandbox/x/*` (SAOC, 2026-10-08). When the
# location is unknown -- a relative path in a command that changes directory
# -- the pattern-only verdict stands, exactly as before.
component_glob_hit() {
  local path="$1" comp lit hit restore prefix="" i
  local -a comps
  IFS='/' read -r -a comps <<< "$path"
  for i in "${!comps[@]}"; do
    comp="${comps[$i]}"
    if [ -z "$comp" ]; then
      [ "$i" = 0 ] && prefix="/"
      continue
    fi
    for lit in "${PROTECTED_DIR_COMPONENTS[@]}"; do
      hit=1
      restore=0; shopt -q nocasematch || restore=1
      shopt -s nocasematch
      [[ "$lit" == $comp ]] && hit=0
      [ "$restore" = 1 ] && shopt -u nocasematch
      if [ "$hit" = 0 ]; then
        tr_has_glob "$comp" || return 0
        # A shell glob never matches a leading dot implicitly: `*` and `?ssh`
        # cannot reach `.ssh` unless the command turns dotglob on. Relied on
        # inside the project only -- outside it, a tool with fnmatch-style
        # matching (find -path, rsync filters) could still reach a dot-name,
        # and a false positive there costs nothing.
        if [ "${lit:0:1}" = "." ] && [ "${comp:0:1}" != "." ] \
           && [ "${TR_DOTGLOB:-1}" = 0 ] && tr_glob_location_known "${prefix:-.}" \
           && path_in_project "${prefix:-.}"; then
          continue
        fi
        tr_wildcard_reaches "$prefix" "$lit" && return 0
      fi
    done
    case "$prefix" in
      "")  prefix="$comp" ;;
      "/") prefix="/$comp" ;;
      *)   prefix="$prefix/$comp" ;;
    esac
  done
  return 1
}

# TR_CWD_KNOWN -- set to 1 by the caller when a relative path in the command
# resolves against this process's own working directory: the hook's cwd is
# the session's, and the command does not change directory first. Unset or 0
# means unknown, and every wildcard is then judged by its pattern alone.
# TR_DOTGLOB -- set to 0 by the caller when the command cannot make a
# wildcard match hidden names (no dotglob / GLOB_DOTS). Unset means it can.
TR_GLOB_CAP=500

# tr_has_glob <string> -- does it carry a shell wildcard character?
tr_has_glob() {
  case "$1" in *[\*\?\[]*) return 0 ;; esac
  return 1
}

# tr_glob_location_known <path> -- can a wildcard in <path> be expanded
# against the real filesystem and get the same answer the command would?
tr_glob_location_known() {
  case "$1" in
    *'$'*|'~'*) return 1 ;;
    /*)         return 0 ;;
  esac
  [ "${TR_CWD_KNOWN:-0}" = 1 ]
}

# tr_glob_expand <pattern> -- every filesystem match, one per line, with
# case folded (APFS). Hidden names are included unless TR_DOTGLOB is 0: the
# command could switch dotglob on itself. Pure pattern expansion -- nothing
# is executed. Returns 1, printing nothing, when the match count exceeds
# TR_GLOB_CAP, so a caller can fall back conservatively.
tr_glob_expand() {
  local pat="$1" restore m
  local -a matches
  # TR_GLOB_CWD: the session's own directory, when it differs from the hook's.
  if [ -n "${TR_GLOB_CWD:-}" ]; then
    ( cd "$TR_GLOB_CWD" 2>/dev/null || exit 1; TR_GLOB_CWD=""; tr_glob_expand "$pat" )
    return
  fi
  restore=$(shopt -p nullglob dotglob nocaseglob)
  shopt -s nullglob nocaseglob
  if [ "${TR_DOTGLOB:-1}" = 0 ]; then shopt -u dotglob; else shopt -s dotglob; fi
  local IFS=
  # shellcheck disable=SC2206  # the unquoted expansion IS the glob
  matches=( $pat )
  eval "$restore"
  [ "${#matches[@]}" -gt "$TR_GLOB_CAP" ] && return 1
  for m in "${matches[@]}"; do printf '%s\n' "$m"; done
  return 0
}

# tr_wildcard_reaches <prefix> <name> -- 0 when a wildcard component below
# <prefix> could reach an entry called <name>, or when that cannot be known.
tr_wildcard_reaches() {
  local prefix="$1" lit="$2" dirs d
  tr_glob_location_known "${prefix:-.}" || return 0
  if [ -n "${TR_GLOB_CWD:-}" ]; then
    ( cd "$TR_GLOB_CWD" 2>/dev/null || exit 0; TR_GLOB_CWD=""; tr_wildcard_reaches "$prefix" "$lit" )
    return
  fi
  [ -z "$prefix" ] && prefix="."
  if tr_has_glob "$prefix"; then
    dirs=$(tr_glob_expand "$prefix") || return 0
    while IFS= read -r d; do
      [ -z "$d" ] && continue
      { [ -e "$d/$lit" ] || [ -L "$d/$lit" ]; } && return 0
    done <<< "$dirs"
    return 1
  fi
  [ -e "$prefix/$lit" ] || [ -L "$prefix/$lit" ]
}

# brace_variants <token> -- conservative, single-group {a,b,...} expansion,
# one variant per line (the token itself, unexpanded, is NOT included --
# callers already test that form). R6 (#1407): real bash only expands a
# brace group that carries a comma or a `..` range; a comma-less group like
# `{s}` is left completely literal by the shell that executes the command.
# This helper expands it anyway, because the floor's question is "could an
# interpreter of this text ever reach a protected path", not "does bash
# itself expand this" — under-expanding here relative to whatever actually
# runs the command is exactly how #1407's R6 bypass got filed in the first
# place. Bounded to one group and 8 alternatives so a hostile token cannot
# turn this into a combinatorial match loop.
brace_variants() {
  local tok="$1"
  [[ "$tok" =~ ^(.*)\{([^{}]*)\}(.*)$ ]] || return 0
  local pre="${BASH_REMATCH[1]}" body="${BASH_REMATCH[2]}" post="${BASH_REMATCH[3]}"
  local -a alts
  IFS=',' read -r -a alts <<< "$body"
  [ "${#alts[@]}" -eq 0 ] && alts=("")
  local alt n=0
  for alt in "${alts[@]}"; do
    n=$((n + 1))
    [ "$n" -gt 8 ] && break
    printf '%s\n' "${pre}${alt}${post}"
  done
}

# The read set is split in two, because its two halves answer different
# questions and only one of them is location-independent.
#
# re_read_protpath_core — credential stores and secret material. These are
# protected WHEREVER they live. A private key inside the workspace is still a
# private key, so this half is deliberately NOT scoped to anything.
re_read_protpath_core='(^|/)\.ssh(/|$)|(^|/)\.aws(/|$)|(^|/)\.gnupg(/|$)|\.pem$|\.key$|(^|/)secrets(/|$)|(^|/)\.env$|(^|/)\.sops\.yaml$'

# re_read_protpath_settings — harness configuration, which is not secret; what
# makes it protected is WHOSE it is. Reading the machine-global
# ~/.claude/settings.json, or a sibling workspace's copy, is the scope.md
# violation this alternative exists to stop. Reading the workspace's OWN
# tracked settings file is ordinary work on ordinary project source, and D26
# showed the cost of conflating the two: with the enforcement floor armed, a
# blanket match here denied `grep`, `git add` and `git stash push` against the
# project's own settings.json, and the harness could not commit the fix to its
# own enforcement machinery. F7's hatch covers writes; the read floor had no
# hatch at all, so an over-broad read alternative is unrecoverable from inside.
#
# Scoping is by path_in_project() below and never by a $HOME pattern: a second
# checkout under $HOME is still somebody else's workspace, and the operator's
# home is not the only place a foreign config can sit.
re_read_protpath_settings='(^|/)\.claude/settings\.json$|(^|/)\.claude/settings\.local\.json$'

# Name prefilters for the recursive-reach walk (floor-recursive-reach). A tree
# of tens of thousands of entries cannot be sent through check_target one entry
# at a time, so the walk keeps only entries whose NAME could be protected and
# lets check_target (the single protected-path matcher) judge those. They are
# deliberately loose supersets of the regexes above: matched case-folded by awk
# (APFS folds case), with `[.]` instead of `\.` because awk -v would eat the
# backslash. A prefilter that is too tight is a bypass; too loose only costs a
# check_target call. RR_PREFILTER_WRITE adds the write-only names, for copies.
RR_PREFILTER_READ='[.]ssh|[.]aws|[.]gnupg|secrets|[.]env|[.]sops[.]yaml|[.]pem$|[.]key$|settings[.]'
RR_PREFILTER_WRITE="${RR_PREFILTER_READ}"'|init[.]sh|full_boot[.]sh|claude[.]md|agents[.]md|gemini[.]md|autonomy_matrix|enforcement_breakglass|privilege_permit|cred_sync_hosts|escalate[.]py|hooks'

# re_read_protpath — the union, unchanged in membership from before the split.
# It is what the WRITE direction tests (a config file you may not read you
# certainly may not write) and what F9 tests to decide it will not auto-approve
# a command. Only the READ decision consults read_protected() and so only the
# read decision is scoped. The project's own settings files remain
# write-protected by re_write_protpath regardless.
re_read_protpath="${re_read_protpath_core}|${re_read_protpath_settings}"

# TR_PROJECT_ROOT — the workspace these hooks guard.
#
# Derived from a MARKER IN THE FILESYSTEM found by walking up from this file's
# own location, and never from the invocation cwd. F28: cwd is an input an
# agent controls. Deriving the root from it made the trust boundary movable —
# run the hook from $HOME and $HOME *is* the project, so ~/.claude/settings.json
# is "its own config" and exempt; run it from ~/ai and every sibling workspace
# sits inside the root, the lookalike `AthanorX` that path_in_project()'s
# component-wise matching was written to exclude included. The containment test
# was never wrong; it was being handed the wrong root. That makes `cd`-chaining
# more than a resolution nuisance: it relocates the boundary itself.
#
# ${BASH_SOURCE[0]} is THIS file, at <root>/execution/hooks/lib/, and no chdir
# can move it. The walk stops at the nearest ancestor carrying a workspace
# marker — a WORKSPACE file or a .agent/ directory, the same pair the boot check
# in CLAUDE.md uses to decide a workspace exists at all.
#
# `git rev-parse --show-toplevel` is deliberately NOT consulted, as primary or
# as fallback: GIT_DIR and GIT_WORK_TREE are environment-settable, so it is the
# same attacker-controlled input in a different spelling.
#
# "/" is never a valid root — a filesystem root would put every path on the
# machine "in project" — so the walk stops above it and yields nothing. No
# marker ⇒ empty ⇒ path_in_project() denies everything. Fail closed.
_tr_project_root() {
  local d depth=0
  d=$(cd -P "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P) || return
  while [ -n "$d" ] && [ "$d" != "/" ] && [ "$depth" -le 30 ]; do
    if [ -f "$d/WORKSPACE" ] || [ -d "$d/.agent" ]; then
      printf '%s' "$d"
      return
    fi
    d=$(dirname "$d")
    depth=$((depth + 1))
  done
}
TR_PROJECT_ROOT="$(_tr_project_root)"

# TR_CWD — the physical working directory the guarded command will actually run
# in. Used ONLY to resolve a relative target into the file it really names; it
# is never the trust boundary. See path_in_project() for why the distinction is
# the whole fix.
TR_CWD="$(pwd -P 2>/dev/null)"

# path_in_project <path> — is this target inside the guarded workspace?
#
# Component-wise, never a bare string prefix: "${TR_PROJECT_ROOT}X" (a sibling
# checkout named AthanorX) must not pass.
#
# Two different questions, two different sources, and conflating them is what
# F28 was:
#
#   WHICH WORKSPACE IS MINE?  TR_PROJECT_ROOT, from the filesystem marker.
#                              Never cwd — cwd is chosen by the caller.
#   WHAT FILE DOES THIS NAME?  cwd, for a relative path. That is simply what
#                              the shell will do with it, and pretending
#                              otherwise mis-identifies the file.
#
# So a relative target is anchored at TR_CWD, then tested against the immovable
# marker root. Anchoring at the root instead would have left the mirror-image
# hole: with cwd at $HOME, `cat .claude/settings.json` names the machine-global
# file, and anchoring it at the project root would have called it "our own" and
# exempted it. Anchoring at cwd cannot be abused in the other direction either —
# a hostile cwd can only push a relative path OUT of the marker root (deny), and
# a cwd inside the workspace keeps it in, which is correct.
#
# Anchoring runs through expand_target() so a climb out
# (`../Alembic/.claude/settings.json`) collapses to the foreign absolute path it
# really names instead of being read as in-project text. Unknown cwd ⇒ the file
# a relative path names is unknowable ⇒ not in project. Fail closed.
#
# Callers pass the ALREADY-resolved target, so a symlink pointing out of the
# workspace has been hopped before it gets here. The root is canonicalized the
# same way (`cd -P`/`pwd -P` above), so a symlinked checkout compares equal.
path_in_project() {
  local p="$1"
  [ -z "$TR_PROJECT_ROOT" ] && return 1
  case "$p" in
    /*) ;;
    *) [ -z "$TR_CWD" ] && return 1
       p=$(expand_target "${TR_CWD}/${p}") ;;
  esac
  case "$p" in
    "$TR_PROJECT_ROOT"|"$TR_PROJECT_ROOT"/*) return 0 ;;
  esac
  return 1
}

# project_own_dotenv <resolved-path> -- is this THIS project's own dotenv,
# sitting directly at the project root?
#
# Operator ruling, 2026-09-22 (Brad, verbatim): "what's the point if you can't
# manage your own project files." The write-only half-measure shipped earlier
# the same day let an agent append to `.env` but not read it back, so every
# rotation, every "is the key actually set", every malformed-line repair still
# became homework handed to the operator. Read and write are now both allowed
# for this one file in this one tree.
#
# The depth restriction is the security boundary and is deliberate: only a
# dotenv sitting DIRECTLY at the project root qualifies, so
# `<project>/secrets/.env` stays denied on the strength of `secrets/` and no
# nested credential directory can be reached by naming a file `.env` inside it.
# Another project's dotenv, the home directory's, ~/.ssh, ~/.aws, ~/.gnupg,
# */secrets/*, *.pem and *.key are all unchanged, denied in both directions.
#
# CONSEQUENCE, stated once because it is now the operator's accepted risk:
# reading a dotenv pulls live secret VALUES into the agent's context, and from
# there into transcripts, logs and compaction summaries. The floor no longer
# prevents that mechanically. `.agent/rules/_core/security.md` still forbids
# logging a key, and `execution/env_keys.py` exists so the common case -- "is
# KEY set?" -- can be answered without the value ever being printed. Prefer it.
project_own_dotenv() {
  local p="$1"
  [ -z "$TR_PROJECT_ROOT" ] && return 1
  case "$p" in
    /*) ;;
    *) [ -z "$TR_CWD" ] && return 1
       p=$(expand_target "${TR_CWD}/${p}") ;;
  esac
  case "$p" in
    # .sops.yaml is config (creation rules, public recipients), never a key (Brad 2026-11-19).
    "$TR_PROJECT_ROOT"/.env|"$TR_PROJECT_ROOT"/.env.*|"$TR_PROJECT_ROOT"/.sops.yaml) return 0 ;;
  esac
  return 1
}

# nm_credential_exempt <resolved-path> -- 0 when the path sits inside a node_modules tree and
# neither the part before it nor the part after it names a credential or machinery directory
# (.ssh .aws .gnupg secrets .git .claude .agent hooks). Such a path is exempt from the credential
# FILE-NAME patterns (.pem, .key, .env, .sops.yaml): packages ship test certs and fixtures.
nm_credential_exempt() {
  local p="$1" before after
  local deny='(^|/)(\.ssh|\.aws|\.gnupg|secrets|\.git|\.claude|\.agent|hooks)(/|$)'
  case "$p" in */node_modules/*) ;; *) return 1 ;; esac
  path_in_project "$p" || return 1
  before="${p%%/node_modules/*}"
  after="${p#*/node_modules/}"
  ci_match "$deny" "$before/" && return 1
  ci_match "$deny" "$after" && return 1
  return 0
}

# read_protected <resolved-path> — the READ-direction verdict. 0 = protected.
#
# The core credential set is tested FIRST and unconditionally, so a settings
# file sitting under a protected directory (`<project>/secrets/.claude/
# settings.json`) is denied on the strength of `secrets/` and never reaches
# the workspace-scoped exemption.
read_protected() {
  local p="$1"
  # Tested before the core set, because `.env` IS in the core set. The depth
  # restriction inside project_own_dotenv() is what keeps that safe.
  project_own_dotenv "$p" && return 1
  # Dependency trees ship test certificates and keys (.pem/.key); they are not credentials.
  # Credential directories and wildcard reach into them are still judged.
  if nm_credential_exempt "$p"; then
    component_glob_hit "$p" && return 0
    return 1
  fi
  ci_match "$re_read_protpath_core" "$p" && return 0
  component_glob_hit "$p" && return 0
  if ci_match "$re_read_protpath_settings" "$p"; then
    path_in_project "$p" && return 1
    return 0
  fi
  return 1
}

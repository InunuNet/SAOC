#!/usr/bin/env bash
# check_autonomy.sh — PreToolUse autonomy gate
# exit 0 = allow, exit 2 = block
# Uses bash/jq only — no python3 startup cost per hooks.md rule
# Session cache: <repo>/.tmp/athanor_autonomy_$PPID (cleared on new session)

# The floor is bash 3.2 native (stock macOS): no associative arrays, mapfile
# or ${x,,}; execution/tests/layer1_static/test_bash32_compat.sh keeps it so.
# It used to need bash 4 and, under 3.2, errored its way to exit 0: the floor
# FAILED OPEN (CI macos-latest, 2026-11-11). Anything older than 3.2 is denied.
if [ "${BASH_VERSINFO[0]:-0}" -lt 3 ] \
    || { [ "${BASH_VERSINFO[0]}" -eq 3 ] && [ "${BASH_VERSINFO[1]:-0}" -lt 2 ]; }; then
  echo "⛔ AUTONOMY FLOOR: bash 3.2+ is required (running ${BASH_VERSION:-unknown}). Denying." >&2
  exit 2
fi

# Windows Git Bash: native jq.exe emits CRLF for -r output; -b strips it.
case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*)
    if type -P jq >/dev/null 2>&1; then
      # jq 1.6 has no -b: probe, else strip the CR from the output instead.
      if command jq -b -n 1 >/dev/null 2>&1; then
        jq() { command jq -b "$@"; }
      else
        jq() { command jq "$@" | tr -d '\r'; return "${PIPESTATUS[0]}"; }
      fi
    fi ;;
esac
INPUT=$(cat)
# Fail closed without jq: every verdict below parses the payload with it, and an empty parse
# falls through to "allow". Boot lists jq as a blocking essential (boot_panel essential.jq).
if ! command -v jq >/dev/null 2>&1; then
  echo "⛔ AUTONOMY FLOOR: jq is not on PATH, so the floor cannot read this tool call and refuses it. Install jq (brew install jq / apt install jq) and retry" >&2
  exit 2
fi
# Windows host (Git bash / MSYS / Cygwin): tool-supplied paths arrive as C:\dir\file or
# \\host\share\file, which no "/"-anchored floor pattern matches. Fold them to the POSIX form the
# rest of the hook already judges before anything reads INPUT:
#  - the project's own drive (from the payload cwd, any case) is dropped; any other drive letter or
#    UNC host becomes an outside-project absolute path under /__foreign_drive__/;
#  - backslashes become slashes in path fields, and in a Bash command only inside a token that
#    BEGINS with a drive or UNC prefix, so quoted data such as printf '\x41' is never touched;
#  - matching turns case-insensitive (nocasematch), as the Windows file system is.
# POSIX hosts skip all of this: there a backslash is an ordinary file name character.
case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*)
    shopt -s nocasematch
    _cwd_drive=$(printf '%s' "$INPUT" | jq -r '(.cwd // "") | if test("^[A-Za-z]:") then .[0:1] | ascii_downcase else "" end' 2>/dev/null)
    # The project root as the host's own python spells it (drive letter and slashes folded), and
    # as this shell spells it. An own-drive target under that root is rewritten onto the shell
    # spelling, so the root and the target take one form and every later comparison agrees.
    _pr=$(pwd -P 2>/dev/null)
    _nr=$(python3 -c 'import os, sys
print(os.path.realpath(sys.argv[1]))' "$_pr" 2>/dev/null | tr -d '\r' | tr '\\' '/')
    case "$_nr" in [A-Za-z]:/*) _nr="${_nr#?:}" ;; *) _nr="" ;; esac
    # Git Bash rewrites path-like arguments handed to a native jq.exe; --arg values are data.
    _norm=$(printf '%s' "$INPUT" | MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' jq -c --arg cd "$_cwd_drive" --arg nr "$_nr" --arg pr "$_pr" '
      def pre($d): if ($d | ascii_downcase) == $cd or $cd == "" then ""
        else "/__foreign_drive__/" + ($d | ascii_upcase) end;
      def q: [39] | implode;
      def sent: "/__foreign_drive__/CLIMB/.ssh/above-drive-root";
      def climbs: split("/") | (reduce .[] as $x ({d: 0, c: false};
        if $x == "" or $x == "." then .
        elif $x == ".." then (if .d == 0 then .c = true else .d -= 1 end)
        else .d += 1 end)) | .c;
      def own($d): ($d | ascii_downcase) == $cd or $cd == "";
      def under($r): $nr != "" and (($r | ascii_downcase) == ($nr | ascii_downcase)
        or ($r | ascii_downcase | startswith(($nr | ascii_downcase) + "/")));
      def drive($d; $r): if ($r | climbs) then sent
        elif own($d) and under($r) then $pr + $r[($nr | length):]
        else pre($d) + $r end;
      def unc($h; $s; $r): if ($r | climbs) then sent
        else "/__foreign_drive__/unc/\($h)/\($s)\($r)" end;
      def fp: if type == "string" then
          . as $o | gsub("\\\\"; "/") as $s
          | if ($o | test("^\\\\\\\\[^\\\\/]+[\\\\/][^\\\\/]+[\\\\/]")) then
              ($s | capture("^//(?<h>[^/]+)/(?<s>[^/]+)(?<r>/.*)$")) as $m
              | unc($m.h; $m.s; $m.r)
            elif ($s | test("^[A-Za-z]:/")) then
              ($s | capture("^(?<d>[A-Za-z]):(?<r>/.*)$")) as $m | drive($m.d; $m.r)
            else $s end
        else . end;
      def cmd: if type == "string" then
          gsub("(?<a>^|[\\s\(q)\"=<>])(?<d>[A-Za-z]):(?<p>[\\\\/][^\\s\(q)\"]*)";
               .a + drive(.d; .p | gsub("\\\\"; "/")))
          | gsub("(?<a>^|[\\s\(q)\"=<>])\\\\\\\\(?<h>[^\\\\/\\s\(q)\"]+)[\\\\/](?<s>[^\\\\/\\s\(q)\"]+)(?<p>[\\\\/][^\\s\(q)\"]*)?";
                 .a + unc(.h; .s; (.p // "") | gsub("\\\\"; "/")))
        else . end;
      if (.tool_input | type) == "object" then
        .tool_input |= (
          (if has("file_path") then .file_path |= fp else . end)
          | (if has("notebook_path") then .notebook_path |= fp else . end)
          | (if has("path") then .path |= fp else . end)
          | (if has("command") then .command |= cmd else . end))
      else . end' 2>/dev/null) && [ -n "$_norm" ] && INPUT="$_norm"
    ;;
esac
TOOL=$(echo "$INPUT" | jq -r '.tool_name // ""' 2>/dev/null || echo "")
FILE_PATH=$(echo "$INPUT" | jq -r '.tool_input.file_path // ""' 2>/dev/null || echo "")
COMMAND=$(echo "$INPUT" | jq -r '.tool_input.command // ""' 2>/dev/null || echo "")
# Trim leading whitespace — prevents bypass via "  sudo ..." or "  rm -rf ..."
COMMAND="${COMMAND#"${COMMAND%%[! ]*}"}"

# Burn-rate brake: while the flag exists no subagent is dispatched (execution/burn_brake.py).
case "$TOOL" in
  Agent|Task)
    if [ -e "$PWD/.agent/memory/scratch/BURN_BRAKE" ]; then
      echo "⛔ BURN_BRAKE: quota is burning too fast; Agent dispatch denied while $PWD/.agent/memory/scratch/BURN_BRAKE exists. Release: python3 execution/burn_brake.py release (it also clears when the quota window resets)" >&2
      exit 2
    fi ;;
esac

# Voice lock: speech goes only through execution/voice_say.py (shared voice lock). Deny a Bash
# command that runs macOS say/afplay or the Voice backend speak.py/speak.sh as a command token,
# unless the same command runs voice_say.py (covers the VOICE_BACKEND_CMD env wrapper).
if [ "$TOOL" = "Bash" ]; then
  # Judge command tokens only: drop heredoc bodies, then quoted segments.
  _vb_cmd=$(printf '%s\n' "$COMMAND" | awk '
    hd { t=$0; sub(/^\t+/, "", t); if (t == term) hd=0; next }
    { print
      if (match($0, /<<-?[ \t]*[\047"]?[A-Za-z_][A-Za-z0-9_]*/) && substr($0, RSTART-1, 1) != "<") {
        w=substr($0, RSTART, RLENGTH); sub(/^<<-?[ \t]*[\047"]?/, "", w); term=w; hd=1 } }' \
    | tr '\n' '\001' | sed -E "s/\"[^\"]*\"/ /g; s/'[^']*'/ /g" | tr '\001' '\n')
  _vb_sep=$'(^|[;&|(\n])[[:space:]]*'
  _vb_pre="(([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*|env|command|exec|nohup|nice|time|caffeinate|xargs|sudo|-[^[:space:]]+)[[:space:]]+)*"
  _vb_say="${_vb_sep}${_vb_pre}(/[^[:space:]]*/)?(say|afplay)([[:space:]]|\$)"
  _vb_spk="${_vb_sep}${_vb_pre}([^[:space:];&|]*/)?(python[0-9.]*|bash|sh|zsh)[[:space:]]+([^;&|]*[[:space:]/])?speak\.(py|sh)([[:space:]]|\$)"
  _vb_exe="${_vb_sep}${_vb_pre}[^[:space:];&|]*speak\.(py|sh)([[:space:]]|\$)"
  if [[ "$COMMAND" != *execution/voice_say.py* ]] \
     && { [[ "$_vb_cmd" =~ $_vb_say ]] || [[ "$_vb_cmd" =~ $_vb_spk ]] || [[ "$_vb_cmd" =~ $_vb_exe ]]; }; then
    echo "⛔ AUTONOMY FLOOR: speaking outside the shared voice lock is denied. Use: python3 execution/voice_say.py --text \"...\"" >&2
    exit 2
  fi
fi

# Credential-store raw scan (P52s queue item 20). The tokenizer-based scanners below each closed
# one spelling of a home store path and left the next open (quote splits, backslashes, heredoc
# bodies, `$HOME`, `${HOME}`, `~user`, /Users/<u>, wrappers): the denylist history is a
# whack-a-mole of 33 leaks in the golden. So before ANY unwrapping or parsing this scans the whole
# raw command text, heredoc bodies included, fail closed. Normalise (join backslash-newline continuations, drop $ before a quote, drop quote characters and
# backslashes, collapse // and /./, lowercase), then deny (1) a path COMPONENT named .ssh, .aws
# or .gnupg anywhere (the same component rule the resolved-path check already applies to
# */.ssh/*; `.ssh-fixture` and `foo.aws.json` are not components), or (2) a home-ish anchor
# (~, ~user, $HOME, ${HOME}, the HOME value, /Users/u, /home/u, /root; NOT $PWD, ~+ or $( here,
# so ordinary project globs pass; rule (1) still denies those anchors before a store name) followed by a first component (dotted or not) with a glob, brace or extglob char ( ( | ), which can
# expand to a store. The project-credential exemption (nm_credential_exempt, a project's own
# .env) does not apply here. Prose that merely names a store is denied too; use Edit/Write.
# Known limit of a text scan: runtime-built strings (d=.ssh, $'\x2e', printf or base64 piped to
# sh, file-fed paths) are out of scope.
if [ "$TOOL" = "Bash" ]; then
  _cr_t='~'
  _cr_c="${COMMAND//$'\\\n'/}"
  _cr_c="${_cr_c//\$[\'\"]/}"
  _cr_s=$(printf '%s' "${_cr_c//[\'\"\\]/}" | tr '[:upper:]' '[:lower:]')
  if [ "${#HOME}" -gt 1 ]; then
    _cr_h=$(printf '%s' "$HOME" | tr '[:upper:]' '[:lower:]')
    _cr_s="${_cr_s//"$_cr_h"/$_cr_t}"
  fi
  while [[ "$_cr_s" == *//* ]]; do _cr_s="${_cr_s//\/\///}"; done
  while [[ "$_cr_s" == */./* ]]; do _cr_s="${_cr_s//\/.\///}"; done
  _cr_b='[/[:space:];&|()<>`]'
  _cr_comp="(^|${_cr_b}|=)(\.ssh|\.aws|\.gnupg)(${_cr_b}|\$)"
  _cr_anchor='(~[a-z0-9._$-]*|\$home|\$\{home\}|/users/[^/[:space:]]+|/home/[^/[:space:]]+|/root)'
  _cr_glob='/[^/[:space:]]*[*?[{(|]'
  if [[ "$_cr_s" =~ $_cr_comp ]] || [[ "$_cr_s" =~ ${_cr_anchor}${_cr_glob} ]]; then
    # Host-guard F4 (Brad 2026-11-25). Two narrow ways past the raw scan, both unchaining:
    # (1) a BARE `python3 execution/escalate.py request|status|revoke ...` (the operator's gate
    # is the AskUserQuestion it prints, and escalate.py is floor-write-protected), (2) a plain
    # single read (cat, ls, ...) whose every operand a live operator grant covers; the helper
    # audits each use and the allow decision is emitted here.
    _cr_hd="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [[ "$COMMAND" =~ ^python3?[[:space:]]+(\./)?execution/escalate\.py[[:space:]]+(request|status|revoke)([[:space:]]|$) ]] \
       && [[ "$COMMAND" != *[\;\&\|\<\>\`]* ]] && [[ "$COMMAND" != *'$('* ]] \
       && [[ "$COMMAND" != *$'\n'* ]]; then
      :
    elif [ -e .agent/privilege_permit.json ] \
         && python3 "$_cr_hd/lib/privilege_permit.py" cred-bash --root "$PWD" --command "$COMMAND" >/dev/null 2>&1; then
      printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"operator grant covers every credential path in this read"}}'
      exit 0
    else
      echo "⛔ AUTONOMY FLOOR: credential store path in command text (raw scan, fail-closed); name it without the home anchor, rephrase (search for ssh without the leading dot, or use the Grep tool), or use Edit/Write for prose. To read one with the operator's consent: python3 execution/escalate.py request --kind path --scope <dir> --reason '<why>' (a bare command, then raise the AskUserQuestion it prints)" >&2
      exit 2
    fi
  fi
fi

# Transparent command wrappers (env, nice, timeout, xargs, ...) only prefix the command they run.
# Every scanner judges that command, never the wrapper. uw_split WORD...: when WORD[0] is a
# wrapper, set UW_REM to the words after the wrapper's own options and operands, UW_STR to a
# payload the wrapper itself parses as a command line (env -S, flock -c, watch), and UW_FUZZY=1
# when an option was not understood (then UW_REM holds every word after the wrapper and the caller
# must judge each suffix of it as a command: fail closed, never skip). Returns 1 for a non-wrapper.
UW_WRAPPERS=" env command builtin exec nice nohup time timeout stdbuf ionice chrt taskset setsid xargs busybox flock watch caffeinate "
UW_MAX_DEPTH=12
FL_UW_N=0
FL_XARGS=0
# An ln and a recursive delete in one command line: the link does not exist yet when the floor
# resolves the delete's operands, so either one following the other denies (QA 2, 2026-11-25).
FL_LINKED=0; FL_RDEL=0
FL_LN_WHY="a recursive delete in the same command as ln cannot be checked (the link does not exist yet when the floor looks); run the ln and the delete as separate commands"
# A cwd change (cd, pushd, popd, env -C) in the same command line moves where a relative
# operand lands after the floor has resolved it against the session cwd (QA 3, 2026-11-25).
FL_CHDIR=0
FL_CD_WHY="a recursive delete in the same command as a cwd change (cd, pushd, popd, env -C) cannot be checked; run cd and the delete as separate commands"
UW_REM=(); UW_STR=""; UW_FUZZY=0
uw_valopts() {
  case "$1" in
    env) echo " -u -C -P -a --unset --chdir --argv0 --default-signal --ignore-signal --block-signal " ;;
    nice) echo " -n --adjustment " ;;
    timeout) echo " -s -k --signal --kill-after " ;;
    stdbuf) echo " -i -o -e --input --output --error " ;;
    ionice) echo " -c -n -p -P -u --class --classdata --pid --pgid --uid " ;;
    taskset) echo " -c --cpu-list " ;;
    time) echo " -f -o --format --output " ;;
    exec) echo " -a " ;;
    flock) echo " -w -E --timeout --conflict-exit-code " ;;
    watch) echo " -n --interval " ;;
    caffeinate) echo " -t -w " ;;
    xargs) echo " -I -n -L -P -s -d -E -a -R -S --max-args --max-lines --max-procs --max-chars --delimiter --eof --arg-file --replace " ;;
    *) echo " " ;;
  esac
}
uw_split() {
  UW_REM=(); UW_STR=""; UW_FUZZY=0
  [ "$#" -eq 0 ] && return 1
  local -a w=("$@")
  local n=${#w[@]} i=1 name="${w[0]##*/}" a vo letter k bad
  # bash drops every backslash of an unquoted word: `\xargs` and `x\args` both run xargs
  name="${name//\\/}"
  [[ "$UW_WRAPPERS" == *" $name "* ]] || return 1
  vo=$(uw_valopts "$name")
  local posn=0
  case "$name" in timeout|chrt|taskset|flock) posn=1 ;; esac
  while [ "$i" -lt "$n" ]; do
    a="${w[$i]}"
    case "$a" in
      --) i=$((i + 1)); break ;;
      -S|--split-string)
        if [ "$name" = env ]; then UW_STR="${w[$((i + 1))]:-}"; i=$((i + 2)); break; fi
        UW_FUZZY=1; i=$((i + 1)) ;;
      --split-string=*) UW_STR="${a#*=}"; i=$((i + 1)); break ;;
      -S?*)
        if [ "$name" = env ]; then UW_STR="${a#-S}"; i=$((i + 1)); break; fi
        UW_FUZZY=1; i=$((i + 1)) ;;
      -c|--command)
        if [ "$name" = flock ]; then UW_STR="${w[$((i + 1))]:-}"; UW_REM=(); return 0; fi
        if [ "$name" = taskset ] || [ "$name" = ionice ]; then posn=0; i=$((i + 2)); continue; fi
        UW_FUZZY=1; i=$((i + 1)) ;;
      --command=*|-c?*)
        if [ "$name" = flock ]; then UW_STR="${a#*=}"; [ "${a:0:2}" = -c ] && [ "${a:0:3}" != --c ] && UW_STR="${a#-c}"; UW_REM=(); return 0; fi
        case "$a" in --command=*) UW_FUZZY=1 ;; esac
        if [ "$name" = taskset ]; then posn=0; fi
        i=$((i + 1)) ;;
      --cpu-list=*) posn=0; i=$((i + 1)) ;;
      --*=*) i=$((i + 1)) ;;
      --*) if [[ "$vo" == *" $a "* ]]; then i=$((i + 2)); else UW_FUZZY=1; i=$((i + 1)); fi ;;
      -[0-9]*|-) i=$((i + 1)) ;;
      -?*)
        letter="-${a:1:1}"
        if [[ "$vo" == *" $letter "* ]]; then
          [ "${#a}" -eq 2 ] && i=$((i + 2)) || i=$((i + 1))
        else
          bad=0
          for ((k = 2; k < ${#a}; k++)); do
            [[ "$vo" == *" -${a:$k:1} "* ]] && bad=1
          done
          [ "$bad" = 1 ] && UW_FUZZY=1
          i=$((i + 1))
        fi ;;
      *)
        if [ "$posn" -gt 0 ]; then posn=$((posn - 1)); i=$((i + 1)); continue; fi
        break ;;
    esac
  done
  case "$name" in
    command) for a in "${w[@]:1:$((i - 1))}"; do
        case "$a" in -v|-V|-pv|-pV) return 0 ;; esac
      done ;;
    watch) UW_FUZZY=1; UW_STR="${w[*]:$i}" ;;
    busybox) i=1; UW_FUZZY=0 ;;
  esac
  if [ "$UW_FUZZY" = 1 ]; then UW_REM=("${w[@]:1}"); else UW_REM=("${w[@]:$i}"); fi
  # A plain payload (no quoting or expansion) is just more words of the command: splice it in
  # so the caller keeps the pipeline context (`printf 'cmd' | env -S sh`).
  if [ -n "$UW_STR" ] && [ "$name" = env ] && [[ "$UW_STR" != *[\'\"\\\$\`]* ]]; then
    local -a uw_pw=()
    read -r -a uw_pw <<< "$UW_STR"
    UW_REM=("${uw_pw[@]}" "${UW_REM[@]}"); UW_STR=""
  fi
  return 0
}
# uw_quote WORD...: the words as one single-quoted command-line string.
uw_quote() {
  local q="" a
  for a in "$@"; do q="$q '${a//\'/\'\\\'\'}'"; done
  printf '%s' "$q"
}

# TR_CWD_KNOWN (lib/target_resolve.sh): a wildcard is judged against the
# real filesystem only when the filesystem the hook sees IS the one the
# command's glob will see:
#   - the session reports this same cwd;
#   - the command is ONE simple command: no ; & | newline, no $( ` <( >(,
#     no eval/exec/source, no interpreter -c/-e. A shell expands a simple
#     command's globs before running it, so nothing in it can create a
#     symlink or directory first (Codex QA: `ln -s ~/.ssh l; cat l/*`);
#   - it never changes directory (cd/pushd/popd, -C/--chdir style flags).
# Otherwise the floor judges every wildcard by its pattern alone, as before.
#     A `|` is tolerated only when every pipeline stage is a read-only command
#     (RO_PIPE_CMDS): such a stage cannot create the symlink a later stage's
#     glob would follow, so the filesystem the hook sees is the one the glob
#     sees. Expanded matches are still checked against the protected set.
#     sort/uniq/jq/rg/tee are absent: they write files or run programs. No
#     word may reach outside the tree (`~`, `$`, `..`, a leading `/`).
RO_PIPE_CMDS=" grep egrep fgrep head tail wc cut tr cat ls nl column find "
# A find stage is read-only only when every primary is on this allowlist; the
# operand of a value primary is skipped. -exec/-delete/-fprint*/-L and any
# unknown primary fail closed.
RO_FIND_VALUE=" -name -iname -path -ipath -wholename -iwholename -regex -iregex -type -maxdepth -mindepth -mtime -mmin -newer -size "
RO_FIND_FLAG=" -empty -prune -print -print0 -depth -o -or -a -and -not ! ( ) \\( \\) "
ro_find_stage() {
  local -a wds
  local wd skip=0
  read -r -a wds <<< "${1//[\'\"]/}"
  for wd in "${wds[@]:1}"; do
    if [ "$skip" -gt 0 ]; then skip=$((skip - 1)); continue; fi
    if [[ "$RO_FIND_VALUE" == *" $wd "* ]]; then skip=1; continue; fi
    [[ "$RO_FIND_FLAG" == *" $wd "* ]] && continue
    [[ "$wd" == -* ]] && return 1
  done
  return 0
}
# git is a read-only stage only for these subcommands, with no global option
# before the subcommand and none of the flags that name another tree, write a
# file or run a program (Athanor session 2026-10-24: `git diff -- ':(exclude)x'
# | head` lost its cwd because git was not a recognised read-only stage).
RO_GIT_SUBCMDS=" diff log show status ls-files blame rev-parse shortlog "
ro_git_stage() {
  local -a wds
  local wd
  read -r -a wds <<< "${1//[\'\"]/}"
  [[ "$RO_GIT_SUBCMDS" == *" ${wds[1]:-} "* ]] || return 1
  for wd in "${wds[@]:2}"; do
    case "$wd" in
      -c*|-C*|--git-dir|--git-dir=*|--work-tree|--work-tree=*|--output*|--ext-diff|--textconv|--no-index) return 1 ;;
    esac
  done
  return 0
}
ro_stage_ok() {
  local stage="${1//[\'\"]/}" first
  stage="${stage#"${stage%%[! ]*}"}"; first="${stage%% *}"
  [ "$first" != git ] || { ro_git_stage "$stage"; return; }
  [[ -n "$first" && "$RO_PIPE_CMDS" == *" $first "* ]] || return 1
  [ "$first" != find ] || ro_find_stage "$stage"
}
# A `;`/`&&`/`||` sequence keeps the cwd known when every part is itself a
# read-only pipeline or stage (saoc-nos-site-7d 2026-10-18: `ls a | grep b;
# grep -n x specs/*/c.yaml | head` was judged by spelling alone). Parts may also
# be the side-effect-free comparisons/printers below. Nothing here writes,
# changes directory or links (`>` anywhere, `&`, backtick, and every command
# not listed disqualify), so a glob in a later part sees the filesystem the
# hook sees. The word screen matches ro_pipeline.
RO_SEQ_EXTRA=" cmp diff echo printf true test pwd [ "
ro_seq_stage_ok() {
  local stage="${1//[\'\"]/}" first
  stage="${stage#"${stage%%[! ]*}"}"; first="${stage%% *}"
  # git is read-only only in a pure pipeline: a repo-configured diff.external,
  # textconv or pager helper runs code, which could create a symlink before a
  # later part's glob expands (Codex QA 2026-10-24).
  [ "$first" != git ] || return 1
  ro_stage_ok "$1" && return 0
  # contract.py validate only reads the contract it is given (path, --strict).
  [[ "$stage" =~ ^python3\ execution/contract\.py\ validate(\ --strict)?\ [A-Za-z0-9_./*?-]+$ ]] && return 0
  [[ -n "$first" && "$RO_SEQ_EXTRA" == *" $first "* ]]
}
ro_sequence() {
  local s="$1" item stage wd
  local -a wds
  [[ "$s" == *[\;\&\|]* ]] || return 1
  [[ "$s" != *[\>\`]* ]] || return 1
  read -r -a wds <<< "$s"
  for wd in "${wds[@]}"; do
    case "$wd" in *"~"*|*'$'*|*..*|/*) return 1 ;; esac
  done
  s="${s//&&/;}"; s="${s//||/;}"
  [[ "$s" != *"&"* ]] || return 1
  while [ -n "$s" ]; do
    item="${s%%;*}"
    if [[ "$s" == *";"* ]]; then s="${s#*;}"; else s=""; fi
    [ -n "${item//[[:space:]]/}" ] || continue
    while :; do
      stage="${item%%|*}"
      ro_seq_stage_ok "$stage" || return 1
      [[ "$item" == *"|"* ]] || break
      item="${item#*|}"
    done
  done
  return 0
}
ro_pipeline() {
  local cmd="$1" stage wd
  local -a wds
  [[ "$cmd" == *"|"* ]] || return 1
  [[ "$cmd" != *[\;\&\`]* ]] || return 1
  read -r -a wds <<< "$cmd"
  for wd in "${wds[@]}"; do
    case "$wd" in *"~"*|*'$'*|*..*|/*) return 1 ;; esac
  done
  while [[ "$cmd" == *"|"* ]]; do
    stage="${cmd%%|*}"; cmd="${cmd#*|}"
    ro_stage_ok "$stage" || return 1
  done
  ro_stage_ok "$cmd"
}
# find_words_ro <command>: every `find` word in the command, wherever it sits
# (`command find`, `env find`, a pipeline stage), starts a find whose primaries
# are all read-only. The words after it are judged up to the next `|`.
find_words_ro() {
  local -a wds stage
  local i j
  read -r -a wds <<< "${1//[\'\"]/}"
  for i in "${!wds[@]}"; do
    [ "${wds[$i]}" = find ] || continue
    stage=()
    for ((j = i; j < ${#wds[@]}; j++)); do
      [[ "${wds[$j]}" == *"|"* ]] && break
      stage+=("${wds[$j]}")
    done
    ro_find_stage "${stage[*]}" || return 1
  done
  return 0
}
# find_roots_inside <command>: every root word after a `find` word (up to the
# first primary) is a literal relative path with no `~`, `$`, `..` or leading `/`.
find_roots_inside() {
  local -a wds
  local wd in_roots=0 part prefix
  read -r -a wds <<< "${1//[\'\"]/}"
  for wd in "${wds[@]}"; do
    if [ "$wd" = find ]; then in_roots=1; continue; fi
    [ "$in_roots" = 1 ] || continue
    case "$wd" in
      -*|'!'|'('|'\('|'|') in_roots=0 ;;
      *"~"*|*'$'*|*..*|/*) return 1 ;;
      *)
        # a symlinked root or directory component may point outside the project
        prefix=""
        while IFS= read -r part; do
          [ -n "$part" ] || continue
          prefix="${prefix:+$prefix/}$part"
          [ ! -L "$prefix" ] || return 1
        done <<< "${wd//\//$'\n'}" ;;
    esac
  done
  return 0
}
# mask_quoted_metachars <cmd>: a copy of the command where a shell metacharacter
# sitting inside a quoted string is replaced by `_`, so the syntax screens below
# do not mistake `grep -h 'a|b' glob` for a pipeline. Single quotes hide every
# metachar (| ; & < > ( ) $ ` \ newline); double quotes hide only | ; & < > ( ),
# because `$`, backtick and backslash still act inside them and must stay visible.
# Letters and quote characters are never changed, so a quoted `'cd'` is still cd.
# A backslash outside single quotes escapes the next character (both copied as-is,
# left visible for the backslash screen). Returned unchanged when the quotes are
# unbalanced, or when the command holds a `#` (sh ignores quotes inside a comment)
# or a `$'` (ANSI-C quoting, where \' does not close the string): this simple
# scanner does not model either, so it must not hide a separator sh would honour.
# Only for syntax screens -- never for extracting or judging a path.
mask_quoted_metachars() {
  local s="$1" out="" c q="" i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    if [ -z "$q" ]; then
      case "$c" in
        \\) out+="$c${s:i+1:1}"; i=$((i + 1)); continue ;;
        \'|\") q="$c" ;;
      esac
    elif [ "$c" = "$q" ]; then
      q=""
    elif [ "$q" = "'" ]; then
      case "$c" in [\|\;\&\<\>\(\)\$\`\\$'\n']) c="_" ;; esac
    elif [ "$c" = '\' ]; then
      out+="$c${s:i+1:1}"; i=$((i + 1)); continue
    else
      case "$c" in [\|\;\&\<\>\(\)]) c="_" ;; esac
    fi
    out+="$c"
  done
  if [ -n "$q" ] || [[ "$s" == *'#'* ]] || [[ "$s" == *"\$'"* ]]; then
    printf '%s' "$1"
  else
    printf '%s' "$out"
  fi
}
# floor_log_denial <reason> [path] -- append one JSON line per floor denial to the
# project-local telemetry log, so false positives can be counted instead of
# anecdotal. Best effort and silent: a log that cannot be written (parent is a
# file, path is a directory, read-only dir) changes neither the verdict nor stderr.
# The command is masked (secret-looking values) before it is cut to 300 chars.
FLOOR_DENIAL_LOG=".agent/memory/project/telemetry/floor_denials.jsonl"
FLOOR_LOG_CMD_MAX=300
floor_mask() {
  sed -E \
    -e 's/([A-Za-z0-9_]*([Kk][Ee][Yy]|[Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][A-Za-z]*|[Aa][Uu][Tt][Hh][A-Za-z]*)=)[^[:space:]]+/\1***/g' \
    -e 's/([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc]|[Tt][Oo][Kk][Ee][Nn]) +[^[:space:]]+/\1 ***/g' \
    -e 's#://[^/@ ]+:[^@ ]+@#://***@#g' \
    -e 's/(--(password|token|secret|api-key)[ =])[^[:space:]]+/\1***/g' \
    -e 's/xox[a-z]-[^[:space:]]+/***/g' \
    -e 's/sk-[A-Za-z0-9_-]{8,}/***/g' \
    -e 's/gh[a-z]_[A-Za-z0-9]{8,}/***/g'
}
# The append walks the log path with O_NOFOLLOW at every component (openat style), so a
# symlink swapped in at any point -- before or after any check -- is refused, never followed.
floor_append_nofollow() {
  python3 -c '
import os, sys
parts = sys.argv[1].split("/")
line = sys.stdin.read()
fd = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
for part in parts[:-1]:
    try:
        os.mkdir(part, 0o755, dir_fd=fd)
    except FileExistsError:
        pass
    fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
out = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o644, dir_fd=fd)
os.write(out, line.encode())
' "$1"
}
floor_log_denial() {
  {
    local cmd="" reason path
    if [ "$TOOL" = "Bash" ]; then
      cmd=$(printf '%s' "$COMMAND" | floor_mask)
      cmd="${cmd:0:$FLOOR_LOG_CMD_MAX}"
    fi
    reason=$(printf '%s' "$1" | floor_mask)
    path=$(printf '%s' "${2:-}" | floor_mask)
    MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' \
    jq -nc --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg tool "$TOOL" \
           --arg reason "$reason" --arg path "$path" --arg command "$cmd" \
           '{ts: $ts, tool: $tool, reason: $reason, path: (if $path == "" then null else $path end), command: $command}' \
      | floor_append_nofollow "$FLOOR_DENIAL_LOG"
  } 2>/dev/null || true
}
TR_CWD_KNOWN=0
TR_GLOB_CWD=""
if [ "$TOOL" = "Bash" ]; then
  _session_cwd=$(echo "$INPUT" | jq -r '.cwd // ""' 2>/dev/null || echo "")
  # A session cwd that is a real directory inside this project (a worktree, a
  # subtree) is where relative wildcards expand, not the hook's own pwd: the
  # glob is resolved there, so `*` is judged by what that tree really holds.
  if [ -n "$_session_cwd" ] && ! [ "$_session_cwd" -ef "$(pwd)" ] && [ -d "$_session_cwd" ]; then
    _real_cwd=$(cd -P "$_session_cwd" 2>/dev/null && pwd -P) || _real_cwd=""
    _real_root=$(pwd -P)
    # Not when that tree is itself protected (a cwd of .ssh, secrets, .git, the
    # hooks): there the old unknown-cwd pattern verdict stands, so `cat *` stays denied.
    _cwd_rel="${_real_cwd#"$_real_root"/}"
    _nc=0; shopt -q nocasematch && _nc=1
    shopt -s nocasematch
    case "$_real_cwd" in
      "$_real_root"/*)
        case "/$_cwd_rel/" in
          */.ssh/*|*/.aws/*|*/.gnupg/*|*/secrets/*|*/.git/*|*/.claude/*|*/.agent/*|*/execution/hooks/*) ;;
          *) TR_GLOB_CWD="$_real_cwd"; _session_cwd="" ;;
        esac ;;
    esac
    [ "$_nc" = 1 ] || shopt -u nocasematch
    unset _real_cwd _real_root _cwd_rel _nc
  fi
  _mcmd=$(mask_quoted_metachars "$COMMAND")
  _nl=$'\n'
  # A bare `.` is the source builtin only in command position: first word, first
  # word after | ( { !, after builtin/command/time, or after an assignment word.
  # Elsewhere it is an operand (`find .`, `git diff -- .`).
  _src_dot='(^|[|({!]|(^|[[:space:]])(builtin|command|time)|[[:alnum:]_]=[^[:space:]]*)[[:space:]]*\.([[:space:]]|$)'
  # A plain `|` pipeline (no ; & || backtick) keeps the location known even when a stage is not
  # read-only (sort, uniq, jq): its globs expand against the filesystem the hook sees, and the
  # expanded matches are still checked, so no pattern-only verdict is needed for `ls * | sort`.
  if { [ -z "$_session_cwd" ] || [ "$_session_cwd" -ef "$(pwd)" ]; } \
     && { [[ "$_mcmd" != *[\;\&\|\`]* ]] || ro_pipeline "$_mcmd" || ro_sequence "$_mcmd" \
          || { [[ "$_mcmd" != *[\;\&\`]* ]] && [[ "$_mcmd" != *"||"* ]]; }; } && [[ "$_mcmd" != *"$_nl"* ]] \
     && [[ "$_mcmd" != *'$('* ]] && [[ "$_mcmd" != *'<('* ]] && [[ "$_mcmd" != *'>('* ]] \
     && ! [[ "$_mcmd" =~ (^|[^[:alnum:]_.-])(cd|pushd|popd|eval|exec|source)([[:space:]\)]|$) ]] \
     && ! [[ "$_mcmd" =~ $_src_dot ]] && [[ "$_mcmd" != *'\'* ]] && [[ "$_mcmd" != *'$'* ]] && find_roots_inside "$COMMAND" \
     && find_words_ro "$_mcmd" \
     && ! [[ "$COMMAND" =~ (^|[[:space:]])(-C|--chdir|--directory|--cwd|--work-tree|--git-dir)([[:space:]=]|$) ]] \
     && { [[ "$_mcmd" == *"|"* ]] || ! [[ "$COMMAND" =~ (^|[[:space:]])-[ce]([[:space:]=]|$) ]]; }; then
    TR_CWD_KNOWN=1
  fi
  unset _session_cwd _mcmd _nl _src_dot
fi
# TR_DOTGLOB: 0 only when nothing in the command can make a wildcard match a
# hidden name -- no dotglob/GLOB_DOTS, no zsh setopt, no glob library call.
TR_DOTGLOB=1
if [ "$TOOL" = "Bash" ] && ! [[ "$COMMAND" =~ [Dd][Oo][Tt][Gg][Ll][Oo][Bb]|[Gg][Ll][Oo][Bb]_?[Dd][Oo][Tt][Ss]|setopt|GLOBIGNORE|fnmatch|glob|[(]D[)] ]]; then
  TR_DOTGLOB=0
fi

# Session cache. NOT /tmp: this is the enforcement layer's own trust state,
# and a world-writable directory plus a predictable name let anyone on the
# machine pre-create the file and hand the guard its answer. sandbox.md
# forbids /tmp outright for the same reason. It lives inside the project
# (.tmp/ is gitignored), is created 0700/0600, and any cache that is a
# symlink, unreadable, or does not hold one of the five level words this
# hook speaks fails closed to "off" — the most restrictive level — rather
# than to whatever the file happens to say.
CACHE_DIR="$(pwd)/.tmp"
CACHE="${CACHE_DIR}/athanor_autonomy_${PPID}"

# Read level from session cache or profile.json
# Fallback is "low" (maximally restrictive safe default when config missing).
# Note: autonomy_matrix.json "default": "medium" is the onboarding default —
# this hook fallback is intentionally more restrictive for safety.
LEVEL=""
if [ -L "$CACHE" ]; then
  LEVEL="off"
elif [ -e "$CACHE" ]; then
  if [ ! -f "$CACHE" ] || [ ! -r "$CACHE" ]; then
    LEVEL="off"
  elif [ ".claude/policies/autonomy.json" -nt "$CACHE" ] \
    || [ ".agent/profile.json" -nt "$CACHE" ]; then
    # The level source changed after the cache was written, so the cache is
    # stale: re-derive instead of serving it. Moving the cache out of /tmp
    # invalidated every `rm -f /tmp/athanor_autonomy_*` in the workflows and
    # Makefile, and a level change that silently does not take effect is the
    # exact failure those clears existed to prevent. Self-invalidating here
    # keeps the guarantee inside the hook rather than in callers' hygiene.
    LEVEL=""
  else
    LEVEL=$(cat "$CACHE" 2>/dev/null)
    case "$LEVEL" in
      off|low|medium|high|loop) ;;
      *) LEVEL="off" ;;
    esac
  fi
fi

if [ -z "$LEVEL" ]; then
  # .claude/policies/autonomy.json is written by execution/sync_autonomy.py and
  # already carries the permission tier; the profile is the fallback for a
  # workspace that has not synced yet.
  LEVEL=$(jq -r '.permission_tier // empty' .claude/policies/autonomy.json 2>/dev/null || echo "")
  [ -z "$LEVEL" ] && LEVEL=$(jq -r '.autonomy.permission_tier // .autonomy.level // "low"' .agent/profile.json 2>/dev/null || echo "low")
  # Three-level read surface -> the five-level permission vocabulary this hook
  # speaks. Without this, an unmapped word matches no arm below and allows
  # everything — the failure mode is silent and maximally permissive.
  case "$LEVEL" in
    interactive) LEVEL="medium" ;;
    autonomous)  LEVEL="high" ;;
  esac
  case "$LEVEL" in
    off|low|medium|high|loop) ;;
    *) LEVEL="low" ;;
  esac
  # A cache we cannot create is not fatal — the level is simply re-derived
  # next call. A cache anyone else can read or write would be.
  ( umask 077; mkdir -p "$CACHE_DIR" 2>/dev/null && printf '%s\n' "$LEVEL" > "$CACHE" ) 2>/dev/null
fi
[ "$LEVEL" = "loop" ] && LEVEL="high"

# HEREDOC_STRIP_AWK, HEREDOC_CODE_AWK, TOKENIZE_AWK, QUOTED_LITERAL_AWK,
# expand_target(), re_write_protpath and re_read_protpath are shared with
# execution/hooks/allow_in_project_bash.sh (F9) and live in
# lib/target_resolve.sh — extracted, not reimplemented. Sourced here, above
# both floor surfaces, because BOTH now resolve their target through
# expand_target() before matching (D35 finding 1: the Write/Edit surface
# used to glob the raw file_path and so missed `./x//y` and `a/../b`).
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${HOOK_DIR}/lib/target_resolve.sh"

# ── Sanctioned enforcement-edit hatch (D26/F7) ─────────────────────────────────
# Two fail-closed, audited escape routes so an armed harness can still
# repair its own enforcement machinery, once the floor below would
# otherwise deny it unconditionally. Full design/threat-model:
# .agent/memory/project/specs/sanctioned-enforcement-edits/spec.md. Every
# function here returns 1 (deny) on any error, unreadable input, or
# unrecognised output -- an escape route only fires on an affirmative
# match, never on ambiguity.

del() { [ -n "$1" ] && [ -e "$1" ] && rm -f -- "$1"; }

# canon_path: full realpath-style canonicalization (symlinks followed,
# ./.. collapsed), byte-for-byte, case-sensitive -- deliberately NOT the
# partial normalization expand_target() does below for the ordinary floor
# match. Works on paths that don't exist yet (a Write target usually
# doesn't). Empty stdout on any error.
CANON_HOST_WINDOWS=0
case "$(uname -s 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) CANON_HOST_WINDOWS=1 ;; esac
canon_path() {
  local out
  out=$(python3 -c 'import os, sys
print(os.path.realpath(sys.argv[1]))' "$1" 2>/dev/null)
  # Windows Python prints CRLF; command substitution strips only the LF. Only a Windows host
  # strips the CR: on POSIX a trailing CR is part of a real file name and must not be dropped.
  # Windows paths also come back with backslashes; fold them so every guard and Route 1
  # comparison sees one form. POSIX keeps them: a backslash is a legal file name character.
  if [ "$CANON_HOST_WINDOWS" = 1 ]; then out="${out%$'\r'}"; out="${out//\\//}"; fi
  printf '%s\n' "$out"
}

# hatch_is_abs <path> -- exit 0 when the path is absolute: a leading /, a drive letter with a
# colon and a / or \ (C:\x, C:/x), or a UNC prefix (\\host). C:x, C:, 1:\x and the empty string
# are relative. Windows Python hands the hook drive-letter paths; /* alone misses them.
hatch_is_abs() {
  case "$1" in
    /*|\\\\*) return 0 ;;
    [A-Za-z]:[/\\]*) return 0 ;;
  esac
  return 1
}

# route1_permit <target_canon> -- Route 1 (contract-backed). Runs the F6
# resolver verbatim (reused, not reimplemented). Only a literal
# "contract:<path>" resolver line, exit 0, is even a candidate -- "allow"
# (no active mission), "noncontract", "invalid:*", "missing:*", "error",
# or any nonzero exit are all DENY: no mission means no contract to check
# against. Parses the resolved contract's `enforcement_edits[].path`
# entries and requires an exact canonicalized match. On permit, sets
# HATCH_METHOD/HATCH_MISSION/HATCH_FEATURE/HATCH_CONTRACT for the audit
# record and returns 0.
route1_permit() {
  local target_canon="$1" resolver_out rc hook_dir contract_path
  hook_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  resolver_out=$(python3 "${hook_dir}/lib/resolve_feature_contract.py" 2>/dev/null)
  rc=$?
  resolver_out="${resolver_out%$'\r'}"
  [ "$rc" -ne 0 ] && return 1
  case "$resolver_out" in
    contract:*) contract_path="${resolver_out#contract:}" ;;
    *) return 1 ;;
  esac
  [ -z "$contract_path" ] && return 1

  local edits
  edits=$(python3 -c '
import sys
import yaml
try:
    with open(sys.argv[1]) as f:
        doc = yaml.safe_load(f)
except Exception:
    sys.exit(1)
if not isinstance(doc, dict):
    sys.exit(1)
entries = doc.get("enforcement_edits") or []
if not isinstance(entries, list):
    sys.exit(1)
for entry in entries:
    if not isinstance(entry, dict):
        continue
    path = entry.get("path")
    if path is None or path == "":
        continue
    # A declared path is a single clean line or the whole contract is
    # untrustworthy. A value carrying an embedded newline prints as two
    # candidate lines and the loop below would match the second one --
    # permitting an edit the scalar never named (D35 finding 4). Deny the
    # entire contract rather than the one entry: a contract that can smuggle
    # a path has already failed the "hook can trust this document" test.
    if not isinstance(path, str):
        sys.exit(1)
    if path != path.strip() or any(c in path for c in "\n\r\x00"):
        sys.exit(1)
    print(path)
' "$contract_path" 2>/dev/null)
  [ $? -ne 0 ] && return 1

  local line line_abs line_canon matched=0
  while IFS= read -r line; do
    line="${line%$'\r'}"
    [ -z "$line" ] && continue
    if hatch_is_abs "$line"; then line_abs="$line"; else line_abs="$(pwd)/${line}"; fi
    line_canon=$(canon_path "$line_abs")
    [ -z "$line_canon" ] && continue
    if [ "$line_canon" = "$target_canon" ]; then matched=1; break; fi
  done <<< "$edits"
  [ "$matched" -eq 1 ] || return 1

  local active_json="$(pwd)/.agent/memory/project/missions/active.json"
  HATCH_METHOD="contract"
  HATCH_MISSION=$(jq -r '.mission // empty' "$active_json" 2>/dev/null)
  HATCH_FEATURE=$(jq -r '.checkpoint.feature // empty' "$active_json" 2>/dev/null)
  HATCH_CONTRACT="$contract_path"
  return 0
}

# route2_permit <target_canon> -- Route 2 (break-glass bootstrap), checked
# when Route 1 denies. Single-use, 15-minute-TTL file only a human acting
# outside the tool-mediated session can create (its own path is
# floor-protected below). Missing file, unparseable JSON, missing fields,
# expired TTL, or a non-matching path are all DENY with the file left in
# place. On permit the file is consumed (deleted) before returning 0.
route2_permit() {
  local target_canon="$1" bgfile bg_path bg_created now_epoch created_epoch age
  local bg_abs bg_canon
  bgfile="$(pwd)/.agent/enforcement_breakglass.json"
  [ -f "$bgfile" ] || return 1
  bg_path=$(jq -r '.path // empty' "$bgfile" 2>/dev/null)
  bg_created=$(jq -r '.created_at // empty' "$bgfile" 2>/dev/null)
  [ -z "$bg_path" ] && return 1
  [ -z "$bg_created" ] && return 1
  # Same single-clean-line rule Route 1 applies to a declared contract path
  # (D35 finding 4): an embedded newline, carriage return, or surrounding
  # whitespace makes the grant ambiguous, and ambiguity is DENY.
  case "$bg_path" in
    *[$'\n\r']*|" "*|*" "|$'\t'*|*$'\t') return 1 ;;
  esac
  case "$bg_created" in *[$'\n\r']*) return 1 ;; esac

  now_epoch=$(date -u +%s)
  created_epoch=$(date -u -d "$bg_created" +%s 2>/dev/null)
  if [ -z "$created_epoch" ]; then
    # BSD date (macOS) has no -d; parse the ISO-8601 UTC form explicitly.
    created_epoch=$(date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$bg_created" +%s 2>/dev/null)
  fi
  [ -z "$created_epoch" ] && return 1
  age=$(( now_epoch - created_epoch ))
  [ "$age" -lt 0 ] && return 1
  [ "$age" -gt 900 ] && return 1

  if [[ "$bg_path" = /* ]]; then bg_abs="$bg_path"; else bg_abs="$(pwd)/${bg_path}"; fi
  bg_canon=$(canon_path "$bg_abs")
  [ -z "$bg_canon" ] && return 1
  [ "$bg_canon" = "$target_canon" ] || return 1

  del "$bgfile"
  HATCH_METHOD="breakglass"
  HATCH_MISSION=""
  HATCH_FEATURE=""
  HATCH_CONTRACT=""
  return 0
}

# audit_permit <method> <target_abs> <mission> <feature> <contract> --
# appends one JSON line to the audit log. A direct filesystem write of the
# hook's own, like the .tmp/athanor_autonomy_* cache above -- not routed
# through the Write/Edit tool gate this hook mediates. Denials are not
# audited here (the floor-deny stderr message already reports them).
#
# Returns nonzero if the append does not land. The spec calls an unaudited
# sanctioned edit a failure, not a logging nicety, so the caller turns that
# into a DENY (D35 finding 3): previously a PermissionError on the log left
# the permit standing and the edit went through unrecorded.
audit_permit() {
  local method="$1" target_abs="$2" mission="$3" feature="$4" contract="$5"
  local log_dir logfile
  log_dir="$(pwd)/.agent/memory/project"
  logfile="${log_dir}/enforcement_edit_audit.log"
  mkdir -p "$log_dir" 2>/dev/null || return 1
  python3 -c '
import json, sys
ts, path, method, mission, feature, contract, logfile = sys.argv[1:8]
rec = {
    "ts": ts,
    "path": path,
    "method": method,
    "mission": mission or None,
    "feature": feature or None,
    "contract": contract or None,
}
with open(logfile, "a") as fh:
    fh.write(json.dumps(rec) + "\n")
    fh.flush()
' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$target_abs" "$method" "$mission" "$feature" "$contract" "$logfile" 2>/dev/null || return 1
  return 0
}

ROUTE3_TTL_SECONDS=1800

# route3_hard_denied <target_canon> -- the subset NO permit of any route can
# reach. Route 3 is agent-authored, so it needs a floor of its own or it is
# not a route, it is a removal of the floor. Two families are permanently out:
#
#   credentials  -- an agent that can mint a permit for ~/.ssh or a .env has
#                   exfiltration, not an emergency edit. Nothing about a
#                   stuck session justifies reaching these, so no emergency
#                   argument can be constructed that reaches them either.
#   the machinery -- autonomy_matrix.json, the breakglass file, the emergency
#                   permit file, and this hook. A permit that can rewrite the
#                   thing that evaluates permits is a one-time grant that
#                   makes itself permanent. Route 1 still reaches this hook
#                   (a contract, a mission, and a reviewable diff), which is
#                   how the file you are reading was changed; Route 3, which
#                   has none of that, must not.
route3_hard_denied() {
  case "$1" in
    */.env|*/.sops.yaml|*.pem|*.key|*/secrets/*|\
    */.ssh/*|*/.aws/*|*/.gnupg/*|*/.git/*|\
    */.agent/autonomy_matrix.json|\
    */.agent/enforcement_breakglass.json|\
    */.agent/enforcement_emergency.json|\
    */.agent/privilege_permit.json|\
    */.agent/cred_sync_hosts.json|\
    */execution/hooks/check_autonomy.sh)
      return 0 ;;
  esac
  return 1
}

# route3_permit <target_canon> -- Route 3 (emergency). Checked only after
# Route 1 and Route 2 have both denied.
#
# WHY THIS EXISTS. Route 1 needs an active mission and Route 2 needs the
# operator. A project that hits a floor-protected file with no mission open
# therefore had exactly one option -- stop and wait for a human -- and that
# is the state the operator described as the harness consuming his time
# instead of returning it (2026-09-21, granting this route to every project
# in the fleet). The ceremony Route 1 requires is not what protects anything:
# the contract carrying an enforcement_edits permit is written by the same
# agent that wants the edit. What protects is the shape of the record --
# one exact path, a stated reason, an audit line -- and that shape does not
# need a mission around it.
#
# So this is Route 1's evidence without Route 1's prerequisites, plus a TTL
# and a hard-deny list, and it is deliberately unpleasant to use at scale:
# one path per permit, consumed on use, 30 minutes, and every grant lands in
# the audit log under method "emergency" where a sweep can find it. An agent
# reaching for it repeatedly is a signal, and it is a legible one.
#
# BE HONEST ABOUT WHAT THIS COSTS. For every path outside route3_hard_denied
# the floor is now a speed bump with a receipt rather than a wall. That is a
# real reduction and it was the operator's call, made twice and explicitly.
route3_permit() {
  local target_canon="$1" pfile p_path p_reason p_created now_epoch created_epoch age
  local p_abs p_canon
  pfile="$(pwd)/.agent/enforcement_emergency.json"
  [ -f "$pfile" ] || return 1

  route3_hard_denied "$target_canon" && return 1

  p_path=$(jq -r '.path // empty' "$pfile" 2>/dev/null)
  p_reason=$(jq -r '.reason // empty' "$pfile" 2>/dev/null)
  p_created=$(jq -r '.created_at // empty' "$pfile" 2>/dev/null)
  [ -z "$p_path" ] && return 1
  [ -z "$p_created" ] && return 1
  # A reason short enough to be a shrug is not a reason. This is the only
  # part of the record a later reader has to reconstruct intent from.
  [ "${#p_reason}" -lt 20 ] && return 1

  # Same single-clean-line rule Routes 1 and 2 apply (D35 finding 4): an
  # embedded newline or surrounding whitespace makes the grant ambiguous,
  # and ambiguity is DENY.
  case "$p_path" in
    *[$'\n\r']*|" "*|*" "|$'\t'*|*$'\t') return 1 ;;
  esac

  if [[ "$p_path" = /* ]]; then p_abs="$p_path"; else p_abs="$(pwd)/${p_path}"; fi
  p_canon=$(canon_path "$p_abs")
  [ -z "$p_canon" ] && return 1
  [ "$p_canon" = "$target_canon" ] || return 1

  # Re-check the RESOLVED permit path, not just the target. A permit naming
  # `.agent/../.agent/autonomy_matrix.json` resolves to a hard-denied file,
  # and the check above ran before resolution.
  route3_hard_denied "$p_canon" && return 1

  now_epoch=$(date -u +%s 2>/dev/null) || return 1
  created_epoch=$(python3 -c '
import sys
from datetime import datetime, timezone
raw = sys.argv[1].strip().replace("Z", "+00:00")
try:
    dt = datetime.fromisoformat(raw)
except Exception:
    sys.exit(1)
if dt.tzinfo is None:
    dt = dt.replace(tzinfo=timezone.utc)
print(int(dt.timestamp()))
' "$p_created" 2>/dev/null) || return 1
  created_epoch="${created_epoch%$'\r'}"
  [ -z "$created_epoch" ] && return 1
  age=$(( now_epoch - created_epoch ))
  # A clock-skewed future timestamp is not a fresh permit, it is an unreadable
  # one, and unreadable is DENY.
  [ "$age" -lt 0 ] && return 1
  [ "$age" -gt "$ROUTE3_TTL_SECONDS" ] && return 1

  # Consumed before the grant returns, exactly as Route 2 does: a permit that
  # survives its own use is a standing grant wearing an emergency's clothes.
  rm -f -- "$pfile" 2>/dev/null || return 1

  HATCH_METHOD="emergency"
  HATCH_MISSION=""
  HATCH_FEATURE=""
  HATCH_CONTRACT="$p_reason"
  return 0
}

# project_free_edit <target_canon> -- 0 when the target is project-owned config an agent edits
# freely while a mission is open: .claude/settings.json, execution/hooks/** and template/**.
# Still guarded (a freely editable evaluator would remove every edge): check_autonomy.sh,
# hooks/lib/** at the project root, the matrix, breakglass and permit files, credential stores
# and .git. "Mission open" is the F6 resolver reporting anything but allow or an error.
project_free_edit() {
  local target="$1" root rel out rc
  root="$TR_PROJECT_ROOT"
  [ -z "$root" ] && return 1
  case "$target" in "$root"/*) rel="${target#"$root"/}" ;; *) return 1 ;; esac
  # Case-folded: the file system is case-insensitive, so CHECK_AUTONOMY.sh is the evaluator.
  ci_match '^execution/hooks/(check_autonomy\.sh$|lib(/|$))' "$rel" && return 1
  case "$rel" in
    .claude/settings.json|execution/hooks/*) ;;
    template/*)
      ci_match '(^|/)(autonomy_matrix|enforcement_breakglass|privilege_permit|cred_sync_hosts)[^/]*$' "$rel" && return 1
      ci_match '(^|/)(\.git|\.ssh|\.aws|\.gnupg|secrets)(/|$)' "$rel" && return 1
      ci_match '(\.pem|\.key|\.env|\.sops\.yaml)$' "$rel" && return 1 ;;
    *) return 1 ;;
  esac
  mission_open
}

# mission_open -- 0 only when the F6 resolver finds a contract for the current feature AND the
# mission file active.json names exists inside the project with frontmatter status in_progress.
# A resolver word such as `noncontract` (e.g. active.json naming a missing file) is not enough.
mission_open() {
  local out rc
  out=$(python3 "${HOOK_DIR}/lib/resolve_feature_contract.py" 2>/dev/null)
  rc=$?
  out="${out%$'\r'}"
  [ "$rc" -eq 0 ] && [ "${out#contract:}" != "$out" ] || return 1
  python3 -c '
import json, sys
from pathlib import Path
import yaml
root = Path.cwd().resolve()
try:
    active = json.loads((root / ".agent/memory/project/missions/active.json").read_text())
    mission = (root / (active.get("mission") or "")).resolve()
    if not active.get("mission") or root not in mission.parents or not mission.is_file():
        sys.exit(1)
    text = mission.read_text()
    if not text.startswith("---"):
        sys.exit(1)
    front = yaml.safe_load(text.split("---", 2)[1])
    sys.exit(0 if isinstance(front, dict) and front.get("status") == "in_progress" else 1)
except Exception:
    sys.exit(1)
' 2>/dev/null
}

# check_enforcement_hatch <raw_target> -- the single entry point both floor
# surfaces (direct Write/Edit FILE_PATH, and the Bash-write resolved
# target) call before denying. Returns 0 (and has already audited the
# permit) only on an affirmative Route 1 or Route 2 match; every other
# outcome is a DENY (return 1) that leaves the ordinary floor message and
# exit 2 untouched.
check_enforcement_hatch() {
  local raw="$1" target_abs target_canon
  [ -z "$raw" ] && return 1
  if hatch_is_abs "$raw"; then target_abs="$raw"; else target_abs="$(pwd)/${raw}"; fi
  target_canon=$(canon_path "$target_abs")
  [ -z "$target_canon" ] && return 1
  # A path that climbed above a drive or UNC root was rewritten to the CLIMB sentinel at entry.
  # No route may grant it, whatever a contract, breakglass or emergency file names.
  case "$raw" in */__foreign_drive__/CLIMB/*) return 1 ;; esac
  case "$target_canon" in */__foreign_drive__/CLIMB/*) return 1 ;; esac
  # The operator permit is never reachable through Routes 1-3: a route is agent-authored
  # evidence, and the permit is the one file only the operator's answer may create.
  ci_match '(^|/)\.agent/(privilege_permit|cred_sync_hosts)\.json$' "$target_canon" && return 1

  HATCH_METHOD=""; HATCH_MISSION=""; HATCH_FEATURE=""; HATCH_CONTRACT=""
  # Project-owned config needs no listing while a mission is active; the evaluator and
  # credential stores are excluded inside project_free_edit.
  project_free_edit "$target_canon" && return 0
  if route1_permit "$target_canon" || route2_permit "$target_canon" \
     || route3_permit "$target_canon"; then
    if ! audit_permit "$HATCH_METHOD" "$target_canon" "$HATCH_MISSION" "$HATCH_FEATURE" "$HATCH_CONTRACT"; then
      echo "⛔ AUTONOMY FLOOR: enforcement-edit permit revoked — audit-log append failed" >&2
      return 1
    fi
    return 0
  fi
  return 1
}

# ── Operator permit (privilege_permit.json) ─────────────────────────────────────
# Elevation verbs (sudo, doas, pkexec, run0, su, systemd-run, sudoedit, runuser, machinectl) run
# only under a live grant in .agent/privilege_permit.json, which no agent route can write; the
# human's answer to an AskUserQuestion (execution/escalate.py request) creates it. Out-of-project
# paths covered by a live path grant get an explicit allow decision at the final exit. All parsing
# and validation lives in lib/privilege_permit.py; any helper failure is a deny.
# Design: docs/harness/privileged-command-permit.md. Note: autonomy_matrix.json floor_denials.commands is
# inert (enforcement-owned, never read here); the verb set below is authoritative.
PERMIT_HELPER="${HOOK_DIR}/lib/privilege_permit.py"
PERMIT_FILE=".agent/privilege_permit.json"
PERMIT_ELEV_VERBS=" sudo doas pkexec run0 su systemd-run sudoedit runuser machinectl "
# Plain file tools: the only commands whose out-of-project operands may get an allow decision.
PERMIT_PATH_CMDS=" cat head tail ls cp mv mkdir rmdir touch tee echo printf grep egrep fgrep wc stat file diff cmp rm install ln sort uniq cut tr "
PERMIT_ASK_HINT="needs an operator permit. Ask: python3 execution/escalate.py request --kind command --scope <verbs> --reason '<why>' --ttl 4h, then raise the AskUserQuestion it prints (permit file: .agent/privilege_permit.json)"
PERMIT_PRESENT=0
[ -e "$PERMIT_FILE" ] && PERMIT_PRESENT=1
PERMIT_ELEV_USED=0
PERMIT_PATH_BAD=0
PERMIT_NAMES_BAD=0
declare -a PERMIT_USES=()
declare -a PERMIT_TARGETS=()
FL_VERB=""

# fl_elev_verb <word> -- sets FL_VERB to the elevation verb the word runs as, or "". A backslash or
# $ prefix, a path, and a symlink alias (any chain ending in a verb binary) all count.
fl_elev_verb() {
  local w="$1" b p t hop
  FL_VERB=""
  while [ -n "$w" ]; do
    case "$w" in \\*|'$'*) w="${w#?}" ;; *) break ;; esac
  done
  b="${w##*/}"
  if [[ "$PERMIT_ELEV_VERBS" == *" $b "* ]]; then FL_VERB="$b"; return; fi
  case "$w" in */*) ;; *) return ;; esac
  p="$w"
  for ((hop = 0; hop < 8; hop++)); do
    [ -L "$p" ] || return
    t=$(readlink "$p" 2>/dev/null) || return
    case "$t" in /*) p="$t" ;; *) p="$(dirname "$p")/$t" ;; esac
    b="${p##*/}"
    if [[ "$PERMIT_ELEV_VERBS" == *" $b "* ]]; then FL_VERB="$b"; return; fi
  done
}

# fl_elevate <run|link> <separator> <verb> <args...> -- one elevation-verb command. The helper
# decides (live permit, strict option parse, allowlist); what the verb runs is then judged like
# any other command, so `sudo rm -rf /` stays denied. Audit lines are written after the whole
# command is judged (permit_flush_audit).
fl_elevate() {
  local mode="$1" sep="$2" verb="$3" f kind
  shift 3
  local -a res=() inner=()
  while IFS= read -r -d '' f; do res+=("$f"); done \
    < <(python3 "$PERMIT_HELPER" use --root "$PWD" --verb "$verb" --mode "$mode" -- "$@" 2>/dev/null)
  if [ "${res[0]:-}" != ok ]; then
    _blk=1
    _why="$verb $PERMIT_ASK_HINT"
    [ -n "${res[0]:-}" ] && _why="$_why [${res[0]#deny:}]"
    return
  fi
  PERMIT_ELEV_USED=1
  PERMIT_USES+=("$verb"$'\t'"${res[1]}"$'\t'"${res[2]}"$'\t'"${res[3]}")
  kind="${res[4]:-none}"
  inner=("${res[@]:5}")
  case "$kind" in
    words)
      # `sudo sh` / `pkexec bash` with no -c is a root shell fed by stdin, never an agent use.
      case "${inner[0]##*/}" in
        sh|bash|zsh|dash|ksh|fish)
          local ia isc=0
          for ia in "${inner[@]:1}"; do case "$ia" in -c|-[!-]*c*) isc=1 ;; esac; done
          if [ "$isc" = 0 ]; then
            _blk=1; _why="$verb ${inner[0]}: an interactive root shell is never an agent use"; return
          fi ;;
      esac
      fl_check_cmd "$sep" "${inner[@]}" ;;
    shell) fl_classify "${inner[0]:-}" $((FL_DEPTH + 1)) ;;
    edit)
      # `sudo -e FILE` / sudoedit write FILE: every operand goes through the Write/Edit floor.
      for f in "${inner[@]}"; do
        local r; r=$(expand_target "$f")
        if floor_glob_match "$f" || floor_glob_match "$r" || [[ "$r" =~ $re_write_protpath ]] \
           || ci_match "$re_read_protpath" "$r" \
           || ci_match '(^|/)\.agent/(privilege_permit|cred_sync_hosts)\.json$' "$r"; then
          _blk=1; _why="$verb -e / sudoedit on protected path '$f'"; return
        fi
      done ;;
  esac
}

# fl_grant_guard <command-name> <args...> -- `escalate.py grant` and `grant-from-answer` are the
# operator's (and the registered PostToolUse hook's) commands, never an agent's: an agent that
# runs either is forging the human's answer. It judges one command's WORDS, never its text: an
# interpreter whose argv names escalate.py (or a copy carrying the ESCALATE_OPERATOR_ONLY marker)
# AND carries `grant` / `grant-from-answer` as a word of its own, `-m escalate` /
# `-m privilege_permit`, or a -c/-e blob that loads either module. Prose in a heredoc, an echo, a
# commit message or `brain.py --summary` is a single quoted word, not a command, and is not judged.
# The helper's process-ancestry check and the terminal confirmation are the real protection.
FL_GRANT_WHY="operator-only: answer the AskUserQuestion yourself; escalate.py grant and grant-from-answer are not agent commands"
fl_grant_guard() {
  local name="$1" a script="" sub=0 ep=0 prev=""
  shift
  case "$name" in
    python|python[0-9]*|pypy*|*.py|uv|node|ruby|perl|php|deno) ;;
    *) return ;;
  esac
  case "$name" in escalate.py|privilege_permit.py) ep=1 ;; esac
  for a in "$@"; do
    case "$prev" in
      -m) case "${a%.py}" in escalate|privilege_permit) _blk=1 ;; esac ;;
      -c|-e)
        # code that loads either module, whatever it then calls
        case "$a" in
          *"import escalate"*|*"import privilege_permit"*|*"from escalate"*|*"from privilege_permit"*) _blk=1 ;;
          *runpy*|*run_path*|*exec_module*|*spec_from_file_location*|*"exec("*|*"exec ("*)
            case "$a" in *escalate*|*privilege_permit*) _blk=1 ;; esac ;;
        esac ;;
    esac
    case "$a" in grant|grant-from-answer) sub=1 ;; esac
    case "$a" in -*) ;; *) [ -z "$script" ] && script="$a" ;; esac
    case "${a##*/}" in escalate.py|privilege_permit.py) ep=1 ;; esac
    prev="$a"
  done
  if [ "$_blk" = 1 ] || { [ "$sub" = 1 ] && [ "$ep" = 1 ]; }; then _blk=1; _why="$FL_GRANT_WHY"; return; fi
  [ "$sub" = 1 ] || return
  case "$name" in *.py) script="$name" ;; esac
  if [ -f "$script" ] && head -c 65536 "$script" 2>/dev/null | grep -q ESCALATE_OPERATOR_ONLY; then
    _blk=1; _why="$FL_GRANT_WHY"
  fi
}

# permit_note_target <resolved-path> -- remember an out-of-project operand for the path decision.
permit_note_target() {
  local t="$1"
  [ "$PERMIT_PRESENT" = 1 ] && [ -n "$t" ] || return 0
  case "$t" in /dev/null|/dev/stdout|/dev/stderr|/dev/stdin|/dev/tty) return 0 ;; esac
  path_in_project "$t" && return 0
  PERMIT_TARGETS+=("$t")
  return 0
}

# permit_flush_audit -- write the `used` lines for every elevation this command was admitted by.
permit_flush_audit() {
  local cmd
  [ "${#PERMIT_USES[@]}" -gt 0 ] || return 0
  cmd=$(printf '%s' "$COMMAND" | floor_mask)
  cmd="${cmd:0:$FLOOR_LOG_CMD_MAX}"
  printf '%s\n' "${PERMIT_USES[@]}" \
    | python3 "$PERMIT_HELPER" audit-used --root "$PWD" --command "$cmd" 2>/dev/null
}

# permit_paths_covered -- (Grep and Glob never get an allow decision: a recursive search of a granted
# directory would surface credential-named files inside it.) True when the tool call touches out-of-project paths and a live path
# grant covers every one of them (writing the path_used audit lines). Unresolvable shapes
# (variables, substitutions, globs, cd/eval, commands other than plain file tools) are never covered.
permit_paths_covered() {
  local cmd="" rc p
  local -a targets=()
  [ "$PERMIT_PRESENT" = 1 ] || return 1
  case "$TOOL" in
    Bash)
      [ "${#PERMIT_TARGETS[@]}" -gt 0 ] && [ "$PERMIT_PATH_BAD" = 0 ] && [ "$PERMIT_NAMES_BAD" = 0 ] || return 1
      [[ "$COMMAND" == *[\$\`\*\?\[\{\\]* || "$COMMAND" == *'<('* || "$COMMAND" == *'>('* ]] && return 1
      [[ "$COMMAND" =~ (^|[^[:alnum:]_./-])(cd|pushd|popd|eval|source|exec)([[:space:]]|$) ]] && return 1
      targets=("${PERMIT_TARGETS[@]}")
      cmd=$(printf '%s' "$COMMAND" | floor_mask)
      cmd="${cmd:0:$FLOOR_LOG_CMD_MAX}" ;;
    Write|Edit|NotebookEdit|Read)
      p=$(printf '%s' "$INPUT" | jq -r '.tool_input.file_path // .tool_input.notebook_path // .tool_input.path // ""' 2>/dev/null)
      [ -n "$p" ] || return 1
      local VARS_OFF=1
      p=$(expand_target "$p")
      path_in_project "$p" && return 1
      targets=("$p") ;;
    *) return 1 ;;
  esac
  python3 "$PERMIT_HELPER" path-use --root "$PWD" --tool "$TOOL" --command "$cmd" -- "${targets[@]}" 2>/dev/null
  rc=$?
  if [ "$rc" = 2 ]; then
    floor_log_denial "permitted path use denied: audit log not writable"
    echo "⛔ AUTONOMY FLOOR: path use denied, audit log (.agent/memory/project/privileged_command_audit.log) is not writable" >&2
    exit 2
  fi
  [ "$rc" = 0 ]
}

# permit_finalize -- at the final exit, emit the allow decision when the operator permit admitted
# an elevation or covers every out-of-project path; otherwise return and stay silent.
permit_finalize() {
  local why=""
  if [ "$PERMIT_ELEV_USED" = 1 ]; then
    why="operator permit admits this elevated command"
  elif permit_paths_covered; then
    why="operator permit covers every out-of-project path"
  fi
  [ -n "$why" ] || return 0
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"'"$why"'"}}'
  exit 0
}

# ── Floor denials — always blocked at every level including high ──────────────
# .gemini/policies/* is medium-protected (below), not floor-protected,
# so level=high agents can update the policy file when explicitly authorized.
# SEC-P0: floor-protect enforcement machinery (settings / hooks / instructions / matrix)

# project_owned_secret <resolved-path> -- is this THIS project's own dotenv
# file, as opposed to someone else's?
#
# Operator decision, 2026-09-22: a project's credential file belongs to the
# project, not to Athanor. Forbidding the agent to write it did not protect
# anything -- every add, rotation, removal and malformed-line repair became a
# command handed to the operator to paste by hand, which is the harness
# generating homework instead of doing maintenance.
#
# WRITE only. Reading is still denied, and that half is load-bearing: a `cat`
# puts a live key into a transcript that syncs to claude.ai and sits in
# scrollback, where nobody controls it afterwards. It caught alembic-39 twice
# on 2026-09-22 -- once on a `sed` masking values, which looks safe and is not,
# because the masking is the agent's intent and not something this hook can
# verify. Writing a secret is maintenance; printing one is exfiltration.
#
# Scoped to $PWD, which for a hook invocation is the project root. Another
# project's dotenv, the home directory's, and every */secrets/*, .ssh, .aws,
# .gnupg, *.pem and *.key stay denied in both directions -- this names one
# filename shape in one tree and nothing else.
project_owned_secret() {
  local resolved="$1" root
  root=$(pwd -P 2>/dev/null) || return 1
  # Both spellings: expand_target() leaves an already-relative token alone, so
  # `printf ... >> .env` arrives here as `.env`, not as an absolute path. A
  # relative token is by definition resolved against $PWD -- the project root
  # -- so it names this project's file and nothing else. Testing only the
  # absolute form silently kept every ordinary command denied while the Write
  # tool worked, which is the worst of both.
  case "$resolved" in
    "$root"/.env|"$root"/.env.*|"$root"/.sops.yaml) return 0 ;;
    .env|.env.*|./.env|./.env.*|.sops.yaml|./.sops.yaml) return 0 ;;
  esac
  return 1
}

# floor_glob_match <path> -- the SEC-P0 protected-path glob set, factored into
# a function so the SAME list can be applied to more than one spelling of the
# same target.
floor_glob_match() {
  case "$1" in
    */.git/*|*/.env|*/.sops.yaml|*.pem|*.key|*/secrets/*|\
    */init.sh|*/full_boot.sh|*/.ssh/*|*/.aws/*|*/.gnupg/*|\
    */.claude/settings.json|.claude/settings.json|\
    */.claude/settings.local.json|.claude/settings.local.json|\
    */.claude/hooks/*|.claude/hooks/*|\
    */execution/hooks/*|execution/hooks/*|\
    */CLAUDE.md|CLAUDE.md|*/AGENTS.md|AGENTS.md|*/GEMINI.md|GEMINI.md|\
    */.agent/autonomy_matrix.json|.agent/autonomy_matrix.json|\
    */.agent/enforcement_breakglass.json|.agent/enforcement_breakglass.json|\
    */.agent/privilege_permit.json|.agent/privilege_permit.json|\
    */.agent/cred_sync_hosts.json|.agent/cred_sync_hosts.json|\
    */execution/escalate.py|execution/escalate.py)
      return 0 ;;
  esac
  return 1
}

# Host-guard F4 (Brad 2026-11-25): Read, Grep and Glob. The credential Read deny entries used to
# sit in settings permissions.deny, beyond any grant; they live here now, so a live operator grant
# (python3 execution/escalate.py request --kind path) lifts them for the granted path only. These
# tools never reach the write floor below: reading CLAUDE.md or the hooks stays free. A textual
# prefilter keeps the helper off ordinary reads; the helper resolves the path and audits each use.
case "$TOOL" in
  Read|Grep|Glob)
    _rf_path=$(printf '%s' "$INPUT" | jq -r '.tool_input.file_path // .tool_input.path // ""' 2>/dev/null)
    _rf_pat=""
    [ "$TOOL" = Glob ] && _rf_pat=$(printf '%s' "$INPUT" | jq -r '.tool_input.pattern // ""' 2>/dev/null)
    _rf_low=$(printf '%s %s' "$_rf_path" "$_rf_pat" | tr '[:upper:]' '[:lower:]')
    if [[ "$_rf_low" == *.ssh* || "$_rf_low" == *.aws* || "$_rf_low" == *.gnupg* ]]; then
      python3 "${HOOK_DIR}/lib/privilege_permit.py" read-floor --root "$PWD" --tool "$TOOL" \
        --path "$_rf_path" --pattern "$_rf_pat" >/dev/null 2>&1
      case $? in
        0) ;;
        2) echo "⛔ AUTONOMY FLOOR: credential read denied, audit log (.agent/memory/project/privileged_command_audit.log) is not writable" >&2
           exit 2 ;;
        *) floor_log_denial "credential read denied" "$_rf_path"
           echo "⛔ AUTONOMY FLOOR: $TOOL of a credential store is denied without a live operator grant. Ask: python3 execution/escalate.py request --kind path --scope <dir> --reason '<why>' --ttl 30m, then raise the AskUserQuestion it prints" >&2
           exit 2 ;;
      esac
    fi
    permit_finalize
    exit 0 ;;
esac

# D35 finding 1: this block used to glob the RAW file_path only. A shell glob
# is lexical, so `./.agent//enforcement_breakglass.json` and
# `execution/not-a-dir/../hooks/check_autonomy.sh` name floor-protected files
# and matched nothing — an agent could mint its own break-glass grant and
# Route 2 protected nothing. The target now goes through expand_target(), the
# same resolver the Bash surface uses (one resolver, both surfaces), and the
# resolved form is tested against both the glob set and the anchored
# protected-path regexes. The raw form is still tested first so that no
# denial that worked before can stop working.
if [ -n "$FILE_PATH" ]; then
  vars_reset
  FLOOR_RESOLVED=$(expand_target "$FILE_PATH")
  if ! nm_credential_exempt "$FLOOR_RESOLVED" && { floor_glob_match "$FILE_PATH" \
     || floor_glob_match "$FLOOR_RESOLVED" \
     || [[ "$FLOOR_RESOLVED" =~ $re_write_protpath ]] \
     || [[ "$FLOOR_RESOLVED" =~ $re_read_protpath ]] \
     || ci_match '(^|/)\.agent/(privilege_permit|cred_sync_hosts)\.json$' "$FLOOR_RESOLVED"; }; then
    if project_owned_secret "$FLOOR_RESOLVED"; then
      exit 0
    fi
    if check_enforcement_hatch "$FLOOR_RESOLVED"; then
      exit 0
    fi
    floor_log_denial "write to protected path '$FILE_PATH'" "$FLOOR_RESOLVED"
    echo "⛔ AUTONOMY FLOOR: write to protected path '$FILE_PATH' always denied" >&2
    exit 2
  fi
fi

# SEC-P1-4a: target resolution — decide what a Bash command actually reads
# or writes, then test THAT resolved target against the protected-path
# lists below. Replaces flat command-string pattern matching for the
# write-protected-path and read-protected-path checks (D24/D31): matching
# the whole normalised command string blocks on mere MENTION of a
# protected path (a heredoc body, a grep pattern, a commit message) and
# never covers reads at all. Resolution here is pure parsing — nothing is
# executed to classify the command. `[ -L ... ]`/`readlink` below are
# filesystem metadata checks (symlink hop resolution), not execution of
# any part of the user's command.
#
# lib/target_resolve.sh (the shared primitives) is sourced further up, above
# the Write/Edit floor block, because that surface now resolves its target
# through expand_target() too.

re_pyopen=$'open\\([[:space:]]*[\'\"]([^\'\"]+)[\'\"]'
# re_code_open: open() WITH a mode argument. [2] is the mode; a mode carrying
# w/a/x/+ opens for writing. A bare open('x') is a read and stays a read.
# 2026-11-14 (P52s item 19): the first argument is ANY expression (`open(p,'w')`,
# `open(sys.argv[1],'w')`) and the mode may be a keyword (`mode='w'`); [3] is the mode.
# Which path is written is stage 2's job, as before.
# Item 19 Codex r1: the first argument may hold one level of nested call (`Path('x')`) and
# keywords may precede `mode=`. The mode literal is the LAST capture group (read via
# ${BASH_REMATCH[-1]} semantics in scan_code_blob; POSIX ERE has no non-capturing groups).
re_code_open=$'open[[:space:]]*\\([[:space:]]*(([^,()]|\\([^()]*\\))+)(,[[:space:]]*[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=[^,)]*)*,[[:space:]]*(mode[[:space:]]*=[[:space:]]*)?[\'\"]([^\'\"]*)[\'\"]'
# re_code_pathopen: pathlib's Path(...).open('w'), mode first. Anchored on a mode-shaped
# literal so `.open('notes.txt')` stays a read.
re_code_pathopen=$'\\.open[[:space:]]*\\([[:space:]]*(mode[[:space:]]*=[[:space:]]*)?[\'\"][rbt]*[waxWAX+][rwaxbtWAX+]*[\'\"]'
# re_code_wverb: named write verbs an interpreter blob may use instead of
# open() -- the classifier's vocabulary, not a substring scan of the command.
# Presence of one of these decides that the blob WRITES; which path it writes
# is then settled by resolving the blob's own tokens and string literals, the
# same discipline the read direction already uses.
# Each alternative is anchored on a call or command shape, never a bare word:
# `s.replace(...)` and `os.path.exists(...)` must NOT read as writes.
re_code_wverb=$'(write_text|write_bytes|writelines|writeFileSync|appendFileSync|createWriteStream|rmtree|makedirs|copyfile|copytree|copy2)[[:space:]]*\\(|(os|shutil|fs|FileUtils)\\.(write|copy|move|rename|replace|remove|unlink|truncate|mkdir|symlink|link)[A-Za-z_]*[[:space:]]*\\(|File\\.(write|delete|rename)|IO\\.write|(^|[[:space:];&|])(install|truncate|shred|sponge|tee|dd)[[:space:]]'

_target_blk=0; _target_why=""; _target_path=""; _target_hint=""
# _code_write: set by scan_code_blob, 1 when the blob it just classified WRITES.
_code_write=0

# scan_read_token: the INVERTED read rule (SEC-P1-4c). The read direction no
# longer asks "is this a known reader command?" — that allowlist can never be
# complete, and every omission (base64, dd, tar, diff, wc, openssl, cp's source
# side, …) was a silent credential read. It asks instead: does this argument
# token RESOLVE TO a read-protected path? Command identity stops mattering.
#
# The one guard that keeps D24 from reappearing in the read direction: a token
# containing whitespace is prose, not a path. `echo 'the file ~/.ssh/id_rsa is
# secret'` tokenizes as ONE word carrying the path plus other words; it does not
# resolve to exactly a protected path, so it is skipped here. Matching stays
# anchored on the resolved token itself (the (^|/)…(/|$) segment anchors in
# re_read_protpath), never a substring search inside a sentence.
scan_read_token() {
  local t="$1"
  [ -z "$t" ] && return
  case "$t" in *[[:space:]]*) case "$t" in */*) PERMIT_PATH_BAD=1 ;; esac; return ;; esac
  check_target "read" "$t"
}

# scan_write_token: the write-direction twin of scan_read_token, under the
# identical whitespace-is-prose guard.
scan_write_token() {
  local t="$1"
  [ -z "$t" ] && return
  case "$t" in *[[:space:]]*) case "$t" in */*) PERMIT_PATH_BAD=1 ;; esac; return ;; esac
  check_target "write" "$t"
}

# ASSIGNED_RHS_AWK: prints the right-hand side of every `NAME = ...` statement (split on
# `;`) whose NAME is in the -v names list (space-delimited): scan_code_blob's variable
# write targets.
read -r -d '' ASSIGNED_RHS_AWK <<'EOF'
{
  n = split($0, S, ";")
  for (i = 1; i <= n; i++) {
    s = S[i]
    if (match(s, /^[ \t]*[A-Za-z_][A-Za-z0-9_]*[ \t]*(:[^=]*)?=[^=]/)) {
      nm = substr(s, RSTART, RLENGTH)
      sub(/^[ \t]+/, "", nm); sub(/[ \t]*[:=].*$/, "", nm)
      if (index(names, " " nm " ")) print substr(s, index(s, "=") + 1)
    }
  }
}
EOF

# HEREDOC_BODIES_AWK: HEREDOC_CODE_AWK with every heredoc kept apart. Each heredoc ends in a
# marker line, \034I (fed to an interpreter, the lines above it are its program) or \034D
# (data, no lines), so the caller can tell WHICH invocation's blob wrote.
read -r -d '' HEREDOC_BODIES_AWK <<'EOF'
BEGIN { state = 0; nq = 0; qi = 0 }
{
  line = $0
  if (state == 1) {
    t = line
    gsub(/^[ \t]+|[ \t]+$/, "", t)
    if (t == qd[qi]) {
      printf "\034%s\n", (qe[qi] ? "I" : "D")
      qi++
      if (qi >= nq) { state = 0; nq = 0; qi = 0 }
      next
    }
    if (qe[qi]) print line
    next
  }
  # Every heredoc operator on the line is queued, in order; their bodies follow in order.
  rest = line; consumed = 0
  while (match(rest, /<<-?["\047]?[A-Za-z_][A-Za-z0-9_]*["\047]?/)) {
    pre = substr(line, 1, consumed + RSTART - 1)
    d = substr(rest, RSTART, RLENGTH)
    consumed += RSTART + RLENGTH - 1
    rest = substr(rest, RSTART + RLENGTH)
    gsub(/^<<-?/, "", d)
    gsub(/["\047]/, "", d)
    qd[nq] = d
    qe[nq] = (pre ~ /(^|[ \t;&|(])(python3?|perl|ruby|node|deno|php|sh|bash|zsh|dash|ksh)([ \t]|$)/) ? 1 : 0
    nq++
    state = 1
  }
}
EOF

# HEREDOC_STRIP_MARK_AWK: HEREDOC_STRIP_AWK that leaves a bare `<<` where each heredoc
# operator was, so scan_rw can bind a heredoc to the command that introduced it. If the
# library awk ever stops matching the pattern the copy is unchanged and the counts
# disagree, which scan_rw already treats as "unbound" (fail closed).
_hd_pat='    queue[nq] = d'
_hd_rep='    out = out " << "; queue[nq] = d'
HEREDOC_STRIP_MARK_AWK="${HEREDOC_STRIP_AWK/"$_hd_pat"/$_hd_rep}"
unset _hd_pat _hd_rep

# scan_code_blob <code> -- classifies one blob of interpreter code: the
# argument of `python3 -c` / `ruby -e` / `sh -c`, or the body of a heredoc fed
# to an interpreter. D35 finding 2: the previous version scanned such a blob
# for READS only, so `python3 -c "open('.agent/enforcement_breakglass.json',
# 'w').write('x')"` was a permitted write to the very file Route 2's security
# rests on.
#
# Two stages, and neither is a substring scan of the command text:
#   1. Does the blob WRITE? Decided by verb -- an open() whose mode carries
#      w/a/x/+, or a named write API/command (re_code_wverb).
#   2. If so, WHICH path? Decided by resolving the blob's own tokens the way
#      the read direction already resolves them. Interpreter code needs one
#      extra source of tokens: TOKENIZE_AWK is a shell lexer and does not
#      split on `(`, `)` or `,`, so `open('x','w')` arrives as a single word
#      and no path can be recovered from it -- QUOTED_LITERAL_AWK mines the
#      string literals instead. Prose is still safe in both: a token or
#      literal containing whitespace is skipped.
scan_code_blob() {
  local code="$1" lang="${2:-}" sub lit rest m0 m1 want_write=0
  [ -z "$code" ] && return

  # Reads: every open() literal in the blob, not just the first. BASH_REMATCH
  # must be copied out before check_target runs -- check_target does its own
  # regex matching, which overwrites it, and consuming a stale/empty match
  # would leave `rest` unchanged and spin forever.
  rest="$code"
  while [[ "$rest" =~ $re_pyopen ]]; do
    m0="${BASH_REMATCH[0]}"; m1="${BASH_REMATCH[1]}"
    [ -z "$m0" ] && break
    rest="${rest#*"$m0"}"
    check_target "read" "$m1"
    [ "$_target_blk" = 1 ] && return
  done

  # Stage 1 — write intent. `sweep` = every string literal is a candidate target (a
  # literal opened directly, or a named write verb). A write whose target is a variable
  # (`open(p,'w')`) nominates only the literals ASSIGNED to that variable, so a read-only
  # literal elsewhere in the blob is not mistaken for the write target.
  local sweep=0 arg wnames=" " id
  rest="$code"
  while [[ "$rest" =~ $re_code_open ]]; do
    m0="${BASH_REMATCH[0]}"; m1="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"; arg="${BASH_REMATCH[1]}"
    [ -z "$m0" ] && break
    rest="${rest#*"$m0"}"
    case "$m1" in *[waxWAX+]*)
      want_write=1
      case "$arg" in
        *[\'\"]*) sweep=1 ;;
        *) while IFS= read -r id; do wnames+="$id "; done \
             < <(printf '%s\n' "$arg" | grep -oE '[A-Za-z_][A-Za-z0-9_]*') ;;
      esac ;;
    esac
  done
  [[ "$code" =~ $re_code_pathopen ]] && want_write=1 && sweep=1
  [[ "$code" =~ $re_code_wverb ]] && want_write=1 && sweep=1
  _code_write="$want_write"

  # Stage 2 — which path.
  if [ "$sweep" = 1 ]; then
    while IFS= read -r lit; do
      scan_write_token "$lit"
      [ "$_target_blk" = 1 ] && return
    done < <(printf '%s\n' "$code" | awk "$QUOTED_LITERAL_AWK")
  elif [ "$want_write" = 1 ]; then
    while IFS= read -r lit; do
      scan_write_token "$lit"
      [ "$_target_blk" = 1 ] && return
    done < <(printf '%s\n' "$code" | awk -v names="$wnames" "$ASSIGNED_RHS_AWK" \
               | awk "$QUOTED_LITERAL_AWK")
  fi

  while IFS= read -r sub; do
    sub="${sub//$'\001'/$'\n'}"
    case "$sub" in W:*)
      [ "$sweep" = 1 ] && scan_write_token "${sub#W:}"
      [ "$_target_blk" = 1 ] && break
      # In python/ruby/node code a bare identifier (`import secrets`) is a language word,
      # not a path: real file operands arrive as open() literals, scanned above.
      [ -n "$lang" ] && [[ "${sub#W:}" =~ ^[A-Za-z_][A-Za-z0-9_]*\;?$ ]] && continue
      scan_read_token "${sub#W:}" ;;
    esac
    [ "$_target_blk" = 1 ] && break
  done < <(printf '%s\n' "$code" | awk -v oldlex="$(tr_oldlex_flag "$code")" "$TOKENIZE_AWK")
}

# rw_is_exempt <value> <exempt...> -- is <value> one of the auth-use handle
# values collected for this command (#1408)? A plain linear scan: the
# exempt lists here are at most a handful of entries per command.
rw_is_exempt() {
  local v="$1"; shift
  local e
  for e in "$@"; do [ "$e" = "$v" ] && return 0; done
  return 1
}

check_target() {
  local kind="$1" raw="$2"
  [ -z "$raw" ] && return
  # Brace-group tokens (R6, #1407): try the raw token first (unchanged
  # baseline behaviour), then its brace_variants() expansions in order —
  # `~/.s{s}h/id_rsa` is tested as itself AND as `~/.ssh/id_rsa`, so a group
  # that never denoted a protected path stays exactly as permissive as
  # before, and one that does gets caught on the expanded form.
  local -a candidates=("$raw")
  if [[ "$raw" == *"{"*"}"* ]]; then
    local v
    while IFS= read -r v; do
      [ -n "$v" ] && [ "$v" != "$raw" ] && candidates+=("$v")
    done < <(brace_variants "$raw")
  fi
  # Wildcard tokens (SAOC 2026-10-08): where the location is knowable, every
  # real match is tested as a literal path too, so `> .agent/autonomy_*.json`
  # is judged as the autonomy_matrix.json it writes. A write glob with more
  # matches than the cap is denied outright, since it cannot be checked; a
  # read glob keeps the pattern verdict below.
  local m first
  first=$(expand_target "$raw")
  if tr_has_glob "$first" && tr_glob_location_known "$first"; then
    local matches
    if matches=$(tr_glob_expand "$first"); then
      while IFS= read -r m; do
        [ -n "$m" ] && candidates+=("$m")
      done <<< "$matches"
    elif [ "$kind" = "write" ]; then
      _target_blk=1; _target_why="write through a wildcard with more than ${TR_GLOB_CAP} matches: '$first'"
      return
    fi
  fi
  local cand resolved
  [[ "$raw" == *[\*\?\[\{]* ]] && PERMIT_PATH_BAD=1
  for cand in "${candidates[@]}"; do
    resolved=$(expand_target "$cand")
    permit_note_target "$resolved"
    # A write target is tested against BOTH lists: a credential store you may
    # not read, you certainly may not write. Without the second test only the
    # redirect write slipped through (`echo x > ~/.ssh/authorized_keys`) —
    # cp/tee/mv are already caught because their arguments also pass the
    # inverted read scan. Writing authorized_keys grants persistent SSH
    # access, a larger loss than reading a private key. The write list is
    # tested first so paths on both lists (.claude/settings.json, .env,
    # .sops.yaml) keep their "write to" message. component_glob_hit() closes
    # the same glob-spelling gap (R7) on the write side too.
    if [ "$kind" = "write" ] && ! nm_credential_exempt "$resolved" && { ci_match "$re_write_protpath" "$resolved" || ci_match "$re_read_protpath" "$resolved" || component_glob_hit "$resolved"; }; then
      if project_owned_secret "$resolved"; then
        return
      fi
      if ! check_enforcement_hatch "$resolved"; then
        _target_blk=1; _target_path="$resolved"; _target_why="write to protected path '$resolved'"
      fi
      return
    # The read direction goes through read_protected() rather than the raw
    # regex: the settings-file half of the read set protects the machine-global
    # and sibling-workspace copies, not this workspace's own tracked config
    # (D26). Writes above stay on the raw union — nothing about them changes.
    # read_protected() itself applies the case-fold and glob-component checks.
    elif [ "$kind" = "read" ] && read_protected "$resolved"; then
      _target_blk=1; _target_path="$resolved"; _target_why="read of protected path '$resolved'"
      _target_hint=""
      # Denied only because the location is unknowable (a `;`/`&&` sequence with a
      # stage that is not read-only): the same wildcard with the location known
      # would pass. Say so; the verdict is unchanged. Subshell: TR_CWD_KNOWN stays 0.
      if [ "${TR_CWD_KNOWN:-0}" != 1 ] && tr_has_glob "$resolved" \
         && ( TR_CWD_KNOWN=1; ! read_protected "$resolved" ); then
        # Host-guard F5: a read that is denied only because its location is unknowable passes.
        _target_blk=0; _target_path=""; _target_why=""; _target_hint=""
      fi
      return
    fi
  done
}

# Recursive reach (floor-recursive-reach, 2026-10-24). check_target judges the
# path it is handed, so `grep -r BEGIN ~/` named only $HOME and was allowed
# while the walk it asks for reaches ~/.ssh; `cp -R tree/ .` named only `.`
# while it writes ./init.sh. A recursive reader or copier is judged by what it
# will REACH. Every path found is still sent through check_target -- there is
# no second protected-path matcher to drift from the first.
RR_CAP=50000          # entries examined per tree; a bigger tree is unverifiable
RR_LINK_DEPTH=3       # how many symlinked trees deep a following command is chased

# rr_check <read|write> <path> <named-dir> -- check_target, with the verdict
# annotated by the directory the command actually named.
rr_check() {
  check_target "$1" "$2"
  if [ "$_target_blk" = 1 ]; then
    _target_why="recursive access under '$3' reaches: $_target_why"
  fi
}

# recursive_reach <read|copy> <dir> <follow 0|1> [dest] [depth] -- judge one
# directory operand of a recursive command. A non-directory is a plain file
# read and was already judged by the per-command arms.
#   1. A protected root that sits inside <dir> is denied without walking:
#      `grep -r x ~` costs one stat per root, not a walk of the home directory.
#   2. A command that follows symlinks (grep -R, cp -L, zip) has each symlink
#      in the tree judged as a path -- which resolves it -- and a linked
#      directory chased in turn, to a bounded depth. The walk itself never
#      follows links, so a link loop cannot hang it.
#   3. The tree is walked once, pruning .git, keeping entries whose name could
#      be protected (target_resolve.sh) and judging each. Past RR_CAP entries
#      the tree is denied as unverifiable -- allowing it would be a bypass of
#      "pad the tree" -- and the message names the dir to narrow.
#   4. For a copy, each kept entry's DESTINATION is judged as a write, both as
#      dest/<rel> (a trailing-slash source copies its contents) and as
#      dest/<basename>/<rel> (no trailing slash), because BSD and GNU differ
#      and a wrong guess is the hole.
# An awk stage bounds the walk: when it exits, find dies of SIGPIPE.
recursive_reach() {
  local kind="$1" dir="$2" follow="${3:-0}" dest="${4:-}" depth="${5:-0}"
  local rd abs root pf entry rel
  local -a hits
  rd=$(expand_target "$dir")
  [ -z "$rd" ] && rd="."
  [ "$rd" != "/" ] && rd="${rd%/}"
  [ -d "$rd" ] || return 0
  case "$rd" in
    /*) abs="$rd" ;;
    .)  abs="$TR_CWD" ;;
    *)  abs=$(expand_target "${TR_CWD}/${rd}") ;;
  esac
  for root in "$HOME/.ssh" "$HOME/.aws" "$HOME/.gnupg" "$HOME/.claude/settings.json"; do
    [ -e "$root" ] || continue
    if [ "$abs" = "/" ] || [ "$root" = "$abs" ] || [[ "$root" == "$abs"/* ]]; then
      rr_check read "$root" "$dir"
      [ "$_target_blk" = 1 ] && return
    fi
  done

  if [ "$follow" = 1 ] && [ "$depth" -lt "$RR_LINK_DEPTH" ]; then
    hits=(); while IFS= read -r _ln || [ -n "$_ln" ]; do hits+=("$_ln"); done \
      < <(find -P "$rd" -name .git -prune -o -type l -print 2>/dev/null | head -n "$RR_CAP")
    for entry in "${hits[@]}"; do
      [ -z "$entry" ] && continue
      rr_check read "$entry" "$dir"
      [ "$_target_blk" = 1 ] && return
      if [ -d "$entry" ]; then
        recursive_reach read "$entry" 1 "" $((depth + 1))
        [ "$_target_blk" = 1 ] && return
      fi
    done
  fi

  pf="$RR_PREFILTER_READ"
  [ "$kind" = copy ] && pf="$RR_PREFILTER_WRITE"
  hits=(); while IFS= read -r _ln || [ -n "$_ln" ]; do hits+=("$_ln"); done < <(find -P "$rd" -name .git -prune -o -print 2>/dev/null \
    | awk -v cap="$RR_CAP" -v re="$pf" 'NR > cap { print "\001TOOBIG"; exit } tolower($0) ~ re { print }')
  for entry in "${hits[@]}"; do
    [ -z "$entry" ] && continue
    if [ "$entry" = $'\001TOOBIG' ]; then
      # Host-guard F5: size alone never denies a read; only a copy of an unverifiable tree.
      [ "$kind" = read ] && return
      _target_blk=1
      _target_why="recursive access under '$dir' is too large to check (more than $RR_CAP entries); name a narrower directory"
      return
    fi
    rr_check read "$entry" "$dir"
    [ "$_target_blk" = 1 ] && return
    [ "$kind" = copy ] || continue
    rel="${entry#"$rd"/}"
    [ "$rel" = "$entry" ] && continue
    rr_check write "${dest%/}/$rel" "$dir"
    [ "$_target_blk" = 1 ] && return
    rr_check write "${dest%/}/${rd##*/}/$rel" "$dir"
    [ "$_target_blk" = 1 ] && return
  done
}

# rr_flags <cmd> <arg> <index> -- classify one argument of a possibly-recursive
# command into the caller's rec/follow flags (bash dynamic scope; the caller
# declares them). Combined short flags (-rn, -Rl, -czf) are searched
# character-wise, so a value glued to a flag can over-trigger. That only costs
# a walk of a directory operand, never a missed one.
rr_flags() {
  local cmd="$1" ra="$2" idx="$3"
  case "$cmd" in
    rg)
      rec=1
      case "$ra" in --follow) follow=1 ;; --*) ;; -*L*) follow=1 ;; esac ;;
    tar)
      case "$ra" in
        --create) rec=1 ;;
        --dereference) follow=1 ;;
        --*) ;;
        -*c*) rec=1 ;;
        -*h*) follow=1 ;;
        # the first bundle may omit its dash: `tar czf out.tgz dir`
        *) [ "$idx" = 0 ] && [[ "$ra" == *c* ]] && rec=1 ;;
      esac ;;
    zip)
      follow=1
      case "$ra" in --*) ;; -*[rR]*) rec=1 ;; esac
      case "$ra" in --*) ;; -*y*) follow=0 ;; esac ;;
    ditto) rec=1 ;;
    cp)
      case "$ra" in
        --recursive|--archive) rec=1 ;;
        --*) ;;
        -*[Rra]*) rec=1 ;;
      esac
      case "$ra" in --*) ;; -*L*) follow=1 ;; esac ;;
    rsync)
      case "$ra" in
        --recursive|--archive) rec=1 ;;
        --copy-links) follow=1 ;;
        --*) ;;
        -*[ra]*) rec=1 ;;
      esac
      case "$ra" in --*) ;; -*L*) follow=1 ;; esac ;;
  esac
}

# rr_grep_args <args...> -- the grep family's argument grammar, for the caller's
# rec/follow/rops. The first non-flag word is the PATTERN unless -e/-f/--regexp/
# --file supplied one, and a value-taking flag's value is not an operand -- so
# `grep -r vault dir` walks dir, never a directory that merely shares the
# pattern's name. Recursion is -r/-R, --recursive, and `-d recurse` in any
# spelling (-d recurse, -drecurse, --directories=recurse).
rr_grep_args() {
  local ra rest c i want="" haspat=0 val
  local -a words=()
  for ra in "$@"; do
    if [ -n "$want" ]; then
      case "$want" in
        pat) haspat=1 ;;
        dir) [ "$ra" = recurse ] && rec=1 ;;
      esac
      want=""; continue
    fi
    case "$ra" in
      --recursive) rec=1 ;;
      --dereference-recursive) rec=1; follow=1 ;;
      --directories=recurse) rec=1 ;;
      --regexp=*|--file=*) haspat=1 ;;
      --directories) want=dir ;;
      --regexp|--file) want=pat ;;
      --max-count|--after-context|--before-context|--context|--devices|--include|--exclude|--exclude-from|--exclude-dir|--label|--binary-files) want=skip ;;
      --) ;;
      --*) ;;
      -?*)
        rest="${ra#-}"
        for ((i = 0; i < ${#rest}; i++)); do
          c="${rest:$i:1}"
          case "$c" in
            r) rec=1 ;;
            R) rec=1; follow=1 ;;
            [efmABCdD])
              val="${rest:$((i + 1))}"
              case "$c" in
                e|f) haspat=1 ;;
                d) [ "$val" = recurse ] && rec=1 ;;
              esac
              if [ -z "$val" ]; then
                case "$c" in e|f) want=skip ;; d) want=dir ;; *) want=skip ;; esac
              fi
              break ;;
          esac
        done ;;
      *) words+=("$ra") ;;
    esac
  done
  if [ "$haspat" = 1 ]; then rops=("${words[@]}"); else rops=("${words[@]:1}"); fi
}

# xargs_reads_find <roots...> -- <xargs args...> -- if the command xargs runs is
# a file reader, the find roots feeding it are read recursively. Options that
# take a separate value (-n N, -I {}, -P N ...) are skipped to find the command.
xargs_reads_find() {
  local -a roots=()
  local a skip=0 reader="" r
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do roots+=("$1"); shift; done
  shift
  for a in "$@"; do
    if [ "$skip" = 1 ]; then skip=0; continue; fi
    case "$a" in
      -n|-I|-P|-L|-s|-E|-d|-a|-J) skip=1 ;;
      -*) ;;
      *) reader="$a"; break ;;
    esac
  done
  case "$reader" in
    cat|head|tail|grep|egrep|fgrep|less|more|strings|xxd|od) ;;
    *) return 0 ;;
  esac
  for r in "${roots[@]}"; do
    recursive_reach read "$r" 1
    [ "$_target_blk" = 1 ] && return
  done
}

# recursive_dispatch <cmd> <args...> -- if <cmd> is a recursive reader or
# copier and one of its operands is a directory, judge the tree it reaches.
# A recursive flag on a plain file operand falls through recursive_reach as a
# no-op: that is an ordinary read, already judged by the per-command arms.
recursive_dispatch() {
  local cmd="$1"; shift
  case "$cmd" in grep|egrep|fgrep|rg|tar|zip|cp|rsync|ditto|git) ;; *) return 0 ;; esac
  local -a rops=() rsrcs=() snames=()
  local ra rec=0 follow=0 idx=0 prev="" rtdir="" rdest="" kind=read s m sm
  case "$cmd" in
    grep|egrep|fgrep) rr_grep_args "$@" ;;
    git)
      # only `git grep --no-index` walks the filesystem; a tracked-file grep
      # reads the index and is left alone.
      local -a gargs=()
      local g_grep=0 g_noidx=0
      for ra in "$@"; do
        if [ "$g_grep" = 0 ]; then
          [ "$ra" = grep ] && g_grep=1
        else
          [ "$ra" = --no-index ] && g_noidx=1
          gargs+=("$ra")
        fi
      done
      [ "$g_grep" = 1 ] && [ "$g_noidx" = 1 ] || return 0
      rr_grep_args "${gargs[@]}"
      rec=1 ;;
    *)
      for ra in "$@"; do
        case "$cmd:$prev" in
          cp:-t) rtdir="$ra"; prev="$ra"; idx=$((idx + 1)); continue ;;
        esac
        rr_flags "$cmd" "$ra" "$idx"
        case "$ra" in
          --target-directory=*) rtdir="${ra#--target-directory=}" ;;
          -*) ;;
          *) rops+=("$ra") ;;
        esac
        prev="$ra"; idx=$((idx + 1))
      done ;;
  esac
  [ "$rec" = 1 ] || return 0
  case "$cmd" in
    cp|rsync|ditto)
      if [ -n "$rtdir" ]; then
        rdest="$rtdir"; rsrcs=("${rops[@]}")
      elif [ "${#rops[@]}" -ge 2 ]; then
        rdest="${rops[${#rops[@]}-1]}"; rsrcs=("${rops[@]:0:${#rops[@]}-1}")
      fi
      # an rsync destination on another host is not a local write
      [[ "$rdest" == *:* && "$rdest" != /* ]] && rdest=""
      [ -n "$rdest" ] && kind=copy ;;
    *) rsrcs=("${rops[@]}") ;;
  esac
  # a recursive search with no path operand searches the cwd
  case "$cmd" in
    rg|grep|egrep|fgrep|git) [ "${#rsrcs[@]}" -eq 0 ] && rsrcs=(".") ;;
  esac
  for s in "${rsrcs[@]}"; do
    snames=("$s")
    if tr_has_glob "$s" && tr_glob_location_known "$(expand_target "$s")" \
       && sm=$(tr_glob_expand "$(expand_target "$s")") && [ -n "$sm" ]; then
      snames=()
      while IFS= read -r m; do [ -n "$m" ] && snames+=("$m"); done <<< "$sm"
    fi
    for m in "${snames[@]}"; do
      recursive_reach "$kind" "$m" "$follow" "$rdest"
      [ "$_target_blk" = 1 ] && return
    done
  done
}

RW_MAXDEPTH=3

# cmdsub_scan <text> -- one character walk that BOTH erases every top-level
# $(...) / `...` command-substitution span from <text> AND appends each
# span's inner content to CMDSUB_PAYLOADS for the caller to recursively
# scan_rw(). This is the STRIP/CODE split HEREDOC_STRIP_AWK/HEREDOC_CODE_AWK
# already use for heredoc bodies, applied to the other construct that hides
# an executable payload inside what the word-splitter treats as one word.
#
# Without the erase half: `x=$(cat ~/.ssh/id_rsa)` tokenizes as TWO words
# ("x=$(cat" and "~/.ssh/id_rsa)") because TOKENIZE_AWK does not understand
# $(...)/backticks as a grouping construct — it just splits on the space
# inside them like anywhere else. The first word matches the bare
# `NAME=VALUE` inline-assignment pattern (`x=$(cat`), so process_simple_cmd's
# "skip leading inline assignments" step consumes it and never scans it, and
# the second word becomes the COMMAND NAME position, whose value is never
# checked as a read/write target at all (only ARGUMENTS are). The path never
# reaches check_target — that was the bypass. Deleting the span from the
# outer text before tokenizing leaves a clean `x=` (a harmless empty-value
# assignment) instead of the corrupted glued token.
#
# CMDSUB_ERASED and CMDSUB_PAYLOADS are the CALLER's own locals: scan_rw
# declares them and calls this function DIRECTLY (never via `$(...)`), so
# there is no subshell and no line-based serialization to corrupt a payload
# that itself contains a literal newline.
#
# Single-quoted regions are walked through untouched — real bash performs no
# substitution inside '...' — tracked via `q`. Double-quoted regions get no
# special treatment beyond that: $(...) / backtick substitution is still
# live inside "..." in real bash, so those spans are still found and erased.
# $(...) nesting (`$(echo $(date))`) is handled by a paren depth counter;
# backticks are not nested (real bash does not support that either).
cmdsub_scan() {
  local s="$1" i=0 n c depth q="" dq=0 buf j cj opener iq
  n=${#s}
  while [ "$i" -lt "$n" ]; do
    c="${s:$i:1}"
    if [ -n "$q" ]; then
      CMDSUB_ERASED="${CMDSUB_ERASED}${c}"
      [ "$c" = "$q" ] && q=""
      i=$((i + 1)); continue
    fi
    # A backslash outside single quotes makes the next character literal:
    # `\$(` is not a substitution, `\"` does not toggle double quotes.
    if [ "$c" = '\' ]; then
      CMDSUB_ERASED="${CMDSUB_ERASED}${s:$i:2}"; i=$((i + 2)); continue
    fi
    # A `'` inside "..." is literal, not a single-quote opener.
    if [ "$c" = "'" ] && [ "$dq" = 0 ]; then
      q="'"; CMDSUB_ERASED="${CMDSUB_ERASED}${c}"; i=$((i + 1)); continue
    fi
    [ "$c" = '"' ] && dq=$((1 - dq))
    # Process substitution `<(...)` / `>(...)` runs its payload as a command
    # exactly like `$(...)`; real bash does not recognise it inside "...".
    opener=0
    if [ "${s:$((i + 1)):1}" = "(" ]; then
      case "$c" in
        '$') opener=1 ;;
        '<'|'>') [ "$dq" = 0 ] && opener=1 ;;
      esac
    fi
    if [ "$opener" = 1 ]; then
      # Quotes nest afresh inside the payload: a paren within '...' or "..."
      # there does not count toward the span's depth.
      depth=1; j=$((i + 2)); buf=""; iq=""
      while [ "$j" -lt "$n" ] && [ "$depth" -gt 0 ]; do
        cj="${s:$j:1}"
        if [ "$cj" = '\' ] && [ "$iq" != "'" ]; then
          buf="${buf}${s:$j:2}"; j=$((j + 2)); continue
        fi
        if [ -n "$iq" ]; then
          [ "$cj" = "$iq" ] && iq=""
          buf="${buf}${cj}"; j=$((j + 1)); continue
        fi
        case "$cj" in
          "'"|'"') iq="$cj"; buf="${buf}${cj}" ;;
          "(") depth=$((depth + 1)); buf="${buf}${cj}" ;;
          ")") depth=$((depth - 1)); [ "$depth" -gt 0 ] && buf="${buf}${cj}" ;;
          *) buf="${buf}${cj}" ;;
        esac
        j=$((j + 1))
      done
      CMDSUB_PAYLOADS+=("$buf")
      i="$j"
      continue
    fi
    if [ "$c" = '`' ]; then
      j=$((i + 1)); buf=""
      while [ "$j" -lt "$n" ] && [ "${s:$j:1}" != '`' ]; do
        buf="${buf}${s:$j:1}"
        j=$((j + 1))
      done
      j=$((j + 1))
      CMDSUB_PAYLOADS+=("$buf")
      i="$j"
      continue
    fi
    CMDSUB_ERASED="${CMDSUB_ERASED}${c}"
    i=$((i + 1))
  done
}

# ssh_code_values <cmd> <args...> -- fills the caller's SSH_CODE array with the
# option values and remote command that ssh/scp/sftp execute as shell text:
# -o ProxyCommand/LocalCommand/RemoteCommand (glued `-oKEY=VAL`, `-o KEY=VAL`
# and `-o "KEY VAL"`, KEY case-insensitive) and, for ssh only, the words after
# the host. Every other option is inert and left alone (#1414). The caller
# classifies each value as a command at depth+1.
ssh_code_values() {
  local cmd="$1"; shift
  local -a a=("$@")
  local k=0 n=${#a[@]} w opt key val host_seen=0 remote="" vflags
  case "$cmd" in
    ssh)  vflags="bcDEeFIiJLlmOopQRSWw" ;;
    scp)  vflags="cDFiJloPS" ;;
    *)    vflags="BbcDFiJloPRSs" ;;
  esac
  while [ "$k" -lt "$n" ]; do
    w="${a[$k]}"; k=$((k + 1))
    opt=""
    case "$w" in
      -o) [ "$k" -lt "$n" ] && { opt="${a[$k]}"; k=$((k + 1)); } ;;
      -o?*) opt="${w#-o}" ;;
      -[$vflags]) k=$((k + 1)); continue ;;
      -*) continue ;;
      *)
        if [ "$cmd" = ssh ]; then
          if [ "$host_seen" = 0 ]; then host_seen=1; else remote="${remote:+$remote }$w"; fi
        fi
        continue ;;
    esac
    opt="${opt#"${opt%%[![:space:]]*}"}"
    key="${opt%%[=[:space:]]*}"
    val="${opt#"$key"}"
    val="${val#"${val%%[![:space:]]*}"}"; val="${val#=}"
    val="${val#"${val%%[![:space:]]*}"}"
    lc_ascii _key_lc "$key"
    case "$_key_lc" in
      proxycommand|localcommand|remotecommand) [ -n "$val" ] && SSH_CODE+=("$val") ;;
    esac
  done
  [ -n "$remote" ] && SSH_CODE+=("$remote")
}

if [ -n "$COMMAND" ]; then
  vars_reset

  # scan_rw <command-string> <depth> — the whole SEC-P1-4a read/write scan,
  # made recursive (R19/R24, #1407). It used to run once over $COMMAND with
  # no way back in: an `eval "cat ~/.ssh/id_rsa"` or a
  # `printf 'cat ~/.ssh/id_rsa' | sh` hides the real command inside one word
  # this scan's own tokenizer treats as an opaque argument — the recursion
  # SEC-P1-4b already has for the DESTRUCTIVE floor (fl_classify, further
  # below) never existed here, where credential-path checking actually
  # lives. cur_words/redir_gt/redir_lt/RW_* are all `local` to THIS call
  # frame, so nested scan_rw calls (eval-in-eval, pipe-into-eval, …) cannot
  # clobber an outer frame's in-progress command — the same per-frame
  # locality fl_classify already relies on.
  scan_rw() {
    local RW_SRC="$1" RW_DEPTH="${2:-0}"
    [ -z "$RW_SRC" ] && return
    # Fail CLOSED at the recursion cap, not open. This call only exists
    # because an eval payload or a pipe-to-shell producer one level up
    # asked to descend one level further than RW_MAXDEPTH allows — nobody
    # legitimately nests eval/pipe-to-shell that deep, so reaching the cap
    # while there is still a payload to descend into IS the signal, and the
    # correct verdict is deny, not "give up and allow". A plain terminal
    # command sitting AT the cap (RW_DEPTH == RW_MAXDEPTH, not beyond it)
    # is untouched by this check and keeps being scanned normally below.
    if [ "$RW_DEPTH" -gt "$RW_MAXDEPTH" ]; then
      _target_blk=1
      _target_why="eval/pipe-to-shell recursion exceeded depth limit ($RW_MAXDEPTH)"
      return
    fi
    [ "$_target_blk" = 1 ] && return

    # D35 finding 2: `python3 - <<'PY' … open('…','w') … PY` wrote to a
    # floor-protected path unblocked, because HEREDOC_STRIP_AWK drops every
    # heredoc body before anything is classified. Dropping is right for a
    # heredoc fed to cat or `git commit -F -` — that body is data, and treating
    # it as a target list is precisely the D24 false positive. A heredoc fed to
    # an INTERPRETER is not data, it is the program. HEREDOC_CODE_AWK emits
    # exactly those bodies and nothing else; they are classified as code blobs.
    # 2026-11-14 (P52s item 19): when such a blob WRITES, RW_CODE_WRITES makes the
    # interpreter's own positional operands write targets (`python3 - FILE <<PY`,
    # where the blob opens sys.argv[1]); see the python3|python arm below.
    # Item 19 Codex r2: write intent is scoped to its OWN invocation. Each heredoc is
    # classified apart (HD_WRITES, in source order) and bound to the `<<` operator that
    # introduces it; HD_ANY is the fail-closed fallback when the two counts disagree.
    local CODE_HEREDOC STRIPPED RW_CODE_WRITES=0 HD_ANY=0 HD_IDX=0 hd_body="" hd_ln
    local -a HD_WRITES=()
    CODE_HEREDOC=$(printf '%s\n' "$RW_SRC" | awk "$HEREDOC_BODIES_AWK")
    if [ -n "$CODE_HEREDOC" ]; then
      while IFS= read -r hd_ln; do
        case "$hd_ln" in
          $'\034'D) HD_WRITES+=(0); hd_body="" ;;
          $'\034'I)
            _code_write=0
            scan_code_blob "$hd_body"
            HD_WRITES+=("$_code_write"); [ "$_code_write" = 1 ] && HD_ANY=1
            hd_body="" ;;
          *) hd_body+="$hd_ln"$'\n' ;;
        esac
        [ "$_target_blk" = 1 ] && return
      done <<< "$CODE_HEREDOC"
      if [ -n "$hd_body" ]; then
        _code_write=0
        scan_code_blob "$hd_body"
        [ "$_code_write" = 1 ] && HD_ANY=1
      fi
    fi
    [ "$_target_blk" = 1 ] && return

    STRIPPED=$(printf '%s\n' "$RW_SRC" | awk "$HEREDOC_STRIP_MARK_AWK")

    # Command substitution (R19-adjacent, #1407 follow-up): find and erase
    # every $(...) / `...` span in STRIPPED (see cmdsub_scan()'s own
    # comment for why the erase half is required, not optional), then
    # recurse into each span's content as its own command — the identical
    # eval/pipe-to-shell recursion discipline already used above, sharing
    # the same RW_MAXDEPTH cap (now fail-closed) so nested substitution
    # cannot reopen the depth-cap bypass either.
    local CMDSUB_ERASED=""
    local -a CMDSUB_PAYLOADS=()
    cmdsub_scan "$STRIPPED"
    STRIPPED="$CMDSUB_ERASED"
    local csp
    for csp in "${CMDSUB_PAYLOADS[@]}"; do
      scan_rw "$csp" $((RW_DEPTH + 1))
      [ "$_target_blk" = 1 ] && return
    done

    local -a TOKS
    TOKS=(); while IFS= read -r _ln || [ -n "$_ln" ]; do TOKS+=("$_ln"); done \
      < <(printf '%s\n' "$STRIPPED" | awk -v oldlex="$(tr_oldlex_flag "$RW_SRC")" "$TOKENIZE_AWK")
    TOKS=("${TOKS[@]//$'\001'/$'\n'}")

    local -a cur_words=()
    local prev_op="" redir_gt="" redir_lt="" RW_LEAD_SEP="" RW_PIPE_SRC="" tok w
    local RW_FIND_SEEN=0 RW_UW_DEPTH=0
    local -a RW_FIND_ROOTS=()

    process_simple_cmd() {
    [ "$_target_blk" = 1 ] && return
    local n=${#cur_words[@]}
    [ "$n" -eq 0 ] && [ -z "$redir_gt" ] && [ -z "$redir_lt" ] && return
    # simple two-step assignment: NAME=VALUE as the whole simple command
    if [ "$n" -eq 1 ] && [[ "${cur_words[0]}" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] && [ -z "$redir_gt" ] && [ -z "$redir_lt" ]; then
      local vn="${BASH_REMATCH[1]}" vv="${BASH_REMATCH[2]}"
      vars_set "$vn" "$(expand_target "$vv")"
      return
    fi
    check_target "write" "$redir_gt"
    check_target "read" "$redir_lt"
    [ "$n" -eq 0 ] && return
    # skip leading inline assignments (FOO=bar cmd ...)
    local start=0
    while [ "$start" -lt "$n" ] && [[ "${cur_words[$start]}" =~ ^[A-Za-z_][A-Za-z0-9_]*=.*$ ]]; do
      start=$((start + 1))
    done
    [ "$start" -ge "$n" ] && return
    local cmdname="${cur_words[$start]}"
    local args=("${cur_words[@]:$((start + 1))}")
    local nonflag=() a
    for a in "${args[@]}"; do
      case "$a" in -*) ;; *) nonflag+=("$a") ;; esac
    done

    # An elevation verb is a transparent wrapper: scan the command it runs, so
    # `sudo cp x execution/hooks/f` is judged as the cp it is.
    local ev_name="${cmdname##*/}" ef
    while [ "${ev_name#\\}" != "$ev_name" ]; do ev_name="${ev_name#\\}"; done
    if [[ " sudo doas pkexec run0 su runuser systemd-run sudoedit machinectl " == *" $ev_name "* ]]; then
      local -a ev_in=()
      while IFS= read -r -d '' ef; do ev_in+=("$ef"); done \
        < <(python3 "$PERMIT_HELPER" parse --verb "$ev_name" -- "${args[@]}" 2>/dev/null)
      if [ "${ev_in[0]:-}" = ok ] && [ "${ev_in[4]:-}" = shell ]; then
        scan_rw "${ev_in[5]:-}" $((RW_DEPTH + 1))
        return
      fi
      if [ "${ev_in[0]:-}" = ok ] && [ "${ev_in[4]:-}" = edit ]; then
        for ef in "${ev_in[@]:5}"; do check_target "write" "$ef"; done
        return
      fi
      if [ "${ev_in[0]:-}" = ok ] && [ "${ev_in[4]:-}" = words ] && [ "${#ev_in[@]}" -gt 5 ]; then
        cmdname="${ev_in[5]}"; args=("${ev_in[@]:6}"); nonflag=()
        for a in "${args[@]}"; do
          case "$a" in -*) ;; *) nonflag+=("$a") ;; esac
        done
      fi
    fi

    # A transparent wrapper (env, nice, timeout, xargs, ...) is judged as the command it runs:
    # every word after its own options is re-scanned as a simple command, and an option that
    # cannot be parsed makes every later suffix a candidate (fail closed).
    # `find ROOTS | xargs <reader>` is unwrapped below before the pipeline check further down
    # can see xargs, so the roots are judged here (the xargs reader hole, F5 triage).
    if [ "$cmdname" = xargs ] && [ "$RW_FIND_SEEN" = 1 ] && [ "$RW_LEAD_SEP" = "|" ]; then
      xargs_reads_find "${RW_FIND_ROOTS[@]}" -- "${args[@]}"
      [ "$_target_blk" = 1 ] && return
    fi
    local -a uw_in=("$cmdname" "${args[@]}")
    if uw_split "${uw_in[@]}"; then
      local -a uw_rem=("${UW_REM[@]}") uw_save=("${cur_words[@]}")
      local uw_str="$UW_STR" uw_fuzzy="$UW_FUZZY" uw_i uw_from=0
      redir_gt=""; redir_lt=""
      RW_UW_DEPTH=$((RW_UW_DEPTH + 1))
      if [ "$RW_UW_DEPTH" -gt "$UW_MAX_DEPTH" ]; then
        _target_blk=1; _target_why="wrapper nesting exceeded depth limit ($UW_MAX_DEPTH)"
      else
        if [ -n "$uw_str" ]; then
          scan_rw "$uw_str$(uw_quote "${uw_rem[@]}")" $((RW_DEPTH + 1))
        fi
        [ "$uw_fuzzy" = 1 ] && [ "${#uw_rem[@]}" -gt 0 ] \
          && scan_rw "${uw_rem[*]}" $((RW_DEPTH + 1))
        for ((uw_i = 0; uw_i <= ${#uw_rem[@]}; uw_i++)); do
          [ "$_target_blk" = 1 ] && break
          cur_words=("${uw_rem[@]:$uw_i}")
          RW_PIPE_SRC_KEEP="$RW_PIPE_SRC"
          process_simple_cmd
          [ "$uw_fuzzy" = 1 ] || break
        done
      fi
      RW_UW_DEPTH=$((RW_UW_DEPTH - 1))
      cur_words=("${uw_save[@]}")
      return
    fi

    # Pipe-into-shell recursion (R24, #1407): `printf 'cat ~/.ssh/id_rsa' | sh`
    # — RW_PIPE_SRC was captured by an echo/printf simple command earlier in
    # THIS pipeline (set at the bottom of the echo|printf arm below) and is
    # only eligible here because RW_LEAD_SEP (the separator that led into
    # THIS command) is "|" — the same "only the command immediately
    # downstream of the producer can consume it" rule SEC-P1-4b's
    # FL_PIPE_SRC already enforces. Cleared unconditionally right after, so
    # a third command in the chain can never inherit a stale payload.
    if [ -n "$RW_PIPE_SRC" ] && [ "$RW_LEAD_SEP" = "|" ]; then
      case "$cmdname" in
        sh|bash|zsh|dash|ksh)
          local rw_consumed="$RW_PIPE_SRC"; RW_PIPE_SRC=""
          scan_rw "$rw_consumed" $((RW_DEPTH + 1))
          return ;;
      esac
    fi
    RW_PIPE_SRC=""

    # `find ROOTS ... | xargs <reader>` reads every file the find lists, which
    # no operand of either stage names. Only a find stage feeding an xargs
    # stage DIRECTLY is recognised: the roots are judged as a recursive read.
    local xf_seen="$RW_FIND_SEEN"
    local -a xf_roots=("${RW_FIND_ROOTS[@]}")
    RW_FIND_SEEN=0; RW_FIND_ROOTS=()
    if [ "$xf_seen" = 1 ] && [ "$RW_LEAD_SEP" = "|" ] && [ "$cmdname" = xargs ]; then
      xargs_reads_find "${xf_roots[@]}" -- "${args[@]}"
      [ "$_target_blk" = 1 ] && return
    fi

    case "$cmdname" in
      cat|head|tail|less|more|xxd|od|strings)
        for a in "${nonflag[@]}"; do check_target "read" "$a"; done ;;
      grep|awk)
        for a in "${nonflag[@]:1}"; do check_target "read" "$a"; done ;;
      sed)
        local is_i=0
        for a in "${args[@]}"; do case "$a" in -i|-i*) is_i=1 ;; esac; done
        if [ "$is_i" = 1 ]; then
          [ "${#nonflag[@]}" -gt 0 ] && check_target "write" "${nonflag[${#nonflag[@]}-1]}"
        else
          for a in "${nonflag[@]:1}"; do check_target "read" "$a"; done
        fi ;;
      tee)
        [ "${#nonflag[@]}" -gt 0 ] && check_target "write" "${nonflag[0]}" ;;
      # Host-guard F5: `sort -o FILE` and the OUTPUT operand of `uniq IN OUT` write a file, a
      # path to floor machinery that the unknowable-glob read denial used to catch by accident.
      sort)
        local si
        for si in "${!args[@]}"; do
          case "${args[$si]}" in
            -o) check_target "write" "${args[$((si + 1))]}" ;;
            -o?*) check_target "write" "${args[$si]#-o}" ;;
            --output=*) check_target "write" "${args[$si]#--output=}" ;;
            --output) check_target "write" "${args[$((si + 1))]}" ;;
          esac
        done ;;
      uniq)
        local ui upos=0
        for ((ui = 0; ui < ${#args[@]}; ui++)); do
          case "${args[$ui]}" in
            -f|-s|-w|--skip-fields|--skip-chars|--check-chars) ui=$((ui + 1)) ;;
            -?*) ;;
            *) upos=$((upos + 1)); [ "$upos" -ge 2 ] && check_target "write" "${args[$ui]}" ;;
          esac
        done ;;
      dd)
        for a in "${args[@]}"; do case "$a" in of=*) check_target "write" "${a#of=}" ;; esac; done ;;
      cp|mv)
        # `-t DIR` / `--target-directory=DIR` (W4/W5, #1407) names the write
        # target on the FLAG's own value, not on the trailing bare word: cp
        # writes every source INTO that directory regardless of which
        # argument position spells it out.
        local tdir="" ti
        for ti in "${!args[@]}"; do
          case "${args[$ti]}" in
            -t) tdir="${args[$((ti + 1))]}" ;;
            --target-directory=*) tdir="${args[$ti]#--target-directory=}" ;;
          esac
        done
        local dest="" dres s sm m
        local -a srcs=() snames
        if [ -n "$tdir" ]; then
          check_target "write" "$tdir"
          dest="$tdir"
          for s in "${nonflag[@]}"; do [ "$s" != "$tdir" ] && srcs+=("$s"); done
        elif [ "${#nonflag[@]}" -gt 0 ]; then
          check_target "write" "${nonflag[${#nonflag[@]}-1]}"
          dest="${nonflag[${#nonflag[@]}-1]}"
          srcs=("${nonflag[@]:0:${#nonflag[@]}-1}")
        fi
        # Copying INTO a directory writes <dir>/<basename of each source>:
        # `cp template/AGENTS.md .` overwrites ./AGENTS.md, which testing
        # the directory alone never caught (Codex QA, 2026-10-13). A wildcard
        # source is tested through its real matches where they are knowable,
        # and by its pattern otherwise.
        if [ "$_target_blk" != 1 ] && [ -n "$dest" ] && [ "${#srcs[@]}" -gt 0 ]; then
          dres=$(expand_target "$dest")
          [ -z "$dres" ] && dres="."
          if [ -n "$tdir" ] || [ -d "$dres" ] || [[ "$dest" == */ ]] || [ "$dest" = "." ]; then
            for s in "${srcs[@]}"; do
              snames=("$s")
              if tr_has_glob "$s" && tr_glob_location_known "$(expand_target "$s")" \
                 && sm=$(tr_glob_expand "$(expand_target "$s")") && [ -n "$sm" ]; then
                snames=()
                while IFS= read -r m; do [ -n "$m" ] && snames+=("$m"); done <<< "$sm"
              fi
              for m in "${snames[@]}"; do
                m="${m%/}"
                check_target "write" "${dres%/}/${m##*/}"
                [ "$_target_blk" = 1 ] && break 2
              done
            done
          fi
        fi ;;
      # D35 finding 2: write verbs the classifier did not know. `install`,
      # `truncate` and friends create or clobber a file exactly as `cp` does,
      # and every one of them was a silent path to a floor-protected file.
      install)
        [ "${#nonflag[@]}" -gt 1 ] && check_target "write" "${nonflag[${#nonflag[@]}-1]}" ;;
      ln)
        [ "${#nonflag[@]}" -gt 0 ] && check_target "write" "${nonflag[${#nonflag[@]}-1]}" ;;
      truncate|touch|shred|unlink|rmdir|mkdir|sponge|patch)
        for a in "${nonflag[@]}"; do check_target "write" "$a"; done ;;
      rm)
        for a in "${nonflag[@]}"; do check_target "write" "$a"; done ;;
      find)
        # Roots are the leading operands up to the first expression word;
        # none given means ".". Remembered for a following `| xargs`.
        RW_FIND_SEEN=1
        for a in "${args[@]}"; do
          case "$a" in -*|"!"|"("|"\\(") break ;; esac
          RW_FIND_ROOTS+=("$a")
        done
        [ "${#RW_FIND_ROOTS[@]}" -eq 0 ] && RW_FIND_ROOTS=(".")
        # -fprint/-fprint0/-fprintf/-fls write the FILE operand that follows.
        # Bash drops backslashes and quotes after this hook judges, so compare
        # and check the words with them removed.
        local fi_idx fi_arg
        for fi_idx in "${!args[@]}"; do
          fi_arg="${args[$fi_idx]//[\\\'\"\$]/}"
          # The tokenizer drops the `$'` of ANSI-C quoting, so with one anywhere
          # in the command every arg may be a spelled-out write primary.
          if [[ "$fi_arg" =~ ^-(fprint|fprint0|fprintf|fls)$ || "$COMMAND" == *'$'\'* ]]; then
            fi_arg="${args[$((fi_idx + 1))]//[\\\'\"\$]/}"
            check_target "write" "$fi_arg"
          fi
        done ;;
      chmod|chown|chgrp)
        for a in "${nonflag[@]:1}"; do check_target "write" "$a"; done ;;
      python3|python)
        local i seen_c=0
        for i in "${!args[@]}"; do
          if [ "$seen_c" = 1 ]; then
            _code_write=0
            scan_code_blob "${args[$i]}" lang
            [ "$_code_write" = 1 ] && RW_CODE_WRITES=1
            break
          fi
          [ "${args[$i]}" = "-c" ] && seen_c=1
        done
        # 2026-11-14 (P52s item 19): a writing blob makes the operands after the program
        # write targets. A prose operand (the -c blob itself) is skipped by the token guard;
        # an unresolvable $VAR expands to nothing protected, as for any other write.
        if [ "$RW_CODE_WRITES" = 1 ]; then
          for a in "${nonflag[@]}"; do scan_write_token "$a"; done
        fi ;;
      sh|bash|zsh|dash|ksh|perl|ruby|node|deno|php|su|runuser)
        # `sh -c "cat ~/.ssh/id_rsa"` and `ruby -e 'File.read("…/.ssh/id_rsa")'`
        # hide the path inside one quoted word that the whitespace guard would
        # skip. Scan that word as a code blob. Prose inside it still tokenizes
        # with whitespace and is still skipped, so
        # `sh -c "echo 'the file ~/.ssh/id_rsa is secret'"` stays allowed.
        local i seen_sc=0
        for i in "${!args[@]}"; do
          if [ "$seen_sc" = 1 ]; then
            case "$cmdname" in
              sh|bash|zsh|dash|ksh|su|runuser) scan_code_blob "${args[$i]}" ;;
              *) scan_code_blob "${args[$i]}" lang ;;
            esac
            # A shell's -c string is itself a command line: judge it as one, so a nested
            # `sh -c '...'` or wrapper inside it is unwrapped too.
            case "$cmdname" in
              sh|bash|zsh|dash|ksh) scan_rw "${args[$i]}" $((RW_DEPTH + 1)) ;;
            esac
            break
          fi
          case "${args[$i]}" in
            -c|-e|-E|--eval) seen_sc=1 ;;
            -[!-]*c*) case "$cmdname" in sh|bash|zsh|dash|ksh) seen_sc=1 ;; esac ;;
          esac
        done ;;
      eval)
        # `eval "cat ~/.ssh/id_rsa"` (R19, #1407) builds its program out of
        # its own arguments, exactly the way SEC-P1-4b's `eval` arm already
        # treats it for destructive-verb classification — recurse into the
        # joined text instead of scanning "eval" and one whitespace-bearing
        # word (which scan_read_token's own prose guard would skip).
        local ev joined=""
        for ev in "${args[@]}"; do joined="${joined:+$joined }$ev"; done
        [ -n "$joined" ] && scan_rw "$joined" $((RW_DEPTH + 1))
        return ;;
      echo|printf)
        # What this command prints becomes a program only if the NEXT
        # simple command in the pipeline is a shell reading stdin — decided
        # on the consuming side above, keyed on RW_LEAD_SEP, never here.
        # Capturing is unconditional; an echo/printf that is not piped into
        # a shell simply leaves RW_PIPE_SRC unread until it is cleared at
        # the top of the next call.
        local ep joined2=""
        for ep in "${nonflag[@]}"; do joined2="${joined2:+$joined2 }$ep"; done
        RW_PIPE_SRC="$joined2" ;;
    esac
    [ "$_target_blk" = 1 ] && return

    # A recursive reader or copier is judged by the tree it reaches, not only
    # by the directory it names (the arms above test the literal operands).
    recursive_dispatch "$cmdname" "${args[@]}"
    [ "$_target_blk" = 1 ] && return

    # Auth-use exemptions (#1408): the argument to ssh/scp's `-i`, every
    # non-flag argument of ssh-add, and gpg's `--homedir` value are handles
    # a program opens under OS file permissions to AUTHENTICATE with, not a
    # read of the key's bytes into the agent's own context — the same
    # distinction the inverted read scan cannot draw from the generic
    # "argument token resolves to a protected path" rule alone. Only the
    # exact token(s) named by the verb+flag pairing below are exempted;
    # every other argument of the SAME command (`scp ~/.ssh/id_rsa host:`,
    # C1 — no `-i`, the key handed over as a plain source file) still goes
    # through the ordinary scan.
    local -a RW_EXEMPT=()
    case "$cmdname" in
      ssh|scp)
        local k
        for k in "${!args[@]}"; do
          case "${args[$k]}" in
            -i|--identity-file)
              local nk=$((k + 1))
              [ "$nk" -lt "${#args[@]}" ] && RW_EXEMPT+=("${args[$nk]}") ;;
            --identity-file=*) RW_EXEMPT+=("${args[$k]#--identity-file=}") ;;
          esac
        done ;;
      ssh-add)
        local ea
        for ea in "${nonflag[@]}"; do RW_EXEMPT+=("$ea"); done ;;
      gpg|gpg2)
        local gk
        for gk in "${!args[@]}"; do
          case "${args[$gk]}" in
            --homedir)
              local gnk=$((gk + 1))
              [ "$gnk" -lt "${#args[@]}" ] && RW_EXEMPT+=("${args[$gnk]}") ;;
            --homedir=*) RW_EXEMPT+=("${args[$gk]#--homedir=}") ;;
          esac
        done ;;
    esac

    case "$cmdname" in
      ssh|scp|sftp)
        local sc; local -a SSH_CODE=()
        ssh_code_values "$cmdname" "${args[@]}"
        for sc in "${SSH_CODE[@]}"; do
          scan_rw "$sc" $((RW_DEPTH + 1))
          [ "$_target_blk" = 1 ] && return
        done ;;
    esac

    # Inverted read scan — every argument token, whatever the command is.
    # Pattern/script arguments of grep/awk/sed are still skipped: they are
    # regexes, not paths, and a pattern naming a path must stay allowed (D24).
    # A flag word contributes only its =VALUE half (--file=~/.ssh/id_rsa);
    # a bare flag is never a path. An attached short-flag value is the same
    # target (-f~/.ssh/id_rsa, -f"$HOME/.ssh/id_rsa"): scan what follows the
    # flag letter, and what follows any `~`/`$`/`/` inside combined flags.
    local skip_pat=0 has_ef=0 a2
    case "$cmdname" in
      grep|egrep|fgrep|rg|awk|gawk|mawk|sed)
        for a2 in "${args[@]}"; do
          case "$a2" in
            -e|-f|-e*|-f*|--regexp|--file|--regexp=*|--file=*) has_ef=1 ;;
          esac
        done
        [ "$has_ef" = 0 ] && skip_pat=1 ;;
    esac
    # A read-only find's -name/-path/-regex VALUES are patterns matched against
    # names it walks, not files it opens (Athanor session 2026-10-24: `find
    # <root> -not -path '*/.git/*'` was denied as a read of `*/.git/*`). The
    # ROOTS are still judged above; with -exec/-delete/-L present ro_find_stage
    # fails and every operand keeps today's verdict.
    local nf_seen=0 ro_find=0 pat_next=0 ep_scope=0 prev_a=""
    [ "$cmdname" = find ] && ro_find_stage "find ${args[*]}" && ro_find=1
    # `python3 execution/escalate.py request --scope <path>` hands the path to a program that
    # refuses credential and enforcement paths itself, so the --scope value is a string being
    # refused, not a file being read. Only the project's own (floor-write-protected) script, run
    # from the project root, gets this: any other script keeps the ordinary verdict.
    case "${cmdname##*/}" in
      python|python3*)
        if [ "${#nonflag[@]}" -ge 2 ] && [ "${nonflag[1]}" = request ] \
           && [ "$TR_CWD" = "$TR_PROJECT_ROOT" ] \
           && case "${nonflag[0]}" in execution/escalate.py|./execution/escalate.py|"$TR_PROJECT_ROOT/execution/escalate.py") true ;; *) false ;; esac; then
          ep_scope=1
        fi ;;
    esac
    for a in "${args[@]}"; do
      if [ "$ep_scope" = 1 ]; then
        case "$prev_a:$a" in --scope:*) prev_a="$a"; continue ;; esac
        prev_a="$a"
        case "$a" in --scope=*) continue ;; esac
      fi
      if [ "$pat_next" = 1 ]; then pat_next=0; continue; fi
      if [ "$ro_find" = 1 ]; then
        case "$a" in
          -name|-iname|-path|-ipath|-wholename|-iwholename|-regex|-iregex|-lname|-ilname)
            pat_next=1; continue ;;
        esac
      fi
      rw_is_exempt "$a" "${RW_EXEMPT[@]}" && continue
      # An exclude pathspec names what git does NOT read (saoc-nos-site-7d
      # 2026-10-18: `git diff -- ':!docs/*'` denied as a read of `:!docs/*`).
      # Positive pathspecs keep the ordinary verdict.
      # Only when this git invocation is itself a read-only stage: `git -c
      # diff.external=x diff -- ':!x'` keeps the ordinary verdict.
      if [ "$cmdname" = git ] && ro_git_stage "git ${args[*]}"; then
        case "$a" in ':('*exclude*')'*|':!'*|':^'*) continue ;; esac
      fi
      case "$a" in
        -*)
          case "$a" in *=*) scan_read_token "${a#*=}" ;; esac
          case "$a" in
            --*) ;;
            -??*)
              scan_read_token "${a:2}"
              local av="${a:2}"
              av="${av#"${av%%[\~\$/]*}"}"
              [ -n "$av" ] && [ "$_target_blk" != 1 ] && scan_read_token "$av" ;;
          esac ;;
        *)
          nf_seen=$((nf_seen + 1))
          if [ "$skip_pat" = 1 ] && [ "$nf_seen" -eq 1 ]; then continue; fi
          # NAME=VALUE argument forms (dd if=…, of=…): the value half is the
          # path, and checking it first keeps the block message clean.
          case "$a" in *=*) scan_read_token "${a#*=}" ;; esac
          scan_read_token "$a" ;;
      esac
      [ "$_target_blk" = 1 ] && return
    done
  }

    local HD_OPS=0
    for tok in "${TOKS[@]}"; do [ "$tok" = "OP:<<" ] && HD_OPS=$((HD_OPS + 1)); done
    for tok in "${TOKS[@]}"; do
      case "$tok" in
        "OP:;"|"OP:&&"|"OP:||"|"OP:|"|"OP:NL")
          process_simple_cmd
          cur_words=(); redir_gt=""; redir_lt=""; prev_op=""; RW_CODE_WRITES=0
          # RW_LEAD_SEP is the separator that leads into the NEXT command —
          # only "|" makes that next command eligible to consume RW_PIPE_SRC.
          case "$tok" in
            "OP:|") RW_LEAD_SEP="|" ;;
            *) RW_LEAD_SEP="" ;;
          esac
          ;;
        "OP:>>"|"OP:>") prev_op="gt" ;;
        "OP:<") prev_op="lt" ;;
        "OP:<<")
          prev_op=""
          if [ "$HD_OPS" = "${#HD_WRITES[@]}" ]; then
            [ "${HD_WRITES[$HD_IDX]:-0}" = 1 ] && RW_CODE_WRITES=1
          else
            [ "$HD_ANY" = 1 ] && RW_CODE_WRITES=1
          fi
          HD_IDX=$((HD_IDX + 1)) ;;
        W:*)
          w="${tok#W:}"
          if [ "$prev_op" = "gt" ]; then redir_gt="$w"
          elif [ "$prev_op" = "lt" ]; then redir_lt="$w"
          else cur_words+=("$w")
          fi
          prev_op=""
          ;;
      esac
      [ "$_target_blk" = 1 ] && break
    done
    [ "$_target_blk" != 1 ] && process_simple_cmd
  }

  scan_rw "$COMMAND" 0

  if [ "$_target_blk" = 1 ]; then
    floor_log_denial "$_target_why" "$_target_path"
    # The hint belongs to a wildcard read; any other reason set later drops it.
    case "$_target_why" in "read of protected path "*) ;; *) _target_hint="" ;; esac
    echo "⛔ AUTONOMY FLOOR: $_target_why always denied${_target_hint:-}" >&2
    exit 2
  fi
fi

# SEC-P1-4b: floor command denial, classified on the PARSED ARGUMENT VECTOR.
#
# It used to flatten the command — newlines squeezed, EVERY quote character
# deleted, heredoc bodies left in place — and match its regexes against that
# string. So text that merely NAMED a protected idiom was indistinguishable
# from the command's own arguments: `git commit -m "…why rm -rf is denied"`
# was a recursive delete, `git commit -m "reject --force pushes" && git push
# origin main` was a forced push, and a `cat <<EOF` document body was whatever
# it happened to mention. Seven such denials on 2026-09-06 across three
# agents, three of them on this mission's own paperwork.
#
# The regexes were right; the string they were applied to was wrong. This
# block now uses the same lexer SEC-P1-4a above already uses
# (HEREDOC_STRIP_AWK + TOKENIZE_AWK from lib/target_resolve.sh): heredoc
# bodies are dropped, a quoted string arrives as ONE word that keeps its
# whitespace, and each simple command is judged by its own name and its own
# argument vector — so prose can never be a command name or a flag. Nesting
# is still not a bypass: `sh -c` blobs and interpreter-fed heredoc bodies are
# re-classified recursively, exactly as 4a recurses into them, and a wrapper
# (`xargs`, `env`, `exec`, `timeout N`) is stepped over to reach the real
# command.
#
# Every OTHER way a program can be named without appearing as the outer
# command word is an interpreter surface too, and each recurses the same way
# rather than being matched as text: `eval` (its arguments ARE the program),
# `{ …; }` and `( … )` (grouping punctuation the lexer emits as its own word),
# and `printf`/`echo` piped into a shell (the producer's output IS the
# program). Recursion — not a widened text search — is what keeps these
# denied without re-importing the false positives above: prose still cannot
# reach a command-name position.
if [ -n "$COMMAND" ]; then
  _blk=0; _why=""
  FL_MAXDEPTH=3

  # A quoted string keeps its whitespace through TOKENIZE_AWK, and prose
  # always has some — so a word carrying whitespace is never a flag, a
  # command name or a subcommand. Same guard scan_read_token uses for paths.
  fl_word() { case "$1" in *[[:space:]]*) return 1 ;; esac; return 0; }

  # fl_blind_text <text> — 0 when <text> reads as a recursive `rm` (or a `find -delete`) whose
  # operands include a command/process substitution: cmdsub_scan erases that span, so the
  # delete would look operand-less to the zone check.
  fl_blind_text() {
    local t="$1" nl=$'\n'
    local re='(^|[^[:alnum:]_.-])(rm|find)[[:space:]]([^;&|'"$nl"']*)'
    while [[ "$t" =~ $re ]]; do
      t="${t#*"${BASH_REMATCH[0]}"}"
      fl_blind_seg "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" && return 0
    done
    return 1
  }

  # fl_blind_seg <rm|find> <operands> — 0 when the operands of one rm/find make it a
  # recursive delete fed by a substitution. fl_blind_cmd calls it on a lexed command's
  # words directly: joined back to text, a quoted `;` (`rm -rf "a;b" $(…)`) would cut it.
  fl_blind_seg() {
    local seg="$2"
    case "$seg" in *'$('*|*'`'*|*'<('*|*'>('*) ;; *) return 1 ;; esac
    if [ "$1" = rm ]; then
      # `\-rf` is `-rf` once bash drops the backslash
      [[ "${seg//\\/}" =~ (^|[[:space:]])(-[A-Za-z]*[Rr][A-Za-z]*|--recursive)([[:space:]]|$) ]]
    else
      [[ "$seg" == *-delete* ]]
    fi
  }

  # fl_blind_delete <token> … — the tokens of a command BEFORE cmdsub_scan erases its
  # substitutions. 0 when a simple command whose own name is rm or find (wrappers stepped
  # over) is such a delete, or a shell or eval whose program text is. Prose in a quoted
  # argument or a heredoc body never sits in a command-name position, so it never matches.
  fl_blind_delete() {
    local tok g="" drop=0
    local -a cw=()
    for tok in "$@" "OP:;"; do
      case "$tok" in
        # a redirect glues to the next word, so `<(cmd)` reaches the segment whole
        "OP:<"|"OP:>"|"OP:>>") if [ "${#cw[@]}" -gt 0 ]; then g="${tok#OP:}"; else drop=1; fi ;;
        W:*)
          if [ "$drop" = 1 ]; then drop=0; continue; fi
          cw+=("$g${tok#W:}"); g="" ;;
        *)
          [ "${#cw[@]}" -gt 0 ] && fl_blind_cmd "${cw[@]}" && return 0
          cw=(); g=""; drop=0 ;;
      esac
    done
    return 1
  }

  # fl_blind_cmd <word> … — one simple command for fl_blind_delete. Assignments and wrappers
  # with their own options and values (`timeout 10`, `nice -n 5`, `env -u FOO`, sudo) are
  # stepped over by uw_split; an option it cannot parse makes every later word a candidate name.
  fl_blind_cmd() {
    local -a w=("$@")
    local cmd k fz=0
    for ((k = 0; k <= UW_MAX_DEPTH; k++)); do
      while [ "${#w[@]}" -gt 0 ] && [[ "${w[0]}" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do w=("${w[@]:1}"); done
      [ "${#w[@]}" -eq 0 ] && return 1
      cmd="${w[0]##*/}"; cmd="${cmd//\\/}"
      if [ "$cmd" = sudo ]; then w=("${w[@]:1}"); continue; fi
      uw_split "${w[@]}" || break
      [ -n "$UW_STR" ] && fl_blind_text "$UW_STR" && return 0
      [ "$UW_FUZZY" = 1 ] && fz=1
      w=("${UW_REM[@]}")
    done
    for ((k = 0; k < ${#w[@]}; k++)); do
      cmd="${w[$k]##*/}"; cmd="${cmd//\\/}"
      case "$cmd" in
        rm|find) fl_blind_seg "$cmd" "${w[*]:$((k + 1))}" && return 0 ;;
        sh|bash|zsh|dash|ksh|eval) fl_blind_text "$cmd ${w[*]:$((k + 1))}" && return 0 ;;
      esac
      [ "$fz" = 1 ] || break
    done
    return 1
  }

  # fl_find_exec_ok <chmod-ok> <word> … — the words after one find
  # -exec/-execdir, up to its `;`/`+` terminator. True only when the exec'd
  # command is a harmless, non-destructive one (a fixed allowlist; cat is
  # deliberately absent), named bare or from a system bin directory. chmod
  # additionally needs <chmod-ok>=1 (every start path under .tmp/) and no
  # argument granting world-write.
  FL_FIND_EXEC_CMDS=" du ls stat wc file grep egrep fgrep head tail shasum sha1sum sha256sum md5 md5sum cksum basename dirname chmod "

  # fl_exec_flag_ok <command> <flag> — true only for a flag on the exec'd
  # command's own allowlist; every other flag (recursion, symlink following,
  # --files0-from, file -f, long options) denies. Sets FE_TAKE=1 when the
  # flag takes the next word as a numeric value (head -n 5, shasum -a 256).
  fl_exec_flag_ok() {
    local f="$2"
    FE_TAKE=0
    case "$1" in
      du) [[ "$f" =~ ^-([shkca]+|d[0-9]+)$ ]] ;;
      ls) [[ "$f" =~ ^-[lahd1tSrF]+$ ]] ;;
      wc) [[ "$f" =~ ^-[lcwm]+$ ]] ;;
      file) [[ "$f" =~ ^-[bi]+$ ]] ;;
      grep|egrep|fgrep) [[ "$f" =~ ^-[lLnciHhEFwvqso]+$ ]] ;;
      head|tail)
        case "$f" in -n|-c) FE_TAKE=1; return 0 ;; esac
        [[ "$f" =~ ^-[nc][0-9]+$ ]] ;;
      shasum|sha1sum|sha256sum)
        [ "$f" = "-a" ] && { FE_TAKE=1; return 0; }
        return 1 ;;
      *) return 1 ;;
    esac
  }

  fl_find_exec_ok() {
    local chmod_ok="$1" c="${2##*/}" a
    case "$2" in
      */*) [[ "$2" =~ ^/(usr/)?s?bin/[A-Za-z0-9]+$ ]] || return 1 ;;
    esac
    [ -n "$c" ] || return 1
    [[ "$FL_FIND_EXEC_CMDS" == *" $c "* ]] || return 1
    if [ "$c" = chmod ]; then [ "$chmod_ok" = 1 ] || return 1; fi
    shift 2
    # Every operand up to the terminator must be exactly `{}`, except chmod's
    # mode word and a grep pattern (first operand, or an -e value). Flags
    # must be on the command's allowlist; a numeric flag value (FE_TAKE)
    # belongs to its flag and must be digits.
    local prev="" npos=0 pat=0 skip=0
    case "$c" in grep|egrep|fgrep) pat=1 ;; esac
    for a in "$@"; do
      case "$a" in
        '\;'|'\'|';') break ;;
        '+') [ "$prev" = "{}" ] && break ;;
      esac
      prev="$a"
      if [ "$skip" = 1 ]; then skip=0; continue; fi
      if [ "$skip" = 2 ]; then
        skip=0; [[ "$a" =~ ^[0-9]+$ ]] || return 1; continue
      fi
      case "$a" in
        -e) [ "$pat" -ge 1 ] && { pat=2; skip=1; continue; } ;;
        -*)
          fl_exec_flag_ok "$c" "$a" || return 1
          [ "$FE_TAKE" = 1 ] && skip=2
          continue ;;
      esac
      npos=$((npos + 1))
      if [ "$npos" -eq 1 ] && [ "$c" = chmod ]; then
        case "$a" in 777|0777|a+rwx|*+rwx|o+w|*o+w*|a+w|*7) return 1 ;; esac
        continue
      fi
      [ "$npos" -eq 1 ] && [ "$pat" = 1 ] && continue
      [ "$a" = "{}" ] || return 1
    done
    return 0
  }

  # fl_cred_shaped <name-test-value> — true when a find -name/-path/-regex
  # value names a credential (case-insensitive substring match).
  FL_CRED_SHAPES=(id_rsa id_dsa id_ecdsa id_ed25519 .pem .key .p12 .pfx .env
    credentials .netrc .npmrc .pgpass .ssh .aws .gnupg secrets)
  fl_cred_shaped() {
    local v s
    lc_ascii v "$1"
    for s in "${FL_CRED_SHAPES[@]}"; do
      [[ "$v" == *"$s"* ]] && return 0
    done
    return 1
  }

  # fl_find_tail <chmod-ok> <find-word> … — judges the primaries of one find
  # (or of a segment of it split off at `\;`). Sets FT_EXEC=1 when it execs.
  # -delete/-ok deny; an -exec must run an allowed command on `{}` only, use
  # no word reaching outside the tree (`~`, `$`, `..`, a leading `/`) other
  # than the exec'd command's path, never follow symlinks, and carry a
  # `-type f` or `-type d` test with no other -type/-xtype, so a matched
  # symlink is never operated on.
  fl_find_tail() {
    local chmod_ok="$1" a j m fout=0 ffollow=0 ntype=0 badtype=0 fbool=0 inexec=0 fcred=0
    shift
    local -a fw=("$@")
    FT_EXEC=0
    m=${#fw[@]}
    for ((j = 0; j < m; j++)); do
      a="${fw[$j]}"
      # Primaries are judged outside the exec'd command's own words; any
      # boolean operator could route a non -type f/d match to the exec.
      if [ "$inexec" = 1 ]; then
        case "$a" in
          ';'|'\;'|'\') inexec=0 ;;
          '+') [ "${fw[$((j - 1))]}" = "{}" ] && inexec=0 ;;
        esac
      else
        case "$a" in
          -exec|-execdir) inexec=1 ;;
          '!'|'\!'|-not|-o|-or|-a|-and|'('|')'|'\('|'\)'|',') fbool=1 ;;
          -follow|-L|-H) ffollow=1 ;;
          -xtype) badtype=1 ;;
          -type)
            case "${fw[$((j + 1))]}" in f|d) ntype=$((ntype + 1)) ;; *) badtype=1 ;; esac ;;
          -name|-iname|-path|-ipath|-wholename|-regex|-iregex)
            fl_cred_shaped "${fw[$((j + 1))]}" && fcred=1 ;;
        esac
      fi
      if [ "$j" -gt 0 ]; then
        case "${fw[$((j - 1))]}" in -exec|-execdir) continue ;; esac
      fi
      case "$a" in *"~"*|*'$'*|*..*|/*) fout=1 ;; esac
    done
    for ((j = 0; j < m; j++)); do
      a="${fw[$j]}"
      fl_word "$a" || continue
      case "$a" in
        -delete)
          [ "${FL_DEL_OK:-0}" = 1 ] || { _blk=1; _why="find -delete/-exec"; return; } ;;
        --delete|-ok|-okdir|--exec)
          _blk=1; _why="find -delete/-exec"; return ;;
        -exec|-execdir)
          FT_EXEC=1
          fl_find_exec_ok "$chmod_ok" "${fw[@]:$((j + 1))}" \
            || { _blk=1; _why="find -delete/-exec"; return; } ;;
      esac
    done
    [ "$FT_EXEC" = 1 ] || return
    if [ "$fout" = 1 ] || [ "$ffollow" = 1 ]; then
      _blk=1; _why="find -exec outside the tree"; return
    fi
    if [ "$fbool" = 1 ]; then
      _blk=1; _why="find -exec with a boolean operator (! -not -o -a parens)"; return
    fi
    if [ "$fcred" = 1 ]; then
      _blk=1; _why="find -exec on a credential-shaped name"; return
    fi
    if [ "$ntype" -eq 0 ] || [ "$badtype" = 1 ]; then
      _blk=1; _why="find -exec without -type f/-type d; add -type f"; return
    fi
  }

  # Stages that may follow a curl in a pipeline without counting as a write.
  FL_PIPE_CONSUMERS=" grep egrep fgrep head tail wc cut tr jq "

  # curl flags that only shape the request or what reaches stdout. Any flag
  # outside these two sets may write a file (-o, -c, --etag-save, --hsts,
  # --libcurl, --stderr, ...), so it is an allowlist, never a blocklist.
  FL_CURL_VAL_FLAGS=" -X -H -d -A -e -u -m -w --request --header --data --data-raw --data-binary --data-urlencode --json --user-agent --referer --max-time --connect-timeout --retry --retry-delay --write-out "
  FL_CURL_BARE_FLAGS=" --silent --show-error --fail --fail-with-body --location --head --include --verbose --insecure --get --compressed "

  # fl_curl_stdout_only <arg> … — true when every flag is on the allowlist,
  # combined short flags are made only of sSfLIivkG, and no write-out value
  # carries %output{.
  fl_curl_stdout_only() {
    local a val=0
    for a in "$@"; do
      # A substitution or variable can spell a flag or %output{ at run time.
      case "$a" in *'%output{'*|*'$('*|*'`'*) return 1 ;; esac
      # A write-out value with `$`, or one read from a file/stdin (@…), can
      # carry %output{ at run time.
      if [ "$val" = w ]; then
        case "$a" in *'$'*|@*) return 1 ;; esac
      fi
      # /dev/null is the one output target that writes no file.
      if [ "$val" = o ]; then [ "$a" = /dev/null ] || return 1; val=0; continue; fi
      if [ "$val" != 0 ]; then val=0; continue; fi
      case "$a" in
        --output=/dev/null) ;;
        -o|--output) val=o ;;
        --write-out=*) case "$a" in *'$'*|--write-out=@*) return 1 ;; esac ;;
        --*=*) [[ "$FL_CURL_VAL_FLAGS" == *" ${a%%=*} "* ]] || return 1 ;;
        -w|--write-out) val=w ;;
        -*)
          if [[ "$FL_CURL_VAL_FLAGS" == *" $a "* ]]; then val=1
          elif [[ "$FL_CURL_BARE_FLAGS" == *" $a "* ]]; then :
          else [[ "$a" =~ ^-[sSfLIivkG]+$ ]] || return 1
          fi ;;
      esac
    done
    return 0
  }

  # Download targets with these extensions are data: running a different local
  # script cannot execute them.
  FL_DATA_EXTS=" html htm json xml txt csv md svg "

  # fl_data_target <path> — true when the path has a data-file extension.
  fl_data_target() {
    local b="${1##*/}"
    lc_ascii b "$b"
    [[ "$b" == *.* ]] || return 1
    [[ "$FL_DATA_EXTS" == *" ${b##*.} "* ]]
  }

  # fl_nlink <path> — hard-link count (GNU stat first, then BSD/macOS).
  fl_nlink() {
    stat -c %h -- "$1" 2>/dev/null || stat -f %l -- "$1" 2>/dev/null || echo 0
  }

  # fl_unaliased <relative-path> — no component, the file included, is a
  # symlink, and an existing file has link count 1. An alias on disk (symlink
  # or hardlink) could make a script and a downloaded data file the same bytes.
  # A path that does not exist cannot be an alias.
  fl_unaliased() {
    local p="$1" cum="" part
    local -a parts
    IFS=/ read -r -a parts <<< "$p"
    for part in "${parts[@]}"; do
      cum="${cum:+$cum/}$part"
      [ -L "$cum" ] && return 1
    done
    [ -e "$p" ] || return 0
    [ "$(fl_nlink "$p")" = 1 ]
  }

  # fl_json_tool <interpreter> <arg> … — true only for `python3 -I -m json.tool`
  # with allowlisted flags. Any local script can treat its input as code
  # (contract.py runs a downloaded contract's verify.cmd), so json.tool is the
  # one consumer that is ever relaxed. Its non-flag operands are left in
  # FL_JT_OPERANDS: a second operand is json.tool's OUTFILE, a write.
  fl_json_tool() {
    local name="$1" a; shift
    FL_JT_OPERANDS=()
    # `-I` drops the cwd and user site from sys.path (a local json/tool.py would
    # otherwise shadow the stdlib under -m) and ignores PYTHON* variables.
    [ "$name" = python3 ] || return 1
    [ "${1:-}" = -I ] && [ "${2:-}" = -m ] && [ "${3:-}" = json.tool ] || return 1
    shift 3
    while [ $# -gt 0 ]; do
      a="$1"; shift
      case "$a" in
        --sort-keys|--compact|--no-ensure-ascii|--json-lines) ;;
        --indent) [[ "${1:-}" =~ ^[0-9]+$ ]] || return 1; shift ;;
        -*) return 1 ;;
        *) FL_JT_OPERANDS+=("$a") ;;
      esac
    done
  }

  # fl_stdin_is_data <interpreter> <arg> … — true when the consumer is a
  # json.tool that reads only stdin and cannot execute the bytes arriving on it.
  fl_stdin_is_data() {
    [ "$FL_TWO" = 1 ] && [ "$FL_NET_FILE" != 1 ] || return 1
    fl_json_tool "$@" && [ "${#FL_JT_OPERANDS[@]}" -eq 0 ]
  }

  # fl_dl_words_ok <arg> … — every word of a curl/wget is classified: a flag
  # (with its value) or exactly ONE http(s) URL operand. Any other bare word
  # means the line is not the plain download it looks like.
  fl_dl_words_ok() {
    local a skip=0 nurl=0
    for a in "$@"; do
      if [ "$skip" = 1 ]; then skip=0; continue; fi
      case "$a" in
        http://*|https://*) nurl=$((nurl + 1)) ;;
        -o|--output|-O|--output-document|-w|--write-out) skip=1 ;;
        --*=*) ;;
        -*) [[ "$FL_CURL_VAL_FLAGS" == *" $a "* ]] && skip=1 ;;
        *) return 1 ;;
      esac
    done
    [ "$nurl" -eq 1 ]
  }

  # fl_data_download <curl|wget> <arg> … — true when the command's only file
  # writes are -o/-O targets with data extensions; those targets are appended
  # to FL_DATA_TARGETS. Everything else about the command must be on the
  # stdout-only allowlist (curl) or be -q/-nv/URLs (wget).
  fl_data_download() {
    local name="$1" a; shift
    local -a rest=() tgts=()
    while [ $# -gt 0 ]; do
      a="$1"; shift
      case "$name:$a" in
        curl:-o|curl:--output|wget:-O|wget:--output-document)
          [ $# -ge 1 ] || return 1
          tgts+=("$1"); shift ;;
        curl:--output=*) tgts+=("${a#--output=}") ;;
        wget:--output-document=*) tgts+=("${a#--output-document=}") ;;
        wget:-q|wget:--quiet|wget:-nv) ;;
        wget:-*) return 1 ;;
        *) rest+=("$a") ;;
      esac
    done
    [ "${#tgts[@]}" -eq 1 ] || return 1
    if [ "$name" = curl ]; then fl_curl_stdout_only "${rest[@]}" || return 1; fi
    # A target must be a literal path that is not reached through a symlink
    # (expand_target hops symlinked components; it leaves a plain path alone).
    local plain
    for a in "${tgts[@]}"; do
      fl_data_target "$a" || return 1
      case "$a" in *'$'*|*'~'*|*'`'*|*..*|*[\*\?\[\{]*) return 1 ;; esac
      plain="${a#./}"
      case "$a" in /*) return 1 ;; esac
      [ "$FL_CWD_OK" = 1 ] || return 1
      path_in_project "$(expand_target "$PWD/$a")" || return 1
      [ "$(expand_target "$a")" = "$plain" ] || return 1
      fl_unaliased "$plain" || return 1
    done
    FL_DATA_TARGETS+=("${tgts[@]}")
  }

  # fl_data_followup_ok <interpreter> <arg> … — after a download whose only
  # writes are data files, this is the very NEXT simple command after the
  # download (fl_dl_next, set by fl_check_cmd; nothing such as mv/cp between),
  # and the command is `python -m json.tool` with at most one operand, exactly
  # a downloaded data file (a second operand would be its OUTFILE, a write).
  fl_data_followup_ok() {
    [ "$FL_TWO" = 1 ] && [ "$FL_NET_DATA" = 1 ] && [ "$fl_dl_next" = 1 ] || return 1
    local t op
    fl_json_tool "$@" || return 1
    [ "${#FL_JT_OPERANDS[@]}" -le 1 ] || return 1
    [ "${#FL_JT_OPERANDS[@]}" -eq 0 ] && return 0
    op="${FL_JT_OPERANDS[0]#./}"
    for t in "${FL_DATA_TARGETS[@]}"; do
      [ "$op" = "${t#./}" ] && return 0
    done
    return 1
  }

  # The session cwd must be the hook's own, or a relative find root names a
  # different directory than the one resolved here. Fail closed.
  FL_CWD_OK=0
  _fl_cwd=$(echo "$INPUT" | jq -r '.cwd // ""' 2>/dev/null || echo "")
  { [ -z "$_fl_cwd" ] || [ "$_fl_cwd" -ef "$(pwd)" ]; } && FL_CWD_OK=1
  unset _fl_cwd
  FL_ROOT_HOPS=8

  # fl_find_root <path> — sets FL_ROOT_IN (resolves inside the project) and
  # FL_ROOT_TMP (resolves inside <root>/.tmp). Every symlinked component is
  # hopped, repeatedly, until the path stops changing.
  fl_find_root() {
    local p="$1" r prev k
    local VARS_OFF=1
    FL_ROOT_IN=0; FL_ROOT_TMP=0
    [ "$FL_CWD_OK" = 1 ] && [ -n "$TR_CWD" ] && [ -n "$TR_PROJECT_ROOT" ] || return
    while [[ "$p" == */ && "$p" != / ]]; do p="${p%/}"; done
    case "$p" in /*) r="$p" ;; *) r="${TR_CWD}/${p}" ;; esac
    for ((k = 0; k < FL_ROOT_HOPS; k++)); do
      prev="$r"; r=$(expand_target "$r")
      [ "$r" = "$prev" ] && break
    done
    [ "$r" = "$prev" ] || return
    path_in_project "$r" || return
    FL_ROOT_IN=1
    case "$r" in "$TR_PROJECT_ROOT/.tmp"|"$TR_PROJECT_ROOT/.tmp/"*) FL_ROOT_TMP=1 ;; esac
  }

  # Host-guard F5 (Brad 2026-11-25): rm -rf and find -delete are judged by WHERE they delete.
  # fl_del_zone <path> <glob 0|1> sets FL_DEL_ZONE: 1 an allowed tree (below the project root,
  # its .tmp, below ~/.athanor or the temp dir), 2 elsewhere (a live operator path grant is
  # needed), 0 never deletable (unresolvable, /, the home dir or an ancestor, a project root).
  # <glob>=1 judges the literal directory of a wildcard or a find start path, so the project
  # root itself passes there. FL_DEL_R is the resolved path. Every ancestor is resolved through
  # its symlinks; the last component is too only with a trailing slash (rm and find follow
  # `link/`), so deleting a link itself is judged where the link sits, not where it points.
  fl_del_zone() {
    local p="$1" glob="$2" r prev k z home tmpd base="" slash=0
    local VARS_OFF=1
    FL_DEL_ZONE=0; FL_DEL_R=""
    [ "$FL_CWD_OK" = 1 ] && [ -n "$TR_CWD" ] && [ -n "$TR_PROJECT_ROOT" ] || return
    case "$p" in *'$'*|*'`'*|*'\'*) return ;; esac
    case "$p" in "~"|"~/"*) ;; "~"*) return ;; esac
    [[ "$p" == */ && "$p" != / ]] && slash=1
    while [[ "$p" == */ && "$p" != / ]]; do p="${p%/}"; done
    case "$p" in /*|"~"|"~/"*) r="$p" ;; *) r="${TR_CWD}/${p}" ;; esac
    if [ "$slash" = 0 ] && [[ "$r" == */* ]]; then
      base="${r##*/}"
      case "$base" in .|..) base="" ;; *) r="${r%/*}"; [ -z "$r" ] && r=/ ;; esac
    fi
    for ((k = 0; k < FL_ROOT_HOPS; k++)); do
      prev="$r"; r=$(expand_target "$r")
      [ "$r" = "$prev" ] && break
    done
    [ "$r" = "$prev" ] || return
    [ -n "$base" ] && r="${r%/}/$base"
    FL_DEL_R="$r"
    home=$(expand_target "$HOME")
    [ "$r" = "/" ] && return
    [ "$r" = "$home" ] && return
    [[ "$home" == "$r"/* ]] && return
    tmpd=$(expand_target "${TMPDIR:-/tmp}")
    for z in "$home/.athanor" /tmp /private/tmp /var/tmp /private/var/tmp "$tmpd"; do
      [ -n "$z" ] && [ "$z" != "/" ] || continue
      [[ "$r" == "$z"/* ]] && { FL_DEL_ZONE=1; return; }
    done
    case "$r" in "$TR_PROJECT_ROOT/.tmp"|"$TR_PROJECT_ROOT/.tmp/"*) FL_DEL_ZONE=1; return ;; esac
    if [[ "$r" == "$TR_PROJECT_ROOT"/* ]]; then FL_DEL_ZONE=1; return; fi
    if [ "$r" = "$TR_PROJECT_ROOT" ]; then [ "$glob" = 1 ] && FL_DEL_ZONE=1; return; fi
    if [ -e "$r/.git" ] || [ -e "$r/.agent/profile.json" ]; then return; fi
    FL_DEL_ZONE=2
  }

  # fl_reaches_machinery <resolved path> <kids 0|1> — 0 when a recursive delete of the path would
  # take floor machinery with it: the path equals, is an ancestor of, or lies inside one, filters
  # or not (`.git/objects`, also reached through an in-project symlink, empties the repository).
  # An entry below a disposable tree (finished agent worktrees, scratch) may go; the tree may not.
  # <kids>=1: the path is the directory of a wildcard in the last component, which expands to its
  # direct children only, so `.claude/worktrees/*` passes where `.claude/worktrees` does not.
  fl_reaches_machinery() {
    local r="$1" kids="${2:-0}" m
    for m in .claude/worktrees .agent/memory/scratch; do
      [[ "$r" == "$TR_PROJECT_ROOT/$m"/?* ]] && return 1
      [ "$kids" = 1 ] && [ "$r" = "$TR_PROJECT_ROOT/$m" ] && return 1
    done
    for m in .agent execution/hooks execution/escalate.py .claude .git; do
      m="$TR_PROJECT_ROOT/$m"
      [ "$r" = "$m" ] && return 0
      [[ "$m" == "$r"/* ]] && return 0
      [[ "$r" == "$m"/* ]] && return 0
    done
    return 1
  }

  # fl_delete_ok <rm|find> <operand> … — 0 when every operand may be deleted; sets FL_DEL_WHY
  # otherwise. An operand outside the allowed trees needs a live operator path grant covering it.
  fl_delete_ok() {
    local mode="$1" a pre glob kids cmd
    local -a outside=()
    shift
    FL_DEL_WHY=""
    for a in "$@"; do
      glob=0; kids=0; pre="$a"
      [ "$mode" = find ] && glob=1
      case "$a" in
        *[\*\?\[\{]*)
          case "$a" in *..*) FL_DEL_WHY="a wildcard that climbs with .. cannot be checked"; return 1 ;; esac
          glob=1; pre="${a%%[\*\?\[\{]*}"
          case "${a#*[\*\?\[\{]}" in */*) ;; *) kids=1 ;; esac
          case "$pre" in
            */) ;;
            */*) pre="${pre%/*}" ;;
            *) pre="." ;;
          esac
          # the shell expands through the directory, so a symlink as its last component counts
          pre="${pre%/}/" ;;
      esac
      fl_del_zone "$pre" "$glob"
      if [ "$FL_DEL_ZONE" != 0 ] && fl_reaches_machinery "$FL_DEL_R" "$kids"; then
        FL_DEL_WHY="delete of '$a' is, contains or lies inside floor machinery (.agent, .claude, .git, execution/hooks, escalate.py)"
        return 1
      fi
      if [ "$FL_DEL_ZONE" != 0 ]; then
        # floor machinery stays undeletable whatever tree it sits in
        _target_blk=0; check_target write "$FL_DEL_R"
        if [ "$_target_blk" = 1 ]; then
          _target_blk=0
          FL_DEL_WHY="delete of '$a' reaches floor machinery"
          return 1
        fi
      fi
      case "$FL_DEL_ZONE" in
        1) ;;
        2) outside+=("$FL_DEL_R") ;;
        *) FL_DEL_WHY="delete of '$a' is never allowed (unresolvable, /, the home directory, or a project root)"
           return 1 ;;
      esac
    done
    [ "${#outside[@]}" -eq 0 ] && return 0
    cmd=$(printf '%s' "$COMMAND" | floor_mask)
    cmd="${cmd:0:$FLOOR_LOG_CMD_MAX}"
    if [ "$PERMIT_PRESENT" = 1 ] \
       && python3 "$PERMIT_HELPER" path-use --root "$PWD" --tool Bash --command "$cmd" -- "${outside[@]}" >/dev/null 2>&1; then
      return 0
    fi
    FL_DEL_WHY="a recursive delete outside the project, ~/.athanor and the temp dir needs an operator path grant. Ask: python3 execution/escalate.py request --kind path --scope <dir> --reason '<why>' (a bare command, then raise the AskUserQuestion it prints)"
    return 1
  }

  # fl_exec_allowed — a live operator command grant (scope * or curl-sh) admits curl|sh and
  # download-then-exec; the use is audited by the helper.
  fl_exec_allowed() {
    local cmd
    [ "$PERMIT_PRESENT" = 1 ] || return 1
    cmd=$(printf '%s' "$COMMAND" | floor_mask)
    cmd="${cmd:0:$FLOOR_LOG_CMD_MAX}"
    python3 "$PERMIT_HELPER" exec-use --root "$PWD" --command "$cmd" >/dev/null 2>&1
  }

  # fl_check_cmd <separator-before-this-command> <word> … — the whole verdict
  # for ONE simple command. Every rule keys on the command name and its own
  # arguments; none of them searches the command text.
  fl_check_cmd() {
    [ "$_blk" = 1 ] && return
    local sep="$1"; shift
    local -a w=("$@")
    local n=${#w[@]} i=0 j m a name sub rec=0 frc=0 seen_c=0
    # A curl's pipeline wrote a file if any later stage redirects to one; the
    # stage's command name is judged below once it is known.
    if [ "$sep" != "|" ]; then FL_NET_PIPE=0
    elif [ "$FL_NET_PIPE" = 1 ] && [ "$FL_WROTE" = 1 ]; then FL_NET_FILE=1; FL_NET_DATA=0
    fi
    [ "$n" -eq 0 ] && return
    # Only the command directly after a data download may be judged a harmless
    # follow-up; whatever runs next consumes the window.
    local fl_dl_next="$FL_DL_NEXT"; FL_DL_NEXT=0

    # Grouping and negation punctuation is not a command name. `{ rm -rf /; }`
    # and `( rm -rf / )` run exactly the program the bare form runs; the lexer
    # emits the brace or paren as its own word, so without this the command
    # under it is never reached and the floor never sees it.
    # Function definitions (`f(){ cmd; }`, `function f { cmd; }`) are the same:
    # the lexer glues the header into one word and the body's first command
    # would otherwise be demoted to an argument.
    # `case x in pat) cmd` and a later `pat) cmd` branch: the pattern label is not the command.
    if [ "${w[$i]}" = case ]; then
      for ((j = i + 1; j < n; j++)); do
        case "${w[$j]}" in *")") i=$((j + 1)); break ;; esac
      done
    fi
    while [ "$i" -lt "$n" ]; do
      case "${w[$i]}" in
        "{"|"("|"!"|"(("|"()"|then|do|else|elif|if|while|until|*")") i=$((i + 1)) ;;
        function) i=$((i + 2)) ;;
        *)
          [[ "${w[$i]}" =~ ^[A-Za-z_][A-Za-z0-9_.:-]*\(\)\{?$ ]] || break
          i=$((i + 1)) ;;
      esac
    done
    # Leading inline assignments (FOO=bar cmd …) are not the command.
    while [ "$i" -lt "$n" ] && [[ "${w[$i]}" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do i=$((i + 1)); done
    # Wrapper commands only prefix the real one: `xargs <cmd>`, `env -u X <cmd>` and
    # `timeout -s KILL 5 <cmd>` run <cmd> though their own first word does not say so.
    # uw_split strips the wrapper; an option it cannot parse makes every later suffix a
    # candidate command (fail closed).
    [ "$i" -ge "$n" ] && return
    if uw_split "${w[@]:$i}"; then
      local -a uw_rem=("${UW_REM[@]}")
      local uw_str="$UW_STR" uw_fuzzy="$UW_FUZZY" uw_i
      FL_TWO=0
      FL_UW_N=$((FL_UW_N + 1))
      local uw_xprev="$FL_XARGS" uw_name="${w[$i]##*/}" uw_own
      uw_name="${uw_name//\\/}"
      [ "$uw_name" = xargs ] && FL_XARGS=1
      if [ "$uw_name" = env ]; then
        # env -C DIR / --chdir moves the cwd exactly as cd does; judge only env's own words
        uw_own=$((n - i - 1 - ${#uw_rem[@]}))
        { [ "$uw_fuzzy" = 1 ] || [ "$uw_own" -lt 0 ]; } && uw_own=$((n - i - 1))
        for a in "${w[@]:$((i + 1)):$uw_own}"; do
          case "${a//\\/}" in --chdir|--chdir=*|-C*|-[!-]*C*) FL_CHDIR=1 ;; esac
        done
        [ "$FL_CHDIR" = 1 ] && [ "$FL_RDEL" = 1 ] && { _blk=1; _why="env -C: $FL_CD_WHY"; }
      fi
      if [ "$FL_UW_N" -gt "$UW_MAX_DEPTH" ]; then
        _blk=1; _why="wrapper nesting exceeded depth limit ($UW_MAX_DEPTH)"
      else
        if [ -n "$uw_str" ]; then
          fl_classify "$uw_str$(uw_quote "${uw_rem[@]}")" $((FL_DEPTH + 1))
        fi
        [ "$uw_fuzzy" = 1 ] && [ "${#uw_rem[@]}" -gt 0 ] \
          && fl_classify "${uw_rem[*]}" $((FL_DEPTH + 1))
        for ((uw_i = 0; uw_i < ${#uw_rem[@]}; uw_i++)); do
          [ "$_blk" = 1 ] && break
          fl_check_cmd "$sep" "${uw_rem[@]:$uw_i}"
          [ "$uw_fuzzy" = 1 ] || break
        done
      fi
      FL_UW_N=$((FL_UW_N - 1))
      FL_XARGS="$uw_xprev"
      return
    fi

    name="${w[$i]##*/}"
    while [ "${name#\\}" != "$name" ] || [ "${name#\$}" != "$name" ]; do name="${name#?}"; done
    # bash drops every backslash of an unquoted word: `r\m` runs rm
    name="${name//\\/}"
    # `(rm -rf /)` glues the paren to the name — the lexer has no reason to
    # split it, so strip it here rather than let punctuation hide a command.
    while [ -n "$name" ]; do
      case "$name" in "("*|"{"*) name="${name#?}" ;; *) break ;; esac
    done
    [ -z "$name" ] && return
    # A NAME=value prefix or a wrapper (env, command, exec, ...) can turn stdin
    # or a data file into a program (PYTHONINSPECT, NODE_OPTIONS, ...): the data
    # relaxations need the command name to be the very first word, bare.
    { [ "$i" -eq 0 ] && [ "${w[0]}" = "$name" ]; } || FL_TWO=0
    local -a args=("${w[@]:$((i + 1))}")
    # Only a pure read-only consumer downstream of a curl leaves no file
    # behind (`| cat > f`, `| dd of=f`, `| sponge f`, `| tee f` all write).
    # An interpreter given its own program (-c/-e or a script) only reads the
    # curl's output as data; it is not a write.
    if [ "$FL_NET_PIPE" = 1 ] && [ "$sep" = "|" ] \
       && [[ "$FL_PIPE_CONSUMERS" != *" $name "* ]] \
       && ! fl_stdin_is_data "$name" "${args[@]}"; then
      FL_NET_FILE=1; FL_NET_DATA=0
    fi

    # A shell fed by an echo/printf earlier in THIS pipeline executes that
    # text as a program: `printf "rm -rf /" | sh`. The outer vector holds only
    # `sh`, so classify what the producer emitted — the same recursion `sh -c`
    # already gets, keyed on the separator rather than on a `|` character
    # found by searching a flattened string.
    if [ -n "$FL_PIPE_SRC" ] && [ "$sep" = "|" ]; then
      case "$name" in
        sh|bash|zsh|dash|ksh)
          local payload="$FL_PIPE_SRC"
          FL_PIPE_SRC=""
          fl_classify "$payload" $((FL_DEPTH + 1))
          return ;;
      esac
    fi
    # Only the command immediately downstream of the producer can consume it.
    FL_PIPE_SRC=""

    # Download-then-execute: a shell fed by a curl/wget earlier in THIS chain.
    # Decided by the separator between the two commands, not by searching a
    # flattened string for a `|` character that a quoted word could supply.
    if [ "$FL_NET" = 1 ]; then
      case "$name" in
        sh|bash|zsh|dash|ksh|python|python3|perl|ruby|node|deno|php|source)
          case "$sep" in
            "|") fl_stdin_is_data "$name" "${args[@]}" \
                   || fl_exec_allowed \
                   || { _blk=1; _why="curl/wget piped to shell"; return; } ;;
            "&&"|"||"|";")
              [ "$FL_NET_FILE" = 1 ] && ! fl_data_followup_ok "$name" "${args[@]}" \
                && ! fl_exec_allowed \
                && { _blk=1; _why="download-then-exec"; return; } ;;
          esac ;;
      esac
      case "${w[$i]}" in
        ./*) case "$sep" in
               "&&"|"||"|";") [ "$FL_NET_FILE" = 1 ] && ! fl_exec_allowed \
                 && { _blk=1; _why="download-then-exec"; return; } ;;
             esac ;;
      esac
    fi

    # An elevation verb is judged by the operator permit, then by what it runs.
    fl_elev_verb "${w[$i]}"
    if [ -n "$FL_VERB" ]; then fl_elevate run "$sep" "$FL_VERB" "${args[@]}"; return; fi
    fl_grant_guard "$name" "${args[@]}"
    [ "$_blk" = 1 ] && return
    [[ "$PERMIT_PATH_CMDS" == *" $name "* ]] || PERMIT_NAMES_BAD=1

    case "$name" in
      rm)
        # Recursive is enough: without a tty rm -r deletes read-only files without prompting.
        # Flags are read as bash passes them (`\-rf`, `-\rf` are -rf); a word holding an
        # unexpanded $VAR, or ANSI-C quoting anywhere, may be a recursive flag: assume it is.
        local b
        [[ "$COMMAND" == *'$'\'* ]] && rec=1
        for a in "${args[@]}"; do
          fl_word "$a" || continue
          b="${a//\\/}"
          case "$b" in
            --recursive) rec=1 ;;
            *'$'*) rec=1 ;;
            --*) ;;
            -*) [[ "$b" =~ ^-[A-Za-z]*[Rr] ]] && rec=1 ;;
          esac
        done
        if [ "$rec" = 1 ]; then
          [ "$FL_LINKED" = 1 ] && { _blk=1; _why="rm recursive: $FL_LN_WHY"; return; }
          [ "$FL_CHDIR" = 1 ] && { _blk=1; _why="rm recursive: $FL_CD_WHY"; return; }
          FL_RDEL=1
          local -a rmops=(); local dd=0
          for a in "${args[@]}"; do
            # a spaced word is a quoted path, never a flag: judge it, do not skip it
            fl_word "$a" || { rmops+=("$a"); continue; }
            b="${a//\\/}"
            if [ "$dd" = 0 ] && [ "$b" = "--" ]; then dd=1; continue; fi
            case "$b" in -*) [ "$dd" = 0 ] && continue ;; esac
            rmops+=("$a")
          done
          if [ "$FL_XARGS" = 1 ]; then
            _blk=1; _why="rm recursive: operands fed by xargs cannot be checked; name the paths literally or use python3 execution/safe_delete.py"; return
          fi
          if [ "${#rmops[@]}" -gt 0 ] && ! fl_delete_ok rm "${rmops[@]}"; then
            _blk=1; _why="rm recursive: $FL_DEL_WHY"; return
          fi
        fi ;;
      git)
        # The subcommand is the first non-flag argument; -C and -c take a value.
        sub=""; j=0; m=${#args[@]}
        while [ "$j" -lt "$m" ]; do
          a="${args[$j]}"
          case "$a" in
            -C|-c) j=$((j + 2)); continue ;;
            -*) j=$((j + 1)); continue ;;
          esac
          fl_word "$a" && sub="$a"
          break
        done
        if [ "$sub" = "push" ]; then
          for a in "${args[@]}"; do
            fl_word "$a" || continue
            case "$a" in
              --force|--force=*|--force-with-lease|--force-with-lease=*|--force-if-includes) frc=1 ;;
              --*) ;;
              -*) [[ "$a" =~ ^-[A-Za-z]*f ]] && frc=1 ;;
            esac
          done
          [ "$frc" = 1 ] && { _blk=1; _why="forced git push"; return; }
        fi ;;
      find)
        # A find that execs must stay inside the tree: no word reaching out
        # (`~`, `$`, `..`, a leading `/`) except the exec'd command's own
        # path. Every start path, symlinks resolved, must lie in the project
        # (in <root>/.tmp for chmod), and symlink following (-H -L -follow)
        # is never allowed with an exec.
        local ffollow=0 fin=1 fchmod=1 nstart=0
        local -a fstarts=()
        m=${#args[@]}; j=0
        # Leading options precede the start paths; -H and -L follow symlinks.
        while [ "$j" -lt "$m" ]; do
          case "${args[$j]}" in
            -*[HL]*) ffollow=1 ;;
            -*) ;;
            *) break ;;
          esac
          j=$((j + 1))
        done
        while [ "$j" -lt "$m" ]; do
          case "${args[$j]}" in -*|"("|")"|"!"|"\\("|"\\)"|"\\!") break ;; esac
          fl_find_root "${args[$j]}"
          [ "$FL_ROOT_IN" = 1 ] || fin=0
          [ "$FL_ROOT_TMP" = 1 ] || fchmod=0
          fstarts+=("${args[$j]}")
          nstart=$((nstart + 1)); j=$((j + 1))
        done
        if [ "$nstart" -eq 0 ]; then
          fl_find_root "."
          [ "$FL_ROOT_IN" = 1 ] || fin=0
          [ "$FL_ROOT_TMP" = 1 ] || fchmod=0
          fstarts+=(".")
        fi
        FL_DEL_OK=0
        for a in "${args[@]}"; do
          if [ "${a//\\/}" = "-delete" ]; then
            [ "$FL_LINKED" = 1 ] && { _blk=1; _why="find -delete: $FL_LN_WHY"; return; }
            [ "$FL_CHDIR" = 1 ] && { _blk=1; _why="find -delete: $FL_CD_WHY"; return; }
            FL_RDEL=1
            if fl_delete_ok find "${fstarts[@]}"; then FL_DEL_OK=1
            else _blk=1; _why="find -delete: $FL_DEL_WHY"; return; fi
            break
          fi
        done
        fl_find_tail "$fchmod" "${args[@]}"
        FL_DEL_OK=0
        [ "$_blk" = 1 ] && return
        if [ "$FT_EXEC" = 1 ] && { [ "$fin" = 0 ] || [ "$ffollow" = 1 ]; }; then
          _blk=1; _why="find -exec outside the tree"; return
        fi ;;
      -*)
        # The lexer splits `find … \; -exec …` (or `\; -o -exec …`) at the
        # `;`, so the rest of the find arrives as its own command whose name
        # is a find primary. Its start paths are not visible here, so chmod is
        # never allowed, and the segment must carry its own -type f/-type d.
        FL_DEL_OK=0
        fl_find_tail 0 "$name" "${args[@]}" ;;
      cd|pushd|popd)
        [ "$FL_RDEL" = 1 ] && { _blk=1; _why="$name: $FL_CD_WHY"; return; }
        FL_CHDIR=1 ;;
      ln)
        [ "$FL_RDEL" = 1 ] && { _blk=1; _why="ln: $FL_LN_WHY"; return; }
        FL_LINKED=1
        # Linking to a verb binary mints an alias that no later name check could see.
        for a in "${args[@]}"; do
          fl_elev_verb "$a"
          [ -n "$FL_VERB" ] || continue
          fl_elevate link "" "$FL_VERB"
          [ "$_blk" = 1 ] && return
        done ;;
      chmod)
        for a in "${args[@]}"; do
          case "$a" in 777|0777) _blk=1; _why="privileged/destructive"; return ;; esac
        done ;;
      dd)
        for a in "${args[@]}"; do
          case "$a" in if=/dev/zero) _blk=1; _why="privileged/destructive"; return ;; esac
        done ;;
      sh|bash|zsh|dash|ksh)
        # `sh -c "rm -rf …"` hides a whole program inside one word. D8/D9: a
        # classifier that stops at the outer vector sees `sh`, `-c` and some
        # prose-shaped word, and the floor is disarmed. Classify the blob.
        # Option words between -c and the script (`-c -- "…"`, `-c -e "…"`, `-c -o x "…"`)
        # are still options: the script is the first word after them.
        local sh_dd=0 sh_skip=0
        for a in "${args[@]}"; do
          if [ "$seen_c" = 1 ]; then
            if [ "$sh_skip" = 1 ]; then sh_skip=0; continue; fi
            if [ "$sh_dd" = 0 ] && fl_word "$a"; then
              case "$a" in
                --) sh_dd=1; continue ;;
                -o|+o) sh_skip=1; continue ;;
                -*|+*) continue ;;
              esac
            fi
            fl_classify "$a" $((FL_DEPTH + 1)); return
          fi
          case "$a" in -c|-[!-]*c*) seen_c=1 ;; esac
        done ;;
      eval)
        # `eval "rm -rf /"` builds its program out of its own arguments. The
        # outer vector shows `eval` and one prose-shaped word, which disarms a
        # classifier that stops there exactly as `sh -c` does.
        # `eval -- "…"`: the leading -- ends eval's options and is not part of the program.
        local joined="" ev_i=0
        [ "${args[0]:-}" = "--" ] && ev_i=1
        for a in "${args[@]:$ev_i}"; do joined="${joined:+$joined }$a"; done
        [ -n "$joined" ] && fl_classify "$joined" $((FL_DEPTH + 1))
        return ;;
      echo|printf)
        # What a producer prints becomes a program only if the next stage of
        # the pipeline is a shell — the branch above decides that. Printing on
        # its own is not an offence, so `echo 'rm -rf is denied'` stays allowed.
        for a in "${args[@]}"; do
          case "$a" in -*) continue ;; esac
          FL_PIPE_SRC="${FL_PIPE_SRC:+$FL_PIPE_SRC }$a"
        done ;;
      curl|wget)
        # A later local command is a download-then-exec only if a file was
        # written: wget always; curl unless every flag is on the stdout-only
        # allowlist; a redirect or a process substitution anywhere in the
        # command. Later stages of its pipeline are judged at the top of
        # fl_check_cmd.
        FL_NET=1
        fl_dl_words_ok "${args[@]}" || FL_TWO=0
        if [ "$name" = wget ] || [ "$FL_WROTE" = 1 ] || [ "$FL_PROCSUB" = 1 ] \
           || ! fl_curl_stdout_only "${args[@]}"; then
          FL_NET_FILE=1
          if [ "$FL_WROTE" = 1 ] || [ "$FL_PROCSUB" = 1 ] \
             || ! fl_data_download "$name" "${args[@]}"; then
            FL_NET_DATA=0
          else
            FL_DL_NEXT=1
          fi
        fi
        FL_NET_PIPE=1 ;;
      ssh|scp|sftp)
        local sc; local -a SSH_CODE=()
        ssh_code_values "$name" "${args[@]}"
        for sc in "${SSH_CODE[@]}"; do
          fl_classify "$sc" $((FL_DEPTH + 1))
          [ "$_blk" = 1 ] && return
        done ;;
    esac
  }

  # fl_classify <command-string> <depth> — lex it, split it into simple
  # commands, and hand each to fl_check_cmd with the separator that preceded
  # it. All state is local, so the recursion below cannot clobber its caller.
  fl_classify() {
    local src="$1" FL_DEPTH="${2:-0}" FL_NET=0 FL_NET_FILE=0 FL_WROTE=0 FL_PIPE_SRC=""
    local FL_PROCSUB=0 FL_NET_PIPE=0 FL_NET_DATA=1 FL_DL_NEXT=0 FL_TWO=0
    local -a FL_DATA_TARGETS=()
    [ -z "$src" ] && return
    [[ "$src" == *'<('* || "$src" == *'>('* ]] && FL_PROCSUB=1
    # Same fail-CLOSED requirement as scan_rw's cap above, and for the same
    # reason: this call only exists because an eval/`sh -c`/pipe-to-shell
    # payload one level up asked to descend past FL_MAXDEPTH. SEC-P1-4a's
    # scan_rw denies most such chains before fl_classify ever sees them, but
    # a heredoc fed to an interpreter (`bash <<SH ... eval ... SH`) recurses
    # through fl_classify's OWN heredoc-code path independently of 4a, so
    # this cap has to fail closed on its own merits, not rely on being
    # shadowed by the other floor.
    if [ "$FL_DEPTH" -gt "$FL_MAXDEPTH" ]; then
      _blk=1; _why="destructive-command recursion exceeded depth limit ($FL_MAXDEPTH)"
      return
    fi
    local stripped code tok sep="" redir=0 amp=0 wv pw po pc
    local -a toks words=()

    # A heredoc fed to cat or `git commit -F -` is DATA and is dropped — that
    # body is exactly the P3 false positive. One fed to an interpreter is the
    # program; HEREDOC_CODE_AWK emits only those, and they are classified
    # after the outer command so `bash <<SH … rm -rf … SH` is not a bypass.
    code=$(printf '%s\n' "$src" | awk "$HEREDOC_CODE_AWK")
    stripped=$(printf '%s\n' "$src" | awk "$HEREDOC_STRIP_AWK")
    # Command/process substitution payloads are commands in their own right,
    # exactly as scan_rw treats them; cmdsub_scan is called directly (never via
    # $(...)) so payload newlines survive.
    local CMDSUB_ERASED=""
    local -a CMDSUB_PAYLOADS=()
    cmdsub_scan "$stripped"
    local -a pretoks=()
    if [ "${#CMDSUB_PAYLOADS[@]}" -gt 0 ]; then
      while IFS= read -r _ln || [ -n "$_ln" ]; do pretoks+=("$_ln"); done \
        < <(printf '%s\n' "$stripped" | awk -v oldlex="$(tr_oldlex_flag "$src")" "$TOKENIZE_AWK")
      pretoks=("${pretoks[@]//$'\001'/$'\n'}")
    fi
    if [ "${#pretoks[@]}" -gt 0 ] && fl_blind_delete "${pretoks[@]}"; then
      _blk=1; _why="recursive delete whose operands come from a substitution cannot be checked; name the paths literally or use python3 execution/safe_delete.py"
      return
    fi
    stripped="$CMDSUB_ERASED"
    local csp
    for csp in "${CMDSUB_PAYLOADS[@]}"; do
      fl_classify "$csp" $((FL_DEPTH + 1))
      [ "$_blk" = 1 ] && return
    done
    toks=(); while IFS= read -r _ln || [ -n "$_ln" ]; do toks+=("$_ln"); done \
      < <(printf '%s\n' "$stripped" | awk -v oldlex="$(tr_oldlex_flag "$src")" "$TOKENIZE_AWK")
    toks=("${toks[@]//$'\001'/$'\n'}")

    # The data relaxations (curl | script, data download then script) apply only
    # to a top-level command that is EXACTLY two simple commands and nothing
    # else: no heredoc program, no substitution payload, no command before,
    # between or after, so no earlier `ln -s` can alias a path the hook judges.
    local ncmd=0 tw=0
    for tok in "${toks[@]}"; do
      case "$tok" in
        "OP:;"|"OP:&&"|"OP:||"|"OP:|"|"OP:NL") [ "$tw" = 1 ] && ncmd=$((ncmd + 1)); tw=0 ;;
        W:*) tw=1 ;;
      esac
    done
    [ "$tw" = 1 ] && ncmd=$((ncmd + 1))
    # The count above only knows the separators the lexer knows. A bare `&`,
    # `|&`, a group, a redirect or a backtick can hide a command from it, so the
    # raw text must hold none of them.
    local rawsep="${src//&&/}"
    [ "$ncmd" -eq 2 ] && [ "$FL_DEPTH" -eq 0 ] && [ -z "$code" ] \
      && [ "${#CMDSUB_PAYLOADS[@]}" -eq 0 ] \
      && [[ "$rawsep" != *[\&\(\)\{\}\<\>\`\$\~\\\*\?\[]* ]] && FL_TWO=1

    for tok in "${toks[@]}"; do
      # A lone `&` backgrounds the command before it and starts the next one, exactly as `;`
      # does -- except `&> file`, where the next token is the redirect.
      if [ "$amp" = 1 ]; then
        amp=0
        case "$tok" in
          "OP:>"|"OP:>>") ;;
          *)
            fl_check_cmd "$sep" "${words[@]}"
            [ "$_blk" = 1 ] && return
            sep=";"; words=(); redir=0; FL_WROTE=0 ;;
        esac
      fi
      case "$tok" in
        "OP:;"|"OP:&&"|"OP:||"|"OP:|"|"OP:NL")
          fl_check_cmd "$sep" "${words[@]}"
          [ "$_blk" = 1 ] && return
          case "$tok" in
            "OP:&&") sep="&&" ;;
            "OP:||") sep="||" ;;
            "OP:|")  sep="|" ;;
            *)       sep=";" ;;
          esac
          words=(); redir=0; FL_WROTE=0 ;;
        "OP:>"|"OP:>>") redir=2 ;;
        "OP:<"|"OP:<<") redir=1 ;;
        W:*)
          # `|&` is a pipe: the lexer leaves its `&` as a word of its own, which
          # would otherwise be taken for the next command's name.
          [ "${tok#W:}" = "&" ] && [ "$sep" = "|" ] && [ "${#words[@]}" -eq 0 ] && continue
          if [ "$redir" = 2 ]; then
            # An output redirect writes a file unless it is /dev/null or an
            # fd duplication (2>&1, >&-).
            case "${tok#W:}" in /dev/null|"&"[0-9]|"&-") ;; *) FL_WROTE=1 ;; esac
            redir=0
          elif [ "$redir" = 1 ]; then redir=0
          else
            wv="${tok#W:}"
            # `(rm -rf .git)` and `rm -rf .git&`: the lexer glues a closing paren or a
            # backgrounding `&` to the last word. Peel them so the operand is judged bare;
            # a `)` closing a `(` inside the word (`$((1))`) stays.
            pw=""
            while [ "$pw" != "$wv" ]; do
              pw="$wv"
              [[ "$wv" == ?*"&" ]] && { wv="${wv%&}"; amp=1; }
              po="${wv//[!(]/}"; pc="${wv//[!)]/}"
              [[ "$wv" == ?*")" ]] && [ "${#pc}" -gt "${#po}" ] && wv="${wv%)}"
            done
            if [ "$wv" = "&" ]; then amp=1
            elif [[ "$wv" == "&"[!0-9\&\>-]* ]]; then
              # `ls &rm -rf /`: the lexer glued the next command to the ampersand.
              fl_check_cmd "$sep" "${words[@]}"
              [ "$_blk" = 1 ] && return
              sep=";"; redir=0; FL_WROTE=0; words=("${wv#&}")
            else words+=("$wv"); fi
          fi ;;
      esac
    done
    fl_check_cmd "$sep" "${words[@]}"
    [ "$_blk" = 1 ] && return
    [ -n "$code" ] && fl_classify "$code" $((FL_DEPTH + 1))
  }

  fl_classify "$COMMAND" 0
  [ "$_blk" = 1 ] && {
    floor_log_denial "command denied at all levels ($_why)"
    echo "⛔ AUTONOMY FLOOR: command denied at all levels ($_why)" >&2
    case "$_why" in
      "curl/wget piped to shell"|"download-then-exec")
        echo "   To run it anyway, ask the operator: python3 execution/escalate.py request --kind command --scope curl-sh --reason '<why>' (a bare command, then raise the AskUserQuestion it prints)." >&2
        echo "   Allowed instead: pipe to jq or python3 -I -m json.tool, or download with curl -o <file>.json and parse it in a separate Bash call." >&2 ;;
    esac
    exit 2
  }
  # A permitted elevation is audited only now that the whole command is allowed; an
  # audit line that cannot be written turns the permit into a deny.
  permit_flush_audit || {
    floor_log_denial "permitted elevation denied: audit log not writable"
    echo "⛔ AUTONOMY FLOOR: elevation denied, audit log (.agent/memory/project/privileged_command_audit.log) is not writable" >&2
    exit 2
  }
fi

# ── Off: block all writes and shell ──────────────────────────────────────────
if [ "$LEVEL" = "off" ]; then
  case "$TOOL" in
    Write|Edit|Bash)
      echo "⛔ AUTONOMY OFF: $TOOL requires explicit confirmation (level=off)" >&2
      exit 2 ;;
  esac
fi

# ── Low: restrict writes to memory dirs only ─────────────────────────────────
if [ "$LEVEL" = "low" ]; then
  if [ "$TOOL" = "Write" ] || [ "$TOOL" = "Edit" ]; then
    case "$FILE_PATH" in
      */.agent/memory/scratch/*|*/.agent/memory/project/*)
        exit 0 ;;
      *)
        echo "⛔ AUTONOMY LOW: write to '$FILE_PATH' requires confirmation" >&2
        exit 2 ;;
    esac
  fi
fi

# ── Low: Bash shell_allowlist gate ───────────────────────────────────────────
# Source of truth: .agent/autonomy_matrix.json → matrix.low.shell_allowlist
# Inserted after the level=low Write/Edit block, before the level=medium block.
# Empty COMMAND falls through (fail-open) — we cannot determine intent.
# Use bash case for speed (no python3 startup per PreToolUse rule).
if [ "$LEVEL" = "low" ] && [ "$TOOL" = "Bash" ]; then
  if [ -z "$COMMAND" ]; then exit 0; fi
  # Block shell metacharacter chaining — prevents "ls; curl evil.com" style bypass
  case "$COMMAND" in
    *"&&"*|*"||"*|*"; "*|*$'\n'*)
      echo "⛔ AUTONOMY LOW: shell chaining not allowed at level=low" >&2
      exit 2 ;;
  esac
  # Block find -exec and find -delete escapes
  case "$COMMAND" in
    find*-exec*|find*-delete*|find*--exec*)
      echo "⛔ AUTONOMY LOW: find -exec/-delete not allowed at level=low" >&2
      exit 2 ;;
  esac
  case "$COMMAND" in
    ls*|cat*|grep*|make*|python3*|bash*|echo*|pwd|\
    "git status"*|"git diff"*|"git log"*|"git show"*|"git branch"*|\
    "gh issue"*|"gh api"*|"gh repo"*|\
    jq*|wc*|head*|tail*|sort*|uniq*|awk*|\
    "sed -n "*|"sed -e "*|"sed -f "*|\
    find*|test*|printf*|date*|\
    basename*|dirname*|which*|type*)
      exit 0 ;;
    *)
      echo "⛔ AUTONOMY LOW: Bash command not in allowlist: ${COMMAND:0:60}" >&2
      exit 2 ;;
  esac
fi

# ── Medium: protect infrastructure files ─────────────────────────────────────
# .gemini/policies/* is protected at medium — level=high agents may update it.
if [ "$LEVEL" = "medium" ]; then
  if [ "$TOOL" = "Write" ] || [ "$TOOL" = "Edit" ]; then
    case "$FILE_PATH" in
      */.agent/rules/_core/*|*/.gemini/policies/*|*/.claude/settings.json|*/Makefile)
        echo "⛔ AUTONOMY MEDIUM: '$FILE_PATH' is protected infrastructure (level=medium)" >&2
        exit 2 ;;
    esac
  fi
fi

# ── Operator permit: allow decisions ──────────────────────────────────────────
# Every floor check has passed. A command the permit admitted, or a path that a live path grant
# covers entirely, gets an explicit allow so Claude Code's own classifier does not re-block what
# the operator granted. Anything else stays silent, exactly as before.
permit_finalize

# ── cd-chain auto-allow ───────────────────────────────────────────────────────
# Claude Code's own permission engine cannot statically resolve a cd-chained
# Bash command (`cd DIR && cmd`) and falls back to a manual approval ask even
# under bypassPermissions whenever a Read()/Write() deny rule exists in
# settings.json (upstream anthropics/claude-code#20085, #37621, #4956) --
# sandbox.md calls this out as "the single most common source of
# interruptions during autonomous work." We already resolve DIR correctly
# through expand_target()/path_in_project() (F28, lib/target_resolve.sh) for
# the read/write floor checks above; this tells Claude Code's engine about
# that resolution instead of leaving it to re-ask a question we already
# answered. A PreToolUse hook returning permissionDecision:"allow" is a
# native, documented Claude Code mechanism -- not a custom permission engine.
#
# Scope, deliberately narrow: only a literal `cd DIR && ...` / `cd DIR; ...`
# shape, where DIR resolves inside TR_PROJECT_ROOT and is not floor-protected.
# DIR containing a variable, command substitution, or glob is left alone (it
# cannot be resolved safely, so it must still get Claude Code's normal
# ask/deny), and so is any DIR that resolves outside the project root --
# leaving the work folder still prompts, exactly as it should.
if [ "$TOOL" = "Bash" ] && [[ "$COMMAND" =~ ^cd[[:space:]]+([^\&\;\|$'\n']+)[\ \t]*(\&\&|\;|$'\n') ]]; then
  _cd_target="${BASH_REMATCH[1]}"
  _cd_target="${_cd_target%\"}"; _cd_target="${_cd_target#\"}"
  _cd_target="${_cd_target%\'}"; _cd_target="${_cd_target#\'}"
  _cd_target="${_cd_target%"${_cd_target##*[! ]}"}"
  case "$_cd_target" in
    *'$'*|*'`'*|*'*'*|*'?'*|*'['*) ;;  # unresolvable -- fall through unchanged
    *)
      _cd_resolved="$(expand_target "$_cd_target")"
      # floor_glob_match's globs require a path segment AFTER the protected
      # dir (e.g. */execution/hooks/*), so cd'ing to the bare directory
      # itself would not match. Testing "$_cd_resolved/" too catches that.
      if path_in_project "$_cd_resolved" \
        && ! floor_glob_match "$_cd_resolved" \
        && ! floor_glob_match "$_cd_resolved/"; then
        printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"cd target resolves inside the project root and is not floor-protected"}}'
        exit 0
      fi
      ;;
  esac
fi

# ── All other cases: allow ────────────────────────────────────────────────────
exit 0

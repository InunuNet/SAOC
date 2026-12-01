#!/usr/bin/env bash
# grok_qa_test.sh - contract for execution/grok_qa.sh and the grok pairing in qa.sh, driven by a
# stub `grok` binary on PATH (no network, no quota). Sandbox: .tmp/sandbox/grok-qa/.
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN="$REPO/.tmp/sandbox/grok-qa"
GROK_QA="$REPO/execution/grok_qa.sh"
QA_SH="$REPO/execution/qa.sh"
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$3] got [$2]"; fails=$((fails + 1)); fi; }

python3 "$REPO/execution/safe_delete.py" "$RUN" >/dev/null 2>&1 || true
mkdir -p "$RUN/bin"
cat > "$RUN/bin/grok" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$STUB_GROK_LOG"
case "${STUB_GROK_MODE:-pass}" in
    pass) echo PASS ;;
    fail) printf 'FAIL\nfoo.c:1 broken\n' ;;
    junk) echo "looks fine to me" ;;
    ansi) printf '\033[1mPASS\033[0m\n' ;;
    md) printf 'Verdict follows.\n**FAIL**\nx.c:2 bad\n' ;;
    mixed) printf 'FAIL: tests broke\nChecklist\nPass\n' ;;
    pvf) printf 'PASS\nx.c:1 FAIL\n**FAIL**\n' ;;
    under) printf 'PASS\nFinding: __FAIL__\n' ;;
    empty) ;;
    limit) echo "You have hit your usage limit" >&2; exit 1 ;;
    crash) echo boom >&2; exit 3 ;;
esac
STUB
chmod +x "$RUN/bin/grok"
export STUB_GROK_LOG="$RUN/grok.log"
export PATH="$RUN/bin:$PATH"
: > "$STUB_GROK_LOG"

run() { STUB_GROK_MODE="$1" bash "$GROK_QA" "${@:2}" 2>"$RUN/err" >"$RUN/out" < /dev/null; echo $?; }

check "PASS exit"        "$(run pass 'review this')" 0
check "PASS line 1"      "$(head -n1 "$RUN/out")" PASS
check "FAIL exit"        "$(run fail 'review this')" 1
check "FAIL line 1"      "$(head -n1 "$RUN/out")" FAIL
check "FAIL findings"    "$(sed -n 2p "$RUN/out")" "foo.c:1 broken"
check "junk fail-safe"   "$(run junk 'review this')" 1
check "junk line 1"      "$(head -n1 "$RUN/out")" FAIL
check "ansi PASS"        "$(run ansi 'review this')" 0
check "md preamble FAIL" "$(run md 'review this')" 1
check "md line 1"        "$(head -n1 "$RUN/out")" FAIL
check "md findings"      "$(sed -n 2p "$RUN/out")" "x.c:2 bad"
check "mixed -> FAIL"    "$(run mixed 'review this')" 1
check "mixed line 1"     "$(head -n1 "$RUN/out")" FAIL
check "PASS then FAIL"   "$(run pvf 'review this')" 1
check "underscore FAIL veto" "$(run under 'review this')" 1
check "empty fail-safe"  "$(run empty 'review this')" 1
check "limit -> 2"       "$(run limit 'review this')" 2
check "limit stdout"     "$(wc -c < "$RUN/out" | tr -d ' ')" 0
check "crash fail-safe"  "$(run crash 'review this')" 1
check "no input -> 2"    "$(STUB_GROK_MODE=pass bash "$GROK_QA" </dev/null >/dev/null 2>&1; echo $?)" 2
check "std model"        "$(grep -c -- '--model grok-4.7-build-fast' "$STUB_GROK_LOG" | tr -d ' ' | sed 's/^[1-9].*/yes/')" yes
check "read-only flags"  "$(grep -c -- '--permission-mode plan --no-memory --no-subagents -p' "$STUB_GROK_LOG" | sed 's/^[1-9].*/yes/')" yes
: > "$STUB_GROK_LOG"; run pass --apex 'review this' >/dev/null
check "apex model"       "$(grep -c -- '--model grok-4.7 ' "$STUB_GROK_LOG")" 1
check "evidence in prompt" "$(run pass --evidence 'echo EVID-XYZ' 'review this' >/dev/null; grep -c 'EVID-XYZ' "$STUB_GROK_LOG" | sed 's/^[1-9].*/yes/')" yes

# qa.sh pairing: QA_PAIR=grok,claude with a stub claude wrapper; grok must be reachable and ledgered.
cat > "$RUN/claude_stub.sh" <<'STUB'
#!/usr/bin/env bash
echo PASS
STUB
export QA_CLAUDE_BIN="$RUN/claude_stub.sh" ATHANOR_DISPATCH_LEDGER="$RUN/ledger.jsonl" QA_LOG_DIR="$RUN/qalogs"
mkdir -p "$QA_LOG_DIR"
out1="$(STUB_GROK_MODE=pass QA_PAIR=grok,claude bash "$QA_SH" 'review this' 2>/dev/null)"
out2="$(STUB_GROK_MODE=pass QA_PAIR=grok,claude bash "$QA_SH" 'review this' 2>/dev/null)"
check "qa.sh pair alternates" "$(printf '%s\n%s\n' "$out1" "$out2" | grep -c -E '^(grok|claude): PASS$')" 2
check "qa.sh ledger has grok" "$(grep -c '"provider": *"grok"' "$ATHANOR_DISPATCH_LEDGER" | sed 's/^[1-9].*/yes/')" yes
check "qa.sh grok lead pair"  "$(STUB_GROK_MODE=pass ATHANOR_PROVIDER=grok bash "$QA_SH" 'review this' 2>/dev/null | sed -n 2p | sed 's/:.*//' | grep -c -E '^(claude|codex)$')" 1
check "qa.sh bad QA_PAIR"     "$(QA_PAIR=grok,nope bash "$QA_SH" 'x' >/dev/null 2>&1; echo $?)" 2

if [ "$fails" -eq 0 ]; then echo "PASS: grok_qa.sh contract and qa.sh grok pairing"; exit 0; fi
echo "FAIL: $fails check(s)"; exit 1

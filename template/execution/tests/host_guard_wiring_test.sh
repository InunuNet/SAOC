#!/usr/bin/env bash
# Golden test for host-guard F2: the harness runners go through execution/host_guard.py (#1527).
# Usage: bash execution/tests/host_guard_wiring_test.sh {heartbeat|qa_wrappers|gate_wait|rule}
set -u
SB=.tmp/sandbox/host-guard-wiring
OK='{"swap_pct": 10, "pressure": "normal", "disk_free_gb": 500}'
BAD='{"swap_pct": 95, "pressure": "warn", "disk_free_gb": 500}'
fails=0
f() { echo "FAIL: $*"; fails=$((fails + 1)); }
python3 execution/safe_delete.py "$SB" >/dev/null 2>&1
mkdir -p "$SB/locks"
export ATHANOR_LOCKS_DIR="$SB/locks"

case "${1:-}" in
heartbeat)
    # heavy by default: under swap pressure with no wait it refuses and never runs the command
    ATHANOR_GUARD_FAKE="$BAD" ATHANOR_GUARD_WAIT=0 bash execution/heartbeat_wrap.sh \
        touch "$SB/ran" >"$SB/out" 2>&1
    rc=$?
    [ "$rc" = 75 ] || f "heartbeat_wrap under pressure exit $rc, want 75: $(head -c 300 "$SB/out")"
    [ -e "$SB/ran" ] && f "heartbeat_wrap ran the command despite the refusal"
    # healthy: runs, passes the exit code through, holds a build slot while running
    ATHANOR_GUARD_FAKE="$OK" ATHANOR_MAX_HEAVY_BUILDS=1 bash execution/heartbeat_wrap.sh \
        sh -c 'sleep 3; exit 5' >"$SB/out1" 2>&1 &
    hb=$!
    sleep 1.5
    ATHANOR_GUARD_FAKE="$OK" ATHANOR_MAX_HEAVY_BUILDS=1 python3 execution/host_guard.py run \
        --heavy --wait 0 -- true >"$SB/out2" 2>&1
    rc2=$?
    wait "$hb"; rc1=$?
    [ "$rc1" = 5 ] || f "heartbeat_wrap exit code not passed through: $rc1"
    [ "$rc2" = 75 ] || f "heartbeat_wrap did not hold a build slot (second heavy run exit $rc2)" ;;
qa_wrappers)
    # with_timeout and the evidence timeouts must go through host_guard (group kill without GNU timeout)
    for s in qa.sh agy_qa.sh codex_qa.sh claude_qa.sh grok_qa.sh; do
        grep -q 'host_guard.py run --timeout' "execution/$s" || f "$s does not use host_guard.py run --timeout"
        if grep -nE '(^|[[:space:];&|(])g?timeout "\$' "execution/$s" | grep -v '^\s*#' | grep -q .; then
            f "$s still calls bare timeout/gtimeout: $(grep -nE '(^|[[:space:];&|(])g?timeout "\$' "execution/$s" | head -2)"
        fi
        cmp -s "execution/$s" "template/execution/$s" || f "template twin of $s differs"
    done
    # behaviour: the qa.sh with_timeout kills the grandchild on expiry
    fn=$(sed -n '/^with_timeout() {/,/^}/p' execution/qa.sh)
    [ -n "$fn" ] || f "qa.sh has no with_timeout()"
    bash -c "$fn"'
        with_timeout 2 sh -c "sleep 300 & echo \$! > '"$SB"'/gc.pid; wait"' >/dev/null 2>&1
    rc=$?
    [ "$rc" = 124 ] || f "qa.sh with_timeout exit $rc, want 124"
    gc=$(cat "$SB/gc.pid" 2>/dev/null)
    sleep 1
    if [ -n "$gc" ] && kill -0 "$gc" 2>/dev/null; then
        kill -9 "$gc"; f "qa.sh with_timeout left grandchild $gc alive"
    fi ;;
gate_wait)
    cat > "$SB/c.yaml" <<'EOF'
schema: athanor.contract/v1
slug: host-guard-probe
goal: probe that contract.py gate consults the host guard before each check and still runs it.
created_at: '2026-11-24'
features:
  - id: F1
    name: probe
    status: pending
assertions:
  phase: 4
  checks:
    - id: A1
      description: trivially true probe check
      command: "true"
EOF
    ATHANOR_GUARD_FAKE="$BAD" ATHANOR_GUARD_GATE_WAIT=0 python3 execution/contract.py gate "$SB/c.yaml" >"$SB/g1" 2>&1
    rc=$?
    [ "$rc" = 0 ] || f "gate under pressure must still run and pass, exit $rc: $(tail -5 "$SB/g1")"
    grep -qi 'host_guard' "$SB/g1" && grep -q 'WARN' "$SB/g1" || f "gate under pressure printed no host_guard WARN"
    ATHANOR_GUARD_FAKE="$OK" python3 execution/contract.py gate "$SB/c.yaml" >"$SB/g2" 2>&1
    rc=$?
    [ "$rc" = 0 ] || f "healthy gate exit $rc"
    grep -qi 'host_guard' "$SB/g2" && f "healthy gate should not mention host_guard"
    # a gate inside a gate check must not wait again (apex QA round 4): outer waits 5 s, inner must WARN, not wait
    cat > "$SB/outer.yaml" <<EOF
schema: athanor.contract/v1
slug: host-guard-probe-outer
goal: probe that a nested contract.py gate inherits the spent host-guard wait budget instead of waiting again.
created_at: '2026-11-24'
features:
  - id: F1
    name: probe
    status: pending
assertions:
  phase: 4
  checks:
    - id: A1
      description: nested gate under pressure
      command: python3 execution/contract.py gate $SB/c.yaml
EOF
    t0=$(date +%s)
    ATHANOR_GUARD_FAKE="$BAD" ATHANOR_GUARD_GATE_WAIT=5 python3 execution/contract.py gate "$SB/outer.yaml" --timeout-seconds 4 >"$SB/g3" 2>&1
    rc=$?; took=$(( $(date +%s) - t0 ))
    [ "$rc" = 0 ] || f "nested gate under pressure exit $rc (inner waited again?): $(tail -5 "$SB/g3")"
    [ "$took" -le 12 ] || f "nested gate took ${took}s"
    cmp -s execution/contract.py template/execution/contract.py || f "template twin of contract.py differs" ;;
rule)
    # .claude/rules is derived in each project (update_template DERIVED_DIRS); template ships _core only
    for p in .agent/rules/_core/heavy-work.md .claude/rules/heavy-work.md template/.agent/rules/_core/heavy-work.md; do
        [ -s "$p" ] || { f "missing $p"; continue; }
        grep -q 'host_guard.py run --heavy' "$p" || f "$p does not name host_guard.py run --heavy"
        [ "$(wc -l < "$p")" -le 14 ] || f "$p longer than 14 lines"
    done
    grep -q 'host_guard.py run --heavy' execution/heartbeat_wrap.sh || f "heartbeat_wrap.sh not routed through host_guard"
    cmp -s execution/heartbeat_wrap.sh template/execution/heartbeat_wrap.sh || f "heartbeat_wrap twin differs"
    python3 execution/delivery_manifest.py >"$SB/dm" 2>&1 || f "delivery_manifest.py fails: $(tail -3 "$SB/dm")"
    grep -q '"heavy-work"' .agent/rules/manifest.json || f "heavy-work not declared in .agent/rules/manifest.json"
    cmp -s .agent/rules/manifest.json template/.agent/rules/manifest.json || f "rules manifest twin differs"
    cmp -s execution/tests/host_guard_wiring_test.sh template/execution/tests/host_guard_wiring_test.sh || f "test twin differs" ;;
*) echo "usage: $0 {heartbeat|qa_wrappers|gate_wait|rule}"; exit 2 ;;
esac
python3 execution/safe_delete.py "$SB" >/dev/null 2>&1
[ "$fails" = 0 ] && echo "PASS: $1" || { echo "$fails failure(s)"; exit 1; }

#!/usr/bin/env bash
# Golden entry for host-guard F4 (credential escalation, Brad 2026-11-25): the operator can grant
# a bounded, logged, expiring escalation for a credential path with one Grant/Deny, honoured for
# Bash and Read. Every arm runs in a sandbox project with a fake HOME (no real credential is read):
# the cases live in check_credential_grant.py, built on the sandbox of
# .agent/memory/project/specs/privileged-command-permit/goldens/check_escalate_flow.py.
# Usage: bash execution/tests/escalate_credential_test.sh {request|denied|granted|hard|audit|twins}
set -u
case "${1:-}" in
request|denied|granted|hard|audit)
    exec python3 .agent/memory/project/specs/host-guard/goldens/check_credential_grant.py "$1" ;;
twins)
    fails=0
    for f in execution/hooks/check_autonomy.sh execution/hooks/lib/privilege_permit.py \
             execution/escalate.py execution/tests/escalate_credential_test.sh; do
        cmp -s "$f" "template/$f" || { echo "FAIL: template twin of $f differs"; fails=$((fails + 1)); }
    done
    python3 .agent/memory/project/specs/privileged-command-permit/goldens/check_escalate_flow.py \
        >.tmp/sandbox/f4-flow.out 2>&1 || { echo "FAIL: check_escalate_flow.py: $(tail -5 .tmp/sandbox/f4-flow.out)"; fails=$((fails + 1)); }
    python3 .agent/memory/project/specs/escalate-usability/goldens/check_escalate_usability.py \
        >.tmp/sandbox/f4-usab.out 2>&1 || { echo "FAIL: check_escalate_usability.py: $(tail -5 .tmp/sandbox/f4-usab.out)"; fails=$((fails + 1)); }
    rm -f .tmp/sandbox/f4-flow.out .tmp/sandbox/f4-usab.out
    [ "$fails" = 0 ] && echo "PASS: twins" || { echo "$fails failure(s)"; exit 1; } ;;
*) echo "usage: $0 {request|denied|granted|hard|audit|twins}"; exit 2 ;;
esac

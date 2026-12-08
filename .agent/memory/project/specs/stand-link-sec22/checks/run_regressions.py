#!/usr/bin/env python3
"""SEC-22 regression set (spec stand-link-sec22). Every existing stand-payment check that PASSES on
main at db47b7fac, run serially, each in its own process group and killed whole on timeout. None of
them builds, starts a server or touches the network (checked by reading each file and the harness:
the only child processes are `git grep` and `find`). Exit 0 only when every one passes.

The two checks marked AMENDED re-initiate at once and must be amended by hunk H1/H2 of the spec
(backdate the stored createdAt by 31 minutes between the two initiates); every other line is run
unchanged.

Six stand-payment checks already FAIL on main and are not in this set (spec "Pre-existing"):
check-approval-mints-payment-link-and-resend, check-settlement-sends-both-emails,
check-verification-failure-reference-redaction, check-admin-obtains-url-non-admin-refused,
check-initiate-test-mode, check-issued-in-test-mode-and-limiter.

  python3 .agent/memory/project/specs/stand-link-sec22/checks/run_regressions.py [--repo ROOT]
"""
import argparse
import os
import signal
import subprocess
import sys
from pathlib import Path

TIMEOUT_S = 120

ROUTE_CHECKS = [
    'contracts/checks/vendor-gated-registration-flow-m3/check-initiate-is-transactionally-idempotent.mjs',  # AMENDED
    'contracts/checks/vendor-gated-registration-flow-m3/check-pricing-blocks-then-unblocks-initiate.mjs',
    'contracts/checks/vendor-gated-registration-flow-m3/check-settlement-idempotent-and-guarded.mjs',
    'contracts/checks/vendor-gated-registration-flow-m3/check-token-state-gated-not-snapshot.mjs',
    'contracts/checks/vendor-payment-confirmation/check-failure-isolation.mjs',
    'contracts/checks/vendor-payment-confirmation/check-missing-contact-email.mjs',
    'contracts/checks/vendor-stand-early-bird-pricing/check-refuses-when-cutoff-unavailable.mjs',
    'contracts/checks/vendor-stand-early-bird-pricing/check-timestamp-spoof-cannot-buy-early-bird.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-attempt-reference-fits-ozow-field-limit.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-blank-identity-logs-and-settles.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-confirm-call-ordering.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-error-message-redaction.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-hung-send-does-not-block-sibling-or-ack.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-missing-suffix-notification-rejected.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-not-configured-fails-closed.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-stale-terminal-itn-does-not-poison-fresh-attempt.mjs',  # AMENDED
    'contracts/checks/vendor-stand-payment-confirm-gate/check-transaction-retry-does-not-lose-settlement.mjs',
    'contracts/checks/vendor-stand-payment-confirm-gate/check-unconfirmed-blocks-settlement.mjs',
    'contracts/checks/vendor-stand-return-url/check-initiate-route-urls.mjs',
    'contracts/checks/vendor-stand-sandbox-amount/check-settlement-amounts.mjs',
]

PLAIN_CHECKS = [
    'contracts/checks/vendor-gated-registration-flow-m3/check-only-settlement-writes-stand-order-status.mjs',
    'contracts/checks/vendor-gated-registration-flow-m3/check-stand-payment-token-domain-separation.mjs',
    'lib/live-beta-split/stand-order-standing.test.ts',
    'lib/live-beta-split/payments-qa-stand.test.ts',
    'lib/live-beta-split/payments-qa-stand-itn.test.ts',
    'scripts/checks/regressions/stand-payment-status-check-retry.test.mjs',
    'scripts/checks/regressions/vendor-payment-page-paid-state.test.mjs',
]


def run(repo: Path, rel: str, preload: bool) -> tuple[int, str]:
    env = dict(os.environ)
    if preload:
        env['NODE_OPTIONS'] = f"--require {repo}/contracts/harness/route-runner/preload.cjs"
    cmd = [str(repo / 'node_modules' / '.bin' / 'tsx'), '--tsconfig', str(repo / 'tsconfig.json'), str(repo / rel)]
    proc = subprocess.Popen(cmd, cwd=repo, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, start_new_session=True)
    try:
        out, _ = proc.communicate(timeout=TIMEOUT_S)
        return proc.returncode, out
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        out, _ = proc.communicate(timeout=10)
        return 124, out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--repo', default=str(Path(__file__).resolve().parents[6]))
    repo = Path(parser.parse_args().repo).resolve()
    failed = []
    for rel, preload in [(r, True) for r in ROUTE_CHECKS] + [(r, False) for r in PLAIN_CHECKS]:
        code, out = run(repo, rel, preload)
        print(f"{'PASS' if code == 0 else 'FAIL'} {code} {rel}")
        if code != 0:
            tail = [line for line in out.strip().splitlines() if line.strip()][-6:]
            failed.append((rel, tail))
    if failed:
        print(f'FAIL: {len(failed)} regression(s)')
        for rel, tail in failed:
            print(f'  - {rel}')
            for line in tail:
                print(f'      {line[:300]}')
        return 1
    print(f'PASS: {len(ROUTE_CHECKS) + len(PLAIN_CHECKS)} stand-payment regressions')
    return 0


if __name__ == '__main__':
    sys.exit(main())

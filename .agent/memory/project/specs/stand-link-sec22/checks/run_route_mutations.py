#!/usr/bin/env python3
"""Handler-level negative verification for the QA r1 fixes of PR #379 (spec stand-link-sec22).

The golden mutants (run_mutations.py) cover the pure module. These cover the wiring in the real
handler, the initiate route and the route-runner Firestore fixture: each mutation is applied to the
repo file, the named route checks must exit 1, and the file is restored byte for byte (also on
error). Serial, one worker, each check in its own process group and killed whole on timeout. No
build, no server, no network.

  python3 .agent/memory/project/specs/stand-link-sec22/checks/run_route_mutations.py [--repo ROOT]
"""
import argparse
import os
import signal
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TIMEOUT_S = 180
ROUTES = 'routes'
SETTLE = 'contracts/checks/vendor-gated-registration-flow-m3/check-settlement-idempotent-and-guarded.mjs'
INIT_IDEM = 'contracts/checks/vendor-gated-registration-flow-m3/check-initiate-is-transactionally-idempotent.mjs'
NOTIF = 'lib/vendor-stand-payment-notification.ts'
INIT = 'app/api/vendors/stand-payment/initiate/route.ts'
FIX = 'contracts/harness/route-runner/fixture-firestore.mjs'

WARN_END = "          { vendorSubmissionId, before: preDecision.action, now: decision.action },\n        );\n      }\n"
MUTANTS = [
    ('R1 zero-write return when the decision changed (the r1 bug)', NOTIF, WARN_END,
     WARN_END + "      if (!sameStandPaidDecision(preDecision, decision)) return;\n",
     [(ROUTES, ['--case', 'race']), (SETTLE, [])]),
    ('R2 overflow not written', NOTIF,
     "      transaction.update(standOrderRef, { paymentExceptionsOverflow: appended.overflow });\n", '',
     [(ROUTES, ['--case', 'overflow'])]),
    ('R3 superseded Pending report ignored', NOTIF,
     "    if (status === 'pending' && attempt.kind === 'superseded') {", "    if (false) {",
     [(ROUTES, ['--case', 'ledger'])]),
    ('R4 no link re-check inside the initiate transaction', INIT,
     "      !decideStandLinkUse({ tokenNonce: verification.nonce, record: freshSubmissionData.standPaymentLink }).ok",
     "      false", [(ROUTES, ['--case', 'link-race'])]),
    ('R5 ledger-full refusal ignored', INIT, "    if (!carried.ok) {", "    if (false && !carried.ok) {",
     [(ROUTES, ['--case', 'ledger'])]),
    ('R6 fixture commits on stale reads', FIX, "    if (storedState(ref) !== state) return false;\n", '',
     [(INIT_IDEM, []), (ROUTES, ['--case', 'race'])]),
]


def run(repo: Path, script: str, args: list[str]) -> int:
    env = dict(os.environ, NODE_OPTIONS=f'--require {repo}/contracts/harness/route-runner/preload.cjs')
    path = HERE / 'check-sec22-routes.mjs' if script == ROUTES else repo / script
    cmd = [str(repo / 'node_modules/.bin/tsx'), '--tsconfig', str(repo / 'tsconfig.json'), str(path), *args]
    proc = subprocess.Popen(cmd, cwd=repo, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            start_new_session=True)
    try:
        return proc.wait(timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=10)
        return 124


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--repo', default=str(HERE.parents[5]))
    repo = Path(parser.parse_args().repo).resolve()
    problems = []
    for name, rel, old, new, runs in MUTANTS:
        path = repo / rel
        original = path.read_bytes()
        text = original.decode()
        if text.count(old) != 1:
            problems.append(f'{name}: NOT APPLIED ({text.count(old)} matches)')
            continue
        path.write_text(text.replace(old, new))
        try:
            for script, args in runs:
                code = run(repo, script, args)
                label = f'{Path(script).name if script != ROUTES else "check-sec22-routes.mjs"} {" ".join(args)}'.strip()
                if code == 1:
                    print(f'killed   {name} by {label}')
                else:
                    problems.append(f'{name}: SURVIVED {label} (exit {code})')
        finally:
            path.write_bytes(original)
    if problems:
        print('FAIL:')
        for problem in problems:
            print(f'  - {problem}')
        return 1
    print(f'PASS: all {len(MUTANTS)} handler mutants killed by every listed check')
    return 0


if __name__ == '__main__':
    sys.exit(main())

#!/usr/bin/env python3
"""Negative verification for the SEC-22 golden (spec stand-link-sec22).

Copies goldens/reference/lib/*.ts (plus the repo's lib/recovery-token.ts) into a temp root, applies
one mutation at a time, and runs the golden section that must catch it. Every mutant must make the
golden exit 1; the unmutated reference must exit 0. A mutation whose `old` text is not found is
reported NOT APPLIED and counts as a failure: change the reference spelling, never this runner.

Serial, one worker. Each run is in its own process group and killed whole on timeout. No build,
no server, no network.

  python3 .agent/memory/project/specs/stand-link-sec22/checks/run_mutations.py [--repo ROOT]
"""
import argparse
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SPEC = HERE.parent
GOLDEN = SPEC / 'goldens' / 'stand-link-sec22.golden.mts'
REFERENCE = SPEC / 'goldens' / 'reference' / 'lib'
TIMEOUT_S = 90

S = 'stand-order-standing.ts'
L = 'vendor-stand-payment-link.ts'
A = 'vendor-stand-attempts.ts'
T = 'vendor-stand-payment-token.ts'

# (id, file, old, new, golden section that must fail)
MUTANTS = [
    ('M01 window boundary inclusive', S, 'elapsedMs < STAND_ATTEMPT_IN_FLIGHT_MINUTES', 'elapsedMs <= STAND_ATTEMPT_IN_FLIGHT_MINUTES', 'inflight'),
    ('M02 in-flight outcome removed', S, "  if (isStandAttemptInFlight(order, now)) return 'own-attempt-in-flight';\n", '', 'inflight'),
    ('M03 far-future createdAt blocks', S, 'elapsedMs >= -MAX_CLOCK_SKEW_MS && ', '', 'inflight'),
    ('M04 missing createdAt blocks', S, '  if (createdMillis === null) return false;', '  if (createdMillis === null) return true;', 'inflight'),
    ('M05 any status blocks', S, "if (!order || order.status !== 'pending') return false;", 'if (!order) return false;', 'inflight'),
    ('M06 window 60 min', S, 'STAND_ATTEMPT_IN_FLIGHT_MINUTES = 30;', 'STAND_ATTEMPT_IN_FLIGHT_MINUTES = 60;', 'inflight'),
    ('M07 window outranks gateway hold', S,
     "  if (order.status === 'pending' && isPendingPaymentHoldActive(order.gatewayPending, now)) {",
     "  if (isStandAttemptInFlight(order, now)) return 'own-attempt-in-flight';\n  if (order.status === 'pending' && isPendingPaymentHoldActive(order.gatewayPending, now)) {", 'inflight'),
    ('M08 revoked ignored', L, "  if (record.revokedAt !== null) return { ok: false, reason: 'revoked' };\n", '', 'link'),
    ('M09 revoked checked after nonce', L, "if (record.revokedAt !== null) return", "if (record.revokedAt !== null && record.nonce === input.tokenNonce) return", 'link'),
    ('M10 legacy refused', L, 'if (record === undefined || record === null) return { ok: true, legacy: true };', "if (record === undefined || record === null) return { ok: false, reason: 'malformed' };", 'link'),
    ('M11 missing revokedAt accepted', L, "  if (!Object.hasOwn(record, 'revokedAt')) return { ok: false, reason: 'malformed' };\n", '', 'link'),
    ('M12 superseded accepted', L, '|| record.nonce !== input.tokenNonce', '', 'link'),
    ('M13 non-object record treated as legacy', L, "  if (!isPlainObject(record)) return { ok: false, reason: 'malformed' };", '  if (!isPlainObject(record)) return { ok: true, legacy: true };', 'link'),
    ('M14 second revoke overwrites', L, '    if (current.revokedAt !== null) return { changed: false, record: current };\n', '', 'link'),
    ('M15 legacy revoke not revoked', L, "      issuedBy: null,\n      revokedAt: input.now,", "      issuedBy: null,\n      revokedAt: null,", 'link'),
    ('M16 admin view leaks nonce', L, "    state: 'active',\n", "    state: 'active',\n    nonce: rec.nonce,\n", 'link'),
    ('M17 builder leaves issuedBy undefined', L, 'issuedBy: input.issuedBy ?? null,', 'issuedBy: input.issuedBy,', 'link'),
    ('M18 beta exceptions carried into live', A, "if (input.outcome === 'none' || input.outcome === 'absent') {", "if (input.outcome === 'none') {", 'ledger'),
    ('M19 exceptions lost on re-initiate', A, 'paymentExceptions: readExceptions(input.previous?.paymentExceptions),', 'paymentExceptions: [],', 'ledger'),
    ('M20 missing stamp stored as live', A, 'issuedInTestMode: order.issuedInTestMode !== false,', 'issuedInTestMode: order.issuedInTestMode === true,', 'ledger'),
    ('M21 ledger uncapped', A, '  if (excess <= 0) return ledger;', '  return ledger;', 'ledger'),
    ('M22 replaced attempt not ledgered', A, '  const next = replaced\n', '  const next = false\n', 'ledger'),
    ('M23 refusing outcome writes', A, "    throw new Error(`carryForwardOnReinitiate: outcome ${input.outcome} must not write`);", '    return { supersededAttempts: [], paymentExceptions: [] };', 'ledger'),
    ('M24 superseded lookup removed', A, '    if (entry) return { kind: \'superseded\', entry };\n', '', 'settle'),
    ('M25 second payment treated as replay', A, '      facts.gatewayPaymentId === order.gatewayPaymentId;', '      true;', 'settle'),
    ('M26 superseded on paid order replays', A, "if (attempt.kind === 'current' && sameOrUnknownPayment)", 'if (sameOrUnknownPayment)', 'settle'),
    ('M27 unknown attempt settles', A, "  if (attempt.kind === 'unknown') return { action: 'record', kind: 'unmatched' };\n", '', 'settle'),
    ('M28 superseded amount not checked', A, '  if (!amountOk || !sameEnv) return', '  if (!sameEnv) return', 'settle'),
    ('M29 superseded env not checked', A, '  if (!amountOk || !sameEnv) return', '  if (!amountOk) return', 'settle'),
    ('M30 verification uses order stamp', A, "return attempt.kind === 'superseded' ? attempt.entry.issuedInTestMode : order?.issuedInTestMode;", 'return order?.issuedInTestMode;', 'settle'),
    ('M31 decision compare ignores entry', A, 'return a.entry.attemptId === b.entry.attemptId;', 'return true;', 'settle'),
    ('M32 adoption keeps gateway pending', A, '    gatewayPending: null,\n', '', 'settle'),
    ('M33 adoption drops replaced attempt', A, '  const nextLedger = replaced ? [...ledger, replaced] : ledger;', '  const nextLedger = ledger;', 'settle'),
    ('M34 adoption keeps current terms', A, '    amount: terms.amount,\n', '    amount: finiteOrNull(input.order.amount),\n', 'settle'),
    ('M35 legacy carve-out lost', A, "  if (!nonEmptyString(order.attemptId)) return { kind: 'current' };\n", '', 'settle'),
    ('M36 exception dedupe removed', A, "  if (isStandPaymentExceptionRecorded(existing, entry, overflowValue)) return { outcome: 'already-recorded' };\n", '', 'exceptions'),
    ('M37 exception cap drops oldest', A, "  if (current.length < STAND_PAYMENT_EXCEPTIONS_CAP) return { outcome: 'added', exceptions: [...current, entry] };", "  return { outcome: 'added', exceptions: [...current.slice(current.length >= STAND_PAYMENT_EXCEPTIONS_CAP ? 1 : 0), entry] };", 'exceptions'),
    ('M38 blank payment id kept', A, 'gatewayPaymentId: nonEmptyString(input.facts.gatewayPaymentId) ? input.facts.gatewayPaymentId : null,', 'gatewayPaymentId: input.facts.gatewayPaymentId,', 'exceptions'),
    ('M39 verify drops nonce', T, 'return { ok: true, vendorSubmissionId: payload.s, expiresAt, nonce: payload.n };', 'return { ok: true, vendorSubmissionId: payload.s, expiresAt, nonce: \'\' };', 'token'),
    ('M40 ttl not clamped', T, '  return Math.min(requested, VENDOR_STAND_PAYMENT_TOKEN_MAX_TTL_MS);', '  return requested;', 'token'),
    ('M41 bad ttl accepted', T, "|| requested <= 0) {", ") {", 'token'),
    ('M42 mint nonce not the token nonce', T, '    nonce,\n  };', "    nonce: randomBytes(16).toString('hex'),\n  };", 'token'),
    # QA r1 (PR #379) finding 1: a confirmed payment is never dropped when the order changed mid-confirm.
    ('M43 confirmed payment dropped when a guard trips mid-confirm', A, "  return { action: 'record', kind: order?.status === 'paid' ? 'duplicate' : 'unmatched' };", "  return { action: 'skip' };", 'settle'),
    ('M44 different payment on a paid stand skipped as a replay', A, '    if (settledBy === thisPayment) return', '    if (true) return', 'settle'),
    ('M45 fresh settle not acted on (pre-read decision wins)', A, "  if (decision.action === 'settle' || decision.action === 'record') return decision;", "  if (decision.action === 'record') return decision;", 'settle'),
    ('M46 missing stored payment id treated as the same payment', A, '    const settledBy = nonEmptyString(stored) ? stored : null;', '    const settledBy = nonEmptyString(stored) ? stored : (nonEmptyString(facts.gatewayPaymentId) ? facts.gatewayPaymentId : null);', 'settle'),
    # QA r1 finding 3: a payable attempt is never evicted from the ledger.
    ('M47 cancelled attempt carried into the ledger', A, '  const replaced = CLOSED_ATTEMPT_STATUSES.has(input.previous?.status)', '  const replaced = false', 'ledger'),
    ('M48 payable attempt evicted at the cap', A, '    if (excess > 0 && !isStandAttemptStillPayable(entry, now)) {', '    if (excess > 0) {', 'ledger'),
    ('M49 full ledger not refused', A, '  return excess > 0 ? null : kept;', '  return kept;', 'ledger'),
    ('M50 pending hold ignored for payability', A, '  if (isPendingPaymentHoldActive(entry.gatewayPending, now)) return true;\n', '', 'ledger'),
    ('M51 attempt of unknown age evictable', A, '  if (started === null) return true;', '  if (started === null) return false;', 'ledger'),
    ('M52 superseded Pending report not stored', A, '{ ...entry, gatewayPending: marker }', 'entry', 'ledger'),
    ('M53 payable window ignored', A, '  return now.getTime() - started < STAND_ATTEMPT_PAYABLE_MINUTES * MS_PER_MINUTE;', '  return false;', 'ledger'),
    # QA r1 finding 4: past the exception cap a payment is kept, deduped and emailed once.
    ('M54 overflow key not stored', A, '      keys: keyStored ? [...overflow.keys, standPaymentExceptionKey(entry)] : overflow.keys,', '      keys: overflow.keys,', 'exceptions'),
    ('M55 overflow not consulted on dedupe', A, '  return readStandPaymentExceptionOverflow(overflowValue).keys.includes(standPaymentExceptionKey(entry));', '  return false;', 'exceptions'),
    ('M56 overflow not counted', A, '      count: overflow.count + 1,', '      count: overflow.count,', 'exceptions'),
    ('M57 overflow keys uncapped', A, '  const keyStored = overflow.keys.length < STAND_PAYMENT_OVERFLOW_KEYS_CAP;', '  const keyStored = true;', 'exceptions'),
    ('M58 overflow lost on re-initiate', A, '    paymentExceptionsOverflow: overflow,', '    paymentExceptionsOverflow: null,', 'ledger'),
    # QA r1 finding 6: adoption coalesces every optional field.
    ('M59 adoption leaks undefined expectedGatewayAmount', A, '    expectedGatewayAmount: finiteOrNull(entry.expectedGatewayAmount),', '    expectedGatewayAmount: entry.expectedGatewayAmount,', 'settle'),
    ('M60 adoption leaks undefined tier', A, "    tier: typeof entry.tier === 'string' ? entry.tier : null,", '    tier: entry.tier,', 'settle'),
]


def run_golden(impl_root: Path, repo: Path, section: str | None) -> tuple[int, str]:
    tsx = repo / 'node_modules' / '.bin' / 'tsx'
    cmd = [str(tsx), '--tsconfig', str(repo / 'tsconfig.json'), str(GOLDEN)]
    if section:
        cmd += ['--section', section]
    env = dict(os.environ, SEC22_IMPL_ROOT=str(impl_root))
    proc = subprocess.Popen(cmd, cwd=repo, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, start_new_session=True)
    try:
        out, _ = proc.communicate(timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        out, _ = proc.communicate(timeout=10)
        return 124, out
    return proc.returncode, out


def stage(target: Path, repo: Path) -> None:
    lib = target / 'lib'
    lib.mkdir(parents=True)
    for source in REFERENCE.glob('*.ts'):
        shutil.copy(source, lib / source.name)
    shutil.copy(repo / 'lib' / 'recovery-token.ts', lib / 'recovery-token.ts')


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--repo', default=str(SPEC.parents[4]))
    args = parser.parse_args()
    repo = Path(args.repo).resolve()
    problems: list[str] = []

    with tempfile.TemporaryDirectory(prefix='sec22-mut-') as tmp:
        base = Path(tmp) / 'base'
        stage(base, repo)
        code, out = run_golden(base, repo, None)
        if code != 0:
            print(out)
            print('FAIL: the unmutated reference does not pass the golden')
            return 1
        print('baseline: reference passes the golden')

        for index, (name, filename, old, new, section) in enumerate(MUTANTS):
            root = Path(tmp) / f'm{index}'
            stage(root, repo)
            path = root / 'lib' / filename
            text = path.read_text()
            if text.count(old) != 1:
                problems.append(f'{name}: NOT APPLIED ({text.count(old)} matches in {filename})')
                continue
            path.write_text(text.replace(old, new))
            code, out = run_golden(root, repo, section)
            if code == 1:
                print(f'killed  {name} ({section})')
            else:
                problems.append(f'{name}: SURVIVED, golden section {section} exited {code}\n{out}')

    if problems:
        print(f'FAIL: {len(problems)} mutant problem(s)')
        for problem in problems:
            print(f'  - {problem}')
        return 1
    print(f'PASS: all {len(MUTANTS)} mutants killed')
    return 0


if __name__ == '__main__':
    sys.exit(main())

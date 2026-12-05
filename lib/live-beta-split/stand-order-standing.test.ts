/**
 * live-beta-split F4 -- every combination the stand-payment initiate can meet, decided by the ONE
 * pure function (lib/stand-order-standing.ts). Offline: no Firestore, no network.
 * Axes: request mode (live, sandbox) x stored stamp (true, false, missing, null, 'false', 0) x
 * stored status (pending inside the hold, pending past the hold, paid, failed) = 48 rows, plus
 * the no-order row. Expected values are written out by hand, not derived from the code.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { GatewayMode } from '../deploy-env';
import { PENDING_PAYMENT_HOLD_MINUTES } from '../payments/pending-hold';
import {
  decideStandOrderOutcome,
  type StandOrderOutcome,
  type StoredStandOrder,
} from '../stand-order-standing';

const NOW = new Date('2027-01-10T10:00:00Z');
const MS_PER_MINUTE = 60_000;
const IN_HOLD_MS = NOW.getTime() - 60 * MS_PER_MINUTE;
const PAST_HOLD_MS = NOW.getTime() - (PENDING_PAYMENT_HOLD_MINUTES + 1) * MS_PER_MINUTE;

type StampKind = 'true' | 'false' | 'missing' | 'null' | 'string-false' | 'zero';
type StatusKind = 'pending-in-hold' | 'pending-expired' | 'paid' | 'failed';

const STAMPS: readonly StampKind[] = ['true', 'false', 'missing', 'null', 'string-false', 'zero'];
const STATUSES: readonly StatusKind[] = ['pending-in-hold', 'pending-expired', 'paid', 'failed'];

function order(stamp: StampKind, status: StatusKind): StoredStandOrder {
  const stored: StoredStandOrder = {};
  if (stamp === 'true') stored.issuedInTestMode = true;
  if (stamp === 'false') stored.issuedInTestMode = false;
  if (stamp === 'null') stored.issuedInTestMode = null;
  if (stamp === 'string-false') stored.issuedInTestMode = 'false';
  if (stamp === 'zero') stored.issuedInTestMode = 0;
  if (status === 'paid') stored.status = 'paid';
  if (status === 'failed') stored.status = 'failed';
  if (status === 'pending-in-hold' || status === 'pending-expired') {
    stored.status = 'pending';
    const at = status === 'pending-in-hold' ? IN_HOLD_MS : PAST_HOLD_MS;
    stored.gatewayPending = { at: { toMillis: () => at } };
  }
  return stored;
}

// Own environment: the status decides.
const OWN: Record<StatusKind, StandOrderOutcome> = {
  'pending-in-hold': 'own-pending-hold',
  'pending-expired': 'own-replaceable',
  paid: 'own-paid',
  failed: 'own-replaceable',
};

function expected(mode: GatewayMode, stamp: StampKind, status: StatusKind): StandOrderOutcome {
  if (stamp === 'null' || stamp === 'string-false' || stamp === 'zero') return 'not-yours';
  if (mode === 'live') return stamp === 'false' ? OWN[status] : 'absent';
  return stamp === 'false' ? 'not-yours' : OWN[status];
}

for (const mode of ['live', 'sandbox'] as const) {
  for (const stamp of STAMPS) {
    for (const status of STATUSES) {
      test(`${mode} request, stamp ${stamp}, status ${status}`, () => {
        assert.equal(
          decideStandOrderOutcome(mode, order(stamp, status), NOW),
          expected(mode, stamp, status),
        );
      });
    }
  }
}

test('no stored order is none in both modes', () => {
  assert.equal(decideStandOrderOutcome('live', undefined, NOW), 'none');
  assert.equal(decideStandOrderOutcome('sandbox', undefined, NOW), 'none');
});

test('not-yours is one outcome whatever the foreign order status', () => {
  const foreign: ReadonlyArray<[GatewayMode, StampKind]> = [
    ['sandbox', 'false'],
    ['live', 'null'],
    ['live', 'string-false'],
    ['live', 'zero'],
    ['sandbox', 'null'],
    ['sandbox', 'string-false'],
    ['sandbox', 'zero'],
  ];
  for (const [mode, stamp] of foreign) {
    const outcomes = new Set(STATUSES.map((s) => decideStandOrderOutcome(mode, order(stamp, s), NOW)));
    assert.deepEqual([...outcomes], ['not-yours'], `${mode} / ${stamp}`);
  }
});

test('paid is only ever reported for an own-environment order', () => {
  for (const mode of ['live', 'sandbox'] as const) {
    for (const stamp of STAMPS) {
      const outcome = decideStandOrderOutcome(mode, order(stamp, 'paid'), NOW);
      const ownStamp = mode === 'live' ? stamp === 'false' : stamp === 'true' || stamp === 'missing';
      assert.equal(outcome === 'own-paid', ownStamp, `${mode} / ${stamp}`);
    }
  }
});

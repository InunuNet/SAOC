import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveVendorOrderCharge, resolveVendorOrdersBySize } from './vendor-order-charge';

const NOW = new Date('2026-12-09T10:00:00Z');
const CUTOFF = '2027-06-01T00:00:00Z';

function charge(submission: Record<string, unknown>, requestedBoothSize: unknown = undefined) {
  return resolveVendorOrderCharge({ submission, requestedBoothSize, now: NOW, cutoffIso: CUTOFF });
}

test('stored stand with tables and chairs is charged as one total', () => {
  const result = charge({ boothSize: 'single', tableCount: 2, chairCount: 4 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.sizeSource, 'registered');
  assert.equal(result.tableCount, 2);
  assert.equal(result.chairCount, 4);
  const standCents = result.lines[0].lineAmountCents ?? 0;
  assert.equal(result.totalCents, standCents + 2 * 40000 + 4 * 8000);
  assert.equal(result.amount, result.totalCents / 100);
});

test('absent counts mean zero', () => {
  const result = charge({ boothSize: 'double' });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.lines.length, 1);
});

test('a request body size is ignored when the record has a stored size', () => {
  const result = charge({ boothSize: 'single' }, 3);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.boothSize, 1);
});

test('a legacy record with no size needs a requested size', () => {
  assert.deepEqual(charge({}), { ok: false, reason: 'size-required' });
  const result = charge({}, 2);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.sizeSource, 'requested');
});

test('counts outside 0..50 or not whole numbers are refused', () => {
  for (const bad of [51, -1, 1.5, '2', Number.NaN]) {
    assert.deepEqual(
      charge({ boothSize: 'single', tableCount: bad }),
      { ok: false, reason: 'order-invalid' },
      String(bad),
    );
  }
  assert.equal(charge({ boothSize: 'single', chairCount: 50 }).ok, true);
});

test('no cutoff means pricing is not configured', () => {
  const result = resolveVendorOrderCharge({
    submission: { boothSize: 'single' },
    requestedBoothSize: undefined,
    now: NOW,
    cutoffIso: null,
  });
  assert.equal(result.ok, false);
});

test('invalid counts are refused even when the record has no size', () => {
  for (const bad of [51, 1.5]) {
    assert.deepEqual(charge({ tableCount: bad }), { ok: false, reason: 'order-invalid' }, String(bad));
    assert.deepEqual(charge({ chairCount: bad }, 2), { ok: false, reason: 'order-invalid' }, String(bad));
  }
});

test('a record with no size is priced per size with its stored extras', () => {
  const orders = resolveVendorOrdersBySize({
    submission: { boothCount: 4, tableCount: 2, chairCount: 4 },
    now: NOW,
    cutoffIso: CUTOFF,
  });
  assert.ok(orders);
  assert.equal(orders[2].totalCents, 650000 + 2 * 40000 + 4 * 8000);
  assert.equal(orders[2].totalCents, 762000);
  assert.equal(resolveVendorOrdersBySize({ submission: { boothSize: 'single' }, now: NOW, cutoffIso: CUTOFF }), null);
});

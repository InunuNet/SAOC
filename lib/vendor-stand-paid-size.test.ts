import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildStandAmountMap,
  compareStandSize,
  STAND_SIZE_DISPLAY_LABELS,
  hasPaidSizeMismatch,
  readStandOrderSizeFacts,
  registeredBoothCount,
} from './vendor-stand-paid-size';

const paid = (boothSize: unknown, amount: unknown = 1500) =>
  readStandOrderSizeFacts({ status: 'paid', boothSize, amount, expectedGatewayAmount: 0.01 });

test('match: no mismatch, size and real amount shown', () => {
  const result = compareStandSize({ boothSize: 'double' }, paid(2));
  assert.equal(result.mismatch, null);
  assert.equal(result.notice, null);
  assert.equal(result.sizeLabel, 'Stand size paid');
  assert.equal(result.sizeKey, 'double');
  assert.equal(result.statusNote, null);
  assert.equal(result.amountText, 'R1,500.00');
});

test('mismatch up: paid triple, registered double', () => {
  const result = compareStandSize({ boothSize: 'double' }, paid(3));
  assert.equal(result.mismatch, 'up');
  assert.equal(
    result.notice,
    'Paid for a triple stand; registered as double. Check the stand allocation.',
  );
  assert.equal(hasPaidSizeMismatch({ boothSize: 'double' }, paid(3)), true);
});

test('mismatch down: paid single, registered triple', () => {
  const result = compareStandSize({ boothSize: 'triple' }, paid(1));
  assert.equal(result.mismatch, 'down');
  assert.match(result.notice ?? '', /Paid for a single stand; registered as triple/);
});

test('legacy boothCount is compared; legacy match is clean', () => {
  assert.equal(registeredBoothCount({ boothCount: 2 }), 2);
  assert.equal(compareStandSize({ boothCount: 2 }, paid(3)).mismatch, 'up');
  assert.equal(compareStandSize({ boothCount: 3 }, paid(3)).mismatch, null);
});

test('missing fields never produce a false mismatch', () => {
  assert.equal(registeredBoothCount({}), null);
  assert.equal(registeredBoothCount({ boothCount: 9 }), null);
  assert.equal(compareStandSize({}, paid(2)).mismatch, null);
  assert.equal(compareStandSize({ boothSize: 'double' }, paid(undefined)).sizeKey, null);
  assert.equal(compareStandSize({ boothSize: 'double' }, paid(undefined)).mismatch, null);
  assert.equal(compareStandSize({ boothSize: 'double' }, null).mismatch, null);
  assert.equal(readStandOrderSizeFacts(undefined), null);
  assert.equal(compareStandSize({ boothSize: 'double' }, paid(2, null)).amountText, null);
});

test('unpaid order shows the selected size with status, no amount, no mismatch', () => {
  const pending = readStandOrderSizeFacts({ status: 'pending', boothSize: 3, amount: 1500 });
  const result = compareStandSize({ boothSize: 'double' }, pending);
  assert.equal(result.sizeLabel, 'Stand size selected');
  assert.equal(result.sizeKey, 'triple');
  assert.equal(result.statusNote, 'stand payment pending');
  assert.equal(result.amountText, null);
  assert.equal(result.mismatch, null);
});

test('paid with an amount but no size still shows the amount, no size row, no mismatch', () => {
  const result = compareStandSize({ boothSize: 'double' }, paid(undefined, 1500));
  assert.equal(result.amountText, 'R1,500.00');
  assert.equal(result.sizeLabel, null);
  assert.equal(result.sizeKey, null);
  assert.equal(result.mismatch, null);
  assert.equal(result.notice, null);
});

test('paid with a size but no amount shows the size and no amount', () => {
  const result = compareStandSize({ boothSize: 'double' }, paid(3, null));
  assert.equal(result.sizeKey, 'triple');
  assert.equal(result.amountText, null);
  assert.equal(result.mismatch, 'up');
});

test('unpaid order with an amount and no size shows no amount', () => {
  const pending = readStandOrderSizeFacts({ status: 'pending', amount: 1500 });
  assert.equal(compareStandSize({ boothSize: 'double' }, pending).amountText, null);
});

test('the drawer amount map holds the rand text of paid orders only', () => {
  const pending = readStandOrderSizeFacts({ status: 'pending', boothSize: 3, amount: 9680 });
  const map = buildStandAmountMap([{ id: 'a' }, { id: 'b' }, { id: 'c' }], {
    a: paid(3, 10960),
    b: pending,
  });
  assert.deepEqual(map, { a: 'R10,960.00' });
});

test('the drawer names a stand size the way the registration form does', () => {
  assert.equal(STAND_SIZE_DISPLAY_LABELS.triple, '3 Stands (Triple) — 7m x 3m');
});

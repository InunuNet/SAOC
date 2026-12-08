import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compareStandSize,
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
  assert.equal(result.sizeLabel, 'Booth size paid');
  assert.equal(result.sizeText, 'double');
  assert.equal(result.amountText, 'R1500.00');
});

test('mismatch up: paid triple, registered double', () => {
  const result = compareStandSize({ boothSize: 'double' }, paid(3));
  assert.equal(result.mismatch, 'up');
  assert.equal(
    result.notice,
    'Paid for a triple booth; registered as double. Check the booth allocation.',
  );
  assert.equal(hasPaidSizeMismatch({ boothSize: 'double' }, paid(3)), true);
});

test('mismatch down: paid single, registered triple', () => {
  const result = compareStandSize({ boothSize: 'triple' }, paid(1));
  assert.equal(result.mismatch, 'down');
  assert.match(result.notice ?? '', /Paid for a single booth; registered as triple/);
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
  assert.equal(compareStandSize({ boothSize: 'double' }, paid(undefined)).sizeText, null);
  assert.equal(compareStandSize({ boothSize: 'double' }, paid(undefined)).mismatch, null);
  assert.equal(compareStandSize({ boothSize: 'double' }, null).mismatch, null);
  assert.equal(readStandOrderSizeFacts(undefined), null);
  assert.equal(compareStandSize({ boothSize: 'double' }, paid(2, null)).amountText, null);
});

test('unpaid order shows the selected size with status, no amount, no mismatch', () => {
  const pending = readStandOrderSizeFacts({ status: 'pending', boothSize: 3, amount: 1500 });
  const result = compareStandSize({ boothSize: 'double' }, pending);
  assert.equal(result.sizeLabel, 'Booth size selected');
  assert.equal(result.sizeText, 'triple (stand payment pending)');
  assert.equal(result.amountText, null);
  assert.equal(result.mismatch, null);
});

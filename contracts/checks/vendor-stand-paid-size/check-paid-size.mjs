#!/usr/bin/env node
// Paid versus registered booth size (admin display only). Behavioural: the pure helper decides
// match, mismatch up/down, legacy boothCount, missing fields and unpaid orders. Static: the admin
// detail page, list page, detail component and table all use the helper, and none of them (nor
// the helper) reads expectedGatewayAmount. No network, no Firestore, no live data.
//
// Run as: pnpm exec tsx contracts/checks/vendor-stand-paid-size/check-paid-size.mjs

import { existsSync, readFileSync } from 'node:fs';

const failures = [];
const expect = (cond, msg) => { if (!cond) failures.push(msg); };
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1');
const read = (rel) => {
  if (!existsSync(rel)) { failures.push(`missing file: ${rel}`); return ''; }
  return strip(readFileSync(rel, 'utf8'));
};

const { compareStandSize, hasPaidSizeMismatch, readStandOrderSizeFacts } = await import(
  '../../../lib/vendor-stand-paid-size.ts'
);

const order = (status, boothSize, amount = 1500) =>
  readStandOrderSizeFacts({ status, boothSize, amount, expectedGatewayAmount: 0.01 });

// Match.
let r = compareStandSize({ boothSize: 'double' }, order('paid', 2));
expect(r.mismatch === null && r.notice === null, 'match must not flag a mismatch.');
expect(r.amountText === 'R1500.00', `paid amount must come from order.amount, got ${r.amountText}.`);
// Mismatch up and down.
r = compareStandSize({ boothSize: 'double' }, order('paid', 3));
expect(r.mismatch === 'up' && /triple booth; registered as double/.test(r.notice ?? ''), 'paid triple vs double must flag up with a notice.');
expect(hasPaidSizeMismatch({ boothSize: 'double' }, order('paid', 3)) === true, 'list helper must flag up.');
r = compareStandSize({ boothSize: 'triple' }, order('paid', 1));
expect(r.mismatch === 'down', 'paid single vs triple must flag down.');
// Legacy boothCount.
expect(compareStandSize({ boothCount: 2 }, order('paid', 3)).mismatch === 'up', 'legacy boothCount must be compared.');
expect(compareStandSize({ boothCount: 3 }, order('paid', 3)).mismatch === null, 'legacy boothCount match must be clean.');
// Missing fields: never a false mismatch.
expect(compareStandSize({}, order('paid', 2)).mismatch === null, 'no registered size must not mismatch.');
expect(compareStandSize({ boothSize: 'double' }, order('paid', undefined)).mismatch === null, 'order without boothSize must not mismatch.');
expect(compareStandSize({ boothSize: 'double' }, null).sizeLabel === null, 'no order shows nothing.');
// Unpaid order: selected size with status, no amount, no mismatch.
r = compareStandSize({ boothSize: 'double' }, order('pending', 3));
expect(r.mismatch === null && r.amountText === null && /pending/.test(r.sizeText ?? ''), 'unpaid order shows selected size and status, no amount, no mismatch.');

// Static wiring.
const helper = read('lib/vendor-stand-paid-size.ts');
const detailPage = read('app/admin/(shell)/vendors/[id]/page.tsx');
const listPage = read('app/admin/(shell)/vendors/page.tsx');
const detail = read('components/admin/VendorSubmissionDetail.tsx');
const table = read('components/admin/VendorReviewTable.tsx');
expect(/readStandOrderSizeFacts\(/.test(detailPage) && /standOrderSize=/.test(detailPage), 'detail page must load and pass the order size facts.');
expect(/hasPaidSizeMismatch\(/.test(listPage) && /sizeMismatchById=/.test(listPage), 'list page must compute and pass the mismatch map.');
expect(/compareStandSize\(/.test(detail), 'detail component must use compareStandSize.');
expect(/PAID_SIZE_MISMATCH_MARKER/.test(table) && /sizeMismatchById\[row\.id\] \? sizeMismatchMarker\(\)/.test(table), 'table must render the mismatch marker.');
for (const [name, src] of [['helper', helper], ['detail page', detailPage], ['list page', listPage], ['detail component', detail], ['table', table]]) {
  expect(!/expectedGatewayAmount/.test(src), `${name} must not read expectedGatewayAmount.`);
}

if (failures.length) {
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
}
console.log('vendor-stand-paid-size: all assertions passed');

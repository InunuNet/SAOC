// Regression test: the run-scoped purge manifest selects only through the plus-tagged email field
// (or a name/company field STARTING "E2E <run>" on a document with no email), never message text,
// and rejects an invalid run id. Pure: no Firestore, no network.
//   pnpm exec tsx --test scripts/checks/regressions/purge-run-manifest-select.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { selectRun } from '../../ops/purge-run-manifest.mts';

const RUN = 'e2eabcdef';
const empty = {
  orders: {}, tickets: {}, vendorStandOrders: {}, vendorApplications: {}, vendorSubmissions: {},
  contactSubmissions: {}, sponsorEnquiries: {}, newsletterSubscribers: {},
};

test('selects plus-tagged email and E2E-prefixed names without an email', () => {
  const out = selectRun({
    ...empty,
    orders: { o1: { buyerEmail: `x+nos-ticket-${RUN}-vip@example.test` } },
    vendorSubmissions: { v1: { businessName: `E2E ${RUN} Co` } },
  }, RUN);
  assert.deepEqual(out.collections.orders, ['o1']);
  assert.deepEqual(out.collections.vendorSubmissions, ['v1']);
});

test('a real contact whose message mentions the run id is excluded', () => {
  const out = selectRun({
    ...empty,
    contactSubmissions: {
      real: { name: 'Jane', email: 'jane@example.test', message: `please see E2E ${RUN} thanks` },
      named: { name: `E2E ${RUN} x`, email: 'jane@example.test' },
    },
  }, RUN);
  assert.deepEqual(out.collections.contactSubmissions, []);
});

test('a name field that merely contains the tag is excluded', () => {
  const out = selectRun({ ...empty, sponsorEnquiries: { s1: { organisation: `Acme E2E ${RUN}` } } }, RUN);
  assert.deepEqual(out.collections.sponsorEnquiries, []);
});

test('an invalid run id throws', () => {
  assert.throws(() => selectRun(empty, 'vip'));
});

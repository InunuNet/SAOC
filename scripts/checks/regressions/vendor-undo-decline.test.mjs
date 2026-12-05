// Regression test: an admin can undo a vendor-application decline (Brad, 1 Dec 2026: declined
// by mistake, no way back). Undo returns a declined application to pending, refuses non-admins,
// refuses anything not declined with 409, writes an audit entry, never writes undefined, and a
// second undo is safe. Fake Firestore; no network.
//   npx tsx --test scripts/checks/regressions/vendor-undo-decline.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  VENDOR_APPLICATION_AUDIT_COLLECTION,
  undoVendorApplicationDecline,
} from '../../../lib/vendor-application-undo-decline.ts';

function fakeDb(initial) {
  const state = { app: initial ? { ...initial } : null, audits: [] };
  const appRef = { kind: 'app' };
  const db = {
    collection: (name) => ({
      doc: () => (name === VENDOR_APPLICATION_AUDIT_COLLECTION ? { kind: 'audit' } : appRef),
    }),
    runTransaction: async (fn) =>
      fn({
        get: async () => ({ exists: state.app !== null, data: () => state.app && { ...state.app } }),
        update: (_ref, patch) => {
          for (const value of Object.values(patch)) assert.notEqual(value, undefined);
          state.app = { ...state.app, ...patch };
        },
        set: (_ref, data) => {
          for (const value of Object.values(data)) assert.notEqual(value, undefined);
          state.audits.push(data);
        },
      }),
  };
  return { db, state };
}

const ADMIN = async () => ({ ok: true, uid: 'u1', email: 'admin@saoc.example' });
const run = (db, authorise = ADMIN, isVisible = () => true) =>
  undoVendorApplicationDecline('app1', {
    authorise,
    db,
    applicationsCollection: 'vendorApplications',
    isVisible,
  });

test('undo returns a declined application to pending and audits it', async () => {
  const { db, state } = fakeDb({
    status: 'declined',
    reviewedBy: 'x@saoc.example',
    reviewedAt: new Date('2027-01-01T10:00:00Z'),
    declinedFromStatus: 'pending',
  });
  const out = await run(db);
  assert.equal(out.status, 200);
  assert.equal(state.app.status, 'pending');
  assert.equal(state.app.reviewedBy, null);
  assert.equal(state.app.reviewedAt, null);
  assert.equal(state.app.declinedFromStatus, null);
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].from, 'declined');
  assert.equal(state.audits[0].to, 'pending');
  assert.equal(state.audits[0].byEmail, 'admin@saoc.example');
});

test('a non-admin is refused and nothing is written', async () => {
  const { db, state } = fakeDb({ status: 'declined' });
  const out = await run(db, async () => ({ ok: false, status: 403, error: 'Forbidden' }));
  assert.equal(out.status, 403);
  assert.equal(state.app.status, 'declined');
  assert.equal(state.audits.length, 0);
});

test('pending and approved applications get 409', async () => {
  for (const status of ['pending', 'approved']) {
    const { db, state } = fakeDb({ status });
    const out = await run(db);
    assert.equal(out.status, 409);
    assert.equal(state.app.status, status);
    assert.equal(state.audits.length, 0);
  }
});

test('a missing application gets 404', async () => {
  const { db } = fakeDb(null);
  assert.equal((await run(db)).status, 404);
});

test('a record hidden from the request environment answers as missing and writes nothing (BI2 by-id rule)', async () => {
  const { db, state } = fakeDb({ status: 'declined', reviewedBy: 'x@saoc.example' });
  const out = await run(db, ADMIN, () => false);
  assert.equal(out.status, 404);
  assert.equal(out.body.error, 'Vendor application not found.');
  assert.equal(state.app.status, 'declined');
  assert.equal(state.app.reviewedBy, 'x@saoc.example');
  assert.equal(state.audits.length, 0);
});

test('a double undo is safe: second call is 409 with one audit entry', async () => {
  const { db, state } = fakeDb({ status: 'declined' });
  assert.equal((await run(db)).status, 200);
  assert.equal((await run(db)).status, 409);
  assert.equal(state.app.status, 'pending');
  assert.equal(state.audits.length, 1);
});

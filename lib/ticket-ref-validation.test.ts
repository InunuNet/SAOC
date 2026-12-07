import assert from 'node:assert/strict';
import test from 'node:test';

import { isLookupableRef } from './booking-ref';
import { getConfirmedOrderForDisplay } from './orders';
import { getTicketStatus } from './ticket-status';

const LONG_REF = 'A'.repeat(5000);
const THROWING_DB = {
  collection: () => {
    throw new Error('Firestore must not be reached');
  },
};

test('a 5,000 character ref answers not-found without reaching Firestore', async () => {
  assert.equal(await getTicketStatus(LONG_REF), null);
  assert.equal(await getConfirmedOrderForDisplay(LONG_REF, { db: THROWING_DB as never }), null);
});

test('malformed refs are refused, real shapes are accepted', () => {
  for (const bad of [LONG_REF, 'SAOC 2027', 'SAOC-2027-\u0000', 'a/b', 'x'.repeat(65)]) {
    assert.equal(isLookupableRef(bad), false, bad.slice(0, 20));
  }
  for (const good of ['SAOC-2027-0123456789AB', 'saoc_2027-x', 'x'.repeat(64)]) {
    assert.equal(isLookupableRef(good), true, good);
  }
});

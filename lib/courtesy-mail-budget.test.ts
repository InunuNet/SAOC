import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ADMIN_NOTICE_DAILY_CAP,
  COURTESY_MAIL_COLLECTION,
  COURTESY_MAIL_DAILY_CAP,
  createFirestoreCourtesyMailStore,
  reserveCourtesyMailSlot,
  sastDayKey,
  sendWithinCourtesyBudget,
  type CourtesyMailKind,
  type CourtesyMailStore,
} from './courtesy-mail-budget.ts';
import { deliverContactEmails } from './contact-delivery.ts';

const NOON = new Date('2027-03-01T10:00:00Z');

/** In-memory fake of the Firestore document store, strict about undefined like the real one. */
function fakeDb() {
  const docs = new Map<string, Record<string, unknown>>();
  const writes: Array<Record<string, unknown>> = [];
  const db = {
    collection: (name: string) => ({ doc: (id: string) => ({ path: `${name}/${id}` }) }),
    runTransaction: async <T>(
      fn: (tx: {
        get(ref: object): Promise<{ data(): Record<string, unknown> | undefined }>;
        set(ref: object, data: Record<string, unknown>, options: { merge: true }): unknown;
      }) => Promise<T>,
    ): Promise<T> =>
      fn({
        get: async (ref) => ({ data: () => docs.get((ref as { path: string }).path) }),
        set: (ref, data) => {
          for (const [key, value] of Object.entries(data)) {
            assert.notEqual(value, undefined, `undefined field written: ${key}`);
          }
          writes.push(data);
          const path = (ref as { path: string }).path;
          docs.set(path, { ...docs.get(path), ...data });
        },
      }),
  };
  return { db, docs, writes };
}

function memoryStore() {
  const fake = fakeDb();
  const store = createFirestoreCourtesyMailStore(async () => fake.db);
  return { ...fake, store };
}

test('the courtesy counter counts and stops at the cap, then writes nothing more', async () => {
  const { store, writes } = memoryStore();
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) {
    assert.equal(await reserveCourtesyMailSlot('courtesy', { store, now: () => NOON }), true, `slot ${i + 1}`);
  }
  assert.equal(await reserveCourtesyMailSlot('courtesy', { store, now: () => NOON }), false);
  assert.equal(writes.length, COURTESY_MAIL_DAILY_CAP);
});

test('admin notices have their own, higher cap that courtesy mail cannot use up', async () => {
  assert.ok(ADMIN_NOTICE_DAILY_CAP > COURTESY_MAIL_DAILY_CAP);
  const { store } = memoryStore();
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) await reserveCourtesyMailSlot('courtesy', { store, now: () => NOON });
  assert.equal(await reserveCourtesyMailSlot('courtesy', { store, now: () => NOON }), false);
  for (let i = 0; i < ADMIN_NOTICE_DAILY_CAP; i += 1) {
    assert.equal(await reserveCourtesyMailSlot('adminNotice', { store, now: () => NOON }), true, `notice ${i + 1}`);
  }
  assert.equal(await reserveCourtesyMailSlot('adminNotice', { store, now: () => NOON }), false);
});

test('the day rolls over at SAST midnight, not UTC midnight', async () => {
  assert.equal(sastDayKey(new Date('2027-03-01T21:59:59Z')), '2027-03-01');
  assert.equal(sastDayKey(new Date('2027-03-01T22:00:00Z')), '2027-03-02');
  const { store, docs } = memoryStore();
  const before = new Date('2027-03-01T21:59:00Z');
  const after = new Date('2027-03-01T22:01:00Z');
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) await reserveCourtesyMailSlot('courtesy', { store, now: () => before });
  assert.equal(await reserveCourtesyMailSlot('courtesy', { store, now: () => before }), false);
  assert.equal(await reserveCourtesyMailSlot('courtesy', { store, now: () => after }), true);
  assert.ok(docs.has(`${COURTESY_MAIL_COLLECTION}/2027-03-01`));
  assert.ok(docs.has(`${COURTESY_MAIL_COLLECTION}/2027-03-02`));
});

test('Firestore writes contain no undefined fields and carry the day and a Date', async () => {
  const { store, writes } = memoryStore();
  await reserveCourtesyMailSlot('courtesy', { store, now: () => NOON });
  await reserveCourtesyMailSlot('adminNotice', { store, now: () => NOON });
  assert.equal(writes.length, 2);
  for (const write of writes) {
    for (const value of Object.values(write)) assert.notEqual(value, undefined);
    assert.equal(write.day, '2027-03-01');
    assert.ok(write.updatedAt instanceof Date);
  }
  assert.equal(writes[0].courtesy, 1);
  assert.equal(writes[1].adminNotice, 1);
});

test('over the cap the acknowledgement is skipped but the admin notice is still sent', async () => {
  const { store } = memoryStore();
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) await reserveCourtesyMailSlot('courtesy', { store, now: () => NOON });
  const sent: string[] = [];
  const recorded: unknown[] = [];
  const status = await deliverContactEmails(
    {},
    {
      sendAcknowledgement: async () => {
        const result = await sendWithinCourtesyBudget('courtesy', async () => { sent.push('ack'); }, { store, now: () => NOON });
        return result.state === 'skipped' ? 'skipped' : undefined;
      },
      sendAdminNotice: async () => {
        const result = await sendWithinCourtesyBudget('adminNotice', async () => { sent.push('admin'); return 'sent' as const; }, { store, now: () => NOON });
        return result.state === 'skipped' ? 'skipped' : result.value;
      },
      recordStatus: async (s) => { recorded.push(s); },
      logError: () => {},
    },
  );
  assert.deepEqual(sent, ['admin']);
  assert.deepEqual(status, { visitor: 'skipped', admin: 'sent' });
  assert.deepEqual(recorded, [status]);
});

test('under the cap both mails go out and the status is unchanged from before', async () => {
  const { store } = memoryStore();
  const sent: string[] = [];
  const status = await deliverContactEmails(
    {},
    {
      sendAcknowledgement: async () => {
        const result = await sendWithinCourtesyBudget('courtesy', async () => { sent.push('ack'); }, { store, now: () => NOON });
        return result.state === 'skipped' ? 'skipped' : undefined;
      },
      sendAdminNotice: async () => 'sent',
      recordStatus: async () => {},
      logError: () => {},
    },
  );
  assert.deepEqual(sent, ['ack']);
  assert.deepEqual(status, { visitor: 'sent', admin: 'sent' });
});

test('transactional mail is unaffected: it never touches the budget store', async () => {
  const calls: CourtesyMailKind[] = [];
  const store: CourtesyMailStore = {
    consume: async (_day, kind) => { calls.push(kind); return false; },
  };
  // A receipt, a payment link or a password reset is sent by calling its sender directly; the
  // budget is opt-in per call site. With every slot refused, a direct send still runs.
  let receipts = 0;
  const sendReceipt = async () => { receipts += 1; };
  await sendReceipt();
  assert.equal(receipts, 1);
  assert.deepEqual(calls, []);
  const skipped = await sendWithinCourtesyBudget('courtesy', sendReceipt, { store, now: () => NOON });
  assert.equal(skipped.state, 'skipped');
  assert.equal(receipts, 1);
});

test('a store failure skips the acknowledgement (fail closed) but never the admin notice', async () => {
  const failing: CourtesyMailStore = { consume: async () => { throw new Error('store down'); } };
  assert.equal(await reserveCourtesyMailSlot('courtesy', { store: failing, now: () => NOON }), false);
  assert.equal(await reserveCourtesyMailSlot('adminNotice', { store: failing, now: () => NOON }), true);
});

test('a hung store is cut off by the timeout instead of holding the response', async () => {
  const hung: CourtesyMailStore = { consume: () => new Promise<boolean>(() => {}) };
  assert.equal(await reserveCourtesyMailSlot('courtesy', { store: hung, now: () => NOON, timeoutMs: 20 }), false);
});

test('the budget log carries the kind and day only, no address or message text', async () => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (line: unknown) => { lines.push(String(line)); };
  try {
    const { store } = memoryStore();
    for (let i = 0; i <= COURTESY_MAIL_DAILY_CAP; i += 1) await reserveCourtesyMailSlot('courtesy', { store, now: () => NOON });
  } finally {
    console.warn = original;
  }
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { event: 'courtesy-mail-budget-exhausted', kind: 'courtesy', day: '2027-03-01' });
});

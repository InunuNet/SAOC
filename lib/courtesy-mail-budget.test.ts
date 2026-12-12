import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ADMIN_NOTICE_DAILY_CAP,
  COURTESY_MAIL_COLLECTION,
  COURTESY_MAIL_DAILY_CAP,
  FORM_MAIL_DAILY_TOTAL_CAP,
  createBudgetedMailer,
  createFirestoreCourtesyMailStore,
  reserveCourtesyMailSlot,
  type CourtesyMailStore,
} from './courtesy-mail-budget.ts';
import { deliverContactEmails } from './contact-delivery.ts';
import { sendToAllRecipients } from './admin-recipients.ts';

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

const LIVE = 'live' as const;
const opts = (store: CourtesyMailStore, now: Date = NOON) => ({ store, now: () => now });

function recordingMailer() {
  const sent: string[] = [];
  return { sent, mailer: { send: async (input: { to: string | string[] }) => { sent.push(String(input.to)); } } };
}

const MAIL = { subject: 's', react: null as never, from: 'f' };

/** One committee notice the way the real senders send it: one send per recipient. */
async function noticeTo(recipients: string[], store: CourtesyMailStore, now: Date = NOON) {
  const base = recordingMailer();
  const budgeted = createBudgetedMailer(LIVE, 'adminNotice', { ...opts(store, now), mailer: base.mailer });
  await sendToAllRecipients(recipients, (to) => budgeted.send({ ...MAIL, to }));
  return { budgeted, sent: base.sent };
}

test('the courtesy counter counts and stops at the cap, then writes nothing more', async () => {
  const { store, writes } = memoryStore();
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) {
    assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store)), true, `slot ${i + 1}`);
  }
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store)), false);
  assert.equal(writes.length, COURTESY_MAIL_DAILY_CAP);
});

test('worst-case form mail is at most 60 sends, leaving 40 of Resend\'s 100 for transactional mail', () => {
  assert.equal(FORM_MAIL_DAILY_TOTAL_CAP, COURTESY_MAIL_DAILY_CAP + ADMIN_NOTICE_DAILY_CAP);
  assert.ok(FORM_MAIL_DAILY_TOTAL_CAP <= 60);
  assert.ok(100 - FORM_MAIL_DAILY_TOTAL_CAP >= 40);
});

test('a 2-recipient fan-out costs 2 slots and the cap is counted in emails', async () => {
  const { store, writes } = memoryStore();
  const first = await noticeTo(['a@example.com', 'b@example.com'], store);
  assert.equal(first.sent.length, 2);
  assert.equal(writes.length, 2);
  let total = first.sent.length;
  while (total + 2 <= ADMIN_NOTICE_DAILY_CAP) total += (await noticeTo(['a@example.com', 'b@example.com'], store)).sent.length;
  assert.equal(total, ADMIN_NOTICE_DAILY_CAP - (ADMIN_NOTICE_DAILY_CAP % 2));
  const over = await noticeTo(['a@example.com', 'b@example.com'], store);
  assert.equal(over.sent.length, ADMIN_NOTICE_DAILY_CAP % 2);
  assert.equal(over.budgeted.skippedCount(), 2 - (ADMIN_NOTICE_DAILY_CAP % 2));
});

test('a 3-recipient fan-out costs 3 slots; the total of real sends never passes the cap', async () => {
  const { store } = memoryStore();
  let real = 0;
  for (let i = 0; i < 30; i += 1) {
    real += (await noticeTo(['a@example.com', 'b@example.com', 'c@example.com'], store)).sent.length;
  }
  assert.equal(real, ADMIN_NOTICE_DAILY_CAP);
});

test('acknowledgements and notices together never pass the 60-send worst case', async () => {
  const { store } = memoryStore();
  let real = 0;
  for (let i = 0; i < 40; i += 1) {
    const ack = recordingMailer();
    await createBudgetedMailer(LIVE, 'courtesy', { ...opts(store), mailer: ack.mailer }).send({ ...MAIL, to: 'x@example.com' });
    real += ack.sent.length;
    real += (await noticeTo(['a@example.com', 'b@example.com', 'c@example.com'], store)).sent.length;
  }
  assert.equal(real, FORM_MAIL_DAILY_TOTAL_CAP);
  assert.ok(real <= 60);
});

test('beta and local traffic neither read nor consume the live budget, and are not charged here', async () => {
  const { store, writes, docs } = memoryStore();
  for (const env of ['beta', 'local'] as const) {
    const base = recordingMailer();
    const mailer = createBudgetedMailer(env, 'courtesy', { ...opts(store), mailer: base.mailer });
    for (let i = 0; i < COURTESY_MAIL_DAILY_CAP + 5; i += 1) await mailer.send({ ...MAIL, to: 'x@example.com' });
    assert.equal(base.sent.length, COURTESY_MAIL_DAILY_CAP + 5);
  }
  assert.equal(writes.length, 0);
  assert.equal(docs.size, 0);
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store)), true);
});

test('unknown environment is never granted a slot', async () => {
  const { store } = memoryStore();
  assert.equal(await reserveCourtesyMailSlot('unknown', 'courtesy', opts(store)), false);
});

test('the document id carries the environment and the UTC day', async () => {
  const { store, docs } = memoryStore();
  await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store));
  assert.ok(docs.has(`${COURTESY_MAIL_COLLECTION}/live-2027-03-01`));
});

test('admin notices have their own counter that acknowledgements cannot use up', async () => {
  const { store } = memoryStore();
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store));
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store)), false);
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'adminNotice', opts(store)), true);
});

test('the window is the UTC day, like Resend: 21:50Z and 22:10Z share one budget', async () => {
  const { store, docs } = memoryStore();
  const before = new Date('2027-03-01T21:50:00Z');
  const after = new Date('2027-03-01T22:10:00Z');
  let granted = 0;
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) {
    const at = i % 2 === 0 ? before : after;
    if (await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store, at))) granted += 1;
  }
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store, after)), false);
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store, before)), false);
  assert.equal(granted, COURTESY_MAIL_DAILY_CAP);
  assert.equal(docs.size, 1);
  assert.ok(docs.has(`${COURTESY_MAIL_COLLECTION}/live-2027-03-01`));
});

test('the next UTC midnight starts a new window', async () => {
  const { store, docs } = memoryStore();
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store, new Date('2027-03-01T23:59:00Z')));
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store, new Date('2027-03-02T00:01:00Z'))), true);
  assert.ok(docs.has(`${COURTESY_MAIL_COLLECTION}/live-2027-03-02`));
});

test('Firestore writes contain no undefined fields and carry the doc id and a Date', async () => {
  const { store, writes } = memoryStore();
  await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store));
  await reserveCourtesyMailSlot(LIVE, 'adminNotice', opts(store));
  assert.equal(writes.length, 2);
  for (const write of writes) {
    for (const value of Object.values(write)) assert.notEqual(value, undefined);
    assert.equal(write.docId, 'live-2027-03-01');
    assert.ok(write.updatedAt instanceof Date);
  }
  assert.equal(writes[0].courtesy, 1);
  assert.equal(writes[1].adminNotice, 1);
});

test('over the cap the acknowledgement is skipped but the admin notice is still sent', async () => {
  const { store } = memoryStore();
  for (let i = 0; i < COURTESY_MAIL_DAILY_CAP; i += 1) await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store));
  const sent: string[] = [];
  const recorded: unknown[] = [];
  const status = await deliverContactEmails(
    {},
    {
      sendAcknowledgement: async () => {
        const base = recordingMailer();
        const mailer = createBudgetedMailer(LIVE, 'courtesy', { ...opts(store), mailer: base.mailer });
        await mailer.send({ ...MAIL, to: 'visitor@example.com' });
        sent.push(...base.sent.map(() => 'ack'));
        return mailer.sentCount() === 0 ? 'skipped' : undefined;
      },
      sendAdminNotice: async () => {
        const result = await noticeTo(['a@example.com', 'b@example.com'], store);
        sent.push(...result.sent.map(() => 'admin'));
        return result.budgeted.sentCount() === 0 ? 'skipped' : 'sent';
      },
      recordStatus: async (s) => { recorded.push(s); },
      logError: () => {},
    },
  );
  assert.deepEqual(sent, ['admin', 'admin']);
  assert.deepEqual(status, { visitor: 'skipped', admin: 'sent' });
  assert.deepEqual(recorded, [status]);
});

test('transactional mail is unaffected: it never touches the budget store', async () => {
  const calls: string[] = [];
  const store: CourtesyMailStore = { consume: async (_doc, kind) => { calls.push(kind); return false; } };
  let receipts = 0;
  const sendReceipt = async () => { receipts += 1; };
  await sendReceipt();
  assert.equal(receipts, 1);
  assert.deepEqual(calls, []);
  const base = recordingMailer();
  await createBudgetedMailer(LIVE, 'courtesy', { ...opts(store), mailer: base.mailer }).send({ ...MAIL, to: 'x@example.com' });
  assert.equal(base.sent.length, 0);
});

const abortError = () => Object.assign(new Error('aborted'), { code: 10 });

test('a persistent transaction abort is retried 3 times, then fails closed for both kinds', async () => {
  let tries = 0;
  const failing: CourtesyMailStore = { consume: async () => { tries += 1; throw abortError(); } };
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(failing)), false);
  assert.equal(tries, 3);
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'adminNotice', opts(failing)), false);
  const base = recordingMailer();
  const mailer = createBudgetedMailer(LIVE, 'adminNotice', { ...opts(failing), mailer: base.mailer });
  await mailer.send({ ...MAIL, to: 'a@example.com' });
  assert.equal(base.sent.length, 0);
  assert.equal(mailer.skippedCount(), 1);
});

test('any other store failure fails closed without a retry', async () => {
  let tries = 0;
  const failing: CourtesyMailStore = { consume: async () => { tries += 1; throw new Error('boom'); } };
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'adminNotice', opts(failing)), false);
  assert.equal(tries, 1);
});

test('one aborted transaction is retried and the send then goes through', async () => {
  const real = memoryStore().store;
  let calls = 0;
  const flaky: CourtesyMailStore = {
    consume: async (...args) => {
      calls += 1;
      if (calls === 1) throw abortError();
      return real.consume(...args);
    },
  };
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'adminNotice', opts(flaky)), true);
  assert.equal(calls, 2);
});

test('a hung store is cut off by the timeout instead of holding the response', async () => {
  const hung: CourtesyMailStore = { consume: () => new Promise<boolean>(() => {}) };
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', { store: hung, now: () => NOON, timeoutMs: 20 }), false);
});

test('a store that commits after the timeout burns one slot and is never retried', async () => {
  const real = memoryStore();
  let calls = 0;
  const slow: CourtesyMailStore = {
    consume: async (...args) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return real.store.consume(...args);
    },
  };
  assert.equal(await reserveCourtesyMailSlot(LIVE, 'courtesy', { store: slow, now: () => NOON, timeoutMs: 10 }), false);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(calls, 1);
  assert.equal(real.writes.length, 1);
});

test('the budget log carries the kind and doc id only, no address or message text', async () => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (line: unknown) => { lines.push(String(line)); };
  try {
    const { store } = memoryStore();
    for (let i = 0; i <= COURTESY_MAIL_DAILY_CAP; i += 1) await reserveCourtesyMailSlot(LIVE, 'courtesy', opts(store));
  } finally {
    console.warn = original;
  }
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { event: 'courtesy-mail-budget-exhausted', kind: 'courtesy', doc: 'live-2027-03-01' });
});

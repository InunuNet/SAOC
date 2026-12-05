import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveAdminNoticeRecipients } from '../admin-recipients';
import {
  BETA_DAILY_MAIL_CAP,
  checkinEnvFor,
  formRecordStamp,
  formRecordVisibleIn,
  paymentRecordVisibleIn,
} from '../deploy-env';
import { formEnvOfRequest, knownFormEnv } from '../form-env';
import { MailRefusedError, reserveMailSlot, utcDayKey, type MailBudgetStore } from '../mail-budget';
import { alertEnvOfOrder } from '../reconciliation';

/** In-memory store with the same contract as the Firestore transaction store. */
function memoryStore(failWith?: Error): MailBudgetStore & { counts: Map<string, number>; calls: number } {
  const counts = new Map<string, number>();
  const store = {
    counts,
    calls: 0,
    async consume(dayKey: string, allowed: (sent: number) => boolean) {
      store.calls += 1;
      if (failWith) throw failWith;
      const sent = counts.get(dayKey) ?? 0;
      if (!allowed(sent)) return false;
      counts.set(dayKey, sent + 1);
      return true;
    },
  };
  return store;
}

const NOW = () => new Date('2026-12-05T10:00:00Z');

// DR1/DR2: payment records. Live is issuedInTestMode false; true or missing is beta.
test('DR1 live view shows only live payment records, beta view only beta ones', () => {
  assert.equal(paymentRecordVisibleIn('live', false), true);
  assert.equal(paymentRecordVisibleIn('live', true), false);
  assert.equal(paymentRecordVisibleIn('live', undefined), false);
  assert.equal(paymentRecordVisibleIn('beta', true), true);
  assert.equal(paymentRecordVisibleIn('beta', undefined), true);
  assert.equal(paymentRecordVisibleIn('beta', false), false);
});

test('DR2 an unknown request environment sees no payment record', () => {
  for (const stamp of [true, false, undefined]) {
    assert.equal(paymentRecordVisibleIn('unknown', stamp), false);
  }
});

test('DR2 a malformed payment stamp is beta, never live (one rule)', () => {
  for (const stamp of ['false', 'LIVE', 0, null, {}]) {
    assert.equal(paymentRecordVisibleIn('live', stamp), false);
    assert.equal(paymentRecordVisibleIn('beta', stamp), true);
  }
});

// DR3: stand orders follow the payment rule; a hidden one reads as not started.
test('DR3 a stand order of the other environment is hidden', () => {
  assert.equal(paymentRecordVisibleIn('live', true), false);
  assert.equal(paymentRecordVisibleIn('beta', false), false);
});

// DR4: the beta door ignores live tickets (checkin.ts maps this to not-found).
test('DR4 the beta door does not see a live ticket and the live door does', () => {
  assert.equal(paymentRecordVisibleIn(checkinEnvFor('beta'), false), false);
  assert.equal(paymentRecordVisibleIn(checkinEnvFor('beta'), true), true);
  assert.equal(paymentRecordVisibleIn(checkinEnvFor('live'), false), true);
  assert.equal(paymentRecordVisibleIn(checkinEnvFor('unknown'), false), false);
});

// DR5: form records.
test('DR5 form records: only an exact live stamp is live; everything else is beta', () => {
  assert.equal(formRecordVisibleIn('live', undefined), false);
  assert.equal(formRecordVisibleIn('live', 'live'), true);
  assert.equal(formRecordVisibleIn('live', 'beta'), false);
  assert.equal(formRecordVisibleIn('beta', 'beta'), true);
  assert.equal(formRecordVisibleIn('beta', undefined), true);
  assert.equal(formRecordVisibleIn('beta', 'live'), false);
  for (const stamp of ['Beta', 'LIVE', 'staging', 1, null, true]) {
    assert.equal(formRecordVisibleIn('live', stamp), false);
    assert.equal(formRecordVisibleIn('beta', stamp), true);
  }
  assert.equal(formRecordVisibleIn('unknown', undefined), false);
});

// DR6: the stamp comes from the request host headers only.
test('DR6 the form stamp derives from the host and an unknown host stamps nothing', () => {
  assert.deepEqual(knownFormEnv('live'), { env: 'live', deployEnv: 'live' });
  assert.deepEqual(knownFormEnv('beta'), { env: 'beta', deployEnv: 'beta' });
  assert.equal(knownFormEnv('unknown'), null);
  assert.equal(formRecordStamp('live'), 'live');
  assert.equal(formRecordStamp('beta'), 'beta');
  // A hostname that is not one of ours is unknown, whatever else the request carries.
  assert.equal(formEnvOfRequest({ get: () => 'evil.example.com' }), null);
  assert.equal(formEnvOfRequest({ get: () => null }), null);
});

// DR7: admin notice recipients by environment.
test('DR7 admin notice audience: live full, beta owner only, unknown nobody', () => {
  const live = resolveAdminNoticeRecipients('saoc', [], { env: 'live' });
  const beta = resolveAdminNoticeRecipients('saoc', [], { env: 'beta' });
  const unknown = resolveAdminNoticeRecipients('saoc', [], { env: 'unknown' });
  assert.equal(unknown.length, 0);
  assert.equal(beta.length, 1);
  assert.ok(live.length >= 1);
  assert.ok(live.length > beta.length);
});

// DR8: reconcile alerts by order environment.
test('DR8 reconcile alert environment follows the order, malformed goes to beta', () => {
  assert.equal(alertEnvOfOrder({ issuedInTestMode: false }), 'live');
  assert.equal(alertEnvOfOrder({ issuedInTestMode: true }), 'beta');
  assert.equal(alertEnvOfOrder({ issuedInTestMode: undefined }), 'beta');
  assert.equal(alertEnvOfOrder({ issuedInTestMode: 'false' as unknown as boolean }), 'beta');
});

// DR9: beta mail cap.
test('DR9 the 31st beta send of a UTC day is refused before any send', async () => {
  const store = memoryStore();
  for (let sent = 0; sent < BETA_DAILY_MAIL_CAP; sent += 1) {
    await reserveMailSlot('beta', { store, now: NOW });
  }
  await assert.rejects(
    reserveMailSlot('beta', { store, now: NOW }),
    (error) => error instanceof MailRefusedError && error.reason === 'daily-cap',
  );
  assert.equal(store.counts.get('2026-12-05'), BETA_DAILY_MAIL_CAP);
});

test('DR9 the cap resets on the next UTC day', async () => {
  const store = memoryStore();
  for (let sent = 0; sent < BETA_DAILY_MAIL_CAP; sent += 1) {
    await reserveMailSlot('beta', { store, now: NOW });
  }
  await reserveMailSlot('beta', { store, now: () => new Date('2026-12-06T00:00:00Z') });
  assert.equal(utcDayKey(new Date('2026-12-05T23:59:59Z')), '2026-12-05');
  assert.equal(store.counts.get('2026-12-06'), 1);
});

test('DR9 live mail is never counted and never refused', async () => {
  const store = memoryStore();
  for (let sent = 0; sent < BETA_DAILY_MAIL_CAP + 5; sent += 1) {
    await reserveMailSlot('live', { store, now: NOW });
  }
  assert.equal(store.calls, 0);
  assert.equal(store.counts.size, 0);
});

test('DR9 an unknown environment never sends and never touches the counter', async () => {
  const store = memoryStore();
  await assert.rejects(
    reserveMailSlot('unknown', { store, now: NOW }),
    (error) => error instanceof MailRefusedError && error.reason === 'unknown-environment',
  );
  assert.equal(store.calls, 0);
});

test('DR9 an unreadable counter fails closed', async () => {
  const store = memoryStore(new Error('firestore unavailable'));
  await assert.rejects(reserveMailSlot('beta', { store, now: NOW }), /firestore unavailable/);
});

test('DR9 a malformed counter value refuses instead of resetting', async () => {
  const store: MailBudgetStore = {
    consume: async (_day, allowed) => allowed(Number.NaN),
  };
  await assert.rejects(
    reserveMailSlot('beta', { store, now: NOW }),
    (error) => error instanceof MailRefusedError && error.reason === 'daily-cap',
  );
});

// DR10: beta and local share ONE counter, so together they send at most the cap a day.
test('DR10 beta and local share one counter', async () => {
  const store = memoryStore();
  for (let sent = 0; sent < BETA_DAILY_MAIL_CAP; sent += 1) {
    await reserveMailSlot('beta', { store, now: NOW });
  }
  await assert.rejects(
    reserveMailSlot('local', { store, now: NOW }),
    (error) => error instanceof MailRefusedError && error.reason === 'daily-cap',
  );
  assert.equal(store.counts.get('2026-12-05'), BETA_DAILY_MAIL_CAP);
});

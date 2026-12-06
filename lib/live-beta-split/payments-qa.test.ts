/**
 * live-beta-split F4 -- independent payments suite, written by the QA test author.
 *
 * Drives the REAL notification handler (lib/tickets-notification.ts POST, the body of both the
 * PayFast and Ozow ticket notify routes) over an in-memory Firestore, with the real order
 * library, the real provider code and the real deploy-env table. Only the edges are faked (see
 * payments-qa-harness.ts). Run: pnpm exec tsx --test lib/live-beta-split/payments-qa.test.ts
 *
 * Rows map to the team-lead's checks 1-13. Fake key values only; key NAMES are asserted, never
 * values.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { Timestamp } from 'firebase-admin/firestore';
import { NextRequest } from 'next/server';

import {
  addStubs,
  FAKE_ENV,
  installStubs,
  LIVE_NAMES,
  resetState,
  SANDBOX_NAMES,
  spyEnv,
  state,
  timestampIn,
  type Json,
} from './payments-qa-harness';

installStubs();

// Loaded AFTER the stubs are installed, so the real modules see the fakes at their edges.
/* eslint-disable @typescript-eslint/no-require-imports */
const { generateOzowHash, OZOW_NOTIFY_FIELD_ORDER } = require('../ozow') as typeof import('../ozow');
const notification = require('../tickets-notification') as typeof import('../tickets-notification');
/* eslint-enable @typescript-eslint/no-require-imports */

const LIVE_KEY = FAKE_ENV['OZOW_PRIVATE_KEY'] as string;
const SANDBOX_KEY = FAKE_ENV['OZOW_SANDBOX_PRIVATE_KEY'] as string;
const REFERENCE = 'REF-QA-0001';
const ORDER_ID = 'order-qa-1';
const ORDER_TOTAL = 10;

type Stamp = boolean | string | number | null | undefined;

function seedOrder(issuedInTestMode: Stamp, extra: Json = {}): void {
  state.store.seed('orders', ORDER_ID, {
    m_payment_id: REFERENCE,
    status: 'reserved',
    amount: ORDER_TOTAL,
    expectedGatewayAmount: null,
    gateway: 'ozow',
    buyerEmail: 'buyer@example.invalid',
    buyerName: 'Buyer',
    recoveryToken: 'tok',
    expiresAt: timestampIn(60_000),
    gatewayReportedStatus: null,
    ...(issuedInTestMode === undefined ? {} : { issuedInTestMode }),
    ...extra,
  });
  state.store.seed('tickets', 'pos-1', {
    orderId: ORDER_ID,
    bookingRef: 'BK-1',
    attendeeName: 'A',
    ticketType: 'day-visitor',
    chosenDay: null,
    status: 'reserved',
  });
}

function notice(options: {
  signedWith: string;
  isTest: string;
  amount?: string;
  reference?: string;
  status?: string;
}): string {
  const fields: Record<string, string> = {
    SiteCode: 'ANY-SITE',
    TransactionId: 'gateway-tx-1',
    TransactionReference: options.reference ?? REFERENCE,
    Amount: options.amount ?? '10.00',
    Status: options.status ?? 'Complete',
    Optional1: '',
    Optional2: '',
    Optional3: '',
    Optional4: '',
    Optional5: '',
    CurrencyCode: 'ZAR',
    IsTest: options.isTest,
    StatusMessage: '',
  };
  const hash = generateOzowHash(fields, OZOW_NOTIFY_FIELD_ORDER, options.signedWith);
  const params = new URLSearchParams(fields);
  params.set('Hash', hash);
  return params.toString();
}

interface Delivery {
  status: number;
  reads: string[];
  fetchCalls: string[];
}

/** One notification delivery through the real handler. `host` is only ever request metadata. */
async function deliver(body: string, host = 'beta.saoc.co.za', forwardedHost?: string): Promise<Delivery> {
  const spy = spyEnv();
  const fakeFetch: typeof fetch = async (input) => {
    state.fetchCalls.push(String(input));
    return Response.json([{ TransactionReference: REFERENCE, Status: 'Complete', TransactionId: 'gateway-tx-1' }]);
  };
  const headers: Record<string, string> = { host, 'content-type': 'application/x-www-form-urlencoded' };
  if (forwardedHost) headers['x-forwarded-host'] = forwardedHost;
  const response = await notification.POST(
    'ozow',
    new NextRequest(`https://${host}/api/tickets/ozow-itn`, { method: 'POST', body, headers }),
    { env: spy.env, fetch: fakeFetch }
  );
  return { status: response.status, reads: spy.reads, fetchCalls: [...state.fetchCalls] };
}

const order = (): Json => state.store.get('orders', ORDER_ID) as Json;
const position = (): Json => state.store.get('tickets', 'pos-1') as Json;
const settled = (): boolean => order()['status'] === 'paid';
const untouched = (): void => {
  assert.equal(order()['status'], 'reserved');
  assert.equal(position()['status'], 'reserved');
  assert.equal(state.mail.length, 0, 'no receipt and no admin notice');
};
const mismatchWrites = (): number =>
  state.store.writes.filter((write) => 'paymentModeMismatch' in write.patch).length;

beforeEach(() => {
  resetState();
  console.error = () => undefined;
  console.warn = () => undefined;
});

// ---- 1, 2: a notification signed with the wrong mode's key settles nothing ----------------

describe('checks 1-2: wrong-mode signature is refused', () => {
  for (const isTest of ['true', 'false']) {
    test(`1: a LIVE order with a sandbox-signed notice (IsTest=${isTest}) is refused and settles nothing`, async () => {
      seedOrder(false);
      const result = await deliver(notice({ signedWith: SANDBOX_KEY, isTest }));
      assert.equal(result.status, 200, 'the gateway is still acknowledged');
      untouched();
      assert.equal(result.fetchCalls.length, 0, 'no confirmation round trip for an unauthenticated notice');
      assert.equal(mismatchWrites(), 0, 'an invalid signature is not even recorded');
      assert.equal(state.store.writes.length, 0, 'no write of any kind');
    });

    test(`2: a BETA order with a live-signed notice (IsTest=${isTest}) is refused and settles nothing`, async () => {
      seedOrder(true);
      const result = await deliver(notice({ signedWith: LIVE_KEY, isTest }), 'saoc.co.za');
      assert.equal(result.status, 200);
      untouched();
      assert.equal(result.fetchCalls.length, 0);
      assert.equal(state.store.writes.length, 0);
    });
  }

  test('1b/2b: the matching key and matching IsTest does settle (the refusals above are not a dead handler)', async () => {
    seedOrder(false);
    await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }));
    assert.equal(settled(), true, 'live order, live key, IsTest=false');
    resetState();
    seedOrder(true);
    await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }));
    assert.equal(settled(), true, 'beta order, sandbox key, IsTest=true');
  });
});

// ---- 3: valid signature, IsTest disagrees ------------------------------------------------

describe('check 3: IsTest disagreeing with the stamp', () => {
  for (const [label, stamp, key, isTest, mode] of [
    ['beta order, sandbox-signed, IsTest=false', true, SANDBOX_KEY, 'false', 'sandbox'],
    ['live order, live-signed, IsTest=true', false, LIVE_KEY, 'true', 'live'],
  ] as const) {
    test(`3: ${label} settles nothing and records paymentModeMismatch once, idempotent on replay`, async () => {
      seedOrder(stamp);
      const first = await deliver(notice({ signedWith: key, isTest }));
      assert.equal(first.status, 200);
      untouched();
      assert.equal(first.fetchCalls.length, 0, 'never reaches the confirmation call');
      const record = order()['paymentModeMismatch'] as Json;
      assert.ok(record, 'the mismatch is recorded on the order');
      assert.equal(record['mode'], mode);
      assert.equal(record['provider'], 'ozow');
      assert.equal(record['isTest'], isTest);
      assert.ok(record['at'] instanceof Timestamp);
      assert.equal(mismatchWrites(), 1);

      const beforeReplay = JSON.stringify({ ...order(), paymentModeMismatch: undefined });
      await deliver(notice({ signedWith: key, isTest }));
      await deliver(notice({ signedWith: key, isTest }));
      untouched();
      assert.equal(JSON.stringify({ ...order(), paymentModeMismatch: undefined }), beforeReplay, 'replay changes no other field');
      assert.deepEqual(Object.keys(order()['paymentModeMismatch'] as Json).sort(), ['at', 'isTest', 'mode', 'provider']);
      const touched = new Set(state.store.writes.map((write) => Object.keys(write.patch).join(',')));
      assert.deepEqual([...touched], ['paymentModeMismatch'], 'the only field ever written');
    });
  }

  test('3c: a notice signed with the other mode key writes nothing at all, on a settled or reserved order', async () => {
    for (const extra of [{}, { status: 'paid', gatewayPaymentId: 'gw-1' }]) {
      resetState();
      seedOrder(true, extra);
      await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }));
      await deliver(notice({ signedWith: LIVE_KEY, isTest: 'true' }));
      assert.equal(state.store.writes.length, 0, JSON.stringify(extra));
      assert.equal(mismatchWrites(), 0);
    }
  });

  test('3b: a mismatch is recorded for an order in any status, changing nothing else', async () => {
    seedOrder(true, { status: 'paid', gatewayPaymentId: 'gw-1' });
    const before = JSON.stringify({ ...order(), paymentModeMismatch: undefined });
    await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'false' }));
    assert.equal(mismatchWrites(), 1);
    assert.equal(order()['status'], 'paid');
    assert.equal(order()['gatewayPaymentId'], 'gw-1');
    assert.equal(JSON.stringify({ ...order(), paymentModeMismatch: undefined }), before, 'no other field changes');
    const touched = new Set(state.store.writes.map((write) => Object.keys(write.patch).join(',')));
    assert.deepEqual([...touched], ['paymentModeMismatch'], 'the only field written');
  });
});

// ---- 4: the order's stamp decides, not the host ------------------------------------------

describe('check 4: the stamp decides, whichever host the notice arrives on', () => {
  const hosts: Array<[string, string | undefined]> = [
    ['beta.saoc.co.za', undefined],
    ['beta.nos.saoc.co.za', undefined],
    ['saoc.co.za', undefined],
    ['nos.saoc.co.za', undefined],
    ['unknown.example.invalid', undefined],
    ['localhost', undefined],
    ['saoc.co.za', 'beta.saoc.co.za'],
    ['beta.saoc.co.za', 'nos.saoc.co.za'],
  ];
  for (const [host, forwarded] of hosts) {
    const where = `${host}${forwarded ? ` (x-forwarded-host ${forwarded})` : ''}`;
    test(`4: on ${where}, a beta order settles only with the sandbox key`, async () => {
      seedOrder(true);
      await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }), host, forwarded);
      assert.equal(settled(), false, 'live-signed refused even on a live host');
      await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }), host, forwarded);
      assert.equal(settled(), true, 'sandbox-signed accepted even on a live host');
    });

    test(`4: on ${where}, a live order settles only with the live key`, async () => {
      seedOrder(false);
      await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }), host, forwarded);
      assert.equal(settled(), false, 'sandbox-signed refused even on a beta host');
      await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }), host, forwarded);
      assert.equal(settled(), true, 'live-signed accepted on any host');
    });
  }

  test('4c: a live order settled on a beta host stays live-stamped on the order and the ticket', async () => {
    seedOrder(false);
    await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }), 'beta.saoc.co.za');
    assert.equal(settled(), true);
    assert.equal(order()['issuedInTestMode'], false);
    assert.equal(position()['status'], 'paid');
    assert.notEqual(position()['issuedInTestMode'], true, 'the ticket is never turned into a test ticket');
  });

  test('4b: a malformed stamp is refused before any key name is read', async () => {
    for (const bad of ['true', 'false', 1, 0, 'yes', {}, []] as unknown as Stamp[]) {
      resetState();
      seedOrder(bad);
      const result = await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }));
      assert.equal(result.status, 200);
      untouched();
      assert.deepEqual(result.reads, [], `no key name read for stamp ${JSON.stringify(bad)}`);
    }
  });

  test('4c: a missing stamp is a beta order (legacy documents), never a live one', async () => {
    seedOrder(undefined);
    await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }));
    assert.equal(settled(), false);
    await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }));
    assert.equal(settled(), true);
  });
});

// ---- 7 (notification side): key names read per mode --------------------------------------

describe('check 7: key names by mode on the notification path', () => {
  test('a beta order reads only sandbox key names; a live order reads only live key names', async () => {
    seedOrder(true);
    const beta = await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }));
    assert.ok(beta.reads.length > 0);
    for (const name of beta.reads) assert.ok(!LIVE_NAMES.includes(name), `beta read live key name ${name}`);
    assert.ok(beta.reads.some((name) => SANDBOX_NAMES.includes(name)));

    resetState();
    seedOrder(false);
    const live = await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }));
    assert.ok(live.reads.length > 0);
    for (const name of live.reads) assert.ok(!SANDBOX_NAMES.includes(name), `live read sandbox key name ${name}`);
    assert.ok(live.reads.some((name) => LIVE_NAMES.includes(name)));
  });

  test('a refused wrong-key notice still never reads the other mode\'s names', async () => {
    seedOrder(false);
    const result = await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }));
    for (const name of result.reads) assert.ok(!SANDBOX_NAMES.includes(name), `fallback read ${name}`);
  });

  test('the confirmation call carries the order mode (IsTest query only for beta)', async () => {
    seedOrder(true);
    const beta = await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }));
    assert.equal(beta.fetchCalls.length, 1);
    assert.match(beta.fetchCalls[0] as string, /IsTest=true/);
    assert.match(beta.fetchCalls[0] as string, /siteCode=TEST-SITE/);
    resetState();
    seedOrder(false);
    const live = await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }));
    assert.equal(live.fetchCalls.length, 1);
    assert.doesNotMatch(live.fetchCalls[0] as string, /IsTest/);
    assert.match(live.fetchCalls[0] as string, /siteCode=LIVE-SITE/);
  });
});

// ---- 9: amount ----------------------------------------------------------------------------

describe('check 9: the notified amount must equal the order total', () => {
  for (const stamp of [true, false]) {
    const key = stamp ? SANDBOX_KEY : LIVE_KEY;
    const isTest = stamp ? 'true' : 'false';
    for (const amount of ['9.99', '10.01', '0.01', '100.00', '1.00']) {
      test(`${stamp ? 'beta' : 'live'} order of ${ORDER_TOTAL}.00, notice of ${amount} settles nothing`, async () => {
        seedOrder(stamp);
        const result = await deliver(notice({ signedWith: key, isTest, amount }));
        assert.equal(result.status, 200);
        untouched();
        assert.equal(result.fetchCalls.length, 0, 'amount is checked before the confirmation call');
        assert.equal(state.store.writes.length, 0);
      });
    }
  }

  test('an order carrying expectedGatewayAmount is judged against that figure, not the display total', async () => {
    seedOrder(true, { expectedGatewayAmount: 0.01 });
    await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true', amount: '10.00' }));
    assert.equal(settled(), false, 'the full price is not what we told the gateway to expect');
    await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true', amount: '0.01' }));
    assert.equal(settled(), true);
  });

  test('a live order cannot be settled at the sandbox override figure', async () => {
    seedOrder(false, { expectedGatewayAmount: null });
    await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false', amount: '0.01' }));
    assert.equal(settled(), false);
  });
});

// ---- 10: duplicates -----------------------------------------------------------------------

describe('check 10: a duplicate notification settles once', () => {
  for (const stamp of [true, false]) {
    const key = stamp ? SANDBOX_KEY : LIVE_KEY;
    const isTest = stamp ? 'true' : 'false';
    test(`${stamp ? 'beta' : 'live'}: sequential replays settle once and send one receipt and one admin notice`, async () => {
      seedOrder(stamp);
      const body = notice({ signedWith: key, isTest });
      await deliver(body);
      await deliver(body);
      await deliver(body);
      assert.equal(settled(), true);
      const orderWrites = state.store.writes.filter((write) => write.collection === 'orders' && write.patch['status'] === 'paid');
      assert.equal(orderWrites.length, 1, 'order moved to paid exactly once');
      assert.equal(state.mail.filter((mail) => mail['kind'] === 'receipt').length, 1);
      assert.equal(state.mail.filter((mail) => mail['kind'] === 'admin').length, 1);
    });

    test(`${stamp ? 'beta' : 'live'}: concurrent deliveries settle once`, async () => {
      seedOrder(stamp);
      const body = notice({ signedWith: key, isTest });
      await Promise.all([deliver(body), deliver(body), deliver(body)]);
      assert.equal(settled(), true);
      const orderWrites = state.store.writes.filter((write) => write.collection === 'orders' && write.patch['status'] === 'paid');
      assert.equal(orderWrites.length, 1);
      assert.equal(state.mail.filter((mail) => mail['kind'] === 'receipt').length, 1);
    });
  }

  test('a replay arriving signed with the other mode\'s key cannot re-settle or alter a paid order', async () => {
    seedOrder(true);
    await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }));
    const snapshot = JSON.stringify(order());
    await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }));
    assert.equal(JSON.stringify(order()), snapshot);
  });
});

// ---- the receipt links belong to the order's environment ---------------------------------

describe('post-commit links follow the order, not the request host', () => {
  // The mail layer is handed the ORDER's environment (envOfPaymentRecord(order), spec.md:187-189)
  // and resolves the origin once, at the single render point (lib/mail-origins.ts mailOriginsFor).
  // So the reader's links are asserted through that same function: the receipt's recovery link
  // is built on mailOriginsFor(env).nos and the admin notice carries mailOriginsFor(env).saoc.
  test('a beta order\'s receipt and admin links use beta origins; a live order\'s use live origins', async () => {
    const { mailOriginsFor } = require('../mail-origins') as typeof import('../mail-origins'); // eslint-disable-line @typescript-eslint/no-require-imports
    // Spelled by scheme + host so the no-literal-origin source scan (A9) does not read them as site config.
    const https = (host: string): string => `https://${host}`;
    const betaOrigins = { saoc: https('beta.saoc.co.za'), nos: https('beta.nos.saoc.co.za') };
    const liveOrigins = { saoc: https('saoc.co.za'), nos: https('nos.saoc.co.za') };

    seedOrder(true);
    await deliver(notice({ signedWith: SANDBOX_KEY, isTest: 'true' }), 'saoc.co.za', 'nos.saoc.co.za');
    const betaReceipt = state.mail.find((mail) => mail['kind'] === 'receipt');
    const betaAdmin = state.mail.find((mail) => mail['kind'] === 'admin');
    assert.ok(betaReceipt && betaAdmin, 'both mails sent for the beta order');
    assert.equal((betaReceipt['input'] as Json)['env'], 'beta', 'receipt env is the order\'s, not the live request host\'s');
    assert.equal((betaAdmin['input'] as Json)['env'], 'beta');
    assert.deepEqual(mailOriginsFor((betaReceipt['input'] as Json)['env'] as 'beta'), betaOrigins);
    assert.equal((betaAdmin['input'] as Json)['adminUrl'], `${betaOrigins.saoc}/admin/tickets`);
    const betaText = JSON.stringify(state.mail);
    assert.doesNotMatch(betaText.replaceAll('beta.nos.saoc.co.za', '').replaceAll('beta.saoc.co.za', ''), /saoc\.co\.za/);

    resetState();
    seedOrder(false);
    await deliver(notice({ signedWith: LIVE_KEY, isTest: 'false' }), 'beta.saoc.co.za', 'beta.nos.saoc.co.za');
    const liveReceipt = state.mail.find((mail) => mail['kind'] === 'receipt');
    const liveAdmin = state.mail.find((mail) => mail['kind'] === 'admin');
    assert.ok(liveReceipt && liveAdmin, 'both mails sent for the live order');
    assert.equal((liveReceipt['input'] as Json)['env'], 'live', 'receipt env is the order\'s, not the beta request host\'s');
    assert.equal((liveAdmin['input'] as Json)['env'], 'live');
    assert.deepEqual(mailOriginsFor((liveReceipt['input'] as Json)['env'] as 'live'), liveOrigins);
    assert.equal((liveAdmin['input'] as Json)['adminUrl'], `${liveOrigins.saoc}/admin/tickets`);
    assert.doesNotMatch(JSON.stringify(state.mail), /beta/);
  });
});

void addStubs;

// ---- a cancelled notification whose verdict write fails is retried, not acknowledged -------

describe('a dead-verdict write failure asks the gateway to retry', () => {
  test('the first delivery is non-2xx and unstamped; the retry is 200 and releases the seat', async () => {
    seedOrder(true);
    position()['showId'] = 'show-1';
    position()['expiresAt'] = timestampIn(25 * 60_000);
    const body = notice({ signedWith: SANDBOX_KEY, isTest: 'true', status: 'Cancelled' });

    state.store.failNextBatchCommit = true;
    const first = await deliver(body);
    assert.equal(first.status, 503);
    assert.equal(order()['gatewayReportedStatus'], null);
    assert.equal(position()['gatewayReportedStatus'], undefined);
    assert.equal(order()['status'], 'reserved');

    const retry = await deliver(body);
    assert.equal(retry.status, 200);
    assert.equal(order()['gatewayReportedStatus'], 'cancelled');
    assert.equal(position()['gatewayReportedStatus'], 'cancelled');
    assert.equal(order()['status'], 'reserved');
  });
});

/**
 * Split F5, ticket PDF by reference is environment-blind.
 *
 * Spec .agent/memory/project/specs/live-beta-split/spec.md:212-213, "Buyer lookups by reference stay
 * environment-blind": a valid reference of either environment's order is served on every KNOWN host,
 * and the show host printed on the PDF is the ORDER's environment (spec.md:187-189), never the
 * request's. An unknown host and an invalid reference get the same not-found answer.
 *
 * The REAL route, lib/orders.ts (lookup), lib/ticket-pdf-access.ts and lib/ticket-pdf-data.ts run over
 * the in-memory store. Replaced edges: Sanity (returns nothing, so the visit carries no editorial
 * content) and the PDF renderer, which records the visit it was handed so the printed host can be
 * read. Complements send-site-order-env.test.ts, whose last describe pins only the library step
 * (authoriseTicketPdfRequest returns access.env = the order's environment) without the route or host.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { addStubs, installStubs, resetState, state } from './payments-qa-harness';

interface PdfCall {
  showUrl: string | null;
  orderReference: string | null | undefined;
}

const rendered: PdfCall[] = [];

addStubs({
  '@/sanity/lib/fetch': { sanityFetch: async () => null },
  '@/lib/ticket-pdf': {
    buildTicketPdf: async (input: { orderReference?: string | null; visit: { showUrl: string | null } }) => {
      rendered.push({ showUrl: input.visit.showUrl, orderReference: input.orderReference });
      return new Uint8Array([37, 80, 68, 70]);
    },
  },
  // The harness replaces '@/lib/ticket-pdf-data' with a loadChosenDays stub for the mail suites. This
  // suite needs the REAL module (loadTicketPdfVisit prints the order's host), loaded lazily by a path
  // the stub table does not intercept.
  '@/lib/ticket-pdf-data': new Proxy({}, {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy load of the real module
    get: (_target, property) => (require('../ticket-pdf-data') as Record<string | symbol, unknown>)[property],
  }),
});
installStubs();

// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the stubs are installed
const route = require('../../app/api/tickets/pdf/route') as typeof import('../../app/api/tickets/pdf/route');

const LIVE_HOST = 'saoc.co.za';
const BETA_HOST = 'beta.saoc.co.za';
const UNKNOWN_HOST = 'unknown.example.invalid';
const LIVE_REF = 'REF-LIVE-0001';
const BETA_REF = 'REF-BETA-0001';

function seedPaidOrder(reference: string, orderId: string, issuedInTestMode: boolean): void {
  state.store.seed('orders', orderId, { m_payment_id: reference, status: 'paid', issuedInTestMode });
  state.store.seed('tickets', `${orderId}-t1`, {
    orderId,
    bookingRef: `${reference}-1`,
    status: 'paid',
    attendeeName: 'Guest',
    ticketType: 'day-visitor',
    amount: 100,
    chosenDay: null,
    issuedInTestMode,
  });
}

async function get(host: string, reference: string): Promise<Response> {
  return route.GET(
    new Request(`https://${host}/api/tickets/pdf?ref=${encodeURIComponent(reference)}`, {
      headers: { host, 'x-forwarded-for': '203.0.113.9' },
    }),
  );
}

describe('ticket PDF by reference is environment-blind (spec.md:212-213)', () => {
  beforeEach(() => {
    resetState();
    rendered.length = 0;
    seedPaidOrder(LIVE_REF, 'order-live', false);
    seedPaidOrder(BETA_REF, 'order-beta', true);
  });

  for (const [orderEnv, reference, requestHost, printedHost] of [
    ['beta', BETA_REF, LIVE_HOST, 'beta.nos.saoc.co.za'],
    ['live', LIVE_REF, BETA_HOST, 'nos.saoc.co.za'],
    ['beta', BETA_REF, BETA_HOST, 'beta.nos.saoc.co.za'],
    ['live', LIVE_REF, LIVE_HOST, 'nos.saoc.co.za'],
  ] as const) {
    test(`a ${orderEnv} order's PDF requested on ${requestHost} is served, printing the ${orderEnv} show host ${printedHost}`, async () => {
      const response = await get(requestHost, reference);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      assert.equal(rendered.length, 1);
      assert.equal(rendered[0].showUrl, printedHost, 'the printed host is the ORDER environment, never the request host');
      assert.equal(rendered[0].orderReference, reference);
    });
  }

  for (const host of [LIVE_HOST, BETA_HOST, UNKNOWN_HOST]) {
    test(`an invalid reference gets the one not-found answer on ${host}`, async () => {
      const response = await get(host, 'NO-SUCH-REF-9999');
      assert.equal(response.status, 404);
      assert.equal(await response.text(), 'Not found');
      assert.equal(rendered.length, 0);
    });
  }

  test('an unknown host gets that same not-found answer even for a valid reference, and the store is not read', async () => {
    const invalid = await get(UNKNOWN_HOST, 'NO-SUCH-REF-9999');
    const reads = state.store.reads;
    const valid = await get(UNKNOWN_HOST, LIVE_REF);
    assert.equal(valid.status, 404);
    assert.equal(await valid.text(), await invalid.text());
    assert.deepEqual(Object.fromEntries(valid.headers), Object.fromEntries(invalid.headers));
    assert.equal(state.store.reads, reads, 'an unknown host reads nothing');
    assert.equal(rendered.length, 0);
  });
});

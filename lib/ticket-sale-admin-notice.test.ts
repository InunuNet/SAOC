import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReactElement } from 'react';

import {
  buildTicketSaleLines,
  sendTicketSaleAdminNotice,
  type SendTicketSaleAdminNoticeDeps,
} from './ticket-sale-admin-notice';
import type { TicketTypeTraits } from './ticket-pdf-schedule';

// The admin notice listed the stored slugs ("early-bird:1", "wosa-conference:1 / vip:1"). It must
// list the ticket names the confirmation page shows, resolved by the same resolver.

const TRAITS: ReadonlyMap<string, TicketTypeTraits> = new Map([
  ['early-bird', { slug: 'early-bird', name: 'Early-Bird Exhibition' }],
  ['wosa-conference', { slug: 'wosa-conference', name: 'WOSA Conference' }],
  ['vip', { slug: 'vip', name: 'VIP' }],
]);

const POSITIONS = [
  { ticketType: 'wosa-conference', chosenDay: null },
  { ticketType: 'vip', chosenDay: null },
  { ticketType: 'early-bird', chosenDay: '2027-09-24' },
];

test('lines carry the supplied ticket names and keep quantities and days', () => {
  const lines = buildTicketSaleLines(
    [...POSITIONS, { ticketType: 'early-bird', chosenDay: '2027-09-25' }],
    { 'early-bird': 'Early-Bird Exhibition', vip: 'VIP', 'wosa-conference': 'WOSA Conference' },
  );
  assert.deepEqual(
    lines.map((l) => [l.product, l.quantity, l.days]),
    [
      ['WOSA Conference', 1, []],
      ['VIP', 1, []],
      ['Early-Bird Exhibition', 2, ['2027-09-24', '2027-09-25']],
    ],
  );
});

test('a type without a resolved name keeps its stored value', () => {
  const lines = buildTicketSaleLines([{ ticketType: 'retired-type', chosenDay: null }], {});
  assert.equal(lines[0]?.product, 'retired-type');
});

function productsOf(element: ReactElement): string[] {
  const { lines } = element.props as unknown as { lines?: unknown };
  assert.ok(Array.isArray(lines), 'notice carries lines');
  return lines.map((line: unknown) => {
    assert.ok(typeof line === 'object' && line !== null && 'product' in line);
    return String(line.product);
  });
}

async function sendWith(
  positions: Array<{ ticketType: string; chosenDay: string | null }>,
  deps: Omit<SendTicketSaleAdminNoticeDeps, 'mailer'>,
): Promise<string[]> {
  process.env['ADMIN_EMAIL_ALLOWLIST'] = 'admin@example.test';
  let sent: ReactElement | undefined;
  await sendTicketSaleAdminNotice(
    {
      orderReference: 'ORDER-REF',
      buyerName: 'Buyer',
      buyerEmail: 'buyer@example.test',
      positions,
      total: 300,
      adminUrl: 'https://example.test/admin/tickets',
    },
    { ...deps, mailer: { send: async ({ react }) => void (sent = react) } },
  );
  assert.ok(sent, 'a notice was sent');
  return productsOf(sent);
}

test('the sent notice lists ticket names, not slugs', async () => {
  const products = await sendWith(POSITIONS, { loadTraits: async () => TRAITS });
  assert.deepEqual(products, ['WOSA Conference', 'VIP', 'Early-Bird Exhibition']);
});

test('the notice still sends with stored values when the name lookup rejects', async () => {
  const products = await sendWith(POSITIONS, {
    loadTraits: async () => {
      throw new Error('content read failed');
    },
  });
  assert.deepEqual(products, ['wosa-conference', 'vip', 'early-bird']);
});

test('the notice still sends with stored values when the name lookup hangs', async () => {
  const products = await sendWith(POSITIONS, {
    loadTraits: () => new Promise<never>(() => undefined),
    titleLookupCapMs: 20,
  });
  assert.deepEqual(products, ['wosa-conference', 'vip', 'early-bird']);
});

test('a slug missing from the resolved map keeps its stored value', async () => {
  const partial: ReadonlyMap<string, TicketTypeTraits> = new Map([
    ['vip', { slug: 'vip', name: 'VIP' }],
  ]);
  const products = await sendWith(
    [
      { ticketType: 'retired-type', chosenDay: null },
      { ticketType: 'vip', chosenDay: null },
    ],
    { loadTraits: async () => partial },
  );
  assert.deepEqual(products, ['retired-type', 'VIP']);
});

test('a prototype-named ticket type is never read off the prototype', async () => {
  const lines = buildTicketSaleLines(
    [
      { ticketType: 'toString', chosenDay: null },
      { ticketType: 'constructor', chosenDay: null },
    ],
    {},
  );
  assert.deepEqual(
    lines.map((l) => l.product),
    ['toString', 'constructor'],
  );
  const products = await sendWith([{ ticketType: 'constructor', chosenDay: null }], {
    loadTraits: async () => TRAITS,
  });
  assert.deepEqual(products, ['constructor']);
});

test('an empty resolved title keeps the stored value', () => {
  const lines = buildTicketSaleLines([{ ticketType: 'vip', chosenDay: null }], { vip: '  ' });
  assert.equal(lines[0]?.product, 'vip');
});

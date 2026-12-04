import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReactElement } from 'react';

import { buildTicketSaleLines, sendTicketSaleAdminNotice } from './ticket-sale-admin-notice';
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

test('the sent notice lists ticket names, not slugs', async () => {
  process.env['ADMIN_EMAIL_ALLOWLIST'] = 'admin@example.test';
  let sent: ReactElement | undefined;
  await sendTicketSaleAdminNotice(
    {
      orderReference: 'ORDER-REF',
      buyerName: 'Buyer',
      buyerEmail: 'buyer@example.test',
      positions: POSITIONS,
      total: 300,
      adminUrl: 'https://example.test/admin/tickets',
    },
    {
      mailer: { send: async ({ react }) => void (sent = react) },
      loadTraits: async () => TRAITS,
    },
  );
  assert.ok(sent, 'a notice was sent');
  const products = (sent.props as { lines: Array<{ product: string }> }).lines.map((l) => l.product);
  assert.deepEqual(products, ['WOSA Conference', 'VIP', 'Early-Bird Exhibition']);
});

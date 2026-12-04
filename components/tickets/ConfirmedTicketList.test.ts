import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ConfirmedOrderDisplay } from '@/lib/orders';
import { loadConfirmedTicketTitles } from '@/lib/ticket-pdf-data';
import type { TicketTypeTraits } from '@/lib/ticket-pdf-schedule';

import { ConfirmedTicketList } from './ConfirmedTicketList';

// The confirmation page printed the stored slug ("speakers-partner · R950.00"). It must print the
// ticket's name from the same resolver the PDF and email use (resolveTicketTypeTitle).
const ACTIVE_SLUGS = [
  'day-visitor',
  'early-bird',
  'field-trip',
  'saoc-symposium',
  'speakers-partner',
  'sunset-cocktails-single',
  'vip',
  'weekend-pass',
  'wosa-conference',
] as const;

function nameFor(slug: string): string {
  return `Published name of ${slug}`;
}

const TRAITS: ReadonlyMap<string, TicketTypeTraits> = new Map(
  ACTIVE_SLUGS.map((slug) => [slug, { slug, name: nameFor(slug) }])
);

function orderOf(...ticketTypes: string[]): ConfirmedOrderDisplay {
  return {
    reference: 'ORDER-REF',
    positions: ticketTypes.map((ticketType, index) => ({
      bookingRef: `BK-${index}`,
      attendeeName: `Attendee ${index}`,
      ticketType,
      amount: 950,
      qrDataUri: 'data:image/png;base64,AAAA',
      chosenDay: null,
    })),
  };
}

async function renderList(
  order: ConfirmedOrderDisplay,
  loadTraits: () => Promise<ReadonlyMap<string, TicketTypeTraits>>
): Promise<string> {
  const ticketTitles = await loadConfirmedTicketTitles(order.positions, { loadTraits });
  return renderToStaticMarkup(
    createElement(ConfirmedTicketList, {
      confirmedOrder: order,
      downloadTicketButtonLabel: 'Download ticket',
      ticketTitles,
    })
  );
}

for (const slug of ACTIVE_SLUGS) {
  test(`confirmation list: ${slug} shows its name, not the slug`, async () => {
    const html = await renderList(orderOf(slug), async () => TRAITS);
    assert.ok(html.includes(`${nameFor(slug)} · R950.00`), html);
    assert.ok(!html.includes(`>${slug} ·`), 'raw slug still printed');
  });
}

test('confirmation list: an order with two ticket types shows both names', async () => {
  const html = await renderList(orderOf('vip', 'weekend-pass'), async () => TRAITS);
  assert.ok(html.includes(`${nameFor('vip')} · R950.00`));
  assert.ok(html.includes(`${nameFor('weekend-pass')} · R950.00`));
});

test('confirmation list: an unknown slug renders the stored value without throwing', async () => {
  const html = await renderList(orderOf('retired-type', 'vip'), async () => TRAITS);
  assert.ok(html.includes('>retired-type · R950.00'));
  assert.ok(html.includes(`${nameFor('vip')} · R950.00`));
});

test('confirmation list: a failed name lookup keeps the page rendering the stored value', async () => {
  const html = await renderList(orderOf('speakers-partner'), async () => {
    throw new Error('content read failed');
  });
  assert.ok(html.includes('>speakers-partner · R950.00'));
  assert.ok(html.includes('Download ticket'));
  assert.ok(html.includes('BK-0'));
});

test('confirmation list: without titles supplied it renders the stored value as before', () => {
  const html = renderToStaticMarkup(
    createElement(ConfirmedTicketList, {
      confirmedOrder: orderOf('vip'),
      downloadTicketButtonLabel: 'Download ticket',
    })
  );
  assert.ok(html.includes('>vip · R950.00'));
});

test('confirmation list: a ticket-reference view hides the download and never prints an order ref', () => {
  const html = renderToStaticMarkup(
    createElement(ConfirmedTicketList, {
      confirmedOrder: { ...orderOf('vip'), reference: '', viaTicketRef: true },
      downloadTicketButtonLabel: 'Download ticket',
    })
  );
  assert.ok(html.includes('BK-0'));
  assert.ok(!html.includes('Download ticket'));
});

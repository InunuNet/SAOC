// Regression test: the tickets hub is the order form (Brad, 30 Nov 2026, Option H). Covers the
// order link (parse and serialise), the idempotency-key rotation, the multi-line expansion of the
// checkout payload and the route's mixed-order rules. No network, Firestore or secret is touched.
//   npx tsx --test scripts/checks/regressions/ticket-hub-order.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { inFlowBarIsBelow, stickyBarShown } from '../../../lib/hub-sticky-bar.ts';
import {
  buildLineItemsFromCart,
  failedSlugsFromKeys,
  MAX_PER_TYPE_ON_HUB,
  MAX_TICKETS_PER_BOOKING,
  parseOrderItems,
  resolveIdempotencyKey,
  serialiseOrderItems,
} from '../../../lib/cart.ts';

const ROUTE = readFileSync(
  new URL('../../../app/api/tickets/checkout/route.ts', import.meta.url),
  'utf8',
);
const DAY = '2027-09-25';

test('parse reads typed lines with an optional day, in order', () => {
  assert.deepEqual(parseOrderItems(`vip:2,day-visitor@${DAY}:3`), [
    { slug: 'vip', day: null, quantity: 2 },
    { slug: 'day-visitor', day: DAY, quantity: 3 },
  ]);
});

test('parse drops what it cannot trust, never repairs it', () => {
  assert.deepEqual(parseOrderItems(undefined), []);
  assert.deepEqual(parseOrderItems(['vip:1']), []);
  assert.deepEqual(parseOrderItems('vip:0,vip:x,:2,VIP:1,a b:1,vip@bad:1'), []);
  assert.deepEqual(parseOrderItems('vip:1,vip:2'), [{ slug: 'vip', day: null, quantity: 1 }]);
  assert.deepEqual(parseOrderItems(`vip:${MAX_PER_TYPE_ON_HUB + 1}`), []);
});

test('parse keeps the booking within the one named per-booking cap', () => {
  const raw = Array.from({ length: 6 }, (_, i) => `t${i}:${MAX_PER_TYPE_ON_HUB}`).join(',');
  const total = parseOrderItems(raw).reduce((sum, item) => sum + item.quantity, 0);
  assert.ok(total <= MAX_TICKETS_PER_BOOKING, `total ${total}`);
  assert.equal(total, MAX_TICKETS_PER_BOOKING);
});

test('serialise is the inverse of parse and leaves empty lines out', () => {
  const items = [
    { slug: 'vip', day: null, quantity: 2 },
    { slug: 'sunset', day: null, quantity: 0 },
    { slug: 'day-visitor', day: DAY, quantity: 3 },
  ];
  const text = serialiseOrderItems(items);
  assert.equal(text, `vip:2,day-visitor@${DAY}:3`);
  assert.deepEqual(parseOrderItems(text), [items[0], items[2]]);
});

test('the idempotency key rotates when a line changes and holds on a replay', () => {
  let n = 0;
  const make = () => `key-${(n += 1)}`;
  const first = resolveIdempotencyKey(null, 'order-a', make);
  assert.equal(first, 'key-1');
  assert.equal(resolveIdempotencyKey({ key: first, payload: 'order-a' }, 'order-a', make), first);
  assert.equal(resolveIdempotencyKey({ key: first, payload: 'order-a' }, 'order-b', make), 'key-2');
});

test('several lines expand to one line item per ticket, in line order, each with its day', () => {
  const row = (name) => ({ attendeeName: name, attendeeEmail: `${name}@example.com` });
  const items = buildLineItemsFromCart(
    { vip: 1, 'day-visitor': 2 },
    { vip: [row('a')], 'day-visitor': [row('b'), row('c')] },
    ['vip', 'day-visitor'],
    { 'day-visitor': [DAY, DAY] },
  );
  assert.deepEqual(
    items.map((i) => [i.ticketType, i.attendeeName, i.chosenDay]),
    [
      ['vip', 'a', undefined],
      ['day-visitor', 'b', DAY],
      ['day-visitor', 'c', DAY],
    ],
  );
  assert.throws(() => buildLineItemsFromCart({ vip: 2 }, { vip: [row('a')] }, ['vip']));
});

test('the route names the failing ticket types on both 409s (additive)', () => {
  assert.match(ROUTE, /ticketTypes: \[slug\]/);
  assert.match(ROUTE, /ticketTypes: outcome\.ticketTypes/);
});

test('the route refuses Speakers Partner in any mix and has no rule against other mixes', () => {
  assert.match(ROUTE, /one ticket per order, on its own/);
  assert.match(
    ROUTE,
    /parsedLineItems\.every\(\(lineItem\) => isRestrictedTicketSlug\(lineItem\.ticketType\)\)/,
  );
  assert.doesNotMatch(ROUTE, /cannot be combined|one ticket type per order/i);
});

test('a day-qualified 409 key maps back to its line slug, once', () => {
  assert.deepEqual(failedSlugsFromKeys([`early-bird::${DAY}`, 'vip', 'early-bird::2027-09-26']), [
    'early-bird',
    'vip',
  ]);
  assert.deepEqual(failedSlugsFromKeys([]), []);
});

test('the day error is flagged only for a bought day product, derived on every render', () => {
  const form = readFileSync(
    new URL('../../../components/tickets/TicketPurchaseForm.tsx', import.meta.url),
    'utf8',
  );
  const start = form.indexOf('const dayInvalid = ');
  assert.ok(start > 0, 'dayInvalid is defined');
  const definition = form.slice(start, form.indexOf(';', start));
  assert.match(definition, /cart\.days\[slug\] === null/);
  assert.match(definition, /cart\.quantities\[slug\] \?\? 0\) > 0/);
  assert.match(definition, /requiresDaySelection/);
});

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

test('the sticky bar (NOS Design TH-R1) is the compacted checkout total row, hub only', () => {
  const hub = read('components/tickets/keepsake/HubOrder.tsx');
  const css = read('app/(nos)/national-show/nos-structure.css');
  assert.match(hub, /new IntersectionObserver/);
  assert.match(hub, /stickyBarShown\(active, inFlowBelow\)/);
  assert.match(hub, /rootMargin: `0px 0px -\$\{STICKY_BAR_HEIGHT\}px 0px`/);
  assert.match(hub, /active=\{order\.ticketCount > 0\}/);
  assert.match(hub, /role="status" aria-live="off"/);
  assert.match(hub, /className="nk-order-sticky"/);
  assert.match(hub, /nk-checkout-total/);
  const block = css.slice(css.indexOf('.nos-theme .nk-order-sticky {'));
  assert.match(block, /position: fixed/);
  assert.match(block, /height: calc\(48px \+ env\(safe-area-inset-bottom/);
  assert.match(block, /border-top: 1px solid var\(--rule\)/);
  assert.match(block, /prefers-reduced-motion: no-preference/);
  assert.doesNotMatch(css, /html\[data-hub-sticky\] body/);
  assert.match(css, /scroll-padding-bottom: calc\(48px/);
  // The order page and checkout form stay un-sticky: the CTA sits below the terms.
  assert.doesNotMatch(read('components/tickets/TicketPurchaseForm.tsx'), /nk-order-sticky/);
});

test('a multi-line order puts each summary card at the head of its own line section', () => {
  const page = read('app/(nos)/tickets/order/page.tsx');
  const form = read('components/tickets/TicketPurchaseForm.tsx');
  assert.match(page, /const multi = lines\.length > 1/);
  assert.match(page, /lineSummaries=\{multi \? summaries : undefined\}/);
  assert.match(page, /\{multi \? null : summaries\[lines\[0\]\.doc\.slug\]\}/);
  assert.match(form, /multi && lineSummaries\?\.\[slug\] \? lineSummaries\[slug\] : null/);
  assert.match(read('app/(nos)/national-show/nos-structure.css'), /\.nk-order-line \+ \.nk-order-line/);
});

test('the multi-line order spaces lines 56/40px and pairs card and stepper from 1024px', () => {
  const css = read('app/(nos)/national-show/nos-structure.css');
  assert.match(css, /\.nk-order-line \+ \.nk-order-line \{\s*margin-top: 44px/);
  assert.match(css, /\.nk-order-line \+ \.nk-order-line \{\s*margin-top: 28px/);
  assert.match(css, /@media \(min-width: 1024px\) \{\s*\.nos-theme \.nk-order-line \{\s*grid-template-columns: minmax\(0, 560px\) minmax\(0, 1fr\)/);
  // The second track is 1fr so attendee cards span the whole form column: right edge = terms/CTA.
  assert.doesNotMatch(css, /\.nk-order-line \{[^}]*justify-content: start/);
  assert.match(css, /\.nk-order-line > \.nk-field \{[^}]*align-self: end/);
});

test('the sticky bar shows only while the in-flow bar is below the viewport', () => {
  const root = 700; // observed viewport bottom, already inset by the bar height
  const below = { isIntersecting: false, top: 900, rootBottom: root };
  const inView = { isIntersecting: true, top: 400, rootBottom: root };
  const above = { isIntersecting: false, top: -200, rootBottom: root };
  assert.equal(stickyBarShown(true, inFlowBarIsBelow(below)), true);
  assert.equal(stickyBarShown(true, inFlowBarIsBelow(inView)), false);
  assert.equal(stickyBarShown(true, inFlowBarIsBelow(above)), false, 'passed: never over the footer');
  assert.equal(stickyBarShown(false, inFlowBarIsBelow(below)), false, 'total 0: hidden');
  // Hand-off: the in-flow bar just under the inset edge is still "below", so the sticky bar covers
  // that strip; one pixel higher it is in view and the sticky bar is gone. Never both, never neither.
  assert.equal(inFlowBarIsBelow({ isIntersecting: false, top: root, rootBottom: root }), true);
  assert.equal(inFlowBarIsBelow({ isIntersecting: true, top: root - 1, rootBottom: root }), false);
});

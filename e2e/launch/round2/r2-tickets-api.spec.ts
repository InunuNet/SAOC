// Round 2, T1: ticket API tier. Table-driven; local dev server only; nothing is settled or paid.
// A case that exposes a defect stays failing (no retries, no loosened assertions).
import { expect, test } from '@playwright/test';

import { ipHeaders, nosOrigin, registerCases, runId } from './r2-common';
import {
  cart,
  checkout,
  expectCreated,
  line,
  loadCatalogue,
  localCall,
  newKey,
  ticketStatus,
  type CheckoutBody,
} from './r2-tickets';

const AREA = 'tickets';
const MAX_BODY_BYTES = 131_072;
const LIMIT_PER_WINDOW = 10;
const NAME_MAX = 100;
const EMAIL_MAX = 254;
const DAY = '2027-09-25';

interface Case {
  id: string;
  title: string;
  input: { slug?: string; body: (id: string) => CheckoutBody; status: number; key?: string | null };
}

const same = (slug: string, n: number, id: string, day?: string) =>
  Array.from({ length: n }, (_, i) => line(id, slug, i + 1, day));

const withLine = (id: string, patch: Record<string, unknown>, slug = 'vip') =>
  cart([{ ...line(id, slug), ...patch }]);

const REJECTS: Case[] = [
  { id: 'T1-02', title: 'two tickets same slug (two lines)', input: { body: (id) => cart(same('vip', 2, id)), status: 201 } },
  { id: 'T1-03', title: 'ten tickets in one cart', input: { body: (id) => cart(same('weekend-pass', 10, id)), status: 201 } },
  { id: 'T1-04', title: '20 tickets (MAX_LINE_ITEMS) accepted', input: { body: (id) => cart(same('weekend-pass', 20, id)), status: 201 } },
  { id: 'T1-05', title: '21 line items rejected', input: { body: (id) => cart(same('weekend-pass', 21, id)), status: 400 } },
  { id: 'T1-06', title: 'zero line items rejected', input: { body: () => cart([]), status: 400 } },
  { id: 'T1-07', title: 'lineItems missing', input: { body: () => cart(undefined), status: 400 } },
  { id: 'T1-08', title: 'lineItems is an object not array', input: { body: (id) => cart(line(id, 'vip')), status: 400 } },
  { id: 'T1-09', title: 'unknown slug', input: { body: (id) => cart([line(id, 'no-such-ticket')]), status: 400 } },
  { id: 'T1-10', title: 'empty slug', input: { body: (id) => cart([line(id, '')]), status: 400 } },
  { id: 'T1-11', title: '5000-char slug', input: { body: (id) => cart([line(id, 'a'.repeat(5000))]), status: 400 } },
  { id: 'T1-12', title: 'slug not a string (number)', input: { body: (id) => cart([{ ...line(id, 'vip'), ticketType: 7 }]), status: 400 } },
  { id: 'T1-13', title: 'workshops (hidden, coming soon) not purchasable', input: { body: (id) => cart([line(id, 'workshops')]), status: 400 } },
  { id: 'T1-14', title: 'day type with no day', input: { body: (id) => cart([line(id, 'early-bird')]), status: 400 } },
  { id: 'T1-15', title: 'early-bird Thursday 2027-09-23 outside window', input: { body: (id) => cart([line(id, 'early-bird', 1, '2027-09-23')]), status: 400 } },
  { id: 'T1-16', title: 'early-bird day after window', input: { body: (id) => cart([line(id, 'early-bird', 1, '2027-09-27')]), status: 400 } },
  { id: 'T1-17', title: 'early-bird malformed day', input: { body: (id) => cart([line(id, 'early-bird', 1, '25/09/2027')]), status: 400 } },
  { id: 'T1-18', title: 'early-bird valid day 2027-09-24', input: { body: (id) => cart([line(id, 'early-bird', 1, '2027-09-24')]), status: 201 } },
  { id: 'T1-19', title: 'early-bird same ticket two different days', input: { body: (id) => cart([line(id, 'early-bird', 1, '2027-09-24'), line(id, 'early-bird', 2, '2027-09-26')]), status: 201 } },
  { id: 'T1-20', title: 'day sent on a type that takes none', input: { body: (id) => withLine(id, { chosenDay: DAY }), status: 400 } },
  { id: 'T1-21', title: 'termsAccepted false', input: { body: (id) => cart([line(id, 'vip')], { termsAccepted: false }), status: 400 } },
  { id: 'T1-22', title: 'termsAccepted missing', input: { body: (id) => cart([line(id, 'vip')], { termsAccepted: undefined }), status: 400 } },
  { id: 'T1-23', title: 'termsAccepted is the string "true"', input: { body: (id) => cart([line(id, 'vip')], { termsAccepted: 'true' }), status: 400 } },
  { id: 'T1-24', title: 'stale termsVersion', input: { body: (id) => cart([line(id, 'vip')], { termsVersion: '01/01/2020' }), status: 400 } },
  { id: 'T1-25', title: 'stale refundPolicyVersion', input: { body: (id) => cart([line(id, 'vip')], { refundPolicyVersion: '01/01/2020' }), status: 400 } },
  { id: 'T1-26', title: 'showId other than nationalShow', input: { body: (id) => cart([line(id, 'vip')], { showId: 'otherShow' }), status: 400 } },
  { id: 'T1-27', title: 'whitespace-only attendee name', input: { body: (id) => withLine(id, { attendeeName: '   ' }), status: 400 } },
  { id: 'T1-28', title: `name of exactly ${NAME_MAX} chars`, input: { body: (id) => withLine(id, { attendeeName: 'n'.repeat(NAME_MAX) }), status: 201 } },
  { id: 'T1-29', title: `name of ${NAME_MAX + 1} chars`, input: { body: (id) => withLine(id, { attendeeName: 'n'.repeat(NAME_MAX + 1) }), status: 400 } },
  { id: 'T1-30', title: '10000-char name', input: { body: (id) => withLine(id, { attendeeName: 'n'.repeat(10_000) }), status: 400 } },
  { id: 'T1-31', title: 'script tag name stored as text, not rejected 500', input: { body: (id) => withLine(id, { attendeeName: '<script>alert(1)</script>' }), status: 201 } },
  { id: 'T1-32', title: 'img onerror name', input: { body: (id) => withLine(id, { attendeeName: '<img src=x onerror=alert(1)>' }), status: 201 } },
  { id: 'T1-33', title: 'emoji name', input: { body: (id) => withLine(id, { attendeeName: 'Orchid \u{1F33A}\u{1F33A} Fan' }), status: 201 } },
  { id: 'T1-34', title: 'RTL name', input: { body: (id) => withLine(id, { attendeeName: 'محمد דוד' }), status: 201 } },
  { id: 'T1-35', title: 'name starting with = (formula)', input: { body: (id) => withLine(id, { attendeeName: '=HYPERLINK("x")' }), status: 201 } },
  { id: 'T1-36', title: 'name starting with + - @', input: { body: (id) => withLine(id, { attendeeName: '+1 -2 @3' }), status: 201 } },
  { id: 'T1-37', title: 'email a@b.c (one-letter tld)', input: { body: (id) => withLine(id, { attendeeEmail: `${id}@b.c` }), status: 201 } },
  { id: 'T1-38', title: 'email with trailing dot', input: { body: (id) => withLine(id, { attendeeEmail: `${id}@example.com.` }), status: 400 } },
  { id: 'T1-39', title: 'email with space', input: { body: (id) => withLine(id, { attendeeEmail: 'a b@example.com' }), status: 400 } },
  { id: 'T1-40', title: 'email with two @', input: { body: (id) => withLine(id, { attendeeEmail: 'a@b@example.com' }), status: 400 } },
  { id: 'T1-41', title: 'email with unicode domain', input: { body: (id) => withLine(id, { attendeeEmail: `${id}@münchen.de` }), status: 201 } },
  { id: 'T1-42', title: `email of ${EMAIL_MAX + 1} chars`, input: { body: () => withLine('x', { attendeeEmail: `${'a'.repeat(62)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}.com` }), status: 400 } },
  { id: 'T1-43', title: 'email with 65-char local part', input: { body: () => withLine('x', { attendeeEmail: `${'a'.repeat(65)}@example.com` }), status: 400 } },
  { id: 'T1-44', title: 'email missing', input: { body: (id) => withLine(id, { attendeeEmail: undefined }), status: 400 } },
  { id: 'T1-45', title: 'client-sent price is ignored (total from catalogue)', input: { body: (id) => cart([{ ...line(id, 'vip'), price: 1, amount: 1 }], { price: 1, amount: 1, total: 1 }), status: 201 } },
  { id: 'T1-46', title: 'client-sent status paid / issuedInTestMode ignored', input: { body: (id) => cart([{ ...line(id, 'vip'), status: 'paid' }], { status: 'paid', issuedInTestMode: false }), status: 201 } },
  { id: 'T1-47', title: 'negative quantity field on a normal ticket', input: { body: (id) => cart([{ ...line(id, 'vip'), quantity: -1 }]), status: 201 } },
  { id: 'T1-48', title: 'speakers-partner via public checkout', input: { body: (id) => cart([line(id, 'speakers-partner')]), status: 400 } },
  { id: 'T1-49', title: 'symposium without registration', input: { body: (id) => cart([line(id, 'saoc-symposium')]), status: 400 } },
  { id: 'T1-50', title: 'registration is a string', input: { body: (id) => withLine(id, { registration: 'x' }, 'saoc-symposium'), status: 400 } },
];

const ATTENDING: Record<string, string> = {
  'saoc-symposium': 'SAOC Symposium Normal Ticket',
  'wosa-conference': 'WOSA Symposium Normal Ticket',
  'sunset-cocktails-single': 'Sunset Cocktails',
};

const hasRegistrationRules = (id: string, patch: Record<string, unknown>, slug = 'saoc-symposium') => {
  const registration = {
    title: 'Mr',
    firstName: 'E2E',
    surname: id,
    preferredName: 'E2E',
    email: `${id.toLowerCase()}@example.com`,
    mobile: '+27821234567',
    judgeAccredited: 'No',
    judgeOrganisation: 'Not applicable',
    judgeCommunication: 'No',
    judgeForum: 'No',
    country: 'South Africa',
    province: 'Western Cape',
    societies: ['None'],
    attending: ATTENDING[slug],
    dietary: 'None',
    ...patch,
  };
  return cart([{ ...line(id, slug), registration }]);
};

const REGISTRATION: Case[] = [
  { id: 'T1-51', title: 'province with a non-SA country', input: { body: (id) => hasRegistrationRules(id, { country: 'Kenya', province: 'Western Cape' }), status: 400 } },
  { id: 'T1-52', title: 'exclusive societies combined', input: { body: (id) => hasRegistrationRules(id, { societies: ['None', 'Independent Member'] }), status: 400 } },
  { id: 'T1-53', title: 'attending mismatch for ticket', input: { body: (id) => hasRegistrationRules(id, { attending: 'WOSA Symposium Normal Ticket' }), status: 400 } },
  { id: 'T1-54', title: 'dietary Other without text', input: { body: (id) => hasRegistrationRules(id, { dietary: 'Other' }), status: 400 } },
  { id: 'T1-55', title: 'dietaryOther of 101 chars', input: { body: (id) => hasRegistrationRules(id, { dietary: 'Other', dietaryOther: 'd'.repeat(101) }), status: 400 } },
  { id: 'T1-56', title: 'bad title', input: { body: (id) => hasRegistrationRules(id, { title: 'Zorg' }), status: 400 } },
  { id: 'T1-57', title: 'mobile of 31 chars', input: { body: (id) => hasRegistrationRules(id, { mobile: '1'.repeat(31) }), status: 400 } },
  { id: 'T1-58', title: 'sameAsAttendee1 on person 0', input: { body: (id) => hasRegistrationRules(id, { sameAsAttendee1: ['contact'] }), status: 400 } },
];

async function expectReject(
  request: Parameters<typeof checkout>[0],
  id: string,
  row: Case['input'],
): Promise<string> {
  const result = await checkout(request, id, row.body(id), { key: row.key });
  expect(result.status, `${id}: ${result.text.slice(0, 300)}`).toBe(row.status);
  if (row.status === 201) {
    const body = result.json ?? {};
    const lines = (row.body(id).lineItems as Array<{ ticketType: string }>) ?? [];
    await expectCreated(request, result, lines);
    return `201 ref=${String(body.bookingRef)}`;
  }
  expect(result.text, 'no stack trace or internals').not.toMatch(/at \w+ \(|firestore|FirebaseError/i);
  return `${result.status} ${result.text.slice(0, 120)}`;
}

// The first valid order seeds the catalogue so total checks use live prices.
test.beforeAll(async ({ request }) => {
  await loadCatalogue(request);
});

registerCases(
  AREA,
  [...REJECTS, ...REGISTRATION].map((c) => ({ id: c.id, title: c.title, input: c })),
  (row, _info, request) => expectReject(request, row.id, row.input),
);

// T1-01: one valid ticket of every sold type; total comes from the live catalogue.
const SINGLES = ['vip', 'sunset-cocktails-single', 'weekend-pass', 'early-bird', 'saoc-symposium', 'wosa-conference'];
registerCases(
  AREA,
  SINGLES.map((slug, i) => ({ id: `T1-01${String.fromCharCode(97 + i)}`, title: `single ${slug}`, input: slug })),
  async (slug, _info, request) => {
    const id = `t101${slug.replace(/[^a-z]/g, '').slice(0, 6)}`;
    const base = line(id, slug, 1, slug === 'early-bird' ? DAY : undefined);
    const registration = slug in ATTENDING;
    const body = registration ? hasRegistrationRules(id, {}, slug) : cart([base]);
    const result = await checkout(request, id, body);
    const ref = await expectCreated(request, result, (body.lineItems as Array<{ ticketType: string }>));
    return `ref=${ref}`;
  },
);

// ---- Idempotency-Key ----
const IDEM_BAD: Array<{ id: string; title: string; input: string | null }> = [
  { id: 'T1-60', title: 'Idempotency-Key missing', input: null },
  { id: 'T1-61', title: 'Idempotency-Key nil UUID', input: '00000000-0000-0000-0000-000000000000' },
  { id: 'T1-62', title: 'Idempotency-Key max UUID', input: 'ffffffff-ffff-ffff-ffff-ffffffffffff' },
  { id: 'T1-63', title: 'Idempotency-Key malformed', input: 'not-a-uuid' },
  { id: 'T1-64', title: 'Idempotency-Key 5000 chars', input: 'a'.repeat(5000) },
];
registerCases(AREA, IDEM_BAD, async (key, _info, request) => {
  const id = `idem${Math.abs(hashOf(String(key)))}`;
  const result = await checkout(request, id, cart([line(id, 'vip')]), { key });
  expect(result.status, result.text.slice(0, 200)).toBe(400);
  return `400`;
});

function hashOf(text: string): number {
  let h = 0;
  for (const ch of text) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0;
  return h;
}

registerCases(AREA, [{ id: 'T1-65', title: 'same key + same payload replays the same order', input: 0 }], async (_n, _i, request) => {
  const id = 't165';
  const body = cart([line(id, 'vip')]);
  const key = newKey();
  const first = await checkout(request, id, body, { key });
  const second = await checkout(request, id, body, { key });
  expect(first.status).toBe(201);
  expect(second.status, second.text.slice(0, 200)).toBe(200);
  expect(second.json?.bookingRef, 'same order').toBe(first.json?.bookingRef);
});

registerCases(AREA, [{ id: 'T1-66', title: 'same key + different payload is 409', input: 0 }], async (_n, _i, request) => {
  const id = 't166';
  const key = newKey();
  const first = await checkout(request, id, cart([line(id, 'vip')]), { key });
  const second = await checkout(request, id, cart([line(id, 'weekend-pass')]), { key });
  expect(first.status).toBe(201);
  expect(second.status, second.text.slice(0, 200)).toBe(409);
});

registerCases(AREA, [{ id: 'T1-67', title: 'same payload + new key makes a second order', input: 0 }], async (_n, _i, request) => {
  const id = 't167';
  const body = cart([line(id, 'vip')]);
  const first = await checkout(request, id, body);
  const second = await checkout(request, id, body);
  expect(first.status).toBe(201);
  expect(second.status).toBe(201);
  expect(second.json?.bookingRef).not.toBe(first.json?.bookingRef);
});

// ---- Transport ----
registerCases(AREA, [{ id: 'T1-70', title: 'body over 131072 bytes is 413', input: 0 }], async (_n, _i, request) => {
  const id = 't170';
  const result = await checkout(request, id, null, { rawBody: JSON.stringify(cart([line(id, 'vip')], { pad: 'x'.repeat(MAX_BODY_BYTES) })) });
  expect(result.status, result.text.slice(0, 200)).toBe(413);
});
registerCases(AREA, [{ id: 'T1-71', title: 'wrong content-type', input: 0 }], async (_n, _i, request) => {
  const id = 't171';
  const result = await checkout(request, id, cart([line(id, 'vip')]), { contentType: 'text/plain' });
  expect(result.status, `${result.status} ${result.text.slice(0, 200)}`).toBeGreaterThanOrEqual(400);
  expect(result.status).toBeLessThan(500);
});
registerCases(AREA, [{ id: 'T1-72', title: 'malformed JSON is 400', input: 0 }], async (_n, _i, request) => {
  const result = await checkout(request, 't172', null, { rawBody: '{"showId":' });
  expect(result.status, result.text.slice(0, 200)).toBe(400);
});
registerCases(AREA, [{ id: 'T1-73', title: 'JSON array body is 400', input: 0 }], async (_n, _i, request) => {
  const result = await checkout(request, 't173', null, { rawBody: '[]' });
  expect(result.status, result.text.slice(0, 200)).toBe(400);
});
registerCases(AREA, [{ id: 'T1-74', title: 'JSON null body is 400', input: 0 }], async (_n, _i, request) => {
  const result = await checkout(request, 't174', null, { rawBody: 'null' });
  expect(result.status, result.text.slice(0, 200)).toBe(400);
});
registerCases(AREA, [{ id: 'T1-75', title: 'GET on checkout is 405', input: 'GET' as const }, { id: 'T1-76', title: 'PUT on checkout is 405', input: 'PUT' as const }], async (method, _i, request) => {
  const result = await checkout(request, `t17${method}`, cart([]), { method });
  expect(result.status, result.text.slice(0, 200)).toBe(405);
});

// ---- Status, pdf, recover ----
const STATUS_REFS = [
  { id: 'T1-80', title: 'status unknown ref is 404', input: 'SAOC-2027-ZZZZZZZZZZZZ' },
  { id: 'T1-81', title: 'status malformed ref', input: 'x y/../z' },
  { id: 'T1-82', title: 'status 5000-char ref', input: 'R'.repeat(5000) },
  { id: 'T1-83', title: 'status empty ref', input: '' },
];
registerCases(AREA, STATUS_REFS, async (ref, _i, request) => {
  const result = await ticketStatus(request, ref, `s${hashOf(ref)}`);
  expect([400, 404], `${result.status} ${result.text.slice(0, 200)}`).toContain(result.status);
  expect(result.text).not.toMatch(/firestore|stack|at \w+ \(/i);
});
registerCases(AREA, [{ id: 'T1-84', title: 'pdf: no token / wrong token / unknown ref are the same 404', input: 0 }], async (_n, _i, request) => {
  const base = `${nosOrigin()}/api/tickets/pdf`;
  const headers = ipHeaders('pdf', runId());
  const probes = [`${base}`, `${base}?ref=SAOC-2027-ZZZZZZZZZZZZ`, `${base}?ref=SAOC-2027-ZZZZZZZZZZZZ&token=bad`, `${base}?token=bad`];
  const results = await Promise.all(probes.map((url) => localCall(request, 'GET', url, { headers })));
  for (const r of results) expect(r.status, r.text.slice(0, 200)).toBe(404);
  expect(new Set(results.map((r) => r.text)).size, 'identical bodies for every failure').toBe(1);
});
registerCases(AREA, [{ id: 'T1-85', title: 'recover with a tampered token is a 404', input: 0 }], async (_n, _i, request) => {
  const result = await localCall(request, 'GET', `${nosOrigin()}/tickets/recover?token=${'A'.repeat(64)}.${'B'.repeat(64)}`, { headers: ipHeaders('recover', runId()) });
  expect(result.status).toBe(404);
});
registerCases(AREA, [{ id: 'T1-86', title: 'status of another order reveals only a status word', input: 0 }], async (_n, _i, request) => {
  const id = 't186';
  const made = await checkout(request, id, cart([line(id, 'vip')]));
  expect(made.status).toBe(201);
  const status = await ticketStatus(request, String(made.json?.bookingRef));
  expect(Object.keys(status.json ?? {}), 'no PII or totals in status').toEqual(['status']);
});

// ---- Forged payment notifications: status must not change, no email ----
const FORGED: Array<{ id: string; title: string; input: Record<string, string> }> = [
  { id: 'T1-90', title: 'bad Hash, Status Complete', input: { Status: 'Complete', Hash: 'f'.repeat(128) } },
  { id: 'T1-91', title: 'missing Hash, Status Complete', input: { Status: 'Complete' } },
  { id: 'T1-92', title: 'bad Hash, changed Amount 0.01', input: { Status: 'Complete', Amount: '0.01', Hash: 'a'.repeat(128) } },
  { id: 'T1-93', title: 'bad Hash, Status Cancelled', input: { Status: 'Cancelled', Hash: 'b'.repeat(128) } },
  { id: 'T1-94', title: 'bad Hash, Status Error', input: { Status: 'Error', Hash: 'c'.repeat(128) } },
  { id: 'T1-95', title: 'bad Hash, Status Abandoned', input: { Status: 'Abandoned', Hash: 'd'.repeat(128) } },
  { id: 'T1-96', title: 'bad Hash, Status PendingInvestigation', input: { Status: 'PendingInvestigation', Hash: 'e'.repeat(128) } },
  { id: 'T1-97', title: 'bad Hash, IsTest flipped to false', input: { Status: 'Complete', IsTest: 'false', Hash: '1'.repeat(128) } },
];
registerCases(AREA, FORGED, async (fields, info, request) => {
  const id = `forge${info.title.slice(0, 5).replace(/\W/g, '')}${hashOf(JSON.stringify(fields))}`.slice(0, 20);
  const made = await checkout(request, id, cart([line(id, 'vip')]));
  expect(made.status).toBe(201);
  const ref = String(made.json?.bookingRef);
  const form = new URLSearchParams({
    SiteCode: 'FORGED', TransactionId: 'forged-tx', TransactionReference: ref, Amount: '350.00',
    CurrencyCode: 'ZAR', IsTest: 'true', StatusMessage: 'forged', ...fields,
  });
  const result = await localCall(request, 'POST', `${nosOrigin()}/api/tickets/ozow-itn`, {
    headers: { ...ipHeaders('itn', runId()), 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  });
  expect(result.status, result.text.slice(0, 200)).toBe(200);
  const after = await ticketStatus(request, ref);
  expect(after.json?.status, 'forged notify must not change the order').toBe('reserved');
});
registerCases(AREA, [{ id: 'T1-98', title: 'notify for an unknown TransactionReference changes nothing', input: 0 }], async (_n, _i, request) => {
  const form = new URLSearchParams({ SiteCode: 'FORGED', TransactionReference: 'SAOC-2027-ZZZZZZZZZZZZ', Status: 'Complete', Hash: '9'.repeat(128) });
  const result = await localCall(request, 'POST', `${nosOrigin()}/api/tickets/ozow-itn`, {
    headers: { ...ipHeaders('itn2', runId()), 'content-type': 'application/x-www-form-urlencoded' }, data: form.toString(),
  });
  expect(result.status).toBe(200);
  expect((await ticketStatus(request, 'SAOC-2027-ZZZZZZZZZZZZ')).status).toBe(404);
});
registerCases(AREA, [{ id: 'T1-99', title: 'notify body over 16 KB is refused or ignored', input: 0 }], async (_n, _i, request) => {
  const result = await localCall(request, 'POST', `${nosOrigin()}/api/tickets/ozow-itn`, {
    headers: { ...ipHeaders('itn3', runId()), 'content-type': 'application/x-www-form-urlencoded' },
    data: `Status=Complete&pad=${'x'.repeat(20_000)}`,
  });
  expect(result.status, result.text.slice(0, 200)).toBeLessThan(500);
});
registerCases(AREA, [{ id: 'T1-100', title: 'PayFast itn forged post is not accepted as payment', input: 0 }], async (_n, _i, request) => {
  const id = 't1100';
  const made = await checkout(request, id, cart([line(id, 'vip')]));
  const ref = String(made.json?.bookingRef);
  const form = new URLSearchParams({ m_payment_id: ref, payment_status: 'COMPLETE', amount_gross: '350.00', signature: '0'.repeat(32) });
  const result = await localCall(request, 'POST', `${nosOrigin()}/api/tickets/itn`, {
    headers: { ...ipHeaders('itn4', runId()), 'content-type': 'application/x-www-form-urlencoded' }, data: form.toString(),
  });
  expect(result.status).toBeLessThan(500);
  expect((await ticketStatus(request, ref)).json?.status).toBe('reserved');
});

// ---- Rate limit: 10 pass, the 11th is 429 (invalid carts count; they are cheap and hold no seats) ----
registerCases(AREA, [{ id: 'T1-110', title: 'checkout limiter: 10 pass, 11th is 429 with Retry-After', input: 0 }], async (_n, _i, request) => {
  const group = 'ratelimit-checkout';
  const codes: number[] = [];
  let last = await checkout(request, group, cart([]), { group });
  codes.push(last.status);
  for (let i = 1; i <= LIMIT_PER_WINDOW; i += 1) {
    last = await checkout(request, group, cart([]), { group });
    codes.push(last.status);
  }
  expect(codes.slice(0, LIMIT_PER_WINDOW).every((c) => c === 400), `first ten: ${codes.join(',')}`).toBe(true);
  expect(last.status, `codes ${codes.join(',')}`).toBe(429);
  expect(last.headers['retry-after'], 'Retry-After header').toBeTruthy();
  const other = await checkout(request, 'other-ip', cart([]), { group: 'ratelimit-other' });
  expect(other.status, 'a different IP is not limited').toBe(400);
  return codes.join(',');
});


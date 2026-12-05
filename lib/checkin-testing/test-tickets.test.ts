import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Timestamp } from 'firebase-admin/firestore';
import { renderToStaticMarkup } from 'react-dom/server';

import { generateTestBookingRef, isLookupableRef } from '@/lib/booking-ref';
import { withMailOrigins } from '@/lib/email';
import { FakeFirestore } from '@/lib/checkin-testing/fake-firestore.test-helper';
import {
  DAILY_TEST_TICKET_CAP,
  issueDoorTestTickets,
  parseIssueRequest,
  type IssueRequest,
  type TestTicketMailer,
  type TestTicketTypeInfo,
} from '@/lib/checkin-testing/test-tickets';

const TEST_REF = /^TEST-2027-[0-9A-HJKMNP-TV-Z]{12}$/;
const NOW = new Date('2027-09-23T10:00:00+02:00');

const TYPES = new Map<string, TestTicketTypeInfo>([
  ['weekend-pass', { title: 'Weekend Pass', requiresDaySelection: false }],
  ['day-visitor', { title: 'Day Visitor', requiresDaySelection: true }],
]);

function person(n: number) {
  return { name: `Person ${n}`, email: `person${n}@example.org` };
}

function request(count: number): IssueRequest {
  return {
    ticketType: 'weekend-pass',
    ticketTypeTitle: 'Weekend Pass',
    chosenDay: null,
    recipients: Array.from({ length: count }, (_, i) => person(i + 1)),
  };
}

const fakeQr = async (ref: string): Promise<Buffer> => Buffer.from(`qr:${ref}`);

function recordingMailer(failFor: string[] = []) {
  const sent: Array<Parameters<TestTicketMailer>[0]> = [];
  const mailer: TestTicketMailer = async (args) => {
    if (failFor.includes(args.to)) throw new Error('fake mailer failure');
    sent.push(args);
  };
  return { sent, mailer };
}

function hasUndefinedOwnProperty(value: Record<string, unknown>): boolean {
  return Object.values(value).some((entry) => entry === undefined);
}

test('TT3: unknown type, too many recipients and a bad email are rejected', () => {
  const body = { ticketType: 'weekend-pass', recipients: [person(1)] };
  assert.equal(parseIssueRequest(body, TYPES).ok, true);
  assert.deepEqual(parseIssueRequest({ ...body, ticketType: 'nope' }, TYPES), { ok: false, error: 'bad-ticket-type' });
  const many = Array.from({ length: 31 }, (_, i) => person(i));
  assert.deepEqual(parseIssueRequest({ ...body, recipients: many }, TYPES), { ok: false, error: 'too-many-recipients' });
  assert.deepEqual(parseIssueRequest({ ...body, recipients: [{ name: 'A', email: 'not-an-email' }] }, TYPES), {
    ok: false,
    error: 'bad-email',
  });
  assert.deepEqual(parseIssueRequest({ ...body, recipients: [] }, TYPES), { ok: false, error: 'bad-recipients' });
});

test('TT4: a day-selection type needs a valid ISO chosenDay', () => {
  const body = { ticketType: 'day-visitor', recipients: [person(1)] };
  assert.deepEqual(parseIssueRequest(body, TYPES), { ok: false, error: 'bad-chosen-day' });
  assert.deepEqual(parseIssueRequest({ ...body, chosenDay: '2027-02-30' }, TYPES), { ok: false, error: 'bad-chosen-day' });
  assert.deepEqual(parseIssueRequest({ ...body, chosenDay: '24 Sept' }, TYPES), { ok: false, error: 'bad-chosen-day' });
  const ok = parseIssueRequest({ ...body, chosenDay: '2027-09-24' }, TYPES);
  assert.equal(ok.ok && ok.request.chosenDay, '2027-09-24');
});

test('TT2: three recipients make three test tickets, three emails, and touch nothing real', async () => {
  const db = new FakeFirestore();
  const { sent, mailer } = recordingMailer();
  const result = await issueDoorTestTickets(request(3), { env: 'beta', issuedByUid: 'owner1', now: NOW }, {
    db: db.asFirestore(),
    mailer,
    generateQrPngBuffer: fakeQr,
  });
  assert.equal(result.status, 201);
  const rows = db.rows('doorTestTickets');
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((row) => row.data.batchId)).size, 1);
  for (const { data } of rows) {
    assert.match(String(data.bookingRef), TEST_REF);
    assert.equal(data.env, 'beta');
    assert.equal(data.status, 'paid');
    assert.equal(hasUndefinedOwnProperty(data), false);
    assert.ok(data.emailSentAt instanceof Timestamp);
    assert.equal(data.emailError, null);
  }
  assert.deepEqual([...db.writtenCollections], ['doorTestTickets']);
  for (const real of ['tickets', 'orders', 'checkinAttempts']) {
    assert.equal(db.writtenCollections.has(real), false);
    assert.equal(db.readCollections.has(real), false);
  }
  assert.equal(sent.length, 3);
  for (const mail of sent) {
    const owner = rows.find((row) => row.data.attendeeEmail === mail.to);
    assert.ok(owner, 'mail goes only to a typed recipient');
    const ref = String(owner.data.bookingRef);
    assert.equal(mail.attachments[0].content.toString(), `qr:${ref}`);
    assert.equal(mail.attachments[0].contentId, `qr-${ref}`);
  }
});

test('TT5: a mailer failure marks that ticket and the others still go out', async () => {
  const db = new FakeFirestore();
  const { sent, mailer } = recordingMailer([person(2).email]);
  const result = await issueDoorTestTickets(request(3), { env: 'beta', issuedByUid: 'owner1', now: NOW }, {
    db: db.asFirestore(),
    mailer,
    generateQrPngBuffer: fakeQr,
  });
  assert.equal(result.status, 201);
  assert.equal(sent.length, 2);
  const rows = db.rows('doorTestTickets');
  const failed = rows.find((row) => row.data.attendeeEmail === person(2).email);
  assert.equal(failed?.data.emailSentAt, null);
  assert.equal(typeof failed?.data.emailError, 'string');
  assert.equal(rows.filter((row) => row.data.emailSentAt instanceof Timestamp).length, 2);
  if (result.status === 201) {
    assert.deepEqual(result.tickets.map((ticket) => ticket.emailSent), [true, false, true]);
  }
});

test('TT12: the 61st ticket in an environment on one SAST day is refused, and writes nothing', async () => {
  const db = new FakeFirestore();
  const earlier = Timestamp.fromDate(new Date('2027-09-23T08:00:00+02:00'));
  for (let i = 0; i < DAILY_TEST_TICKET_CAP - 1; i++) db.seed('doorTestTickets', `old${i}`, { env: 'beta', issuedAt: earlier });
  // Another environment's tickets and yesterday's tickets do not count.
  db.seed('doorTestTickets', 'live1', { env: 'live', issuedAt: earlier });
  db.seed('doorTestTickets', 'yesterday', { env: 'beta', issuedAt: Timestamp.fromDate(new Date('2027-09-22T23:00:00+02:00')) });
  const { mailer } = recordingMailer();
  const deps = { db: db.asFirestore(), mailer, generateQrPngBuffer: fakeQr };
  const context = { env: 'beta' as const, issuedByUid: 'owner1', now: NOW };

  const over = await issueDoorTestTickets(request(2), context, deps);
  assert.equal(over.status, 429);
  assert.equal(db.rows('doorTestTickets').length, DAILY_TEST_TICKET_CAP + 1);
  const last = await issueDoorTestTickets(request(1), context, deps);
  assert.equal(last.status, 201);
  const refused = await issueDoorTestTickets(request(1), context, deps);
  assert.equal(refused.status, 429);
});

test('a TEST reference is never a lookupable real reference', () => {
  const ref = generateTestBookingRef();
  assert.match(ref, TEST_REF);
  assert.equal(isLookupableRef(ref), false);
  assert.equal(isLookupableRef(ref.toLowerCase()), false);
  assert.equal(isLookupableRef('SAOC-2027-ABCDEFGHJKMN'), true);
});

test('TT13: a door-test mail keeps its test marking, the subject prefix and the notice block', async () => {
  const db = new FakeFirestore();
  const { sent, mailer } = recordingMailer();
  await issueDoorTestTickets(request(1), { env: 'beta', issuedByUid: 'owner1', now: NOW }, {
    db: db.asFirestore(),
    mailer,
    generateQrPngBuffer: fakeQr,
  });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].subject.startsWith('[Testing only, not live] '));
  // sendEmail adds the origins provider for the sending environment; do the same here.
  const html = renderToStaticMarkup(withMailOrigins(sent[0], 'beta').react);
  assert.ok(html.includes('Testing only, not live'));
  assert.ok(html.includes('No real payment is taken'));
});

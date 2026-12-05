import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Timestamp } from 'firebase-admin/firestore';
import { renderToStaticMarkup } from 'react-dom/server';

import { generateTestBookingRef, isLookupableRef } from '@/lib/booking-ref';
import { renderWithMailOrigins } from '@/lib/email';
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
  assert.deepEqual([...db.writtenCollections].sort(), ['doorTestIssueCounters', 'doorTestTickets']);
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

const COUNTERS = 'doorTestIssueCounters';
const COUNTER_BETA_TODAY = 'beta_2027-09-23';

function seedCounter(db: FakeFirestore, id: string, count: unknown): void {
  db.seed(COUNTERS, id, { env: 'beta', day: '2027-09-23', count });
}

function counterOf(db: FakeFirestore, id = COUNTER_BETA_TODAY): unknown {
  return db.rows(COUNTERS).find((row) => row.id === id)?.data.count;
}

const ISSUE_CONTEXT = { env: 'beta' as const, issuedByUid: 'owner1', now: NOW };

test('TT12: the cap holds per environment and SAST day, and a request that straddles it issues nothing', async () => {
  const db = new FakeFirestore();
  seedCounter(db, COUNTER_BETA_TODAY, DAILY_TEST_TICKET_CAP - 1);
  // Another environment's counter and yesterday's counter do not count.
  seedCounter(db, 'live_2027-09-23', DAILY_TEST_TICKET_CAP);
  seedCounter(db, 'beta_2027-09-22', DAILY_TEST_TICKET_CAP);
  const { mailer } = recordingMailer();
  const deps = { db: db.asFirestore(), mailer, generateQrPngBuffer: fakeQr };

  const over = await issueDoorTestTickets(request(2), ISSUE_CONTEXT, deps);
  assert.equal(over.status, 429);
  assert.equal(db.rows('doorTestTickets').length, 0, 'a straddling request issues nothing');
  assert.equal(counterOf(db), DAILY_TEST_TICKET_CAP - 1);
  const last = await issueDoorTestTickets(request(1), ISSUE_CONTEXT, deps);
  assert.equal(last.status, 201);
  assert.equal(counterOf(db), DAILY_TEST_TICKET_CAP);
  assert.equal((await issueDoorTestTickets(request(1), ISSUE_CONTEXT, deps)).status, 429);
  assert.equal(db.rows('doorTestTickets').length, 1);
});

test('TT12: with 59 issued, two concurrent requests for one ticket each leave exactly 60', async () => {
  const db = new FakeFirestore();
  seedCounter(db, COUNTER_BETA_TODAY, DAILY_TEST_TICKET_CAP - 1);
  const { mailer } = recordingMailer();
  const deps = { db: db.asFirestore(), mailer, generateQrPngBuffer: fakeQr };
  const [first, second] = await Promise.all([
    issueDoorTestTickets(request(1), ISSUE_CONTEXT, deps),
    issueDoorTestTickets(request(1), ISSUE_CONTEXT, deps),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [201, 429]);
  assert.equal(db.rows('doorTestTickets').length, 1);
  assert.equal(counterOf(db), DAILY_TEST_TICKET_CAP);
});

test('TT12: the counter starts a new SAST day at midnight, and a damaged counter fails closed', async () => {
  const db = new FakeFirestore();
  const { mailer } = recordingMailer();
  const deps = { db: db.asFirestore(), mailer, generateQrPngBuffer: fakeQr };
  const justBeforeMidnight = new Date('2027-09-23T23:59:00+02:00');
  const justAfter = new Date('2027-09-24T00:01:00+02:00');
  assert.equal((await issueDoorTestTickets(request(2), { ...ISSUE_CONTEXT, now: justBeforeMidnight }, deps)).status, 201);
  assert.equal((await issueDoorTestTickets(request(3), { ...ISSUE_CONTEXT, now: justAfter }, deps)).status, 201);
  assert.equal(counterOf(db, 'beta_2027-09-23'), 2);
  assert.equal(counterOf(db, 'beta_2027-09-24'), 3);
  seedCounter(db, 'beta_2027-09-25', 'garbage');
  const damaged = await issueDoorTestTickets(request(1), { ...ISSUE_CONTEXT, now: new Date('2027-09-25T10:00:00+02:00') }, deps);
  assert.equal(damaged.status, 429);
});

test('TT5b: a mail that left is reported as sent even if recording it fails, and is never sent twice', async () => {
  const db = new FakeFirestore();
  db.failUpdatesWith.add('emailSentAt');
  const { sent, mailer } = recordingMailer();
  const result = await issueDoorTestTickets(request(2), ISSUE_CONTEXT, {
    db: db.asFirestore(),
    mailer,
    generateQrPngBuffer: fakeQr,
  });
  assert.equal(result.status, 201);
  assert.equal(sent.length, 2, 'one mail per recipient, no retry');
  if (result.status === 201) assert.deepEqual(result.tickets.map((ticket) => ticket.emailSent), [true, true]);
  for (const { data } of db.rows('doorTestTickets')) {
    assert.equal(data.emailError, null, 'a sent mail never records an error');
    assert.equal(data.emailSentAt, null);
  }
});

test('TT5c: a failed error-recording write does not stop the other recipients', async () => {
  const db = new FakeFirestore();
  db.failUpdatesWith.add('emailError');
  const { sent, mailer } = recordingMailer([person(1).email]);
  const result = await issueDoorTestTickets(request(2), ISSUE_CONTEXT, {
    db: db.asFirestore(),
    mailer,
    generateQrPngBuffer: fakeQr,
  });
  assert.equal(result.status, 201);
  assert.equal(sent.length, 1);
  if (result.status === 201) assert.deepEqual(result.tickets.map((ticket) => ticket.emailSent), [false, true]);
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
  // sendEmail binds the origins of the sending environment around the render; do the same here.
  const html = renderWithMailOrigins('beta', () => renderToStaticMarkup(sent[0].react));
  assert.ok(html.includes('Testing only, not live'));
  assert.ok(html.includes('No real payment is taken'));
});

test('the issue route refuses an unknown environment before reading ticket types', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync('app/api/admin/checkin-testing/tickets/route.ts', 'utf8');
  const refuse = source.indexOf('isStoredEnv(env)');
  const read = source.indexOf('await loadActiveTestTicketTypes()');
  assert.ok(refuse > 0 && read > 0 && refuse < read);
});

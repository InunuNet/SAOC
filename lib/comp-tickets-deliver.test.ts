/**
 * T-BUG 9: a comp ticket is delivered (confirmation email with QR + PDF) and admitted at the door
 * (a Day Pass comp carries the visit day the door requires). A comp is never revenue and still
 * holds capacity: its gateway is 'comp', its amount 0, its status 'paid'.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReactElement } from 'react';

import { decideDayAdmission } from './checkin-day-policy';
import type { CheckinContext } from './checkin-context';
import { buildCompTicketOptions } from './comp-ticket-options';
import { requestComp } from './comp-ticket-request';
import { resolveCompChosenDay } from './comp-chosen-day';
import { buildCompOrderInput, COMP_GATEWAY } from './comp-tickets';
import { sendConfirmationEmail, type TicketPdfEmailInput } from './confirmation-email';

const WINDOW = {
  startDate: new Date('2027-09-23T00:00:00+02:00'),
  endDate: new Date('2027-09-26T23:59:59+02:00'),
};
const SHOW_DAYS = ['2027-09-23', '2027-09-24', '2027-09-25', '2027-09-26'];
const CONTEXT: CheckinContext = {
  window: WINDOW,
  daySelectionTypes: ['day-visitor', 'early-bird'],
  excludedDaysByType: { 'day-visitor': ['2027-09-23'] },
};
const VALID_DAYS = SHOW_DAYS.slice(1);

function build(ticketType: string, chosenDay: string | null) {
  return buildCompOrderInput({
    showId: 'nationalShow',
    attendeeName: 'Pat Example',
    attendeeEmail: 'pat@example.com',
    ticketType,
    chosenDay,
    issuedByEmail: 'manager@example.com',
    bookingRef: 'SAOC-2027-COMP0001',
    now: new Date('2027-08-01T08:00:00Z'),
    issuedInTestMode: true,
  });
}

test('a comp is never revenue and still holds capacity', () => {
  const built = build('day-visitor', '2027-09-24');
  assert.equal(built.gateway, COMP_GATEWAY);
  assert.equal(built.amount, 0);
  assert.equal(built.positionStatus, 'paid');
  assert.equal(built.orderStatus, 'paid');
  assert.equal(built.m_payment_id, null);
  assert.equal(built.compedBy, 'manager@example.com');
});

test('the built comp carries its day and has no undefined own-property', () => {
  const dayPass = build('day-visitor', '2027-09-24');
  assert.equal(dayPass.chosenDay, '2027-09-24');
  assert.equal(build('weekend-pass', null).chosenDay, null);
  // orderId is the one deliberate undefined: createOrderWithPosition mints the id when it is absent.
  const { orderId: _orderId, ...written } = dayPass;
  void _orderId;
  for (const value of Object.values(written)) assert.notEqual(value, undefined);
});

test('resolveCompChosenDay: a Day Pass needs a valid day inside the show, not excluded', () => {
  for (const day of VALID_DAYS) {
    assert.deepEqual(resolveCompChosenDay('day-visitor', day, CONTEXT), { ok: true, chosenDay: day });
  }
  const refused = (day: unknown) => resolveCompChosenDay('day-visitor', day, CONTEXT).ok;
  assert.equal(refused(undefined), false);
  assert.equal(refused('not-a-day'), false);
  assert.equal(refused('2027-09-30'), false);
  assert.equal(refused('2027-09-23'), false);
});

test('resolveCompChosenDay: a type with no day selection takes none', () => {
  assert.deepEqual(resolveCompChosenDay('weekend-pass', undefined, CONTEXT), { ok: true, chosenDay: null });
  assert.equal(resolveCompChosenDay('weekend-pass', '2027-09-24', CONTEXT).ok, false);
});

test('door: a Day Pass comp is admitted on each valid day', () => {
  for (const day of VALID_DAYS) {
    const comp = resolveCompChosenDay('day-visitor', day, CONTEXT);
    assert.ok(comp.ok);
    const decision = decideDayAdmission({
      ticket: { ticketType: 'day-visitor', status: 'paid', chosenDay: comp.chosenDay },
      now: new Date(`${day}T10:00:00+02:00`),
      window: WINDOW,
      requiresDaySelection: true,
      excludedDays: CONTEXT.excludedDaysByType['day-visitor'],
    });
    assert.deepEqual(decision, { ok: true, day, firstAdmission: true });
  }
});

test('door: a Day Pass comp is refused on a day other than its own', () => {
  const decision = decideDayAdmission({
    ticket: { ticketType: 'day-visitor', status: 'paid', chosenDay: '2027-09-24' },
    now: new Date('2027-09-25T10:00:00+02:00'),
    window: WINDOW,
    requiresDaySelection: true,
    excludedDays: CONTEXT.excludedDaysByType['day-visitor'],
  });
  assert.equal(decision.ok, false);
  assert.equal(!decision.ok && decision.code, 'wrong_day');
});

test('door: regression, the old comp (no chosenDay) was refused as no valid selected day', () => {
  const decision = decideDayAdmission({
    ticket: { ticketType: 'day-visitor', status: 'paid', chosenDay: null },
    now: new Date('2027-09-24T10:00:00+02:00'),
    window: WINDOW,
    requiresDaySelection: true,
    excludedDays: [],
  });
  assert.equal(decision.ok, false);
  assert.equal(!decision.ok && decision.code, 'wrong_day');
});

test('door: a comp on an excluded day is refused', () => {
  const decision = decideDayAdmission({
    ticket: { ticketType: 'day-visitor', status: 'paid', chosenDay: '2027-09-23' },
    now: new Date('2027-09-23T10:00:00+02:00'),
    window: WINDOW,
    requiresDaySelection: true,
    excludedDays: CONTEXT.excludedDaysByType['day-visitor'],
  });
  assert.equal(decision.ok, false);
});

test('the issuing control offers exactly the days the route accepts', () => {
  const options = buildCompTicketOptions(
    new Map([
      ['day-visitor', 'Day Visitor'],
      ['weekend-pass', 'Weekend Pass'],
    ]),
    CONTEXT
  );
  assert.deepEqual(options, [
    { slug: 'day-visitor', title: 'Day Visitor', days: VALID_DAYS },
    { slug: 'weekend-pass', title: 'Weekend Pass', days: null },
  ]);
});

test('email: a comp is mailed to the attendee with a QR and the PDF carrying its day', async () => {
  const sent: Array<{ to: string; attachments: Array<{ filename: string }>; react: ReactElement }> = [];
  let pdfInput: TicketPdfEmailInput | null = null;
  await sendConfirmationEmail(
    {
      env: 'beta',
      orderId: 'order-1',
      buyerEmail: 'pat@example.com',
      buyerName: 'Pat Example',
      recoveryToken: null,
      positions: [
        { bookingRef: 'SAOC-2027-COMP0001', attendeeName: 'Pat Example', ticketType: 'day-visitor', chosenDay: '2027-09-24' },
      ],
    },
    {
      mailer: {
        send: async (args) => {
          sent.push({ to: args.to, attachments: args.attachments ?? [], react: args.react });
        },
      },
      generateQrPngBuffer: async () => Buffer.from('png'),
      loadVisit: async () => ({}) as never, // the real visit shape is irrelevant to this assertion
      loadTicketTypeTraits: async () => new Map(),
      buildTicketPdf: async (input) => {
        pdfInput = input;
        return new Uint8Array([1, 2, 3]);
      },
      perTypeEmails: false,
    }
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'pat@example.com');
  const names = sent[0].attachments.map((attachment) => attachment.filename);
  assert.ok(names.includes('qr-SAOC-2027-COMP0001.png'));
  assert.ok(names.includes('saoc-ticket-SAOC-2027-COMP0001.pdf'));
  assert.equal((pdfInput as TicketPdfEmailInput | null)?.positions[0].chosenDay, '2027-09-24'); // set inside the mock above
});

test('request: a 201 is issued, a 400 is a refusal, anything else fails', async () => {
  const input = {
    showId: 'nationalShow',
    attendeeName: ' Pat ',
    attendeeEmail: 'pat@example.com',
    ticketType: 'day-visitor',
    chosenDay: '2027-09-24',
  };
  const reply = (status: number, body: unknown) => async (_url: string, init: { body: string }) => {
    assert.deepEqual(JSON.parse(init.body), { ...input, attendeeName: 'Pat' });
    return { ok: status < 400, status, json: async () => body };
  };
  assert.deepEqual(
    await requestComp(reply(201, { bookingRef: 'REF1', emailSent: true }), input),
    { kind: 'issued', bookingRef: 'REF1', emailSent: true }
  );
  assert.deepEqual(
    await requestComp(reply(400, { error: 'Day Pass is not available on this day.' }), input),
    { kind: 'refused', message: 'Day Pass is not available on this day.' }
  );
  assert.deepEqual(await requestComp(reply(500, {}), input), { kind: 'failed' });
});

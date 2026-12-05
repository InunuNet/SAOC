/**
 * Issuing door-test tickets (offline-door-checkin spec T3, door plan F3). Owner only; the route
 * does the gate, this module does validation, the daily cap, the writes and the mail.
 *
 * A test ticket lives in `doorTestTickets` under a `TEST-2027-` reference. It writes to no real
 * collection (`tickets`, `orders`, `checkinAttempts`, counters) and mails only the address the
 * owner typed, through the existing Resend sender and the existing OrderConfirmation email.
 */

import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { ReactElement } from 'react';

import { DoorTestNotice } from '@/emails/_shared/DoorTestNotice';
import OrderConfirmation from '@/emails/OrderConfirmation';
import { generateTestBookingRef } from '@/lib/booking-ref';
import { sastDay } from '@/lib/checkin-day-policy';
import type { DeployEnv } from '@/lib/checkin-testing/env';
import { DOOR_TEST_TICKETS_COLLECTION } from '@/lib/checkin-testing/purge-select';
import { NOS_TICKETS_FROM_ADDRESS, sendEmail, type EmailAttachment } from '@/lib/email';
import { generateBookingRefQrPngBuffer } from '@/lib/qr';
import { withDoorTestSubjectPrefix } from '@/lib/checkin-testing/test-marking';

export const MAX_RECIPIENTS_PER_REQUEST = 30;
/** Resend's free tier is 100 a day for the whole site; test tickets take at most 60 of them. */
export const DAILY_TEST_TICKET_CAP = 60;
const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 120;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
/** Same subject the real confirmation email uses today (lib/confirmation-email.ts). W5 gap. */
const EXISTING_CONFIRMATION_SUBJECT = 'Your National Orchid Show order is confirmed';

export interface TestTicketTypeInfo {
  title: string;
  requiresDaySelection: boolean;
}

export interface TestTicketRecipient {
  name: string;
  email: string;
}

export interface IssueRequest {
  ticketType: string;
  ticketTypeTitle: string;
  chosenDay: string | null;
  recipients: TestTicketRecipient[];
}

export type IssueRequestError =
  | 'bad-ticket-type'
  | 'bad-recipients'
  | 'too-many-recipients'
  | 'bad-email'
  | 'bad-chosen-day';

export type ParsedIssueRequest =
  | { ok: true; request: IssueRequest }
  | { ok: false; error: IssueRequestError };

function isValidIsoDay(value: string): boolean {
  if (!ISO_DAY_SHAPE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parseRecipient(value: unknown): TestTicketRecipient | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { name, email } = value as Record<string, unknown>; // object shape checked on the line above
  if (typeof name !== 'string' || typeof email !== 'string') return null;
  const cleanName = name.trim();
  const cleanEmail = email.trim();
  if (cleanName === '' || cleanName.length > MAX_NAME_LENGTH) return null;
  if (cleanEmail.length > MAX_EMAIL_LENGTH || !EMAIL_SHAPE.test(cleanEmail)) return null;
  return { name: cleanName, email: cleanEmail };
}

/** Validates the request body at the boundary; rejects rather than repairs. */
export function parseIssueRequest(
  body: Record<string, unknown>,
  activeTypes: ReadonlyMap<string, TestTicketTypeInfo>,
): ParsedIssueRequest {
  const ticketType = body['ticketType'];
  const info = typeof ticketType === 'string' ? activeTypes.get(ticketType) : undefined;
  if (typeof ticketType !== 'string' || info === undefined) return { ok: false, error: 'bad-ticket-type' };

  const rawRecipients = body['recipients'];
  if (!Array.isArray(rawRecipients) || rawRecipients.length === 0) return { ok: false, error: 'bad-recipients' };
  if (rawRecipients.length > MAX_RECIPIENTS_PER_REQUEST) return { ok: false, error: 'too-many-recipients' };
  const recipients: TestTicketRecipient[] = [];
  for (const raw of rawRecipients) {
    const recipient = parseRecipient(raw);
    if (recipient === null) return { ok: false, error: 'bad-email' };
    recipients.push(recipient);
  }

  const rawDay = body['chosenDay'];
  let chosenDay: string | null = null;
  if (info.requiresDaySelection) {
    if (typeof rawDay !== 'string' || !isValidIsoDay(rawDay)) return { ok: false, error: 'bad-chosen-day' };
    chosenDay = rawDay;
  }
  return { ok: true, request: { ticketType, ticketTypeTitle: info.title, chosenDay, recipients } };
}

export interface DoorTestTicketDoc {
  bookingRef: string;
  env: DeployEnv;
  batchId: string;
  ticketType: string;
  chosenDay: string | null;
  attendeeName: string;
  attendeeEmail: string;
  status: 'paid';
  checkIns: null;
  checkedInAt: null;
  issuedAt: Timestamp;
  issuedByUid: string;
  emailSentAt: null;
  emailError: null;
  doorKey: null;
  doorUpdatedAt: null;
}

/** Every optional field is an explicit null: no undefined own-property ever reaches Firestore. */
export function buildDoorTestTicketDoc(input: {
  bookingRef: string;
  env: DeployEnv;
  batchId: string;
  request: IssueRequest;
  recipient: TestTicketRecipient;
  issuedByUid: string;
  now: Date;
}): DoorTestTicketDoc {
  return {
    bookingRef: input.bookingRef,
    env: input.env,
    batchId: input.batchId,
    ticketType: input.request.ticketType,
    chosenDay: input.request.chosenDay ?? null,
    attendeeName: input.recipient.name,
    attendeeEmail: input.recipient.email,
    status: 'paid',
    checkIns: null,
    checkedInAt: null,
    issuedAt: Timestamp.fromDate(input.now),
    issuedByUid: input.issuedByUid,
    emailSentAt: null,
    emailError: null,
    doorKey: null,
    doorUpdatedAt: null,
  };
}

export interface TestTicketMailer {
  (args: {
    to: string;
    subject: string;
    react: ReactElement;
    env: DeployEnv;
    from: string;
    attachments: EmailAttachment[];
    site: 'nos';
  }): Promise<void>;
}

export interface IssueDeps {
  db: Firestore;
  mailer?: TestTicketMailer;
  generateQrPngBuffer?: (bookingRef: string) => Promise<Buffer>;
  generateRef?: () => string;
  newBatchId?: () => string;
}

export interface IssuedTicketOutcome {
  bookingRef: string;
  email: string;
  emailSent: boolean;
}

export type IssueResult =
  | { status: 201; batchId: string; tickets: IssuedTicketOutcome[] }
  | { status: 429; issuedToday: number; cap: number };

function defaultMailer(args: Parameters<TestTicketMailer>[0]): Promise<void> {
  return sendEmail(args);
}

async function mailOne(
  doc: DoorTestTicketDoc,
  ticketTypeTitle: string,
  deps: Required<Pick<IssueDeps, 'mailer' | 'generateQrPngBuffer'>>,
): Promise<void> {
  const contentId = `qr-${doc.bookingRef}`;
  const buffer = await deps.generateQrPngBuffer(doc.bookingRef);
  // Carries a QR image, not a ticket PDF: spec T3 (offline-door-checkin/spec.md:136-137) says "One
  // email per recipient through the existing Resend sender with the QR from `lib/qr.ts`. No order,
  // no payment, no PDF."
  // W5 gap (spec T4): reuses the shipped confirmation email in its existing testing-notice form;
  // no door-test specific sentence is written here.
  const react = OrderConfirmation({
    buyerName: doc.attendeeName,
    positions: [
      {
        bookingRef: doc.bookingRef,
        attendeeName: doc.attendeeName,
        ticketTypeTitle,
        qrContentId: contentId,
      },
    ],
    recoveryUrl: null,
    visit: null,
    notice: DoorTestNotice(),
  });
  await deps.mailer({
    to: doc.attendeeEmail,
    subject: withDoorTestSubjectPrefix(EXISTING_CONFIRMATION_SUBJECT),
    react,
    env: doc.env,
    from: NOS_TICKETS_FROM_ADDRESS,
    site: 'nos',
    attachments: [
      { content: buffer, filename: `qr-${doc.bookingRef}.png`, contentType: 'image/png', contentId },
    ],
  });
}

/** One counter document per environment per SAST day; it is never read outside the issue transaction. */
export const DOOR_TEST_COUNTERS_COLLECTION = 'doorTestIssueCounters';

function counterId(env: DeployEnv, now: Date): string {
  return `${env}_${sastDay(now)}`;
}

/** Never throws: a failed bookkeeping write is logged and must not stop the other recipients. */
async function recordOnTicket(
  ref: { update(fields: Record<string, unknown>): Promise<unknown> },
  fields: Record<string, unknown>,
  context: { env: DeployEnv; operation: string },
): Promise<void> {
  try {
    await ref.update(fields);
  } catch (error) {
    console.error('[checkin-testing/tickets] bookkeeping write failed:', {
      operation: context.operation,
      env: context.env,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * Enforces the daily cap and writes the test tickets in ONE transaction: the day's counter is
 * read, a request that would take it past the cap issues nothing, and the tickets and the new
 * count are written together, so concurrent requests cannot both pass. Then each recipient is
 * mailed once. A mailer failure marks that document with `emailError` and does not stop the
 * others; a mail that left is reported as sent even if recording `emailSentAt` then fails, and is
 * never sent twice.
 */
export async function issueDoorTestTickets(
  request: IssueRequest,
  context: { env: DeployEnv; issuedByUid: string; now: Date },
  deps: IssueDeps,
): Promise<IssueResult> {
  const batchId = (deps.newBatchId ?? (() => deps.db.collection(DOOR_TEST_TICKETS_COLLECTION).doc().id))();
  const generateRef = deps.generateRef ?? generateTestBookingRef;
  const collection = deps.db.collection(DOOR_TEST_TICKETS_COLLECTION);
  const created = request.recipients.map((recipient) => ({
    ref: collection.doc(),
    doc: buildDoorTestTicketDoc({
      bookingRef: generateRef(),
      env: context.env,
      batchId,
      request,
      recipient,
      issuedByUid: context.issuedByUid,
      now: context.now,
    }),
  }));
  const counterRef = deps.db.collection(DOOR_TEST_COUNTERS_COLLECTION).doc(counterId(context.env, context.now));
  const wanted = request.recipients.length;

  const refusedAt = await deps.db.runTransaction(async (tx): Promise<number | null> => {
    const snapshot = await tx.get(counterRef);
    const raw: unknown = snapshot.exists ? snapshot.data()?.['count'] : 0;
    // A counter that is not a whole number fails closed: it reads as a day already at the cap.
    const issued = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : DAILY_TEST_TICKET_CAP;
    if (issued + wanted > DAILY_TEST_TICKET_CAP) return issued;
    tx.set(counterRef, {
      env: context.env,
      day: sastDay(context.now),
      count: issued + wanted,
      updatedAt: Timestamp.fromDate(context.now),
    });
    for (const { ref, doc } of created) tx.create(ref, doc);
    return null;
  });
  if (refusedAt !== null) return { status: 429, issuedToday: refusedAt, cap: DAILY_TEST_TICKET_CAP };

  const mailDeps = {
    mailer: deps.mailer ?? defaultMailer,
    generateQrPngBuffer: deps.generateQrPngBuffer ?? generateBookingRefQrPngBuffer,
  };
  const tickets: IssuedTicketOutcome[] = [];
  for (const { ref, doc } of created) {
    const outcome = { bookingRef: doc.bookingRef, email: doc.attendeeEmail };
    try {
      await mailOne(doc, request.ticketTypeTitle, mailDeps);
    } catch (error) {
      console.error('[checkin-testing/tickets] mail failed:', {
        operation: 'send door-test ticket email',
        env: context.env,
        exceptionType: error instanceof Error ? error.name : typeof error,
      });
      await recordOnTicket(ref, { emailError: error instanceof Error ? error.name : 'unknown' }, {
        env: context.env,
        operation: 'record door-test mail failure',
      });
      tickets.push({ ...outcome, emailSent: false });
      continue;
    }
    // The mail has left: whatever happens to the bookkeeping write, it is reported as sent.
    await recordOnTicket(ref, { emailSentAt: Timestamp.fromDate(new Date()) }, {
      env: context.env,
      operation: 'record door-test mail sent',
    });
    tickets.push({ ...outcome, emailSent: true });
  }
  return { status: 201, batchId, tickets };
}

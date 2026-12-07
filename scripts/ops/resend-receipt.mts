/**
 * Resend a buyer's ticket confirmation email (mission launch-readiness-dec7, M2-F4). Dry run by
 * default; --apply sends.
 *
 * Usage:
 *   pnpm exec tsx scripts/ops/resend-receipt.mts --ref <bookingRef>            # dry run, read-only
 *   pnpm exec tsx scripts/ops/resend-receipt.mts --ref <bookingRef> --apply    # sends one email
 *
 * <bookingRef> is any ticket of the order (the tickets/{bookingRef} document id). The dry run
 * prints the order reference, the buyer address masked as b***@domain, the recorded receiptEmail
 * status and the ticket count, and sends nothing. --apply refuses unless the order is 'paid',
 * sends through the same sendConfirmationEmail the payment handler uses (no new template), then
 * records the outcome with recordReceiptOutcome.
 *
 * Exit codes: 0 ok, 1 send failed, 2 usage / not found / wrong project, 3 order not paid or not
 * provably real, 4 already sent, or send timed out (may have delivered), without --force.
 * Never prints an environment value, the full buyer address or the recovery token.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

export const EXPECTED_PROJECT_ID = 'saoc-webapp';
const ENV_FILE = '.env.local';
const PAID_STATUS = 'paid';
/** The gateway an admin-issued complimentary ticket carries (lib/comp-tickets.ts). */
const COMP_GATEWAY = 'comp';
/** receiptEmail.status of a comp mail that outlived its cap (lib/comp-receipt-record.ts). */
const TIMED_OUT_STATUS = 'timed_out';
/** The Ozow sandbox amount; any order carrying it is never resent. */
const SANDBOX_AMOUNT = 0.01;
const CONFIRMED_TICKET_STATUSES: ReadonlySet<string> = new Set(['paid', 'checked-in']);
const EXIT_OK = 0;
const EXIT_SEND_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_NOT_PAID = 3;
const EXIT_ALREADY_SENT = 4;

export interface ResendPosition {
  bookingRef: string;
  attendeeName: string;
  ticketType: string;
  chosenDay: string | null;
}

export interface ResendOrder {
  orderId: string;
  status: string;
  /** True unless the order is positively real (issuedInTestMode false, no sandbox amount). */
  notProvablyReal: boolean;
  reference: string;
  /** An admin-issued comp: the email says Complimentary ticket, never an amount or Paid. */
  complimentary: boolean;
  amount: number;
  buyerEmail: string;
  buyerName: string;
  recoveryToken: string | null;
  receiptStatus: string | null;
  positions: ResendPosition[];
}

export interface ConfirmationSendInput extends EmailFields {
  orderId: string;
  buyerEmail: string;
  buyerName: string;
  recoveryToken: string | null;
  /** Undefined for a comp (no payment reference), so the PDF is named by its booking reference. */
  orderReference?: string;
  positions: {
    bookingRef: string;
    attendeeName: string;
    ticketType: string;
    /** Comps only: a comp has no payment reference to look the day up by, so it travels here. */
    chosenDay?: string | null;
  }[];
}

export interface EmailFields {
  amountPaid?: string;
  paymentStatus?: string;
  complimentary?: true;
  visitDate?: string;
}

export interface ResendDeps {
  /** The order facts the per-type email prints; the real one is the handler's own builder. */
  emailFields(order: ResendOrder): EmailFields;
  loadOrder(bookingRef: string): Promise<ResendOrder | null>;
  send(input: ConfirmationSendInput): Promise<void>;
  record(input: { orderId: string; failed: boolean; error?: unknown }): Promise<void>;
  say(line: string): void;
}

/** b***@domain: the first character of the local part and the full domain, nothing else. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

function parseOptions(argv: string[]): { ref: string; apply: boolean; force: boolean } | null {
  try {
    const { values } = parseArgs({
      args: argv,
      options: { ref: { type: 'string' }, apply: { type: 'boolean' }, force: { type: 'boolean' } },
      allowPositionals: false,
    });
    const ref = values.ref?.trim() ?? '';
    return ref === '' ? null : { ref, apply: values.apply === true, force: values.force === true };
  } catch {
    return null;
  }
}

export async function run(argv: string[], deps: ResendDeps): Promise<number> {
  const options = parseOptions(argv);
  if (!options) {
    deps.say('usage: resend-receipt.mts --ref <bookingRef> [--apply [--force]]');
    return EXIT_USAGE;
  }
  const order = await deps.loadOrder(options.ref);
  if (!order) {
    deps.say('no order found for that booking reference');
    return EXIT_USAGE;
  }
  deps.say(`order reference: ${order.reference}`);
  deps.say(`buyer: ${maskEmail(order.buyerEmail)}`);
  deps.say(`order status: ${order.status}`);
  deps.say(`receiptEmail status: ${order.receiptStatus ?? 'not recorded'}`);
  deps.say(`tickets: ${order.positions.length}`);
  const alreadySent = order.receiptStatus === 'sent';
  const timedOut = order.receiptStatus === TIMED_OUT_STATUS;
  if (alreadySent) deps.say('already sent; add --force to send again');
  if (timedOut) {
    deps.say('the original send timed out and may still have delivered; add --force to send again');
  }
  if (!options.apply) {
    deps.say('dry run: nothing sent. Re-run with --apply to resend.');
    return EXIT_OK;
  }
  if (alreadySent && !options.force) {
    deps.say('refusing to send: the receipt is already recorded as sent (use --force to send again)');
    return EXIT_ALREADY_SENT;
  }
  if (timedOut && !options.force) {
    deps.say('refusing to send: the original may still have delivered (use --force to send again)');
    return EXIT_ALREADY_SENT;
  }
  if (order.status !== PAID_STATUS) {
    deps.say(`refusing to send: order status is '${order.status}', not '${PAID_STATUS}'`);
    return EXIT_NOT_PAID;
  }
  if (order.notProvablyReal) {
    deps.say('refusing to send: the order is a test order or not provably a real sale');
    return EXIT_NOT_PAID;
  }
  if (order.positions.length === 0) {
    deps.say('refusing to send: the order has no confirmed tickets');
    return EXIT_USAGE;
  }
  try {
    await deps.send(buildSendInput(order, deps.emailFields(order)));
  } catch (error) {
    await deps.record({ orderId: order.orderId, failed: true, error });
    deps.say('send failed; the failure is recorded on the order');
    return EXIT_SEND_FAILED;
  }
  await deps.record({ orderId: order.orderId, failed: false });
  deps.say('receipt sent. The status record is best effort: check receiptEmail on the order.');
  return EXIT_OK;
}

/** A comp prints the Complimentary ticket line (as the route's email does); a sale prints the amount. */
export function selectEmailFields(
  order: ResendOrder,
  builders: {
    comp(chosenDay: string | null): EmailFields;
    paid(amount: number, chosenDay: string | null): EmailFields;
  }
): EmailFields {
  const chosenDay = order.positions[0]?.chosenDay ?? null;
  return order.complimentary ? builders.comp(chosenDay) : builders.paid(order.amount, chosenDay);
}

function buildSendInput(order: ResendOrder, fields: EmailFields): ConfirmationSendInput {
  return {
    orderId: order.orderId,
    buyerEmail: order.buyerEmail,
    buyerName: order.buyerName,
    recoveryToken: order.recoveryToken,
    orderReference: order.complimentary ? undefined : order.reference,
    positions: order.positions.map(({ bookingRef, attendeeName, ticketType, chosenDay }) => ({
      bookingRef,
      attendeeName,
      ticketType,
      // A paid order's PDF reads its days by payment reference, so its input stays as it was.
      ...(order.complimentary ? { chosenDay } : {}),
    })),
    ...fields,
  };
}

async function defaultDeps(projectRoot: string): Promise<ResendDeps> {
  const envPath = path.join(projectRoot, ENV_FILE);
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
  if ((process.env.FIREBASE_ADMIN_PROJECT_ID ?? '') !== EXPECTED_PROJECT_ID) {
    throw new Error(`refusing to run: configured project is not ${EXPECTED_PROJECT_ID}`);
  }
  const { initAdmin } = await import('../../lib/firebase-admin.ts');
  const { getFirestore, Timestamp } = await import('firebase-admin/firestore');
  const { sendConfirmationEmail } = await import('../../lib/confirmation-email.ts');
  const { recordReceiptOutcome } = await import('../../lib/receipt-record.ts');
  const { buildCompEmailFields, buildOrderEmailFields } = await import('../../lib/ticket-order-fields.ts');
  const db = getFirestore(initAdmin());
  return {
    emailFields: (order) =>
      selectEmailFields(order, { comp: buildCompEmailFields, paid: buildOrderEmailFields }),
    say: (line) => process.stdout.write(line + '\n'),
    loadOrder: async (bookingRef) => {
      const ticket = await db.collection('tickets').doc(bookingRef).get();
      const orderId = ticket.exists ? (ticket.data()?.orderId as string | undefined) : undefined;
      if (!orderId) return null;
      const orderSnap = await db.collection('orders').doc(orderId).get();
      if (!orderSnap.exists) return null;
      const data = orderSnap.data() ?? {};
      const tickets = await db.collection('tickets').where('orderId', '==', orderId).get();
      const positions: ResendPosition[] = [];
      for (const doc of tickets.docs) {
        const t = doc.data();
        if (!CONFIRMED_TICKET_STATUSES.has(t.status)) continue;
        positions.push({
          bookingRef: (t.bookingRef as string | undefined) ?? doc.id,
          attendeeName: (t.attendeeName as string | undefined) ?? '',
          ticketType: t.ticketType as string,
          chosenDay: (t.chosenDay as string | null | undefined) ?? null,
        });
      }
      return {
        orderId,
        status: String(data.status ?? ''),
        // Fail closed: only an order flagged real, with no sandbox amount, is ever resent.
        notProvablyReal:
          data.issuedInTestMode !== false || data.expectedGatewayAmount === SANDBOX_AMOUNT,
        reference: String(data.m_payment_id ?? ''),
        complimentary: data.gateway === COMP_GATEWAY,
        amount: Number(data.amount ?? 0),
        buyerEmail: String(data.buyerEmail ?? ''),
        buyerName: String(data.buyerName ?? ''),
        recoveryToken: (data.recoveryToken as string | null | undefined) ?? null,
        receiptStatus: (data.receiptEmail?.status as string | undefined) ?? null,
        positions,
      };
    },
    // Only provably real (live) orders reach the send, so the mail goes out as the live site.
    send: (input) => sendConfirmationEmail({ ...input, env: 'live' }),
    record: (input) => recordReceiptOutcome({ ...input, now: Timestamp.now() }),
  };
}

async function main(): Promise<void> {
  const entry = process.argv[1] ?? '';
  const projectRoot = path.resolve(path.dirname(entry), '../..');
  try {
    process.exitCode = await run(process.argv.slice(2), await defaultDeps(projectRoot));
  } catch {
    process.stdout.write('could not run: setup or lookup failed (details withheld)\n');
    process.exitCode = EXIT_USAGE;
  }
}

if (path.basename(process.argv[1] ?? '') === 'resend-receipt.mts') {
  void main();
}

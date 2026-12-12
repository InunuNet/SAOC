import type { DeployEnv } from '@/lib/deploy-env';
import type { ReactElement } from 'react';

import { sanitiseEchoedName } from '@/lib/email-echo-sanitise';
import { generateBookingRefQrPngBuffer } from '@/lib/qr';
import { buildRecoveryUrl } from '@/lib/recovery-url';
import { mailOriginsFor } from '@/lib/mail-origins';
import type { Site } from '@/lib/site-hosts';
import { buildTicketPdf as renderTicketPdf, type TicketPdfPosition } from '@/lib/ticket-pdf';
import {
  loadChosenDays,
  loadTicketPdfVisit,
  loadTicketTypeTraits,
  resolveTicketTypeTitle,
  toPdfPositions,
} from '@/lib/ticket-pdf-data';
import type { TicketTypeTraits } from '@/lib/ticket-pdf-schedule';
import { mailerFor, NOS_TICKETS_FROM_ADDRESS, type EmailAttachment } from '@/lib/email';
import OrderConfirmation, {
  type OrderConfirmationPosition,
  type OrderConfirmationVisit,
} from '@/emails/OrderConfirmation';
import { loadOrderVisit } from '@/lib/order-visit-info';
import { ticketEmailKeyForSlug, type TicketEmailKey } from '@/lib/ticket-email-copy';
import { buildTicketTypeEmail } from '@/lib/ticket-type-email';
import { isTicketTypeEmailsLive } from '@/lib/ticket-type-emails-switch';
import { logFailureSafely } from '@/lib/safe-log';
import type { TicketType } from '@/types/index';

/**
 * F10/F11 (ticketing-foundation) — the post-purchase confirmation email.
 *
 * F10 owns the hookup call site (strictly after the order/position transaction commits, see
 * app/api/tickets/itn/route.ts step 5) and the input shape below. F11 replaced F10's original
 * minimal stub (which only logged the payload's shape and never called Resend) with the real
 * implementation: sendConfirmationEmail() below generates one QR per position via
 * `lib/qr.ts:generateBookingRefQrDataUri`, resolves the F6 recovery deep link, and sends one
 * real email per order through `lib/email.ts`'s `sendEmail` (Resend), rendering
 * `emails/OrderConfirmation.tsx`. See contracts/golden/ticketing-f10-itn-repin/README.md "The
 * F10/F11 boundary" for why the call site and input shape are pinned separately from the body.
 */

export interface ConfirmationEmailPosition {
  bookingRef: string;
  attendeeName: string;
  ticketType: TicketType;
  /** The position's own visit day when the caller holds it (a comp has no order reference to look
   *  it up by); the PDF falls back to the order lookup when absent. */
  chosenDay?: string | null;
}

export interface SendConfirmationEmailInput {
  /** Environment this mail belongs to (split F5): caps beta mail, picks the notice audience. */
  env: DeployEnv;
  orderId: string;
  buyerEmail: string;
  buyerName: string;
  positions: ConfirmationEmailPosition[];
  recoveryToken: string | null;
  /** Order reference (`m_payment_id`): names the PDF file and prints in its footer. Optional. */
  orderReference?: string;
  /** Per-ticket-type email only (ticket-email-samples). Defaults to the buyer's first word. */
  firstName?: string;
  /** Number of tickets bought. Defaults to positions.length. */
  quantity?: number;
  /** Display string, e.g. "R100.00". Absent renders as "[To be confirmed]". */
  amountPaid?: string;
  /** Display word, e.g. "Paid". Absent renders as "[To be confirmed]". */
  paymentStatus?: string;
  /** Display string of the chosen visit day. Absent renders as "[To be confirmed]". */
  visitDate?: string;
  /** A comp: the per-ticket-type email prints one "Complimentary ticket" line, no amount or status. */
  complimentary?: boolean;
}

export interface TicketPdfEmailInput {
  /** The order's environment: picks the host printed on the ticket. */
  env: DeployEnv;
  orderReference: string | null;
  positions: Array<TicketPdfPosition & { chosenDay?: string | null }>;
}

/** Deliberately narrow — matches only what lib/email.ts's real `sendEmail` already satisfies
 *  structurally, same injectable-fake pattern as F8/F10's `deps.db`, so a fixture mailer needs
 *  zero adapter code and never touches Resend. */
export interface ConfirmationEmailMailer {
  send(args: {
    to: string;
    subject: string;
    react: ReactElement;
    attachments?: EmailAttachment[];
    site?: Site;
  }): Promise<void>;
}

export interface SendConfirmationEmailDeps {
  mailer?: ConfirmationEmailMailer;
  generateQrPngBuffer?: (bookingRef: string) => Promise<Buffer>;
  /** Injectable for tests; the default reads the confirmed visit info from Sanity. */
  loadVisit?: () => Promise<OrderConfirmationVisit>;
  /** Injectable for tests; the default reads the ticket type names from Sanity. */
  loadTicketTypeTraits?: () => Promise<ReadonlyMap<string, TicketTypeTraits>>;
  /** Injectable for tests; the default loads the visit info and renders the real PDF. */
  buildTicketPdf?: (input: TicketPdfEmailInput) => Promise<Uint8Array>;
  /** Overrides the TICKET_TYPE_EMAILS_LIVE switch; used by tests and nothing else. */
  perTypeEmails?: boolean;
}

async function defaultBuildTicketPdf(input: TicketPdfEmailInput): Promise<Uint8Array> {
  const [visit, chosenDays, traits] = await Promise.all([
    loadTicketPdfVisit(input.env),
    loadChosenDays(input.orderReference),
    loadTicketTypeTraits(),
  ]);
  for (const position of input.positions) {
    if (position.chosenDay && !chosenDays.has(position.bookingRef)) {
      chosenDays.set(position.bookingRef, position.chosenDay);
    }
  }
  return renderTicketPdf({
    orderReference: input.orderReference,
    positions: toPdfPositions(input.positions, chosenDays, visit, traits),
    visit,
  });
}

/** Never throws: any failure (sync or async) is logged and yields null so the email still sends. */
async function buildPdfAttachment(
  input: SendConfirmationEmailInput,
  build: (pdfInput: TicketPdfEmailInput) => Promise<Uint8Array>
): Promise<EmailAttachment | null> {
  try {
    const bytes = await build({
      env: input.env,
      orderReference: input.orderReference ?? null,
      positions: input.positions.map(({ bookingRef, attendeeName, ticketType, chosenDay }) => ({
        bookingRef,
        attendeeName,
        ticketType,
        chosenDay,
      })),
    });
    const stem = (input.orderReference ?? input.positions[0].bookingRef).replace(/[^A-Za-z0-9-]/g, '-');
    return {
      content: Buffer.from(bytes),
      filename: `saoc-ticket-${stem}.pdf`,
      contentType: 'application/pdf',
    };
  } catch (error) {
    logFailureSafely(
      '[confirmation-email] ticket PDF generation failed; sending without attachment',
      error
    );
    return null;
  }
}

/** The per-type email key when every position is the same mapped ticket type, else null. */
function perTypeEmailKey(input: SendConfirmationEmailInput): TicketEmailKey | null {
  const keys = new Set(input.positions.map((position) => ticketEmailKeyForSlug(position.ticketType)));
  const [only] = keys;
  return keys.size === 1 && only !== null ? only : null;
}

/**
 * F11 — generates one QR per position (keyed on that position's OWN bookingRef), resolves the
 * F6 recovery deep link, and sends exactly ONE email per order to the buyer.
 *
 * Refuses synchronously, before any QR generation or mailer call, when `positions` is empty —
 * a defensive guard for spec §6's forward-compatible multi-position design, not reachable via
 * F10's real call site today (see the golden README's A5 section).
 *
 * Does NOT catch/swallow a failure from `generateQrDataUri` or `mailer.send` — propagates the
 * original error unchanged. Isolation from the payment path is exclusively
 * `deliverConfirmationEmailAfterCommit`'s job (already proven by F10's A7).
 *
 * The ticket PDF is best-effort (ticket-pdf D3): generation has its own try/catch, a failure is
 * logged by operation and error type only, and the email still sends without the attachment.
 *
 * NEVER log recoveryToken's value, a signature, a passphrase, a booking reference or any
 * credential — this project has an absolute rule against credential exposure in logs.
 */
export async function sendConfirmationEmail(
  input: SendConfirmationEmailInput,
  deps: SendConfirmationEmailDeps = {}
): Promise<void> {
  if (input.positions.length === 0) {
    throw new Error('sendConfirmationEmail: an order must have at least one position');
  }

  const mailer = deps.mailer ?? mailerFor(input.env);
  const generateQrPngBuffer = deps.generateQrPngBuffer ?? generateBookingRefQrPngBuffer;
  // The recovery link points at the ORDER's environment (input.env is the order's stamp for a
  // payment mail), never at the build-time origin or the notifying request's host.
  const siteUrl = mailOriginsFor(input.env).nos;
  const loadVisit = deps.loadVisit ?? loadOrderVisit;
  const traits = await (deps.loadTicketTypeTraits ?? loadTicketTypeTraits)();

  const positions: OrderConfirmationPosition[] = [];
  const attachments: EmailAttachment[] = [];
  for (const position of input.positions) {
    const buffer = await generateQrPngBuffer(position.bookingRef);
    const contentId = `qr-${position.bookingRef}`;
    attachments.push({
      content: buffer,
      filename: `qr-${position.bookingRef}.png`,
      contentType: 'image/png',
      contentId,
    });
    positions.push({
      bookingRef: position.bookingRef,
      attendeeName: sanitiseEchoedName(position.attendeeName),
      ticketTypeTitle: resolveTicketTypeTitle(position.ticketType, traits),
      qrContentId: contentId,
    });
  }

  const pdfAttachment = await buildPdfAttachment(input, deps.buildTicketPdf ?? defaultBuildTicketPdf);
  if (pdfAttachment) attachments.push(pdfAttachment);

  const recoveryUrl = buildRecoveryUrl(input.recoveryToken, siteUrl);
  const visit = await loadVisit();

  const perTypeKey = (deps.perTypeEmails ?? isTicketTypeEmailsLive()) ? perTypeEmailKey(input) : null;
  const email = perTypeKey
    ? buildTicketTypeEmail({
        key: perTypeKey,
        values: {
          firstName: sanitiseEchoedName(
            input.firstName ?? input.buyerName.trim().split(/\s+/)[0] ?? '',
          ) || null,
          visitorName: sanitiseEchoedName(input.positions[0].attendeeName),
          quantity: String(input.quantity ?? input.positions.length),
          bookingReference: input.positions[0].bookingRef,
          amountPaid: input.amountPaid ?? null,
          paymentStatus: input.paymentStatus ?? null,
          visitDate: input.visitDate ?? null,
          complimentary: input.complimentary === true,
        },
        positions,
        recoveryUrl,
      })
    : {
        subject: 'Your National Orchid Show order is confirmed',
        react: OrderConfirmation({ buyerName: sanitiseEchoedName(input.buyerName), positions, recoveryUrl, visit }),
      };

  await mailer.send({
    to: input.buyerEmail,
    subject: email.subject,
    react: email.react,
    from: NOS_TICKETS_FROM_ADDRESS,
    site: 'nos',
    attachments,
  });
}

/**
 * Isolation wrapper the pinned ITN route calls strictly AFTER its order/position transaction
 * commits. Awaits `send()`; on ANY failure — a synchronous throw or an async rejection —
 * reports the real error to `onError` and resolves normally. NEVER rethrows.
 *
 * This is the load-bearing "money is more important than a delivery receipt" property: a
 * failed confirmation email must never roll back, retry, or put an already-committed payment
 * at risk.
 */
export async function deliverConfirmationEmailAfterCommit(
  send: () => Promise<void>,
  onError: (error: unknown) => void
): Promise<void> {
  try {
    await send();
  } catch (error) {
    onError(error);
  }
}

import React from 'react';

import { sendEmail, FORMS_FROM_ADDRESS } from '@/lib/email';
import { resolveAdminNoticeRecipients, sendToAllRecipients } from '@/lib/admin-recipients';
import TicketSaleAdminNotice from '@/emails/TicketSaleAdminNotice';
import { loadConfirmedTicketTitles } from '@/lib/ticket-pdf-data';
import type { TicketTypeTraits } from '@/lib/ticket-pdf-schedule';
import { withTestSubjectPrefix } from '@/lib/ticketing-test-mode';

/**
 * Admin notice fired once when a ticket order settles as 'paid' (Brad via SAOC: "Admin emails
 * must also get sent to Lee-Ann for tickets"). Same shape as lib/vendor-payment-admin-notice.ts.
 * Recipients resolve EXCLUSIVELY via `resolveAdminNoticeRecipients('nos')` (ADMIN_EMAIL_ALLOWLIST) --
 * never from the buyer's own submitted details.
 *
 * Exactly-once: the settlement handler (lib/tickets-notification.ts) calls this only after
 * `markOrderAndPositionPaidByPaymentId` returned `committed: true`, which is true only for the
 * call that moved the order from 'reserved' to 'paid' inside its transaction. A re-sent gateway
 * notification finds the order no longer reserved and never reaches this code.
 *
 * The ONLY `console.*` call permitted in this file is a single, non-PII `console.warn` fired
 * when the resolved recipient list is empty.
 */

export interface TicketSalePosition {
  ticketType: string;
  chosenDay: string | null;
}

export interface TicketSaleLine {
  product: string;
  quantity: number;
  days: string[];
}

export interface TicketSaleAdminNoticeInput {
  orderReference: string;
  buyerName: string;
  buyerEmail: string;
  positions: TicketSalePosition[];
  total: number;
  adminUrl: string;
  /** True when the buyer's receipt email could not be confirmed as sent; flags the notice so it is not missed. */
  receiptFailed?: boolean;
}

/** Subject prefix (after any test-mode prefix) when the buyer's receipt could not be confirmed as sent. */
export const RECEIPT_NOT_CONFIRMED_SUBJECT_PREFIX = '[Receipt not confirmed] ';

/** Deliberately narrow -- matches only what lib/email.ts's real `sendEmail` already satisfies
 *  structurally, same pattern as every other admin-notice sender's mailer interface. */
export interface TicketSaleAdminNoticeMailer {
  send(args: { to: string; subject: string; react: React.ReactElement; from?: string }): Promise<void>;
}

export interface SendTicketSaleAdminNoticeDeps {
  mailer?: TicketSaleAdminNoticeMailer;
  /** Injectable for tests; the default reads the ticket type names from Sanity. */
  loadTraits?: () => Promise<ReadonlyMap<string, TicketTypeTraits>>;
  /** Injectable for tests; defaults to TICKET_TITLE_LOOKUP_CAP_MS. */
  titleLookupCapMs?: number;
}

/** The resolved name when `titles` holds its own non-empty string for the type, else the stored
 *  value. `Object.hasOwn` keeps a stored value such as "constructor" off the prototype. */
function namedProduct(ticketType: string, titles: Readonly<Record<string, string>>): string {
  if (!Object.hasOwn(titles, ticketType)) return ticketType;
  const title = titles[ticketType];
  return typeof title === 'string' && title.trim().length > 0 ? title : ticketType;
}

/** Hard cap on the ticket-name lookup, so a hung content read cannot delay the gateway answer. */
export const TICKET_TITLE_LOOKUP_CAP_MS = 3000;

/**
 * Names for the notice lines. Never rejects and never outlasts the cap: a failure, rejection or
 * timeout yields {} so the notice still sends with the stored values.
 */
async function loadTitlesForNotice(
  positions: TicketSalePosition[],
  loadTraits: SendTicketSaleAdminNoticeDeps['loadTraits'],
  capMs: number,
): Promise<Record<string, string>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<Record<string, string>>((resolve) => {
    timer = setTimeout(() => resolve({}), capMs);
  });
  const lookup = loadConfirmedTicketTitles(positions, { loadTraits }).catch(
    (error: unknown): Record<string, string> => {
      console.error('[ticket-sale-admin-notice] ticket title lookup failed — using stored values', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return {};
    },
  );
  try {
    return await Promise.race([lookup, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One line per product, in first-seen order, with its quantity and the distinct chosen days.
 * `titles` (the confirmation page's resolver output) names each product; a type it left out keeps
 * its stored value.
 */
export function buildTicketSaleLines(
  positions: TicketSalePosition[],
  titles: Readonly<Record<string, string>> = {},
): TicketSaleLine[] {
  const lines = new Map<string, TicketSaleLine>();
  for (const position of positions) {
    const line = lines.get(position.ticketType) ?? {
      product: namedProduct(position.ticketType, titles),
      quantity: 0,
      days: [],
    };
    line.quantity += 1;
    if (position.chosenDay && !line.days.includes(position.chosenDay)) {
      line.days.push(position.chosenDay);
    }
    lines.set(position.ticketType, line);
  }
  return [...lines.values()];
}

export async function sendTicketSaleAdminNotice(
  input: TicketSaleAdminNoticeInput,
  deps: SendTicketSaleAdminNoticeDeps = {},
): Promise<void> {
  const mailer = deps.mailer ?? { send: sendEmail };
  const recipients = resolveAdminNoticeRecipients('nos');

  if (recipients.length === 0) {
    console.warn(
      '[ticket-sale-admin-notice] ADMIN_EMAIL_ALLOWLIST resolved zero recipients — no admin notice sent.',
    );
    return;
  }

  const react = React.createElement(TicketSaleAdminNotice, {
    orderReference: input.orderReference,
    buyerName: input.buyerName,
    buyerEmail: input.buyerEmail,
    lines: buildTicketSaleLines(
      input.positions,
      await loadTitlesForNotice(
        input.positions,
        deps.loadTraits,
        deps.titleLookupCapMs ?? TICKET_TITLE_LOOKUP_CAP_MS,
      ),
    ),
    total: input.total,
    adminUrl: input.adminUrl,
    ...(input.receiptFailed === true ? { receiptFailed: true } : {}),
  });
  const subject = withTestSubjectPrefix(
    `${input.receiptFailed === true ? RECEIPT_NOT_CONFIRMED_SUBJECT_PREFIX : ''}Ticket payment received — SAOC`,
  );

  await sendToAllRecipients(recipients, (to) =>
      mailer.send({
        to,
        subject,
        react,
        from: FORMS_FROM_ADDRESS,
      }),
  );
}

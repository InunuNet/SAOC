import { getSecret } from './secrets';
import { Resend } from 'resend';
import { render } from '@react-email/components';
import type { JSX } from 'react';

import { runWithOrigins } from '@/emails/_shared/email-origins';
import type { DeployEnv } from '@/lib/deploy-env';
import { reserveMailSlot } from '@/lib/mail-budget';
import type { MailBudgetStore } from '@/lib/mail-budget';
import { subjectForEnv } from '@/lib/mail-test-marker';
import { mailOriginsFor } from '@/lib/mail-origins';
import { readHeaderEnv, resolveReplyTo as resolveReplyToAddress } from '@/lib/reply-to';
import type { Site } from '@/lib/site-hosts';

/** Same function as lib/reply-to.ts; kept here so mail callers have one import. */
export function resolveReplyTo(site: Site = 'saoc'): string {
  return resolveReplyToAddress(site);
}

let resend: Resend | null = null;

function getResend(): Resend {
  if (!resend) {
    resend = new Resend(getSecret('RESEND_API_KEY'));
  }
  return resend;
}

// Sending domains are segregated by category (Brad's call, 2026-08-18) rather than shared,
// so a deliverability problem on one category (e.g. a marketing send) can't drag down another
// (e.g. ticket confirmations). Add a new *_FROM_ADDRESS + env var pair when a new category of
// email is introduced, rather than routing it through an existing one.
export const TICKETS_FROM_ADDRESS =
  readHeaderEnv('RESEND_FROM_TICKETS') ?? 'SAOC Tickets <tickets@tickets.saoc.co.za>';
export const FORMS_FROM_ADDRESS =
  readHeaderEnv('RESEND_FROM_FORMS') ?? 'SAOC <noreply@forms.saoc.co.za>';

// The National Orchid Show sends its customer-facing mail as the show, not as SAOC
// (mission official-title-sweep). A blank value falls back to the default.
export const NOS_TICKETS_FROM_ADDRESS =
  readHeaderEnv('RESEND_FROM_TICKETS_NOS') ??
  'The National Orchid Show <tickets@tickets.saoc.co.za>';
export const NOS_FORMS_FROM_ADDRESS =
  readHeaderEnv('RESEND_FROM_FORMS_NOS') ??
  'The National Orchid Show <noreply@forms.saoc.co.za>';

// ticket-confirmation-email-qr-fix (F1) — attachment shape matching Resend's own Attachment
// interface field-for-field (content/filename/contentType/contentId), so it threads straight
// into getResend().emails.send() with no adapter layer to keep in sync.
export interface EmailAttachment {
  content: Buffer;
  filename: string;
  contentType: string;
  /** Only inline (CID-referenced) attachments need one; a plain attachment such as the ticket PDF has none. */
  contentId?: string;
}

export function buildEmailPayload({
  to,
  subject,
  react,
  from,
  attachments,
  site,
}: {
  to: string | string[];
  subject: string;
  react: JSX.Element;
  from: string;
  attachments?: EmailAttachment[];
  site?: Site;
}): {
  to: string | string[];
  subject: string;
  react: JSX.Element;
  from: string;
  replyTo: string;
  attachments?: EmailAttachment[];
} {
  return {
    to,
    subject,
    react,
    from,
    replyTo: resolveReplyTo(site),
    ...(attachments !== undefined ? { attachments } : {}),
  };
}

export interface SendEmailInput {
  to: string | string[];
  subject: string;
  react: JSX.Element;
  from: string;
  attachments?: EmailAttachment[];
  site?: Site;
  /**
   * The environment this mail belongs to (split F5): the request's, or for a webhook the
   * order's. Required so no caller can send without a cap decision. Unknown never sends; beta
   * and local are capped per UTC day (lib/mail-budget.ts); live is uncapped.
   */
  env: DeployEnv;
}

export interface SendEmailDeps {
  budgetStore?: MailBudgetStore;
  now?: () => Date;
}

/**
 * Runs a render of a template with the origins of `env` bound for exactly that render, so the
 * shell's logo URLs and any origin a template shows come from that environment and never from a
 * build-time default. This is the ONLY way origins are bound: the binding ends when the render
 * ends, so a later render with no binding throws instead of reusing this mail's origins.
 * A known environment is guaranteed at the send site: reserveMailSlot refuses unknown.
 */
export function renderWithMailOrigins<T>(env: DeployEnv, render: () => T): T {
  return runWithOrigins(mailOriginsFor(env), render);
}

export async function sendEmail(
  { env, ...message }: SendEmailInput,
  deps: SendEmailDeps = {},
): Promise<void> {
  // Before Resend is even constructed: a refused or unreadable slot sends nothing.
  await reserveMailSlot(env, { store: deps.budgetStore, now: deps.now });
  const { react, ...fields } = buildEmailPayload({
    ...message,
    subject: subjectForEnv(env, message.subject),
  });
  // Rendered here, inside the binding, so Resend receives finished html and text; a template
  // that finds no binding throws and the send fails before anything is sent.
  const [html, text] = await renderWithMailOrigins(env, () =>
    Promise.all([render(react), render(react, { plainText: true })]),
  );
  const { error } = await getResend().emails.send({ ...fields, html, text });
  if (error) throw new Error(`Resend send failed: ${error.message}`);
}

/** The mailer the confirmation and notice senders default to, bound to one environment. */
export function mailerFor(env: DeployEnv): { send: (input: Omit<SendEmailInput, 'env'>) => Promise<void> } {
  return { send: (input) => sendEmail({ ...input, env }) };
}

import { getSecret } from './secrets';
import { Resend } from 'resend';
import { createElement, type ComponentProps, JSX } from 'react';

import { EmailOriginsProvider } from '@/emails/_shared/email-origins';
import type { DeployEnv } from '@/lib/deploy-env';
import { reserveMailSlot } from '@/lib/mail-budget';
import type { MailBudgetStore } from '@/lib/mail-budget';
import { mailOriginsFor } from '@/lib/mail-origins';
import type { Site } from '@/lib/site-hosts';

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
// An env value that is blank, or that contains a CR or LF (header injection), is ignored and the
// default applies. Only the variable name is logged, never the value.
const HEADER_BREAK = /[\r\n]/;

function readHeaderEnv(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (HEADER_BREAK.test(raw)) {
    console.error('[email] ignoring env value containing a line break', { variable: name });
    return undefined;
  }
  return raw.trim() || undefined;
}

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

// "Enable Receiving" is deliberately OFF on both sending subdomains (send-only by design), so
// FROM is a dead end for anyone who hits Reply. reply_to gives replies a real inbox to land in.
// Resolved at CALL time (not module-load time like the *_FROM_ADDRESS constants above) so a
// blank/unset env var always falls back safely instead of baking a stale value in at import.
const DEFAULT_REPLY_TO = 'info@saoc.co.za';
const DEFAULT_REPLY_TO_NOS = 'show@saoc.co.za';

export function resolveReplyTo(site: Site = 'saoc'): string {
  const raw = readHeaderEnv(site === 'nos' ? 'RESEND_REPLY_TO_NOS' : 'RESEND_REPLY_TO');
  if (raw) return raw;
  return site === 'nos' ? DEFAULT_REPLY_TO_NOS : DEFAULT_REPLY_TO;
}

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
 * Wraps the message's template in the origins of the environment that sends it, so the shell's
 * logo URLs and any origin a template shows come from that environment and never from a
 * build-time default. A known environment is guaranteed here: reserveMailSlot refuses unknown.
 */
export function withMailOrigins<T extends { react: JSX.Element }>(message: T, env: DeployEnv): T {
  // Props built as a typed value: the provider's children are this message's own element.
  const providerProps: ComponentProps<typeof EmailOriginsProvider> = {
    origins: mailOriginsFor(env),
    children: message.react,
  };
  return { ...message, react: createElement(EmailOriginsProvider, providerProps) };
}

export async function sendEmail(
  { env, ...message }: SendEmailInput,
  deps: SendEmailDeps = {},
): Promise<void> {
  // Before Resend is even constructed: a refused or unreadable slot sends nothing.
  await reserveMailSlot(env, { store: deps.budgetStore, now: deps.now });
  const { error } = await getResend().emails.send(buildEmailPayload(withMailOrigins(message, env)));
  if (error) throw new Error(`Resend send failed: ${error.message}`);
}

/** The mailer the confirmation and notice senders default to, bound to one environment. */
export function mailerFor(env: DeployEnv): { send: (input: Omit<SendEmailInput, 'env'>) => Promise<void> } {
  return { send: (input) => sendEmail({ ...input, env }) };
}

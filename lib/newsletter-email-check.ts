// The one newsletter email decision. The server (normaliseNewsletterEmail in lib/newsletter.ts) and
// the browser forms both go through it, so they cannot drift: a refusal here is a refusal there, and
// a typo never costs a round trip or one of the hourly attempts. Pure: the only import is a regex.

import { SINGLE_EMAIL_PATTERN } from './single-email-address';

export const NEWSLETTER_EMAIL_MAX_LENGTH = 254;

// A cell starting with any of these is evaluated as a formula by spreadsheet software.
const EMAIL_FORMULA_LEADERS = ['=', '+', '-', '@'];

export type NewsletterEmailProblem = 'required' | 'invalid';

/** The trimmed, lower-cased address, or null when it is empty or not one acceptable address. */
export function normaliseNewsletterEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (email === '' || email.length > NEWSLETTER_EMAIL_MAX_LENGTH) return null;
  if (!SINGLE_EMAIL_PATTERN.test(email)) return null;
  if (EMAIL_FORMULA_LEADERS.includes(email.charAt(0))) return null;
  return email;
}

export function newsletterEmailProblem(raw: unknown): NewsletterEmailProblem | null {
  if (typeof raw !== 'string' || raw.trim() === '') return 'required';
  return normaliseNewsletterEmail(raw) === null ? 'invalid' : null;
}

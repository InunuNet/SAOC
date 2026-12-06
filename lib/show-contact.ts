import { resolveReplyTo } from '@/lib/reply-to';

/**
 * The National Orchid Show's contact constants, the single home for what a ticket or email prints
 * about reaching the show. Lee-Ann's Contact document (24 Oct 2026) gave the telephone number and
 * asked which email address to use; the answer is still open, so the address is behind one switch.
 */

/** The show co-ordinator's number, spaced as she wrote it in her Contact document. */
export const SHOW_OFFICE_PHONE = '073 428 4398';

/**
 * Flip to true only when Brad and Lee-Ann confirm the show mailbox. While false the Questions line
 * keeps printing the SAOC address and the show address is printed nowhere.
 */
export const SHOW_EMAIL_CONFIRMED = false;

export function resolveShowQuestionsEmail(confirmed: boolean = SHOW_EMAIL_CONFIRMED): string {
  return resolveReplyTo(confirmed ? 'nos' : 'saoc');
}

/**
 * The show venue's address: Lee-Ann's Contact document lines with the Airfield line dropped
 * (Brad, 19 Nov 2026: the venue is Stellenbosch Aerodrome).
 */
export const SHOW_ADDRESS_LINES: readonly string[] = [
  'Stellenbosch Aerodrome',
  'Stellenbosch, Western Cape.',
];

/** The email address the NOS contact page shows (Brad, 19 Nov 2026). No phone number is shown. */
export const SHOW_CONTACT_EMAIL = 'info@saoc.co.za';

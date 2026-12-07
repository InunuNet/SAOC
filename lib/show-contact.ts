import { resolveReplyTo } from '@/lib/reply-to';

/**
 * The National Orchid Show's contact constants, the single home for what a ticket or email prints
 * about reaching the show. Lee-Ann's Contact document (24 Oct 2026) asked which email address to
 * use; the answer is still open, so the address is behind one switch.
 */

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

export interface VenueLines {
  name: string;
  /** Null when Sanity named the venue but gave no address: the row is left out, never a pill. */
  address: string | null;
}

/**
 * The venue a ticket or email prints (ADR-2): never a pending pill. Sanity's confirmed venue wins;
 * with no venue name the confirmed SHOW_ADDRESS_LINES print verbatim.
 */
export function resolveVenueLines(
  name: string | null | undefined,
  address: string | null | undefined
): VenueLines {
  if (name) return { name, address: address || null };
  return {
    name: SHOW_ADDRESS_LINES[0],
    address: address || SHOW_ADDRESS_LINES.slice(1).join(', '),
  };
}

/** The email address the NOS contact page shows (Brad, 19 Nov 2026). No phone number is shown. */
export const SHOW_CONTACT_EMAIL = 'info@saoc.co.za';

// The ONLY function that turns a ticket document into what a door phone stores. The return is
// built field by field, never a spread, so no attendee, order, payment or reference field can
// reach a phone. Pure: the Firestore adapter converts Timestamps to Date before calling.
import { BOOKING_REF_PREFIX } from '../booking-ref-normalize';
import { decideTestTicketAdmission } from '../checkin-test-ticket-guard';
import { unmappedFirstDay } from '../checkin-day-policy';

export interface OfflineEntry {
  k: string;
  t: string;
  s: 'paid' | 'checked-in' | 'void';
  d: string | null;
  c: string[];
  x: boolean;
  z?: true;
}

export interface ManifestSourceTicket {
  bookingRef?: unknown;
  showId?: unknown;
  ticketType?: unknown;
  status?: unknown;
  chosenDay?: unknown;
  checkIns?: Record<string, Date> | null;
  checkedInAt?: Date | null;
  voidedAt?: Date | null;
  issuedInTestMode?: unknown;
  [other: string]: unknown;
}

const REFERENCE_SHAPE = new RegExp(`^${BOOKING_REF_PREFIX}[0-9A-HJKMNP-TV-Z]{12}$`);
const DAY_KEY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function entryStatus(source: ManifestSourceTicket): OfflineEntry['s'] | null {
  if (isValidDate(source.voidedAt)) return 'void';
  if (source.status === 'refunded' || source.status === 'cancelled') return 'void';
  if (source.status === 'paid') return 'paid';
  if (source.status === 'checked-in') return 'checked-in';
  return null;
}

function admittedDays(source: ManifestSourceTicket): string[] {
  const days = new Set<string>();
  for (const [key, value] of Object.entries(source.checkIns ?? {})) {
    if (DAY_KEY_SHAPE.test(key) && isValidDate(value)) days.add(key);
  }
  // checkedInAt dates a day only when the day map does not already hold that very instant: a
  // day-aware admission's real time can fall after the SAST midnight of the day it counted for.
  if (isValidDate(source.checkedInAt)) {
    const firstDay = unmappedFirstDay(source.checkedInAt, source.checkIns);
    if (firstDay !== null) days.add(firstDay);
  }
  return [...days].sort();
}

/**
 * `null` means "not stored on a phone": another show, a reserved or unknown status, or a
 * reference that is not the 12-character form (legacy six-digit codes are low-entropy and
 * could be brute-forced from a lost phone).
 */
export function toManifestEntry(
  source: ManifestSourceTicket,
  doorKey: string,
  opts: { showId: string; liveMode: boolean; keyed?: boolean }
): OfflineEntry | null {
  if (source.showId !== opts.showId) return null;
  if (typeof source.bookingRef !== 'string' || !REFERENCE_SHAPE.test(source.bookingRef)) return null;
  if (typeof source.ticketType !== 'string' || source.ticketType === '') return null;
  // A ticket that already has a key may be on a phone as valid: when it stops being admittable
  // (back to reserved, unknown status) it is sent as 'void' so the phone overwrites its entry
  // instead of keeping the old one. Only a ticket that never had a key is left out.
  const s = entryStatus(source) ?? (opts.keyed === true ? 'void' : null);
  if (s === null) return null;
  return {
    k: doorKey,
    t: source.ticketType,
    s,
    d: typeof source.chosenDay === 'string' ? source.chosenDay : null,
    c: admittedDays(source),
    x:
      decideTestTicketAdmission({
        issuedInTestMode: source.issuedInTestMode,
        liveMode: opts.liveMode,
      }) === 'reject_test_ticket',
  };
}

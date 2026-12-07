import { TICKET_PRODUCTS, productIdForSlug } from '@/lib/data/ticket-presentation';
import { formatShowDay } from '@/lib/show-day-format';

/**
 * ticket-pdf (D11 rev) — which date a ticket prints, taken from data that already exists and
 * never invented. A buyer-chosen day prints that day, an 'event', 'pass' or 'programme' product
 * (Symposium, WOSA Conference) prints its own `when` and `meta` from TICKET_PRODUCTS (the source
 * the live tickets page prints), and anything else (workshop, unmapped slug) is unconfirmed,
 * which renders the "To be confirmed" pill.
 */

export interface TicketTypeTraits {
  slug: string;
  /** The Sanity ticket type name: the title printed on the ticket and in the email. */
  name?: string | null;
  requiresDaySelection?: boolean | null;
}

export type TicketScheduleKind = 'chosen-day' | 'product' | 'unconfirmed';

export interface ResolvedTicketSchedule {
  kind: TicketScheduleKind;
  dateText: string | null;
  metaText: string | null;
}

/**
 * Price tiers and unit variants of a product print that product's date and time (ADR-6). Each is
 * the same event on the same date by its Sanity name. Kept out of TICKET_PRODUCTS[*].slugs because
 * productIdForSlug() also drives the /tickets/order summary cards and /tickets/[slug].
 */
export const SCHEDULE_SLUG_ALIASES: Readonly<Record<string, string>> = {
  'saoc-symposium-early-bird': 'saoc-symposium',
  'wosa-conference-early-bird': 'wosa-conference',
  'weekend-pass-early-bird': 'weekend-pass',
  'early-bird-weekend-pass': 'weekend-pass',
  'sunset-cocktails-couple': 'sunset-cocktails-single',
};

/** The slug a ticket's schedule is looked up under: its alias target, else itself. */
export function scheduleSlug(slug: string): string {
  return SCHEDULE_SLUG_ALIASES[slug] ?? slug;
}

/**
 * The joint Symposium and WOSA Conference tickets cover two events on two days. Their stub date is
 * the two products' own dates joined (lead ruling D-J), in the date style of the single-day stubs;
 * both programme days run 9am to 5pm in TICKET_PRODUCTS.
 */
const JOINT_PROGRAMME_SCHEDULE = {
  dateText: 'Friday 24 and Saturday 25 September',
  metaText: '9am to 5pm',
} as const;
const JOINT_PROGRAMME_SLUGS: readonly string[] = [
  'speakers-partner',
  'saoc-wosa-joint',
  'saoc-wosa-joint-early-bird',
];

const UNCONFIRMED: ResolvedTicketSchedule = { kind: 'unconfirmed', dateText: null, metaText: null };
const DATED_PRODUCT_KINDS: readonly string[] = ['event', 'pass', 'programme'];
const DAY_PRODUCT_ID = 'day';

export function resolveTicketSchedule(
  type: TicketTypeTraits,
  chosenDay: string | null
): ResolvedTicketSchedule {
  if (JOINT_PROGRAMME_SLUGS.includes(type.slug)) {
    return { kind: 'product', ...JOINT_PROGRAMME_SCHEDULE };
  }
  const productId = productIdForSlug(scheduleSlug(type.slug));
  // The 'day' product's own text is "Friday, Saturday or Sunday": never printed as a date, so a
  // day product is day-selection even if the type flag could not be read.
  if (type.requiresDaySelection === true || productId === DAY_PRODUCT_ID) {
    return chosenDay
      ? { kind: 'chosen-day', dateText: formatShowDay(chosenDay), metaText: null }
      : UNCONFIRMED;
  }
  const product = productId ? TICKET_PRODUCTS[productId] : null;
  if (product && DATED_PRODUCT_KINDS.includes(product.kind)) {
    return { kind: 'product', dateText: product.when, metaText: product.meta };
  }
  return UNCONFIRMED;
}

// ---- opening hours for a buyer-chosen day (ADR-5) ----

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const MIN_PREFIX_LENGTH = 3;
const JOINERS = new Set(['&', 'and', ',', '/']);
const RANGE_WORDS = new Set(['to', 'through', '-']);
const DAYS_PER_WEEK = 7;
// Clock times in a label never decide who a row is for: 9.00, 9:00, 09h00, 9am, 5 pm.
const CLOCK_TIME = /\b\d{1,2}\s?(?:[.:h]\s?\d{2}|am|pm)\b/gi;

function weekdayIndex(token: string): number {
  const lower = token.toLowerCase();
  return WEEKDAYS.findIndex(
    (day) => day === lower || (lower.length >= MIN_PREFIX_LENGTH && day.startsWith(lower))
  );
}

function isIgnorable(token: string): boolean {
  const lower = token.toLowerCase().replace(/\.$/, '');
  if (/^\d+$/.test(lower)) return true;
  return MONTHS.some(
    (month) => month === lower || (lower.length >= MIN_PREFIX_LENGTH && month.startsWith(lower))
  );
}

/** Weekday indexes (0 = Sunday) an opening-hours label covers, or null for a restricted-audience row. */
export function daysCoveredByLabel(label: string): number[] | null {
  const tokens = label
    .replace(CLOCK_TIME, ' ')
    .replace(/(\d)(st|nd|rd|th)\b/gi, '$1')
    .replace(/(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/g, ' ')
    .replace(/[-–—]/g, ' - ')
    .replace(/,/g, ' , ')
    .replace(/&/g, ' & ')
    .replace(/\//g, ' / ')
    .split(/\s+/)
    .filter(Boolean);
  const days: number[] = [];
  let pendingRange = false;
  for (const token of tokens) {
    const index = weekdayIndex(token);
    if (index >= 0) {
      if (pendingRange && days.length > 0) {
        const from = days[days.length - 1];
        for (let day = (from + 1) % DAYS_PER_WEEK; day !== index; day = (day + 1) % DAYS_PER_WEEK) {
          days.push(day);
        }
      }
      days.push(index);
      pendingRange = false;
    } else if (RANGE_WORDS.has(token.toLowerCase())) {
      pendingRange = true;
    } else if (JOINERS.has(token.toLowerCase()) || isIgnorable(token)) {
      continue;
    } else {
      return null;
    }
  }
  return days.length > 0 ? days : null;
}

/** The hours of the first row naming the weekday of an ISO calendar day ("2027-09-24"), or null. */
export function openingHoursForDay(
  times: ReadonlyArray<{ label: string; value: string | null }> | null | undefined,
  isoDay: string
): string | null {
  if (!times) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay);
  if (!match) return null;
  const weekday = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  ).getUTCDay();
  const row = times.find((entry) => daysCoveredByLabel(entry.label)?.includes(weekday));
  return row?.value ?? null;
}

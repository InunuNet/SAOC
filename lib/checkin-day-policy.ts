import { computeShowDays } from '@/lib/show-days';

interface DayPolicyTicket {
  ticketType?: unknown;
  status?: unknown;
  chosenDay?: unknown;
  checkIns?: unknown;
  checkedInAt?: Date | null;
}

interface DayPolicyInput {
  ticket: DayPolicyTicket;
  now: Date;
  window: { startDate: Date; endDate: Date } | null;
  requiresDaySelection: boolean;
  /** The ticket type's Sanity `excludedDays`. Anything but an array means not configured. */
  excludedDays?: unknown;
}

/** Types that always need a chosen day, whatever the Sanity catalogue says. */
export const ALWAYS_DAY_SELECTION_TYPES: readonly string[] = ['day-visitor', 'early-bird'];

const NO_VALID_SELECTED_DAY = 'This ticket has no valid selected day. Please contact the ticket desk.';

export type DayAdmissionDecision =
  | { ok: true; day: string; firstAdmission: boolean }
  | { ok: false; code: 'not_show_day' | 'wrong_day' | 'already-checked-in' | 'unpaid'; httpStatus: number; error: string };

export function sastDay(date: Date): string {
  return new Date(date.getTime() + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function validChosenDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function usableMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function instantMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (value === null || typeof value !== 'object') return null;
  const toDate = (value as { toDate?: unknown }).toDate; // duck-typed Firestore Timestamp
  if (typeof toDate !== 'function') return null;
  const date: unknown = toDate.call(value);
  return date instanceof Date ? date.getTime() : null;
}

/**
 * The SAST day the first-admission time `first` stands for, or null when `checkIns` already holds
 * that very instant under its own day. A day-aware admission stores its real time in both fields,
 * and that time can fall after the SAST midnight of the day it counted for (ruling C2), so the day of
 * `checkedInAt` is evidence only for a first time the day map does not account for.
 */
export function unmappedFirstDay(first: Date, checkIns: unknown): string | null {
  if (usableMap(checkIns)) {
    const firstMs = first.getTime();
    if (Object.values(checkIns).some((stamp) => instantMs(stamp) === firstMs)) return null;
  }
  return sastDay(first);
}

function isoDaySet(excludedDays: unknown): Set<string> | null {
  if (!Array.isArray(excludedDays)) return null;
  return new Set(excludedDays.filter(validChosenDay));
}

function formatLongDay(isoDay: string): string {
  const date = new Date(`${isoDay}T00:00:00.000Z`);
  const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' }).format(date);
  const calendarDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
  return `${weekday} ${calendarDate}`;
}

function usableWindow(window: { startDate: Date; endDate: Date } | null): window is { startDate: Date; endDate: Date } {
  return window !== null && Number.isFinite(window.startDate.getTime()) &&
    Number.isFinite(window.endDate.getTime()) && window.startDate.getTime() <= window.endDate.getTime();
}

/**
 * The show days a ticket type is valid on: the show's days minus the type's `excludedDays`.
 * Null when `excludedDays` is not an array (the type is not configured). Junk entries are
 * ignored; an unusable window has no valid days.
 */
export function validDaysFor(
  window: { startDate: Date; endDate: Date } | null,
  excludedDays: unknown
): string[] | null {
  const excluded = isoDaySet(excludedDays);
  if (excluded === null) return null;
  if (!usableWindow(window)) return [];
  return computeShowDays(window).filter((day) => !excluded.has(day));
}

export function decideDayAdmission({ ticket, now, window, requiresDaySelection, excludedDays }: DayPolicyInput): DayAdmissionDecision {
  if (!window || !Number.isFinite(now.getTime()) || !Number.isFinite(window.startDate.getTime()) ||
      !Number.isFinite(window.endDate.getTime()) || window.startDate.getTime() > window.endDate.getTime()) {
    return { ok: false, code: 'not_show_day', httpStatus: 403, error: 'The show is not open today.' };
  }
  const day = sastDay(now);
  if (!computeShowDays(window).includes(day)) {
    return { ok: false, code: 'not_show_day', httpStatus: 403, error: 'The show is not open today.' };
  }
  const excluded = isoDaySet(excludedDays);
  let pass = false; // admitted once per valid day (more than one valid day)
  if (requiresDaySelection) {
    if (!validChosenDay(ticket.chosenDay) || excluded?.has(ticket.chosenDay)) {
      return { ok: false, code: 'wrong_day', httpStatus: 403, error: NO_VALID_SELECTED_DAY };
    }
    if (ticket.chosenDay !== day) {
      return { ok: false, code: 'wrong_day', httpStatus: 403, error: `Valid on ${formatLongDay(ticket.chosenDay)}` };
    }
  } else if (excluded !== null) {
    const validDays = validDaysFor(window, excludedDays) ?? [];
    if (!validDays.includes(day)) {
      // W1 (offline-door-checkin spec.md T4): no approved refusal text for a fixed-date ticket
      // on another day. Reuse the shipped Day Pass sentence for one valid day and the shipped
      // ticket-desk sentence otherwise; the wording stays a gap for the designer.
      const error = validDays.length === 1 ? `Valid on ${formatLongDay(validDays[0])}` : NO_VALID_SELECTED_DAY;
      return { ok: false, code: 'wrong_day', httpStatus: 403, error };
    }
    pass = validDays.length > 1;
  }
  const first = ticket.checkedInAt;
  const hasFirst = Object.prototype.toString.call(first) === '[object Date]' &&
    first !== null && first !== undefined && Number.isFinite(first.getTime());
  const duplicate = pass
    ? (usableMap(ticket.checkIns) && Object.prototype.hasOwnProperty.call(ticket.checkIns, day)) ||
      (hasFirst && unmappedFirstDay(first, ticket.checkIns) === day) ||
      (ticket.status === 'checked-in' && !hasFirst)
    : ticket.status === 'checked-in';
  if (duplicate) return { ok: false, code: 'already-checked-in', httpStatus: 409, error: 'Already checked in' };
  if (ticket.status !== 'paid' && !(pass && ticket.status === 'checked-in')) {
    return { ok: false, code: 'unpaid', httpStatus: 403, error: 'This ticket has not been paid for.' };
  }
  return { ok: true, day, firstAdmission: ticket.status !== 'checked-in' };
}

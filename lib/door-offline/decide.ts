// The phone's offline admission decision (offline-door-checkin spec B2 and interfaces.md). Pure:
// no clock reads, no I/O, no mutation of its input. It runs the SAME day policy the server runs
// (lib/checkin-day-policy.ts) and the door-test day rules (lib/checkin-testing/test-admission.ts);
// it never keeps a copy of either. Imports only lib/ modules so it passes check-client-graph.mjs.
import { decideDayAdmission, sastDay } from '../checkin-day-policy';
import { decideTestDay } from '../checkin-testing/test-admission';

export interface OfflineEntry {
  k: string; // doorKey, 64 hex
  t: string; // ticketType slug
  s: 'paid' | 'checked-in' | 'void'; // refunded, cancelled and voidedAt all become 'void'
  d: string | null; // chosenDay YYYY-MM-DD
  c: string[]; // SAST days already admitted, sorted
  x: boolean; // the live door rejects it as a test ticket
  z?: true; // F3 door-test ticket; absent on every real entry
}

export interface OfflineDecisionInput {
  entry: OfflineEntry | null; // null: the key is not in this phone's list
  now: Date; // phone clock + last measured server offset
  window: { startDate: Date; endDate: Date } | null;
  daySelectionTypes: string[];
  excludedDaysByType: Record<string, string[]>;
  testing: { on: boolean; startedAt: Date; endsAt: Date } | null;
  grantExpiresAt: Date;
  listComplete: boolean; // `complete` of the newest stored manifest response (ruling A)
  listServerNow: Date; // serverNow of the stored list the decision uses (ruling C2)
  liveMode: boolean; // the list came from the live environment (a door-test entry is then window-bound)
}

export type OfflineRefusalCode =
  | 'offline-expired'
  | 'not-on-device'
  | 'void'
  | 'test_ticket'
  | 'not_show_day'
  | 'wrong_day'
  | 'already-checked-in'
  | 'unpaid';

export type OfflineDecision =
  | { ok: true; day: string; firstAdmission: boolean }
  | { ok: false; code: OfflineRefusalCode }
  | { ok: false; code: 'undecidable-offline' }; // not a refusal: the phone checks online; never queued

// Noon SAST (10:00 UTC) of an admitted day: only the SAST calendar day of this instant is read.
const ADMITTED_DAY_TIME_UTC = 'T10:00:00.000Z';
// 23:59:59.999 SAST of a day, as UTC: the last instant a list built that day may admit.
const SAST_DAY_END_UTC = 'T21:59:59.999Z';

function isInstant(value: Date): boolean {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function admissionHistory(entry: OfflineEntry): {
  checkIns: Record<string, Date>;
  checkedInAt: Date | null;
} {
  const checkIns: Record<string, Date> = {};
  for (const day of entry.c) checkIns[day] = new Date(`${day}${ADMITTED_DAY_TIME_UTC}`);
  const first = entry.c.length > 0 ? checkIns[entry.c[0]] : null;
  return { checkIns, checkedInAt: first };
}

function decideEntry(input: OfflineDecisionInput, entry: OfflineEntry): OfflineDecision {
  const { checkIns, checkedInAt } = admissionHistory(entry);
  const ticket = {
    ticketType: entry.t,
    status: entry.s,
    chosenDay: entry.d,
    checkIns,
    checkedInAt,
  };
  const requiresDaySelection = input.daySelectionTypes.includes(entry.t);
  // An afternoon list cannot admit a next-day ticket after midnight (ruling C2; the server
  // applies the same rule): the day rule never sees a time past the end of the list's own day.
  const listDayEnd = new Date(`${sastDay(input.listServerNow)}${SAST_DAY_END_UTC}`);
  const dayRuleNow = input.now.getTime() < listDayEnd.getTime() ? input.now : listDayEnd;
  if (entry.z === true) {
    // Live: a door-test ticket is refused from the real show's opening (the server's real-show
    // rule; a list pulled before opening keeps its z entries). No window known counts as inside.
    if (input.liveMode && (input.window === null || input.now.getTime() >= input.window.startDate.getTime())) {
      return { ok: false, code: 'test_ticket' };
    }
    const test = decideTestDay({ ticket, now: dayRuleNow, testing: input.testing, requiresDaySelection });
    return test.ok
      ? { ok: true, day: test.day, firstAdmission: test.firstAdmission }
      : { ok: false, code: test.code };
  }
  if (entry.x) return { ok: false, code: 'test_ticket' };
  const decision = decideDayAdmission({
    ticket,
    now: dayRuleNow,
    window: input.window,
    requiresDaySelection,
    excludedDays: Object.hasOwn(input.excludedDaysByType, entry.t)
      ? input.excludedDaysByType[entry.t]
      : null,
  });
  return decision.ok
    ? { ok: true, day: decision.day, firstAdmission: decision.firstAdmission }
    : { ok: false, code: decision.code };
}

export function decideOffline(input: OfflineDecisionInput): OfflineDecision {
  // An unreadable clock or grant is an unexpected state: cannot decide, never admit, never refuse.
  if (!isInstant(input.now) || !isInstant(input.grantExpiresAt) || !isInstant(input.listServerNow)) {
    return { ok: false, code: 'undecidable-offline' };
  }
  if (input.now.getTime() >= input.grantExpiresAt.getTime()) {
    return { ok: false, code: 'offline-expired' };
  }
  if (input.entry === null) {
    return input.listComplete
      ? { ok: false, code: 'not-on-device' }
      : { ok: false, code: 'undecidable-offline' };
  }
  if (input.entry.s === 'void') return { ok: false, code: 'void' };
  return decideEntry(input, input.entry);
}

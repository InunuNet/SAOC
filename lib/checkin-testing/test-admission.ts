/**
 * Door-test ticket admission: the pure rules (offline-door-checkin spec T3). No Firestore, no
 * network, no clock reads; time is always passed in. A test ticket is judged against the TESTING
 * PERIOD as if it were the show: every test ticket admits once per testing day, and a day-selection
 * type must match its chosen day, so a committee member can rehearse admit, already used and wrong
 * day. The real day policy (lib/checkin-day-policy.ts) is never consulted for a test ticket.
 */

import { sastDay, unmappedFirstDay } from '@/lib/checkin-day-policy';
import type { DeployEnv } from '@/lib/checkin-testing/env';
import { isCheckinTestingOn } from '@/lib/checkin-testing/switch';

export type TestRefusalReason = 'testing-off' | 'other-env' | 'real-show';

export type TestDayDecision =
  | { ok: true; day: string; firstAdmission: boolean }
  | { ok: false; code: 'test_ticket'; reason: 'testing-off' }
  | { ok: false; code: 'wrong_day' | 'already-checked-in' | 'unpaid' };

export type TestTicketDoorDecision =
  | { ok: true; day: string; firstAdmission: boolean }
  | { ok: false; code: 'test_ticket'; reason: TestRefusalReason }
  | { ok: false; code: 'wrong_day' | 'already-checked-in' | 'unpaid' };

export interface TestTicketFields {
  env?: unknown;
  ticketType?: unknown;
  status?: unknown;
  chosenDay?: unknown;
  checkIns?: unknown;
  checkedInAt?: Date | null;
}

interface TestDayInput {
  ticket: TestTicketFields;
  now: Date;
  testing: unknown;
  requiresDaySelection: boolean;
}

interface TestTicketDoorInput extends TestDayInput {
  requestEnv: DeployEnv;
  showWindow: { startDate: Date; endDate: Date } | null;
}

function validChosenDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function usableMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInstant(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

/**
 * The day rules for a test ticket, with the testing period standing in for the show. Used by the
 * server through `decideTestTicketDoorAdmission` and by the phone for offline test entries.
 */
export function decideTestDay({ ticket, now, testing, requiresDaySelection }: TestDayInput): TestDayDecision {
  if (!isCheckinTestingOn(testing, now)) return { ok: false, code: 'test_ticket', reason: 'testing-off' };
  const day = sastDay(now);
  if (requiresDaySelection && (!validChosenDay(ticket.chosenDay) || ticket.chosenDay !== day)) {
    return { ok: false, code: 'wrong_day' };
  }
  const first = isInstant(ticket.checkedInAt) ? ticket.checkedInAt : null;
  const alreadyToday =
    (usableMap(ticket.checkIns) && Object.prototype.hasOwnProperty.call(ticket.checkIns, day)) ||
    (first !== null && unmappedFirstDay(first, ticket.checkIns) === day) ||
    (ticket.status === 'checked-in' && first === null && !usableMap(ticket.checkIns));
  if (alreadyToday) return { ok: false, code: 'already-checked-in' };
  if (ticket.status !== 'paid' && ticket.status !== 'checked-in') return { ok: false, code: 'unpaid' };
  return { ok: true, day, firstAdmission: ticket.status !== 'checked-in' };
}

/**
 * The server decision: testing must be on for the request's environment, the ticket must have been
 * issued in that environment, and on live the instant must be outside the real show window (an
 * unknown show window on live refuses). Only then do the testing-day rules run.
 */
export function decideTestTicketDoorAdmission(input: TestTicketDoorInput): TestTicketDoorDecision {
  const { ticket, now, testing, requestEnv, showWindow } = input;
  if (!isCheckinTestingOn(testing, now)) return { ok: false, code: 'test_ticket', reason: 'testing-off' };
  if (ticket.env !== requestEnv) return { ok: false, code: 'test_ticket', reason: 'other-env' };
  if (requestEnv === 'live') {
    const inShow =
      showWindow === null ||
      !isInstant(showWindow.startDate) ||
      !isInstant(showWindow.endDate) ||
      (now.getTime() >= showWindow.startDate.getTime() && now.getTime() <= showWindow.endDate.getTime());
    if (inShow) return { ok: false, code: 'test_ticket', reason: 'real-show' };
  }
  return decideTestDay(input);
}

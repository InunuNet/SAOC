// The one write shape of a door admission, shared by the online check-in, the offline upload and
// the door-test path so they cannot drift (door plan F5). Server only (Firestore Timestamps).
import { Timestamp, type DocumentData } from 'firebase-admin/firestore';

import { sastDay } from '../checkin-day-policy';

export interface AdmitFields {
  status: 'checked-in';
  checkedInAt: Timestamp;
  checkIns: Record<string, Timestamp>;
  /** Present only when the admission carries an event id; never an undefined own-property. */
  checkinEventIds?: Record<string, string>;
}

function usableMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The instant a stored Timestamp holds (duck-typed, as the door has always read it), or null. */
export function storedInstant(value: unknown): Date | null {
  if (value === null || typeof value !== 'object') return null;
  const toDate = (value as { toDate?: unknown }).toDate; // duck-typed Firestore Timestamp
  if (typeof toDate !== 'function') return null;
  const date: unknown = toDate.call(value);
  return date instanceof Date && Number.isFinite(date.getTime()) ? date : null;
}

/** The day-to-event-id map a ticket already carries, strings only. */
export function readEventIds(value: unknown): Record<string, string> {
  const ids: Record<string, string> = {};
  if (!usableMap(value)) return ids;
  for (const [day, id] of Object.entries(value)) {
    if (typeof id === 'string') ids[day] = id;
  }
  return ids;
}

/**
 * The fields an admission at `at` on `day` sets on a ticket document. The first admission time is
 * kept when present, and also recorded under its own day when the map lacks it; the admitted day
 * gets `at`.
 */
export function buildAdmitFields(data: DocumentData, day: string, at: Date, eventId: string | null): AdmitFields {
  const firstDate = storedInstant(data['checkedInAt']);
  const checkedInAt = firstDate ? (data['checkedInAt'] as Timestamp) : Timestamp.fromDate(at); // a Timestamp: storedInstant read it above
  const previous = data['checkIns'];
  const checkIns: Record<string, Timestamp> = usableMap(previous)
    ? { ...(previous as Record<string, Timestamp>) } // the map this door wrote: day to Timestamp
    : {};
  if (firstDate) {
    const firstDay = sastDay(firstDate);
    if (!Object.prototype.hasOwnProperty.call(checkIns, firstDay)) checkIns[firstDay] = checkedInAt;
  }
  checkIns[day] = Timestamp.fromDate(at);
  const fields: AdmitFields = { status: 'checked-in', checkedInAt, checkIns };
  if (eventId !== null) fields.checkinEventIds = { ...readEventIds(data['checkinEventIds']), [day]: eventId };
  return fields;
}

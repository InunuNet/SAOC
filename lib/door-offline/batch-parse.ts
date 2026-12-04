// Boundary validation for POST /api/admin/door/offline-batch. A malformed batch is refused whole
// (the caller answers 400 with the existing invalid-body response); a well-formed one comes back
// as typed events built field by field, so nothing a phone adds beyond the contract is kept.
import { parseDeviceId, parseEventId } from './offline-audit';
import type { OfflineRefusalCode, QueuedEvent } from './reconcile';

export const MAX_BATCH_EVENTS = 200;
/** A phone clock more than a day from the server is not a skew, it is a broken clock. */
export const MAX_CLOCK_OFFSET_MS = 24 * 60 * 60 * 1000;
/** Longest id a Firebase uid can be; anything longer is not one. */
const MAX_UID_LENGTH = 128;

const DOOR_KEY_PATTERN = /^[0-9a-f]{64}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const REFUSAL_OUTCOMES: readonly OfflineRefusalCode[] = [
  'offline-expired',
  'not-on-device',
  'void',
  'test_ticket',
  'not_show_day',
  'wrong_day',
  'already-checked-in',
  'unpaid',
];

export type ParsedBatch = { ok: true; deviceId: string; events: QueuedEvent[] } | { ok: false };

const REFUSED: ParsedBatch = { ok: false };

function parseInstant(value: unknown): Date | null {
  if (typeof value !== 'string' || !ISO_INSTANT_PATTERN.test(value)) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOutcome(value: unknown): QueuedEvent['outcome'] | null {
  if (value === 'admit') return 'admit';
  return REFUSAL_OUTCOMES.find((code) => code === value) ?? null;
}

function parseEvent(raw: unknown, deviceId: string): QueuedEvent | null {
  if (!isRecord(raw)) return null;
  const eventId = parseEventId(raw['eventId']);
  const outcome = parseOutcome(raw['outcome']);
  const deviceScannedAt = parseInstant(raw['deviceScannedAt']);
  const manifestServerNow = parseInstant(raw['manifestServerNow']);
  const offset = raw['clockOffsetMs'];
  const day = raw['day'];
  const key = raw['k'];
  const uid = raw['scannedByUid'];
  if (eventId === null || outcome === null || deviceScannedAt === null || manifestServerNow === null) return null;
  if (typeof offset !== 'number' || !Number.isFinite(offset) || Math.abs(offset) > MAX_CLOCK_OFFSET_MS) return null;
  if (day !== null && !(typeof day === 'string' && DAY_PATTERN.test(day))) return null;
  if (typeof key !== 'string' || !DOOR_KEY_PATTERN.test(key)) return null;
  if (typeof uid !== 'string' || uid.length === 0 || uid.length > MAX_UID_LENGTH) return null;
  // The per-event device id, when sent, must be the batch's: one upload is one phone.
  if (raw['deviceId'] !== undefined && raw['deviceId'] !== deviceId) return null;
  return {
    eventId,
    deviceId,
    k: key,
    outcome,
    day,
    deviceScannedAt,
    clockOffsetMs: offset,
    scannedByUid: uid,
    manifestServerNow,
  };
}

export function parseOfflineBatch(body: Record<string, unknown>): ParsedBatch {
  const deviceId = parseDeviceId(body['deviceId']);
  const rawEvents = body['events'];
  if (deviceId === null || !Array.isArray(rawEvents)) return REFUSED;
  if (rawEvents.length > MAX_BATCH_EVENTS) return REFUSED;
  const events: QueuedEvent[] = [];
  for (const raw of rawEvents) {
    const event = parseEvent(raw, deviceId);
    if (event === null) return REFUSED;
    events.push(event);
  }
  return { ok: true, deviceId, events };
}

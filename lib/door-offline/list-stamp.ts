// Signed time stamp of a door list (offline-door-checkin ruling C). The manifest route signs the
// server time it answers with; the phone sends the stamp back with each queued scan, and the upload
// route verifies it, so the phone's own clock claim is never trusted. Server only (node:crypto).
import { createHmac, timingSafeEqual } from 'node:crypto';

// Canonical decimal only: no leading zeros, so one time has exactly one valid stamp string.
const STAMP_PATTERN = /^v1\.(0|[1-9]\d{0,14})\.([0-9a-f]{64})$/;
const STAMP_MESSAGE_PREFIX = 'door-list/v1|';

function macHex(keyHex: string, showId: string, ms: number): string {
  return createHmac('sha256', Buffer.from(keyHex, 'hex')).update(`${STAMP_MESSAGE_PREFIX}${showId}|${ms}`).digest('hex');
}

/** `v1.<epoch ms>.<hex HMAC-SHA256 of 'door-list/v1|' + showId + '|' + ms>`. */
export function signDoorListStamp(keyHex: string, showId: string, serverNow: Date): string {
  const ms = serverNow.getTime();
  return `v1.${ms}.${macHex(keyHex, showId, ms)}`;
}

/** The server time a stamp vouches for, or null for anything that is not a genuine stamp. */
export function verifyDoorListStamp(keyHex: string, showId: string, stamp: unknown): Date | null {
  if (typeof stamp !== 'string') return null;
  const match = STAMP_PATTERN.exec(stamp);
  if (match === null) return null;
  const ms = Number(match[1]);
  const expected = Buffer.from(macHex(keyHex, showId, ms), 'hex');
  const given = Buffer.from(match[2], 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const at = new Date(ms);
  return Number.isFinite(at.getTime()) ? at : null;
}

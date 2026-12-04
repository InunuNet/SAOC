// Signed time stamp on every door list, so a phone's claim about "when my list was made" is
// never trusted: the server signs the list's serverNow, the phone hands the stamp back with each
// upload, and the route verifies it. Server only (node:crypto); the HMAC key lives in
// doorStampKeys/{showId} and never leaves the server.
import { createHmac, timingSafeEqual } from 'node:crypto';

const STAMP_VERSION = 'v1';
const STAMP_MESSAGE_PREFIX = 'door-list/v1|';
const STAMP_PATTERN = /^v1\.(\d{1,15})\.([0-9a-f]{64})$/;
const KEY_HEX_PATTERN = /^(?:[0-9a-f]{2})+$/;

function mac(keyHex: string, showId: string, ms: string): Buffer {
  if (!KEY_HEX_PATTERN.test(keyHex)) throw new Error('list-stamp: key must be lowercase hex');
  return createHmac('sha256', Buffer.from(keyHex, 'hex'))
    .update(`${STAMP_MESSAGE_PREFIX}${showId}|${ms}`, 'utf8')
    .digest();
}

/** 'v1.' + epoch ms + '.' + hex HMAC-SHA256(key, 'door-list/v1|' + showId + '|' + ms). */
export function signDoorListStamp(keyHex: string, showId: string, serverNow: Date): string {
  const time = serverNow.getTime();
  if (!Number.isSafeInteger(time) || time < 0) throw new Error('list-stamp: invalid time');
  const ms = String(time);
  return `${STAMP_VERSION}.${ms}.${mac(keyHex, showId, ms).toString('hex')}`;
}

/** The stamped time, or null for anything that is not an exact, correctly signed stamp. */
export function verifyDoorListStamp(keyHex: string, showId: string, stamp: unknown): Date | null {
  if (typeof stamp !== 'string') return null;
  const match = STAMP_PATTERN.exec(stamp);
  if (match === null) return null;
  const [, ms, presentedHex] = match;
  const expected = mac(keyHex, showId, ms);
  const presented = Buffer.from(presentedHex, 'hex');
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
  return new Date(Number(ms));
}

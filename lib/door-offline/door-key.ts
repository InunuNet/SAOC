// Slow one-way key a door phone stores instead of a booking reference. Runs on the phone and the
// server through WebCrypto only (Node 22, iOS Safari and Android Chrome on HTTPS), so this
// module imports nothing outside lib/ and no node: built-in (see check-client-graph.mjs).
import { normalizeManualBookingRef } from '../booking-ref-normalize';

const KEY_BITS = 256;
const SCAN_DERIVE_BITS = 512;
const SPLIT_HEX_LENGTH = 64;
const SCAN_PROOF_PREFIX = 'door-scan/v1|';
const HEX_RADIX = 16;
const HEX_BYTE_WIDTH = 2;
const SALT_HEX_PATTERN = /^(?:[0-9a-f]{2})+$/;

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (!SALT_HEX_PATTERN.test(hex)) throw new Error('door-key: salt must be lowercase hex');
  const bytes = new Uint8Array(hex.length / HEX_BYTE_WIDTH);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * HEX_BYTE_WIDTH, (i + 1) * HEX_BYTE_WIDTH), HEX_RADIX);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(HEX_RADIX).padStart(HEX_BYTE_WIDTH, '0')).join('');
}

/**
 * Lowercase hex of PBKDF2-HMAC-SHA256(UTF-8 of the normalised reference, salt bytes,
 * iterations, 32 bytes). Rejects a non-hex salt or a non-positive iteration count.
 */
export async function deriveDoorKey(
  normalizedRef: string,
  saltHex: string,
  iterations: number
): Promise<string> {
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new Error('door-key: iterations must be a positive integer');
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('door-key: WebCrypto is not available');
  const material = await subtle.importKey(
    'raw',
    new TextEncoder().encode(normalizedRef),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations },
    material,
    KEY_BITS
  );
  return bytesToHex(new Uint8Array(bits));
}

/**
 * One PBKDF2 run of 64 bytes: `k` is bytes 0-31 (identical to deriveDoorKey, so stored keys stay
 * valid) and `scanKey` is bytes 32-63. The scanKey proves a scan (doorScanProof) and must never
 * be stored, listed, uploaded, logged or audited.
 */
export async function deriveDoorKeys(
  normalizedRef: string,
  saltHex: string,
  iterations: number
): Promise<{ k: string; scanKey: string }> {
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new Error('door-key: iterations must be a positive integer');
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('door-key: WebCrypto is not available');
  const material = await subtle.importKey(
    'raw',
    new TextEncoder().encode(normalizedRef),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations },
    material,
    SCAN_DERIVE_BITS
  );
  const hex = bytesToHex(new Uint8Array(bits));
  return { k: hex.slice(0, SPLIT_HEX_LENGTH), scanKey: hex.slice(SPLIT_HEX_LENGTH) };
}

/**
 * Lowercase hex HMAC-SHA256(key = bytes of scanKeyHex, message = 'door-scan/v1|' + eventId + '|' +
 * k): the phone's proof that the booking reference itself was scanned for this event.
 */
export async function doorScanProof(scanKeyHex: string, eventId: string, k: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('door-key: WebCrypto is not available');
  const key = await subtle.importKey(
    'raw',
    hexToBytes(scanKeyHex),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${SCAN_PROOF_PREFIX}${eventId}|${k}`)
  );
  return bytesToHex(new Uint8Array(mac));
}

/** A raw scan (camera text or manual entry) to its key: same normaliser the online door uses. */
export function doorKeyForScan(raw: string, saltHex: string, iterations: number): Promise<string> {
  return deriveDoorKey(normalizeManualBookingRef(raw), saltHex, iterations);
}

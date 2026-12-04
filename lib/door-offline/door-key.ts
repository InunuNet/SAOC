// Slow one-way key a door phone stores instead of a booking reference. Runs on the phone and the
// server through WebCrypto only (Node 22, iOS Safari and Android Chrome on HTTPS), so this
// module imports nothing outside lib/ and no node: built-in (see check-client-graph.mjs).
import { normalizeManualBookingRef } from '../booking-ref-normalize';

const KEY_BITS = 256;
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

const KEY_BYTES = KEY_BITS / 8;
const SCAN_PROOF_PREFIX = 'door-scan/v1|';

async function pbkdf2Bytes(
  normalizedRef: string,
  saltHex: string,
  iterations: number,
  bits: number
): Promise<Uint8Array> {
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
  const derived = await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations },
    material,
    bits
  );
  return new Uint8Array(derived);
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
  return bytesToHex(await pbkdf2Bytes(normalizedRef, saltHex, iterations, KEY_BITS));
}

/**
 * One 64-byte PBKDF2 call: `k` is bytes 0-31 (identical to deriveDoorKey, so stored keys stay
 * valid) and `scanKey` is bytes 32-63. The scanKey proves that the reference itself was scanned; it
 * is never stored, listed, uploaded, logged or audited.
 */
export async function deriveDoorKeys(
  normalizedRef: string,
  saltHex: string,
  iterations: number
): Promise<{ k: string; scanKey: string }> {
  const bytes = await pbkdf2Bytes(normalizedRef, saltHex, iterations, KEY_BITS * 2);
  return { k: bytesToHex(bytes.slice(0, KEY_BYTES)), scanKey: bytesToHex(bytes.slice(KEY_BYTES)) };
}

/** Lowercase hex HMAC-SHA256(scanKey bytes, 'door-scan/v1|' + eventId + '|' + k). */
export async function doorScanProof(scanKeyHex: string, eventId: string, k: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('door-key: WebCrypto is not available');
  const key = await subtle.importKey('raw', hexToBytes(scanKeyHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await subtle.sign('HMAC', key, new TextEncoder().encode(`${SCAN_PROOF_PREFIX}${eventId}|${k}`));
  return bytesToHex(new Uint8Array(mac));
}

/** A raw scan (camera text or manual entry) to its key: same normaliser the online door uses. */
export function doorKeyForScan(raw: string, saltHex: string, iterations: number): Promise<string> {
  return deriveDoorKey(normalizeManualBookingRef(raw), saltHex, iterations);
}

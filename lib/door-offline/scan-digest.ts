// A one-way fingerprint of a scan for the page's repeat-scan guard (ignore the code just admitted
// for a few seconds). The page keeps this digest in memory, never the reference itself.
import { normalizeManualBookingRef } from '../booking-ref-normalize';

const HEX_RADIX = 16;
const HEX_BYTE_WIDTH = 2;

export async function scanDigest(rawScan: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalizeManualBookingRef(rawScan));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(HEX_RADIX).padStart(HEX_BYTE_WIDTH, '0')).join('');
}

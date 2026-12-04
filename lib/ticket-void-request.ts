/**
 * Client-safe request logic for the ticket void control (no server imports). The control holds a
 * local "voided" state from this outcome, so it never depends on router.refresh() arriving.
 */

export const VOID_ENDPOINT = '/api/admin/tickets/void';
const STATUS_OK = 200;
const STATUS_CONFLICT = 409;
const ALREADY_VOIDED_CODE = 'already-voided';

export type VoidRequestOutcome = 'voided' | 'failed';

export type VoidFetcher = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

async function readCode(response: { json: () => Promise<unknown> }): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : undefined; // narrowed to an object just above
  } catch {
    return undefined;
  }
}

/**
 * Posts one void. A 200 (including alreadyVoided) and a 409 whose code says already-voided both
 * mean the ticket is void; every other answer, and any thrown error, is a failure.
 */
export async function requestVoid(
  fetcher: VoidFetcher,
  bookingRef: string,
  reason: string,
): Promise<VoidRequestOutcome> {
  try {
    const response = await fetcher(VOID_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookingRef, reason }),
    });
    if (response.ok && response.status === STATUS_OK) return 'voided';
    if (response.status === STATUS_CONFLICT && (await readCode(response)) === ALREADY_VOIDED_CODE) {
      return 'voided';
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}

/** Runs `task` unless one is already in flight; a second call while busy resolves to null. */
export function createSingleFlight(): <T>(task: () => Promise<T>) => Promise<T | null> {
  let inFlight = false;
  return async (task) => {
    if (inFlight) return null;
    inFlight = true;
    try {
      return await task();
    } finally {
      inFlight = false;
    }
  };
}

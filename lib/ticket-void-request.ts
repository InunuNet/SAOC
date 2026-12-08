/**
 * Client-safe request logic for the ticket void control (no server imports). The control holds a
 * local "voided" state from this outcome, so it never depends on router.refresh() arriving.
 */

export const VOID_ENDPOINT = '/api/admin/tickets/void';
const STATUS_OK = 200;
const STATUS_CONFLICT = 409;
const ALREADY_VOIDED_CODE = 'already-voided';

/** 'already-voided': the ticket is void, but another admin (or an earlier request) voided it. */
export type VoidRequestOutcome = 'voided' | 'already-voided' | 'failed';

export type VoidFetcher = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

async function readBody(
  response: { json: () => Promise<unknown> },
): Promise<{ code?: unknown; alreadyVoided?: unknown }> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null ? (body as { code?: unknown; alreadyVoided?: unknown }) : {}; // narrowed to an object just above
  } catch {
    return {};
  }
}

/**
 * Posts one void. A 200 means the ticket is void; one flagged alreadyVoided, like a 409 whose code
 * says already-voided, reports 'already-voided' (this request did not void it). Every other
 * answer, and any thrown error, is a failure.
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
    if (response.ok && response.status === STATUS_OK) {
      return (await readBody(response)).alreadyVoided === true ? 'already-voided' : 'voided';
    }
    if (response.status === STATUS_CONFLICT && (await readBody(response)).code === ALREADY_VOIDED_CODE) {
      return 'already-voided';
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

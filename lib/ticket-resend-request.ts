/**
 * Client-safe request logic for the ticket resend control (no server imports). Answers carry codes
 * only; the control maps them to its wording.
 */

export const RESEND_ENDPOINT = '/api/admin/tickets/resend';
const STATUS_OK = 200;

/** Codes the route answers for a refusal the control words itself; any other code is a generic failure. */
export type ResendRefusalCode = 'cooldown' | 'limit-reached' | 'confirm-needed' | 'order-changed';

export type ResendRequestOutcome =
  | { kind: 'sent' }
  | { kind: 'timed-out' }
  | { kind: 'refused'; code: ResendRefusalCode }
  | { kind: 'failed' };

export type ResendFetcher = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const WORDED_REFUSALS: ReadonlySet<string> = new Set([
  'cooldown',
  'limit-reached',
  'confirm-needed',
  'order-changed',
]);

async function readBody(response: { json: () => Promise<unknown> }): Promise<{ code?: unknown; outcome?: unknown }> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null ? (body as { code?: unknown; outcome?: unknown }) : {}; // narrowed to an object just above
  } catch {
    return {};
  }
}

/** Posts one resend. Only the booking reference, the key, the confirm flag and the opaque fingerprint of what the admin saw ever leave the client. */
export async function requestResend(
  fetcher: ResendFetcher,
  input: { bookingRef: string; idempotencyKey: string; confirmSent: boolean; expectedFingerprint: string },
): Promise<ResendRequestOutcome> {
  try {
    const response = await fetcher(RESEND_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookingRef: input.bookingRef,
        idempotencyKey: input.idempotencyKey,
        expectedFingerprint: input.expectedFingerprint,
        ...(input.confirmSent ? { confirmSent: true } : {}),
      }),
    });
    const body = await readBody(response);
    if (response.ok && response.status === STATUS_OK) {
      return body.outcome === 'timed-out' ? { kind: 'timed-out' } : { kind: 'sent' };
    }
    if (typeof body.code === 'string' && WORDED_REFUSALS.has(body.code)) {
      return { kind: 'refused', code: body.code as ResendRefusalCode }; // membership checked just above
    }
    return { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
}

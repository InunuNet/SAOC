/**
 * Client-safe request logic for the comp-ticket issuing control (no server imports).
 * Posts to POST /api/admin/tickets/comp and reduces the answer to what the control shows.
 */

export const COMP_ENDPOINT = '/api/admin/tickets/comp';
const STATUS_CREATED = 201;
const STATUS_REFUSED = 400;
const STATUS_SOLD_OUT = 409;

export interface CompRequestInput {
  showId: string;
  attendeeName: string;
  attendeeEmail: string;
  ticketType: string;
  /** Sent only for a day-selection type. */
  chosenDay: string | null;
  /** One key per form submission: a retry of the same submission reuses it, so it issues once. */
  idempotencyKey: string;
}

export type CompRequestOutcome =
  | { kind: 'issued'; bookingRef: string; emailSent: boolean }
  | { kind: 'refused'; message: string }
  | { kind: 'failed' };

export type CompFetcher = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

async function readBody(response: { json: () => Promise<unknown> }): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}; // narrowed to an object just above
  } catch {
    return {};
  }
}

/**
 * A 201 with a booking reference is issued; a 400 or a 409 (sold out) carrying the route's own sentence is a refusal
 * the admin can act on; every other answer, and any thrown error, is a failure.
 */
export async function requestComp(
  fetcher: CompFetcher,
  input: CompRequestInput,
): Promise<CompRequestOutcome> {
  try {
    const payload: Record<string, string> = {
      showId: input.showId,
      attendeeName: input.attendeeName.trim(),
      attendeeEmail: input.attendeeEmail.trim(),
      ticketType: input.ticketType,
      idempotencyKey: input.idempotencyKey,
    };
    if (input.chosenDay) payload['chosenDay'] = input.chosenDay;
    const response = await fetcher(COMP_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await readBody(response);
    if (response.status === STATUS_CREATED && typeof body['bookingRef'] === 'string') {
      return { kind: 'issued', bookingRef: body['bookingRef'], emailSent: body['emailSent'] === true };
    }
    if (
      (response.status === STATUS_REFUSED || response.status === STATUS_SOLD_OUT) &&
      typeof body['error'] === 'string'
    ) {
      return { kind: 'refused', message: body['error'] };
    }
    return { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
}

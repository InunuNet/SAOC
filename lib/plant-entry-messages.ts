/**
 * The house lines the plant entry submit route sends and the form shows, in ONE place so the two
 * cannot drift. Every line already exists elsewhere on the site: the vendor application route and
 * form, and the sponsor enquiry handler. No new wording is written here.
 */

export const PLANT_ENTRY_ERROR_TOO_LARGE = 'Request body too large.';
export const PLANT_ENTRY_ERROR_RATE_LIMITED = 'Too many attempts. Please try again later.';
export const PLANT_ENTRY_ERROR_MALFORMED_JSON = 'Malformed JSON body.';
export const PLANT_ENTRY_ERROR_FIELDS = 'Please check the highlighted fields.';
export const PLANT_ENTRY_ERROR_SUBMIT_FAILED = 'Failed to submit. Please try again.';
export const PLANT_ENTRY_ERROR_NETWORK = 'Failed to reach the server. Please try again.';

// Machine code, not copy: the form words the closed state itself.
export const PLANT_ENTRY_CLOSED_ERROR = 'plant-entry-closed';

const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_TOO_MANY_REQUESTS = 429;

export type PlantEntryRefusal = { kind: 'closed' } | { kind: 'message'; message: string };

/**
 * What the form shows for a response that is not a success and not a field-error list. Chosen by
 * status, never by echoing the server's text, so a proxy's HTML page or an unexpected body still
 * gives one of the house lines.
 */
export function plantEntryRefusal(status: number, errorCode: string | undefined): PlantEntryRefusal {
  if (status === HTTP_FORBIDDEN && errorCode === PLANT_ENTRY_CLOSED_ERROR) return { kind: 'closed' };
  if (status === HTTP_PAYLOAD_TOO_LARGE) return { kind: 'message', message: PLANT_ENTRY_ERROR_TOO_LARGE };
  if (status === HTTP_TOO_MANY_REQUESTS) {
    return { kind: 'message', message: PLANT_ENTRY_ERROR_RATE_LIMITED };
  }
  return { kind: 'message', message: PLANT_ENTRY_ERROR_SUBMIT_FAILED };
}

export interface PlantEntryIssuedAnswer {
  growerCode: string;
  plantIds: string[];
}

/** The one result of reading an answer; the form only switches on `kind`. */
export type PlantEntryAnswer =
  | ({ kind: 'success' } & PlantEntryIssuedAnswer)
  | { kind: 'closed' }
  | { kind: 'refused-unlock'; message: string; fieldErrors: string[] }
  | { kind: 'indeterminate'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((item) => typeof item === 'string') ? (value as string[]) : null; // checked by every()
}

function issuedFrom(body: unknown): PlantEntryIssuedAnswer | null {
  if (!isRecord(body) || body.success !== true) return null;
  const { growerCode } = body;
  const plantIds = stringList(body.plantIds);
  if (typeof growerCode !== 'string' || growerCode === '') return null;
  if (plantIds === null || plantIds.length === 0) return null;
  return { growerCode, plantIds };
}

/**
 * The ONE function that reads an answer: whether it ends the form's lock and what is shown.
 *
 * `indeterminateSeen` is the form's per-token flag: some earlier attempt with this token ended
 * without a definitive answer (network failure, 5xx, unreadable or unexpected response), so that
 * attempt may have committed. A refusal proves "nothing was stored for this token" only if nothing
 * earlier could have stored it.
 *
 *   status / body                        flag unset        flag set
 *   201 + issued code and ids            success           success (the stored code)
 *   403 + plant-entry-closed             closed            closed (new token only; see below)
 *   400, 413, 429                        refused-unlock    indeterminate (rate limit and body
 *                                                          checks run before the token is read)
 *   anything else, including a 201 with  indeterminate     indeterminate
 *   a bad body, any other 2xx, other 403
 *
 * Server side of the closed claim: `plant-entry-closed` is returned in exactly one place,
 * lib/plant-entry-submit.ts, from a `closed` outcome of commitPlantEntry, inside the transaction,
 * after reading the token record, and only for a token with no record.
 */
export function classifyAnswer(
  status: number,
  body: unknown,
  indeterminateSeen: boolean,
): PlantEntryAnswer {
  const errorCode = isRecord(body) && typeof body.error === 'string' ? body.error : undefined;
  const refusal = plantEntryRefusal(status, errorCode);
  if (status === HTTP_CREATED) {
    const issued = issuedFrom(body);
    if (issued !== null) return { kind: 'success', ...issued };
  }
  if (refusal.kind === 'closed') return { kind: 'closed' };
  const message = refusal.kind === 'message' ? refusal.message : PLANT_ENTRY_ERROR_NETWORK;
  const refused =
    status === HTTP_BAD_REQUEST || status === HTTP_PAYLOAD_TOO_LARGE || status === HTTP_TOO_MANY_REQUESTS;
  if (!refused || indeterminateSeen) return { kind: 'indeterminate', message };
  const fieldErrors = isRecord(body) ? (stringList(body.fieldErrors) ?? []) : [];
  return { kind: 'refused-unlock', message, fieldErrors };
}

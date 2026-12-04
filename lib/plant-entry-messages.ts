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

/**
 * The ONE table for whether an answer ends the form's lock. Used by the lock and by the message.
 *
 * A refusal proves "nothing was stored for this token" only if nothing earlier could have stored
 * it. `indeterminateSeen` is the form's per-token flag: some earlier attempt with this token
 * ended without a definitive answer (network failure, 5xx, unreadable or unexpected response), so
 * that attempt may have committed.
 *
 *   status / code                       flag unset   flag set
 *   201                                 definitive   definitive (the stored code, read in the transaction)
 *   403 + plant-entry-closed            definitive   definitive (new token only; see below)
 *   400, 413, 429                       definitive   NOT definitive: the rate limit and body checks
 *                                                    run before the token record is read
 *   anything else (other 403, 5xx ...)  not           not
 *
 * Server side of the claim: `plant-entry-closed` is returned in exactly one place,
 * lib/plant-entry-submit.ts, from a `closed` outcome of commitPlantEntry. The store returns it
 * only inside the transaction, after reading the token record, and only for a token with no record.
 * No route pre-check remains, so a closed answer proves this token stored nothing.
 */
export function isDefinitiveAnswer(
  status: number,
  errorCode: string | undefined,
  indeterminateSeen: boolean,
): boolean {
  if (status === HTTP_CREATED) return true;
  if (status === HTTP_FORBIDDEN) return errorCode === PLANT_ENTRY_CLOSED_ERROR;
  if (indeterminateSeen) return false;
  return (
    status === HTTP_BAD_REQUEST || status === HTTP_PAYLOAD_TOO_LARGE || status === HTTP_TOO_MANY_REQUESTS
  );
}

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
 * True for the answers that PROVE nothing was stored for the submission token: 400 (validation or
 * a malformed body), 413, 429 and the closed refusal (403 with the closed code). The form unlocks
 * for editing on these and nothing else; any other answer, and any failure to get one, leaves the
 * outcome unknown, so the form stays locked on the content it sent and retries with that content.
 */
export function isDefinitiveRefusal(status: number, errorCode: string | undefined): boolean {
  if (status === HTTP_FORBIDDEN) return errorCode === PLANT_ENTRY_CLOSED_ERROR;
  return (
    status === HTTP_BAD_REQUEST || status === HTTP_PAYLOAD_TOO_LARGE || status === HTTP_TOO_MANY_REQUESTS
  );
}

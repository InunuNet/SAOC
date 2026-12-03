// Ozow return relay (option A): the browser is sent back to our SuccessUrl carrying the same
// signed fields as the server notification. This helper captures that redirect (query or form
// body) and POSTs the fields UNCHANGED to the LOCAL notify route. No key is handled here: the
// route still verifies the hash and asks Ozow's status API itself. It refuses any non-local
// target, so a relay can never settle an order on a deployed host.
import type { APIRequestContext, Page, Request } from '@playwright/test';

import { apiCall, isLocalHostname, LOCAL_ONLY_MESSAGE } from './helpers';

export const TICKET_NOTIFY_PATH = '/api/tickets/ozow-itn';
export const STAND_NOTIFY_PATH = '/api/vendors/stand-payment/ozow-itn';
// Where Ozow sends the browser back after a stand payment: VENDOR_STAND_RETURN_PATH in the app's
// lib/vendor-stand-return.ts:9, used by buildVendorStandReturnUrl (same file, line 20).
export const STAND_RETURN_PATH = '/vsp';
const OZOW_FIELDS = [
  'SiteCode', 'TransactionId', 'TransactionReference', 'Amount', 'Status', 'Optional1',
  'Optional2', 'Optional3', 'Optional4', 'Optional5', 'CurrencyCode', 'IsTest', 'StatusMessage',
  'Hash',
] as const;
const RETURN_WAIT_MS = 240_000;
const OZOW_PAGE_WAIT_MS = 60_000;

export type OzowFields = Record<string, string>;

function fieldsFromRequest(request: Request): OzowFields {
  const found: OzowFields = {};
  const url = new URL(request.url());
  const body = request.method() === 'POST' ? (request.postData() ?? '') : '';
  const sources = [url.searchParams, new URLSearchParams(body)];
  for (const source of sources) {
    for (const name of OZOW_FIELDS) {
      const value = source.get(name);
      if (value !== null) found[name] = value;
    }
  }
  return found;
}

/**
 * Presses one of the published test-response buttons on Ozow's sandbox page ("Test successful
 * response", "Test cancelled response", ...). Nothing else is entered on the page.
 */
export async function chooseOzowTestOutcome(
  page: Page,
  outcome: 'successful' | 'cancelled',
): Promise<void> {
  const option = page.getByText(new RegExp(`^Test ${outcome} response$`, 'i')).first();
  await option.waitFor({ state: 'visible', timeout: OZOW_PAGE_WAIT_MS });
  await option.click();
}

/**
 * Resolves with the signed fields when the browser lands on a URL containing `returnPathPart`
 * (e.g. "/tickets/confirmation"). Rejects when Ozow's return carries no Hash, which means
 * option A does not work and the fallback (option B) is needed.
 */
export async function captureOzowReturn(page: Page, returnPathPart: string): Promise<OzowFields> {
  const waiting = page.waitForRequest(
    (candidate) => candidate.url().includes(returnPathPart) && Object.keys(fieldsFromRequest(candidate)).length > 0,
    { timeout: RETURN_WAIT_MS },
  );
  await chooseOzowTestOutcome(page, 'successful');
  const request = await waiting;
  const fields = fieldsFromRequest(request);
  if (!fields.Hash || !fields.TransactionId) {
    throw new Error('Ozow return carried no Hash or TransactionId: option A unavailable, use option B.');
  }
  return fields;
}

/** POSTs the captured fields, form-encoded, to the local notify route on `origin`. */
export async function relayToLocalNotify(
  request: APIRequestContext,
  origin: string,
  notifyPath: string,
  fields: OzowFields,
): Promise<number> {
  const { hostname } = new URL(origin);
  if (!isLocalHostname(hostname)) throw new Error(`${LOCAL_ONLY_MESSAGE} Refusing relay to "${hostname}".`);
  const response = await apiCall(request, 'POST', `${origin}${notifyPath}`, { form: fields });
  return response.status();
}

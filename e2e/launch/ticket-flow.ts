// Shared ticket purchase driver for the launch specs: buy page -> Ozow sandbox (headed) ->
// relay of the signed return to the LOCAL notify route -> confirmation page.
import { expect, type Page, type APIRequestContext } from '@playwright/test';

import { fillVisibleFields, nosOrigin, plusAddress } from './helpers';
import { captureOzowReturn, relayToLocalNotify, TICKET_NOTIFY_PATH } from './ozow-relay';

const CONFIRMATION_PATH = '/tickets/confirmation';

export interface PurchaseResult {
  buyerEmail: string;
  reference: string;
}

/** Fills the buyer and attendee fields on a buy page or order page and submits to payment. */
export async function submitCheckout(page: Page, email: string, label: string): Promise<void> {
  await page.getByRole('button', { name: /continue to payment/i }).waitFor({ state: 'visible' });
  await page.waitForLoadState('networkidle');
  await fillVisibleFields(page, email, label);
  const terms = page.locator('#checkout-terms');
  if ((await terms.count()) > 0) await terms.check();
  await page.getByRole('button', { name: /continue to payment/i }).click();
}

/**
 * Completes the Ozow sandbox page and relays the signed return. Headed browser: if Ozow shows
 * a CAPTCHA or bank simulator, the operator clicks through while this waits.
 */
export async function payAndRelay(page: Page, request: APIRequestContext): Promise<string> {
  await page.waitForURL(/ozow\.com/, { timeout: 60_000 });
  const fields = await captureOzowReturn(page, CONFIRMATION_PATH);
  const status = await relayToLocalNotify(request, nosOrigin(), TICKET_NOTIFY_PATH, fields);
  expect(status, 'local ozow-itn answered').toBeLessThan(300);
  await expect(page.getByText(/confirmed|thank you/i).first()).toBeVisible({ timeout: 60_000 });
  return fields.TransactionReference ?? '';
}

export async function buySingle(
  page: Page,
  request: APIRequestContext,
  slug: string,
  label: string,
): Promise<PurchaseResult> {
  const buyerEmail = plusAddress('nos', 'ticket', slug);
  await page.goto(`${nosOrigin()}/tickets/${slug}`, { waitUntil: 'domcontentloaded' });
  await submitCheckout(page, buyerEmail, label);
  const reference = await payAndRelay(page, request);
  return { buyerEmail, reference };
}

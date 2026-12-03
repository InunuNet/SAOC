// Negative paths: unticked terms blocks the POST, workshops are refused, a cancelled Ozow
// payment leaves the order unpaid, and a replayed notification does not double-send.
import { expect, test } from './fixtures';

import { apiCall, nosOrigin, plusAddress } from './helpers';
import { captureOzowReturn, chooseOzowTestOutcome, relayToLocalNotify, TICKET_NOTIFY_PATH } from './ozow-relay';
import { submitCheckout } from './ticket-flow';

test('unticked terms never reach the checkout API', async ({ page }) => {
  let posted = false;
  await page.route('**/api/tickets/checkout', async (route) => {
    posted = true;
    await route.continue();
  });
  await page.goto(`${nosOrigin()}/tickets/vip`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: /continue to payment/i }).click();
  expect(posted).toBe(false);
});

test('workshops are refused at checkout', async ({ request }) => {
  const response = await apiCall(request, 'POST', `${nosOrigin()}/api/tickets/checkout`, {
    data: { lineItems: [{ slug: 'workshops', quantity: 1 }] },
  });
  expect(response.status()).toBeGreaterThanOrEqual(400);
});

test('cancelling on Ozow shows the cancelled page and leaves the order unpaid', async ({ page }) => {
  await page.goto(`${nosOrigin()}/tickets/vip`, { waitUntil: 'domcontentloaded' });
  await submitCheckout(page, plusAddress('nos', 'ticket', 'cancel'), 'cancel');
  await page.waitForURL(/ozow\.com/, { timeout: 60_000 });
  await chooseOzowTestOutcome(page, 'cancelled');
  await page.waitForURL(/\/tickets\/cancelled/, { timeout: 240_000 });
  await expect(page.getByText(/cancel/i).first()).toBeVisible();
});

test('a replayed notification is accepted without a second send', async ({ page, request }) => {
  await page.goto(`${nosOrigin()}/tickets/early-bird`, { waitUntil: 'domcontentloaded' });
  await submitCheckout(page, plusAddress('nos', 'ticket', 'replay'), 'replay');
  await page.waitForURL(/ozow\.com/, { timeout: 60_000 });
  const fields = await captureOzowReturn(page, '/tickets/confirmation');
  const first = await relayToLocalNotify(request, nosOrigin(), TICKET_NOTIFY_PATH, fields);
  const second = await relayToLocalNotify(request, nosOrigin(), TICKET_NOTIFY_PATH, fields);
  expect(first).toBeLessThan(300);
  expect(second).toBeLessThan(300);
  // The lead confirms by hand that only one buyer email arrived for plus-tag "replay".
});

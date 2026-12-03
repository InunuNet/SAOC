// Speakers Partner gate: a wrong password is refused. A purchase happens only when the operator
// supplies E2E_SPEAKERS_PARTNER_PASSWORD at run time; otherwise that part is skipped.
import { expect, test } from './fixtures';

import { apiCall, nosOrigin, plusAddress, waitForMail } from './helpers';
import { payAndRelay, submitCheckout } from './ticket-flow';

const GATE_PATH = '/tickets/speakers-partner';
const AUTH_PATH = '/api/tickets/speakers-partner/auth';

test('a wrong password is refused', async ({ request }) => {
  const response = await apiCall(request, 'POST', `${nosOrigin()}${AUTH_PATH}`, {
    data: { password: 'definitely-not-the-password' },
  });
  expect(response.status()).toBeGreaterThanOrEqual(400);
});

test('purchase with the supplied password', async ({ page, request }) => {
  const password = process.env.E2E_SPEAKERS_PARTNER_PASSWORD;
  test.skip(!password, 'E2E_SPEAKERS_PARTNER_PASSWORD not supplied');
  await page.goto(`${nosOrigin()}${GATE_PATH}`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel(/password/i).fill(password ?? '');
  await page.getByRole('button', { name: /continue|enter|unlock|submit/i }).click();
  const buyerEmail = plusAddress('nos', 'ticket', 'speakers');
  await submitCheckout(page, buyerEmail, 'speakers');
  await payAndRelay(page, request);
  await waitForMail(buyerEmail, /confirm|ticket|order/i);
});

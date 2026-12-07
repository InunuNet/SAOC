// Preflight: origins are local, the hub lists the on-sale products, workshops are "Coming soon".
// Reads only. Changes no setting.
import { expect, test } from './fixtures';

import { apiCall, isLocalHostname, nosOrigin, runId, saocOrigin } from './helpers';

const HUB_CARD_HEADINGS = [
  /^VIP Ticket$/, /^Sunset Cocktails/, /^Weekend Pass$/, /^Early-Bird Exhibition Ticket$/,
  /Symposium$/, /^WOSA Conference$/,
];

test.describe('launch preflight', () => {
  test('run id and origins are local', async ({ request }) => {
    expect(runId()).toBeTruthy();
    for (const origin of [saocOrigin(), nosOrigin()]) {
      expect(isLocalHostname(new URL(origin).hostname)).toBe(true);
    }
    expect(process.env.E2E_INBOX, 'E2E_INBOX must be set').toBeTruthy();
    // Ask the server under test, not the env: the redirect must be live and valid on BOTH sites.
    for (const origin of [saocOrigin(), nosOrigin()]) {
      const probe = await apiCall(request, 'GET', `${origin}/api/dev/admin-notice-redirect`);
      expect(probe.status(), `redirect probe ${origin}`).toBe(200);
      expect((await probe.json()).active, `ADMIN_NOTICE_TEST_REDIRECT active on ${origin}`).toBe(true);
    }
  });

  test('both sites answer', async ({ request }) => {
    for (const origin of [saocOrigin(), nosOrigin()]) {
      const response = await apiCall(request, 'GET', origin);
      expect(response.status(), origin).toBe(200);
    }
  });

  test('the hub lists the on-sale products and workshops are Coming soon', async ({ page }) => {
    await page.goto(`${nosOrigin()}/tickets`, { waitUntil: 'domcontentloaded' });
    for (const name of HUB_CARD_HEADINGS) {
      await expect(page.getByRole('heading', { level: 3, name }).first()).toBeVisible();
    }
    await expect(page.getByText(/coming soon/i).first()).toBeVisible();
  });

  test('payment state is readable and the sandbox is on', async ({ page }) => {
    await page.goto(`${nosOrigin()}/tickets`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(/testing only/i).first()).toBeVisible();
  });
});

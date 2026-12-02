// Preflight: origins are local, the hub lists the on-sale products, workshops are "Coming soon".
// Reads only. Changes no setting.
import { expect, test } from '@playwright/test';

import { isLocalHostname, nosOrigin, runId, saocOrigin } from './helpers';

const HUB_SLUGS = [
  'vip', 'sunset-cocktails-single', 'weekend-pass', 'early-bird', 'saoc-symposium', 'wosa-conference',
];

test.describe('launch preflight', () => {
  test('run id and origins are local', () => {
    expect(runId()).toBeTruthy();
    for (const origin of [saocOrigin(), nosOrigin()]) {
      expect(isLocalHostname(new URL(origin).hostname)).toBe(true);
    }
    expect(process.env.E2E_INBOX, 'E2E_INBOX must be set').toBeTruthy();
    expect(process.env.ADMIN_NOTICE_TEST_REDIRECT ?? process.env.E2E_REDIRECT_CONFIRMED,
      'confirm the dev server runs with ADMIN_NOTICE_TEST_REDIRECT (set E2E_REDIRECT_CONFIRMED=1)').toBeTruthy();
  });

  test('both sites answer', async ({ request }) => {
    for (const origin of [saocOrigin(), nosOrigin()]) {
      const response = await request.get(origin);
      expect(response.status(), origin).toBe(200);
    }
  });

  test('the hub lists the on-sale products and workshops are Coming soon', async ({ page }) => {
    await page.goto(`${nosOrigin()}/tickets`);
    for (const slug of HUB_SLUGS) {
      await expect(page.locator(`a[href*="${slug}"], [data-slug="${slug}"]`).first()).toBeVisible();
    }
    await expect(page.getByText(/coming soon/i).first()).toBeVisible();
  });

  test('payment state is readable and the sandbox is on', async ({ page }) => {
    await page.goto(`${nosOrigin()}/tickets`);
    await expect(page.getByText(/testing only/i).first()).toBeVisible();
  });
});

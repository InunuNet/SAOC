// Plant entry is an information page: it renders, has no dead entry-form link, and its gateway
// links resolve. There is nothing to submit.
import { expect, test } from '@playwright/test';

import { nosOrigin } from './helpers';

test('plant entry page renders with live links only', async ({ page, request }) => {
  const response = await page.goto(`${nosOrigin()}/national-show/plant-entry`);
  expect(response?.status()).toBe(200);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const hrefs = await page
    .locator('main a[href]')
    .evaluateAll((anchors) => anchors.map((anchor) => (anchor as HTMLAnchorElement).href));
  for (const href of new Set(hrefs)) {
    if (!href.startsWith('http') || href.includes('#')) continue;
    if (!new URL(href).hostname.endsWith('localhost')) continue;
    const linked = await request.get(href);
    expect(linked.status(), href).toBeLessThan(400);
  }
  await expect(page.locator('main a[href=""], main a[href="#"]')).toHaveCount(0);
});

// Plant entry is an information page: it renders, has no dead entry-form link, and its gateway
// links resolve. There is nothing to submit.
import { expect, test } from './fixtures';

import { apiCall, isLocalHostname, nosOrigin } from './helpers';

test('plant entry page renders with live links only', async ({ page, request }) => {
  // Visit the NOS origin path directly: the internal /national-show/ path 308s off localhost
  // when NEXT_PUBLIC_NOS_SITE_URL is the production URL.
  const response = await page.goto(`${nosOrigin()}/plant-entry`, { waitUntil: 'domcontentloaded' });
  expect(response?.status()).toBe(200);
  expect(isLocalHostname(new URL(page.url()).hostname), page.url()).toBe(true);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const hrefs = await page
    .locator('main a[href]')
    .evaluateAll((anchors) => anchors.map((anchor) => (anchor as HTMLAnchorElement).href));
  for (const href of new Set(hrefs)) {
    if (!href.startsWith('http') || href.includes('#')) continue;
    if (!isLocalHostname(new URL(href).hostname)) continue;
    const linked = await apiCall(request, 'GET', href);
    expect(linked.status(), href).toBeLessThan(400);
  }
  await expect(page.locator('main a[href=""], main a[href="#"]')).toHaveCount(0);
});

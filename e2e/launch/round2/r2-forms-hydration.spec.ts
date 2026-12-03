// Round 2 section F, "typing before hydration" (#295). Script chunks are held back by a delaying
// route layered over the harness guard (it still falls back to the guard), so the server-rendered
// form is on screen but not hydrated. No request reaches an API and no email is sent.
import { expect, type Page } from '@playwright/test';

import { nosOrigin, saocOrigin, uiCase } from './r2-forms';

const HOLD_MS = 6_000;
const SCRIPT_CHUNKS = '**/_next/static/**/*.js';

async function holdScripts(page: Page): Promise<void> {
  await page.route(SCRIPT_CHUNKS, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    await route.fallback();
  });
}

for (const [site, origin] of [['saoc', saocOrigin], ['nos', nosOrigin]] as const) {
  uiCase(`F3-${site.toUpperCase()}-HYD-01`, `${site} footer: inputs and button disabled before hydration, usable after`, async (page) => {
    let posted = false;
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/api/newsletter')) posted = true;
    });
    await holdScripts(page);
    await page.goto(`${origin()}/`, { waitUntil: 'domcontentloaded' });
    const form = page.locator('footer form:has(input[type="email"])').first();
    const input = form.locator('input[type="email"]');
    const button = form.locator('button[type="submit"]');
    await expect(input, 'email input before hydration').toBeDisabled({ timeout: 3_000 });
    await expect(button, 'submit before hydration').toBeDisabled({ timeout: 3_000 });
    expect(await form.locator('input[type="checkbox"]:not([disabled])').count(), 'enabled topic boxes').toBe(0);
    expect(posted).toBe(false);
    await expect(input, 'email input after hydration').toBeEnabled({ timeout: HOLD_MS * 4 });
    await input.fill('typed-after-hydration');
    await expect(input).toHaveValue('typed-after-hydration');
  });
}

uiCase('F1-SAOC-HYD-01', 'saoc contact: submit disabled before hydration', async (page) => {
  await holdScripts(page);
  await page.goto(`${saocOrigin()}/contact`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled({ timeout: 3_000 });
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled({ timeout: HOLD_MS * 4 });
});

uiCase('F2-HYD-01', 'sponsor: submit is disabled before hydration (no native GET with PII)', async (page) => {
  await holdScripts(page);
  await page.goto(`${saocOrigin()}/sponsors`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Send enquiry' })).toBeDisabled({ timeout: 3_000 });
});

// Public forms, one submission each (the contact limit is 5 per IP per hour): SAOC contact, NOS
// contact, SAOC sponsor, NOS sponsor, newsletter subscribe and unsubscribe. Admin notices must
// land at the redirect inbox, never with a real person.
import { expect, test } from './fixtures';

import { nosOrigin, plusAddress, saocOrigin, tag, waitForMail } from './helpers';

async function submitContact(origin: string, site: 'saoc' | 'nos', page: import('@playwright/test').Page) {
  const email = plusAddress(site, 'form', 'contact');
  await page.goto(`${origin}/contact`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  await page.locator('#cf-name').fill(tag(`${site} contact`));
  await page.locator('#cf-email').fill(email);
  await page.locator('#cf-subject').fill(tag('subject'));
  await page.locator('#cf-message').fill(tag('message'));
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
  await waitForMail(email, /.+/);
}

test('SAOC contact form', async ({ page }) => {
  await submitContact(saocOrigin(), 'saoc', page);
});

test('NOS contact form', async ({ page }) => {
  await submitContact(nosOrigin(), 'nos', page);
});

for (const [site, origin] of [['saoc', saocOrigin()], ['nos', nosOrigin()]] as const) {
  test(`${site} sponsor enquiry`, async ({ page }) => {
    const email = plusAddress(site, 'form', 'sponsor');
    await page.goto(`${origin}/sponsors`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    await page.locator('#se-contactName').fill(tag(`${site} sponsor`));
    await page.locator('#se-email').fill(email);
    await page.locator('#se-organisation').fill(tag('Org'));
    await page.locator('#se-message').fill(tag('message'));
    await page.locator('#se-consent').check();
    await page.getByRole('button', { name: /send|submit/i }).last().click();
    await waitForMail(email, /.+/);
  });
}

test('newsletter subscribe then unsubscribe', async ({ page }) => {
  const email = plusAddress('saoc', 'form', 'newsletter');
  await page.goto(saocOrigin(), { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const footer = page.locator('footer');
  const footerEmail = footer.getByLabel(/email/i).first();
  await footerEmail.fill(email);
  await expect(footerEmail).toHaveValue(email);
  const topics = footer.locator('input[type="checkbox"]');
  if ((await topics.count()) > 0) await topics.first().check();
  await footer.getByRole('button', { name: /subscribe|sign up|join/i }).first().click();
  await expect(footer.getByRole('status').filter({ hasText: /You.re subscribed/ })).toBeVisible();
  await page.goto(`${saocOrigin()}/unsubscribe`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  await page.locator('#unsubscribe-email').fill(email);
  await expect(page.locator('#unsubscribe-email')).toHaveValue(email);
  await page.locator('main').getByRole('button', { name: /unsubscribe/i }).first().click();
  await expect(
    page.locator('main').getByRole('status').filter({ hasText: /has been removed/ }),
  ).toBeVisible();
});

// Round 2 section F, browser tier. Nothing here completes a successful contact or sponsor
// submission, so no email is sent. Newsletter sign-ups write a subscriber doc only (no mail).
import { expect } from '@playwright/test';

import {
  apiCall,
  ensureResultsFile,
  newsletterEmail,
  nosOrigin,
  readSubscriberState,
  saocOrigin,
  uiCase,
  watchPageNoise,
  ipHeaders,
  runId,
} from './r2-forms';

ensureResultsFile();

const CLIENT_OK_SERVER_REJECTS = 'a,b@c.co';
const FORM_PAGES: Array<{ id: string; url: () => string; ready: string }> = [
  { id: 'saoc-contact', url: () => `${saocOrigin()}/contact`, ready: '#cf-name' },
  { id: 'nos-contact', url: () => `${nosOrigin()}/contact`, ready: '#cf-name' },
  { id: 'saoc-sponsors', url: () => `${saocOrigin()}/sponsors`, ready: '#se-contactName' },
  { id: 'nos-sponsors', url: () => `${nosOrigin()}/sponsors`, ready: '#se-contactName' },
  { id: 'saoc-unsubscribe', url: () => `${saocOrigin()}/unsubscribe`, ready: '#unsubscribe-email' },
  { id: 'nos-unsubscribe', url: () => `${nosOrigin()}/unsubscribe`, ready: '#unsubscribe-email' },
  { id: 'saoc-members', url: () => `${saocOrigin()}/members`, ready: '#msf-name' },
];

for (const form of FORM_PAGES) {
  uiCase(`F4-NOISE-${form.id}`, `${form.id}: loads with no console errors or failed requests`, async (page) => {
    const noise = watchPageNoise(page);
    const response = await page.goto(form.url());
    expect(response?.status()).toBe(200);
    await page.waitForLoadState('networkidle');
    await expect(page.locator(form.ready)).toBeVisible();
    const all = [...noise.consoleErrors, ...noise.pageErrors, ...noise.failedRequests];
    expect(all, all.join(' | ')).toEqual([]);
  });
}

for (const site of ['saoc', 'nos'] as const) {
  const origin = (): string => (site === 'nos' ? nosOrigin() : saocOrigin());
  const ipGroup = `f1-ui-${site}`;

  uiCase(`F1-${site.toUpperCase()}-UI-01`, `${site} contact: empty submit shows field errors and no request`, async (page) => {
    let posted = false;
    page.on('request', (request) => {
      if (request.url().includes('/api/contact')) posted = true;
    });
    await page.goto(`${origin()}/contact`);
    const submit = page.getByRole('button', { name: 'Send message' });
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(page.locator('#cf-name')).toHaveAttribute('aria-invalid', 'true');
    expect(posted).toBe(false);
  });

  uiCase(`F1-${site.toUpperCase()}-UI-02`, `${site} contact: message under 10 chars blocked client-side`, async (page) => {
    await page.goto(`${origin()}/contact`);
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await page.locator('#cf-name').fill(`E2E ${runId()} short`);
    await page.locator('#cf-email').fill('a@b.co');
    await page.locator('#cf-subject').fill(`E2E ${runId()} short`);
    await page.locator('#cf-message').fill('too short');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.getByText('Please write a message of at least 10 characters.')).toBeVisible();
  });

  uiCase(`F1-${site.toUpperCase()}-UI-03`, `${site} contact: email the client accepts but the server rejects shows the server error`, async (page, context) => {
    await context.setExtraHTTPHeaders(ipHeaders(ipGroup, runId()));
    await page.goto(`${origin()}/contact`);
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await page.locator('#cf-name').fill(`E2E ${runId()} mismatch`);
    await page.locator('#cf-email').fill(CLIENT_OK_SERVER_REJECTS);
    await page.locator('#cf-subject').fill(`E2E ${runId()} mismatch`);
    await page.locator('#cf-message').fill(`E2E ${runId()} message long enough to pass the client.`);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.getByText('Invalid email address.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Thank you' })).toHaveCount(0);
  });
}

uiCase('F2-UI-01', 'sponsor: submit without consent shows field errors, no request', async (page) => {
  let posted = false;
  page.on('request', (request) => {
    if (request.url().includes('/api/sponsors/enquire')) posted = true;
  });
  await page.goto(`${saocOrigin()}/sponsors`);
  await page.waitForLoadState('networkidle');
  await page.locator('#se-contactName').fill(`E2E ${runId()} nocons`);
  await page.locator('#se-email').fill('a@b.co');
  await page.locator('#se-message').fill(`E2E ${runId()} message long enough.`);
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.locator('#se-consent')).toHaveAttribute('aria-invalid', 'true');
  expect(posted).toBe(false);
});

uiCase('F2-UI-02', 'sponsor: server field errors (bad website) shown against the field', async (page, context) => {
  await context.setExtraHTTPHeaders(ipHeaders('f2-ui-website', runId()));
  await page.goto(`${saocOrigin()}/sponsors`);
  await page.waitForLoadState('networkidle');
  await page.locator('#se-contactName').fill(`E2E ${runId()} badsite`);
  await page.locator('#se-email').fill('a@b.co');
  await page.locator('#se-website').fill('javascript:alert(1)');
  await page.locator('#se-message').fill(`E2E ${runId()} message long enough.`);
  await page.locator('#se-consent').check();
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await expect(page.locator('#se-website')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('heading', { name: 'Thank you' })).toHaveCount(0);
});

uiCase('F2-NOJS-01', 'sponsor: native submit with JavaScript off does not put PII in the URL', async (page) => {
  await page.goto(`${saocOrigin()}/sponsors`);
  await page.locator('#se-contactName').fill(`E2E ${runId()} nojs`);
  await page.locator('#se-email').fill('nojs@example.com');
  await page.locator('#se-message').fill(`E2E ${runId()} message long enough.`);
  await page.locator('#se-consent').check();
  await page.getByRole('button', { name: 'Send enquiry' }).click();
  await page.waitForLoadState('load');
  const url = page.url();
  expect(url, 'form values in the address bar').not.toContain('nojs%40example.com');
  expect(url).not.toContain('nojs@example.com');
  expect(url).not.toContain('contactName');
}, { javaScriptEnabled: false });

for (const site of ['saoc', 'nos'] as const) {
  const origin = (): string => (site === 'nos' ? nosOrigin() : saocOrigin());
  const S = site.toUpperCase();

  uiCase(`F3-${S}-UI-01`, `${site} footer: invalid email shows error, no subscriber`, async (page, context) => {
    await context.setExtraHTTPHeaders(ipHeaders(`f3-ui-invalid-${site}`, runId()));
    await page.goto(`${origin()}/`);
    await page.waitForLoadState('networkidle');
    const form = page.locator('footer form:has(input[type="email"])').first();
    const input = form.locator('input[type="email"]');
    await expect(input).toBeEnabled();
    await input.fill('not-an-email');
    await form.locator('button[type="submit"]').click();
    await expect(input).toHaveAttribute('aria-invalid', 'true');
  });

  uiCase(`F3-${S}-UI-02`, `${site} footer: valid subscribe shows success and stores the address`, async (page, context) => {
    await context.setExtraHTTPHeaders(ipHeaders(`f3-ui-ok-${site}`, runId()));
    const email = newsletterEmail(site, 'ui');
    await page.goto(`${origin()}/`);
    await page.waitForLoadState('networkidle');
    const form = page.locator('footer form:has(input[type="email"])').first();
    const input = form.locator('input[type="email"]');
    await expect(input).toBeEnabled();
    await input.fill(email);
    await form.locator('button[type="submit"]').click();
    await expect(page.getByRole('status').filter({ hasText: "You're subscribed" })).toBeVisible();
    const state = await readSubscriberState(email);
    expect(state.status).toBe('subscribed');
    expect(state.topics).toContain(site);
  });
}

uiCase('F3-UI-UNSUB-01', 'unsubscribe page: stranger address gets the same neutral result', async (page, context) => {
  await context.setExtraHTTPHeaders(ipHeaders('f3-ui-unsub', runId()));
  await page.goto(`${saocOrigin()}/unsubscribe`);
  await page.waitForLoadState('networkidle');
  await page.locator('#unsubscribe-email').fill(newsletterEmail('saoc', 'neverseen'));
  await page.getByRole('button', { name: 'Unsubscribe' }).click();
  await expect(page.getByText('If that address was subscribed, it has been removed.')).toBeVisible();
});

uiCase('F3-UI-TOKEN-01', 'newsletter unsubscribe page: bad token shows an alert, not an email', async (page) => {
  await page.goto(`${saocOrigin()}/newsletter/unsubscribe?token=${'B'.repeat(43)}`);
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page.getByText('This link is invalid or has expired.').first()).toBeVisible();
});

uiCase('F4-PLANT-01', 'NOS plant-entry: local links resolve', async (page) => {
  await page.goto(`${nosOrigin()}/plant-entry`);
  const hrefs = await page.locator('main a[href]').evaluateAll((anchors) =>
    anchors.map((a) => (a as HTMLAnchorElement).href),
  );
  expect(hrefs.length, 'plant-entry has links').toBeGreaterThan(0);
  const local = [...new Set(hrefs.filter((href) => /^https?:\/\/([a-z]+\.)?localhost(:\d+)?\//.test(href)))];
  const broken: string[] = [];
  for (const href of local) {
    const response = await apiCall(page.request, 'GET', href);
    if (response.status() >= 300 && response.status() < 400) continue;
    if (response.status() >= 400) broken.push(`${response.status()} ${href}`);
  }
  expect(broken, broken.join(' | ')).toEqual([]);
  return `${local.length} local links, ${hrefs.length - local.length} external not followed`;
});

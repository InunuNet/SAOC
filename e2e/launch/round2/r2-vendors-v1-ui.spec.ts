// V1 (browser half): the public application form at /vendors/apply on the NOS origin.
// Invalid cases never reach the server (no POST asserted). One valid submit (double-click) is
// the only record this file may create; its emails are checked last.
import { expect, test } from '../fixtures';
import type { Page } from '@playwright/test';

import { plusAddress, recordResult, syntheticIp, tag, nosOrigin, runId } from './r2-common';
import { applyApi, withApi } from './r2-vendors';

const AREA = 'vendors';
const FORM_TIMEOUT_MS = 20_000;
const SUMMARY = '#vendor-apply-error-summary';
const APPLY_API = '/api/vendors/apply';
const PHONE_NATIONAL = '821234567';
const MOBILE_WIDTH = 390;
const MOBILE_HEIGHT = 844;
const LIMIT_PROBES = 12;

interface FormValues {
  businessName: string;
  tradingName: string;
  contactPersonName: string;
  contactEmail: string;
  phoneNational: string;
  categories: string[];
  stands: string;
}

test.afterEach(({}, info) => {
  if (info.status === 'passed' || info.status === 'skipped') return;
  const message = info.error?.message ?? info.status ?? 'failed';
  recordResult(AREA, { id: info.title.split(' ')[0] ?? info.title, verdict: 'FAIL', note: `${info.title} :: ${message}` });
});

function validValues(email: string): FormValues {
  return {
    businessName: tag('UI Vendor'),
    tradingName: '',
    contactPersonName: tag('UI Contact'),
    contactEmail: email,
    phoneNational: PHONE_NATIONAL,
    categories: ['Orchids'],
    stands: '1',
  };
}

async function openForm(page: Page): Promise<void> {
  await page.goto(`${nosOrigin()}/vendors/apply`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('button', { name: /submit application/i })).toBeEnabled({ timeout: FORM_TIMEOUT_MS });
}

async function fillForm(page: Page, v: FormValues): Promise<void> {
  const form = page.locator('main form');
  await form.getByLabel('Business name', { exact: true }).fill(v.businessName);
  if (v.tradingName) await form.getByLabel(/Trading name/).fill(v.tradingName);
  await form.getByLabel('Contact person name', { exact: true }).fill(v.contactPersonName);
  await form.getByLabel('Contact email', { exact: true }).fill(v.contactEmail);
  if (v.phoneNational) await form.getByLabel('Contact cell phone', { exact: true }).fill(v.phoneNational);
  for (const category of v.categories) await form.getByRole('checkbox', { name: category, exact: true }).check();
  await form.getByLabel('Indicative number of stands').fill(v.stands);
}

function watchApplyPosts(page: Page): { count: () => number } {
  let posts = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes(APPLY_API)) posts += 1;
  });
  return { count: () => posts };
}

async function submit(page: Page): Promise<void> {
  await page.getByRole('button', { name: /submit application/i }).click();
}

const REQUIRED: Array<{ id: string; field: string; mutate: (v: FormValues) => FormValues; target: string }> = [
  { id: 'V1-U01', field: 'business name', mutate: (v) => ({ ...v, businessName: '' }), target: '#vendor-register-businessName' },
  { id: 'V1-U02', field: 'contact person', mutate: (v) => ({ ...v, contactPersonName: '' }), target: '#vendor-register-contactPersonName' },
  { id: 'V1-U03', field: 'email', mutate: (v) => ({ ...v, contactEmail: '' }), target: '#vendor-register-contactEmail' },
  { id: 'V1-U04', field: 'phone', mutate: (v) => ({ ...v, phoneNational: '' }), target: '#vendor-register-contactCellPhone' },
  { id: 'V1-U05', field: 'category', mutate: (v) => ({ ...v, categories: [] }), target: '#vendor-register-vendorCategory input[type="checkbox"]' },
  { id: 'V1-U06', field: 'stand count', mutate: (v) => ({ ...v, stands: '' }), target: '#vendor-register-indicativeBoothCount' },
  { id: 'V1-U07', field: 'whitespace-only business name', mutate: (v) => ({ ...v, businessName: '    ' }), target: '#vendor-register-businessName' },
  { id: 'V1-U08', field: 'whitespace-only contact person', mutate: (v) => ({ ...v, contactPersonName: '    ' }), target: '#vendor-register-contactPersonName' },
];

for (const row of REQUIRED) {
  test(`${row.id} missing ${row.field}: summary shown, focused, link reaches the field, no request`, async ({ page }) => {
    const posts = watchApplyPosts(page);
    await openForm(page);
    await fillForm(page, row.mutate(validValues(plusAddress('nos', 'v1', 'ui'))));
    await submit(page);
    const summary = page.locator(SUMMARY);
    await expect(summary).toBeVisible();
    await expect(summary).toBeFocused();
    await summary.getByRole('link').first().click();
    await expect(page.locator(row.target).first()).toBeFocused();
    expect(posts.count(), 'no request is sent for an invalid form').toBe(0);
    recordResult(AREA, { id: row.id, verdict: 'PASS', note: `${row.field}: summary focused, link focuses field, 0 POSTs` });
  });
}

const BAD_STANDS = ['0', '-1', '1.5', '1e9', 'abc', '99999999999999999999'];

test('V1-U09 stand count 0, -1, 1.5, 1e9, text, unsafe integer: client blocks each, no request', async ({ page }) => {
  const posts = watchApplyPosts(page);
  await openForm(page);
  const seen: string[] = [];
  for (const stands of BAD_STANDS) {
    await fillForm(page, { ...validValues(plusAddress('nos', 'v1', 'ui')), stands });
    await submit(page);
    // 1e9 is a whole number: the client may accept it. Record, do not decide the rule here.
    const blocked = await page.locator(SUMMARY).isVisible();
    seen.push(`${stands}:${blocked ? 'blocked' : 'SENT'}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('button', { name: /submit application/i })).toBeEnabled({ timeout: FORM_TIMEOUT_MS });
  }
  recordResult(AREA, { id: 'V1-U09', verdict: seen.some((s) => s.endsWith('SENT')) ? 'FAIL' : 'PASS', note: seen.join(' ') });
  expect(seen.filter((s) => s.endsWith('SENT')), `client let these through: ${seen.join(' ')}`).toEqual([]);
  expect(posts.count()).toBe(0);
});

test('V1-U10 bad emails are blocked by the client with a readable message', async ({ page }) => {
  const posts = watchApplyPosts(page);
  await openForm(page);
  const emails = ['plainaddress', 'a@@b.co', 'a b@c.co', 'a@b.co,c@d.co', 'a@b'];
  for (const contactEmail of emails) {
    await fillForm(page, { ...validValues(plusAddress('nos', 'v1', 'ui')), contactEmail });
    await submit(page);
    await expect(page.locator(SUMMARY), `email ${contactEmail}`).toBeVisible();
    await expect(page.locator('#vendor-register-contactEmail-error')).toContainText(/email/i);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('button', { name: /submit application/i })).toBeEnabled({ timeout: FORM_TIMEOUT_MS });
  }
  expect(posts.count()).toBe(0);
  recordResult(AREA, { id: 'V1-U10', verdict: 'PASS', note: emails.join(' ') });
});

test('V1-U11 390px wide: no horizontal scroll, submit button reachable', async ({ page }) => {
  await page.setViewportSize({ width: MOBILE_WIDTH, height: MOBILE_HEIGHT });
  await openForm(page);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'horizontal overflow in px').toBeLessThanOrEqual(0);
  await page.getByRole('button', { name: /submit application/i }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: /submit application/i })).toBeInViewport();
  recordResult(AREA, { id: 'V1-U11', verdict: 'PASS', note: `overflow ${overflow}px` });
});

test('V1-L02 429 from the limiter shows a readable message in the form', async ({ page, context }) => {
  const group = 'ui-limit';
  // Exhaust this synthetic IP with invalid bodies (no record, no email): the limiter counts first.
  let limited = false;
  await withApi(async (api) => {
    for (let i = 0; i < LIMIT_PROBES && !limited; i += 1) {
      limited = (await applyApi(api, group, { businessName: '' })).status === 429;
    }
  });
  expect(limited, 'limiter reached').toBe(true);
  await context.setExtraHTTPHeaders({ 'x-fah-client-ip': syntheticIp(group, runId()) });
  await openForm(page);
  await fillForm(page, validValues(plusAddress('nos', 'v1', 'ui')));
  await submit(page);
  const alert = page.getByRole('alert').filter({ hasText: /too many attempts/i });
  await expect(alert).toBeVisible();
  await expect(alert).not.toContainText(/\{|undefined|429/);
  recordResult(AREA, { id: 'V1-L02', verdict: 'PASS', note: (await alert.innerText()).replace(/\s+/g, ' ') });
});

test('V1-S4 valid submit, double-click: exactly one request, one record, thank-you shown', async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ 'x-fah-client-ip': syntheticIp('ui-success', runId()) });
  const posts = watchApplyPosts(page);
  await openForm(page);
  await fillForm(page, {
    ...validValues(plusAddress('nos', 'v1', 's4')),
    businessName: tag("S4 Zoë O'Brien Plants & Café"),
    tradingName: tag('S4 Trading'),
    categories: ['Food and beverage retailer', 'Books, publications'],
    stands: '2',
  });
  await page.getByRole('button', { name: /submit application/i }).dblclick();
  await expect(page.getByRole('status').filter({ hasText: /Thank you/i })).toBeVisible();
  expect(posts.count(), 'a double-click must send one request').toBe(1);
  recordResult(AREA, { id: 'V1-S4', verdict: 'PASS', note: `POSTs: ${posts.count()}` });
});

// V3 screenshots for the design reviewer plus required-field and terms cases on the registration
// form. Uses the approved, unregistered S3 application's code; nothing valid is ever submitted.
import { expect, test } from '../fixtures';
import type { Locator, Page } from '@playwright/test';

import { fillVendorRegistration } from '../helpers';
import { recordResult, nosOrigin, syntheticIp, runId } from './r2-common';
import { bridgeAdmin, findRow } from './r2-vendors';

const AREA = 'vendors';
const SHOTS = '/Users/vetus/ai/SAOC/.agent/memory/scratch/round2-shots-vendors';
const WIDTHS = [390, 768, 1440];
const FORM_TIMEOUT_MS = 30_000;
const REGISTER_API = '/api/vendors/register';

test.describe.configure({ mode: 'serial' });

let applicant = { name: '', code: '', email: '' };

test.beforeAll(async () => {
  const body = (await bridgeAdmin('GET', '/api/admin/vendors/applications')).body;
  let row = findRow(body, 'e2e1203v2 S2 Succulents') ?? findRow(body, 'e2e1203v2 S2 Succulents');
  if (row && !row.registrationCodeId) {
    await bridgeAdmin('POST', `/api/admin/vendors/applications/${String(row.id)}/review`, { action: 'approve' });
    row = findRow((await bridgeAdmin('GET', '/api/admin/vendors/applications')).body, 'e2e1203v2 S2 Succulents') ?? findRow((await bridgeAdmin('GET', '/api/admin/vendors/applications')).body, 'e2e1203v2 S2 Succulents');
  }
  if (!row || !row.registrationCodeId) throw new Error('no approved unregistered application with a code');
  applicant = { name: String(row.businessName), code: String(row.registrationCodeId), email: String(row.contactEmail) };
});

async function shot(page: Page, name: string, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}-${width}.png`, fullPage: true });
}

async function openEntry(page: Page): Promise<void> {
  await page.goto(`${nosOrigin()}/vendors/register`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('button', { name: /^continue$/i })).toBeEnabled({ timeout: FORM_TIMEOUT_MS });
}

test('V3-SH1 code entry empty and wrong-code error at 390, 768, 1440', async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ 'x-fah-client-ip': syntheticIp('v3-shots', runId()) });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await openEntry(page);
    await shot(page, 'code-entry-empty', width);
    await page.getByLabel('Business name', { exact: true }).fill(applicant.name);
    await page.locator('#vendor-register-code-entry-code').fill(String((Number(applicant.code) + 1) % 10000).padStart(4, '0'));
    await page.getByRole('button', { name: /^continue$/i }).click();
    await expect(page.getByRole('alert').filter({ hasText: /didn't match/i })).toBeVisible();
    await shot(page, 'code-entry-wrongcode', width);
  }
  recordResult(AREA, { id: 'V3-SH1', verdict: 'PASS', note: 'code entry screenshots saved (empty, wrong code) x3 widths' });
});

test('V3-SH2 registration form after a valid code: empty, empty submit, filled; required fields one at a time', async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ 'x-fah-client-ip': syntheticIp('v3-shots2', runId()) });
  let posts = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && new URL(r.url()).pathname === REGISTER_API) posts += 1; });
  await openEntry(page);
  await page.getByLabel('Business name', { exact: true }).fill(applicant.name);
  await page.locator('#vendor-register-code-entry-code').fill(applicant.code);
  await page.getByRole('button', { name: /^continue$/i }).click();
  const heading = page.getByRole('heading', { name: 'Contact & business details' });
  await expect(heading).toBeVisible({ timeout: FORM_TIMEOUT_MS });
  const submit = page.locator('main form').getByRole('button', { name: /submit registration/i });

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    await expect(submit).toBeEnabled({ timeout: FORM_TIMEOUT_MS });
    await shot(page, 'register-empty', width);
    await submit.click();
    await expect(page.getByRole('alert').filter({ hasText: /check the highlighted|is required/i }).first()).toBeVisible();
    await shot(page, 'register-errors', width);
  }

  await page.reload({ waitUntil: 'domcontentloaded' });
  await fillVendorRegistration(page, applicant.email, 'V3 Shots');
  for (const width of WIDTHS) await shot(page, 'register-filled', width);
  await page.setViewportSize({ width: 1440, height: 900 });

  const form = page.locator('main form');
  const cases: Array<{ id: string; label: string; clear: () => Locator; kind: 'text' | 'terms' }> = [
    { id: 'V3-RF01', label: 'business name', clear: () => form.getByLabel('Vendor / business name', { exact: true }), kind: 'text' },
    { id: 'V3-RF02', label: 'physical address', clear: () => form.getByLabel('Physical business address', { exact: true }), kind: 'text' },
    { id: 'V3-RF03', label: 'contact person', clear: () => form.getByLabel('Contact person full name', { exact: true }), kind: 'text' },
    { id: 'V3-RF04', label: 'email', clear: () => form.getByLabel('Monitored email address', { exact: true }), kind: 'text' },
    { id: 'V3-RF05', label: 'cell phone', clear: () => form.getByLabel('Cell phone contact number', { exact: true }), kind: 'text' },
    { id: 'V3-RF06', label: 'emergency name', clear: () => form.getByLabel('Emergency contact full name', { exact: true }), kind: 'text' },
    { id: 'V3-RF07', label: 'emergency phone', clear: () => form.getByLabel('Emergency contact cell phone number', { exact: true }), kind: 'text' },
    { id: 'V3-RF08', label: 'products description', clear: () => form.getByLabel(/Brief description of products/), kind: 'text' },
    { id: 'V3-RF11', label: 'terms unticked', clear: () => form.getByRole('checkbox', { name: /I confirm I have read and agree to the Vendor Terms/ }), kind: 'terms' },
  ];
  for (const c of cases) {
    const field = c.clear();
    if (c.kind === 'terms') await field.uncheck(); else await field.fill('');
    await submit.click();
    const summary = page.getByRole('alert').filter({ hasText: /check the highlighted|is required|terms/i }).first();
    const shown = await summary.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false);
    const text = shown ? (await summary.innerText()).replace(/\s+/g, ' ').slice(0, 120) : 'none';
    const summaryFocused = shown ? await summary.evaluate((el) => el === document.activeElement || el.contains(document.activeElement)) : false;
    const fieldFocused = await field.evaluate((el) => el === document.activeElement).catch(() => false);
    const active = await page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName.toLowerCase()}#${a.id}` : 'none'; });
    const described = await field.getAttribute('aria-describedby').catch(() => null);
    const invalid = await field.getAttribute('aria-invalid').catch(() => null);
    const ok = shown && posts === 0;
    recordResult(AREA, { id: c.id, verdict: ok ? 'PASS' : 'FAIL', note: `${c.label} empty: summary ${shown ? `"${text}"` : 'NOT SHOWN'}, summary focused ${summaryFocused}, field focused ${fieldFocused}, active ${active}, aria-invalid ${invalid}, describedby ${described ?? 'none'}, POSTs ${posts}` });
    if (c.kind === 'terms') await field.check(); else await field.fill(c.id === 'V3-RF09' ? Array(25).fill('orchid').join(' ') : c.id === 'V3-RF05' || c.id === 'V3-RF07' ? '821234567' : c.id === 'V3-RF04' ? applicant.email : 'E2E refill');
  }
  expect(posts, 'no registration may be posted by an invalid form').toBe(0);
});

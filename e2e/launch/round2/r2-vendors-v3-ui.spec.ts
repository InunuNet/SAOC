// V3 (browser half): code entry, typing straight after verify (PR #296), bio bounds 20-100 words
// (PR #293) and a real registration. Uses one approved V1 application (single-use code).
import { expect, test } from '../fixtures';

import { fillVendorRegistration } from '../helpers';
import { recordResult, nosOrigin, syntheticIp, runId } from './r2-common';
import { bridgeAdmin, findRow } from './r2-vendors';

const AREA = 'vendors';
const BASE = '/api/admin/vendors/applications';
const REGISTER_API = '/api/vendors/register';
const FORM_TIMEOUT_MS = 30_000;
const SETTLE_MS = 2_500;
const BIO_MIN = 20;
const BIO_MAX = 100;

test.describe.configure({ mode: 'serial' });

function words(count: number, sep = ' '): string {
  return Array.from({ length: count }, (_, i) => `orchid${i}`).join(sep);
}

test('V3-UI typing after verify, bio 19/101 blocked, 100 accepted, registration lands', async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ 'x-fah-client-ip': syntheticIp('v3-ui', runId()) });
  // The first S1 record was used by an earlier run (its blank bio registered); use the second.
  const SECOND_S1_ID = 'oykEDpt4I3p0NvheiZ0u';
  let row = findRow((await bridgeAdmin('GET', BASE)).body, SECOND_S1_ID);
  if (!row) throw new Error('no S1 application');
  if (row.status === 'pending') {
    await bridgeAdmin('POST', `${BASE}/${String(row.id)}/review`, { action: 'approve' });
    row = findRow((await bridgeAdmin('GET', BASE)).body, SECOND_S1_ID);
  }
  const name = String(row?.businessName);
  const code = String(row?.registrationCodeId);
  const email = String(row?.contactEmail);
  expect(code).toMatch(/^\d{4}$/);

  await page.goto(`${nosOrigin()}/vendors/register`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  await page.getByLabel('Business name', { exact: true }).fill(name);
  await page.locator('#vendor-register-code-entry-code').fill(code);
  await page.getByRole('button', { name: /^continue$/i }).click();

  const business = page.locator('main form').getByLabel('Vendor / business name', { exact: true });
  await expect(page.getByRole('heading', { name: 'Contact & business details' })).toBeVisible({ timeout: FORM_TIMEOUT_MS });
  const address = page.locator('main form').getByLabel('Physical business address', { exact: true });
  await address.fill('1 Typing Test Street');
  await page.waitForTimeout(SETTLE_MS);
  const kept = await address.inputValue();
  recordResult(AREA, { id: 'V3-U01', verdict: kept === '1 Typing Test Street' ? 'PASS' : 'FAIL', note: `typed right after verify, value after ${SETTLE_MS} ms: "${kept}"` });
  expect(kept).toBe('1 Typing Test Street');
  void business;

  await fillVendorRegistration(page, email, 'V3 Register');
  const bio = page.locator('main form').getByLabel(/Short vendor bio/);
  const submit = page.locator('main form').getByRole('button', { name: /submit registration/i });
  let posts = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes(REGISTER_API)) posts += 1; });

  const blocked: string[] = [];
  for (const [label, text] of [[`${BIO_MIN - 1} words`, words(BIO_MIN - 1)], [`${BIO_MAX + 1} words`, words(BIO_MAX + 1)]] as const) {
    await bio.fill(text);
    const before = posts;
    await submit.click();
    const alert = page.getByRole('alert').filter({ hasText: /bio|check the highlighted/i });
    const shown = await alert.first().waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false);
    blocked.push(`${label}:${shown ? 'blocked' : 'NOT BLOCKED'} (posts ${posts - before})`);
    await expect(submit).toBeEnabled({ timeout: FORM_TIMEOUT_MS });
  }
  const ok = blocked.every((b) => b.includes(':blocked'));
  recordResult(AREA, { id: 'V3-U02', verdict: ok ? 'PASS' : 'FAIL', note: `${blocked.join(' ')} POSTs=${posts}` });
  expect(ok, blocked.join(' ')).toBe(true);

  // 100 words with double spaces and newlines in between: still 100 words.
  await bio.fill(words(BIO_MAX - 2) + '\n\nzoe  café');
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes(REGISTER_API) && r.request().method() === 'POST'),
    submit.click(),
  ]);
  recordResult(AREA, { id: 'V3-U03', verdict: response.status() < 300 ? 'PASS' : 'FAIL', note: `100-word bio with newlines and double spaces: ${response.status()} ${(await response.text()).slice(0, 120)}` });
  expect(response.status()).toBeLessThan(300);
});

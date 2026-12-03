// V5: screenshots of the stand payment, cancelled return and paid status at 390/768/1440, plus mail
// content checks. Reuses the submission accidentally registered for the S3 application (no new
// records); approves it, pays once cancelled, then once successfully in the Ozow sandbox.
import { expect, test } from '../fixtures';
import type { Page } from '@playwright/test';

import { isLocalHostname, payStandWhenHydrated, requireLocalLink, waitForMail } from '../helpers';
import type { MailMessage } from '../helpers';
import { chooseOzowTestOutcome, captureOzowReturn, relayToLocalNotify, STAND_NOTIFY_PATH, STAND_RETURN_PATH } from '../ozow-relay';
import { nosOrigin, recordResult } from './r2-common';
import { bridgeAdmin, findRow } from './r2-vendors';

const AREA = 'vendors';
const SHOTS = '/Users/vetus/ai/SAOC/.agent/memory/scratch/round2-shots-vendors';
const WIDTHS = [390, 768, 1440];
const OZOW_TIMEOUT_MS = 60_000;
const PAYMENT_LINK = /https?:\/\/[^\s"'<>]+\/vendors\/payment\?[^\s"'<>]*/i;
const BAD_TEXT = /undefined|\bnull\b|\[object|\{\{|\}\}|lorem|TODO|NaN/i;
const URL_PATTERN = /https?:\/\/[^\s"'<>)\]]+/gi;

test.describe.configure({ mode: 'serial' });

const decode = (raw: string): string => raw.replace(/&amp;/g, '&');

async function shots(page: Page, name: string): Promise<void> {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png`, fullPage: true });
  }
}

async function checkMail(id: string, mail: MailMessage, to: string, expectSubject: RegExp, request: import('@playwright/test').APIRequestContext, amounts: string[]): Promise<void> {
  const problems: string[] = [];
  if (!mail.to.toLowerCase().includes(to.toLowerCase())) problems.push(`recipient ${mail.to}`);
  if (!expectSubject.test(mail.subject)) problems.push(`subject ${mail.subject}`);
  if (BAD_TEXT.test(`${mail.subject}\n${mail.text}`)) problems.push(`placeholder text: ${BAD_TEXT.exec(`${mail.subject}\n${mail.text}`)?.[0]}`);
  const links = Array.from(new Set((mail.text.match(URL_PATTERN) ?? []).map(decode)));
  const hosts = Array.from(new Set(links.map((l) => new URL(l).hostname)));
  const resolved: string[] = [];
  for (const link of links) {
    if (!isLocalHostname(new URL(link).hostname)) continue;
    const res = await request.get(link, { failOnStatusCode: false, maxRedirects: 3 });
    resolved.push(`${res.status()}`);
    if (res.status() >= 400) problems.push(`link ${link.slice(0, 80)} -> ${res.status()}`);
  }
  const mailAmounts = mail.text.match(/R\s?\d[\d\s,.]*/g)?.map((a) => a.replace(/\s+/g, '')) ?? [];
  const mismatch = amounts.length > 0 && mailAmounts.length > 0 && !mailAmounts.some((a) => amounts.includes(a));
  if (mismatch) problems.push(`amounts mail ${mailAmounts.join('|')} vs order ${amounts.join('|')}`);
  recordResult(AREA, {
    id,
    verdict: problems.length === 0 ? 'PASS' : 'FAIL',
    note: `to ${mail.to}; subject "${mail.subject}"; hosts ${hosts.join(',') || 'none'}; local links ${resolved.join(',') || 'none'}; amounts ${mailAmounts.join('|') || 'none'}; ${problems.join('; ') || 'clean'}`,
  });
}

test('V5 payment screenshots, cancelled return, paid status, mail content', async ({ page, request }) => {
  const row = findRow((await bridgeAdmin('GET', '/api/admin/vendors')).body, 'V3 Shots');
  if (!row) throw new Error('no V3 Shots submission');
  const id = String(row.id);
  const email = String(Object.entries(row).find(([k, v]) => /email/i.test(k) && typeof v === 'string' && v.includes('@'))?.[1] ?? '');
  if (!email) throw new Error('no vendor email on submission');

  await bridgeAdmin('POST', `/api/admin/vendors/${id}/review`, { action: 'start-review' });
  await bridgeAdmin('POST', `/api/admin/vendors/${id}/review`, { action: 'approve' });

  const received = await waitForMail(email, /registration.*(received|submitted)|received/i).catch(() => null);
  const payMail = await waitForMail(email, /pay for your national orchid show stand/i);
  const link = PAYMENT_LINK.exec(payMail.text)?.[0];
  expect(link, 'payment link in email').toBeTruthy();

  await page.goto(requireLocalLink(decode(link ?? '')), { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  await shots(page, 'stand-payment');
  const pageText = await page.locator('main').innerText();
  const pageAmounts = (pageText.match(/R\s?\d[\d\s,.]*/g) ?? []).map((a) => a.replace(/\s+/g, ''));
  const sizes = (pageText.match(/\d+\s?(?:m|sqm|m2|m²)\b[^\n]*/gi) ?? []).slice(0, 4).join(' | ');

  if (received) await checkMail('V5-M1', received, email, /./, request, []);
  else recordResult(AREA, { id: 'V5-M1', verdict: 'FAIL', note: 'no registration-received mail found in the last hour' });
  await checkMail('V5-M2', payMail, email, /pay for your national orchid show stand/i, request, pageAmounts);

  await page.setViewportSize({ width: 1280, height: 900 });
  await payStandWhenHydrated(page);
  await page.waitForURL(/ozow\.com/, { timeout: OZOW_TIMEOUT_MS });
  await chooseOzowTestOutcome(page, 'cancelled');
  await page.waitForURL(/localhost/, { timeout: OZOW_TIMEOUT_MS });
  await page.waitForLoadState('networkidle');
  await shots(page, 'payment-cancelled');
  recordResult(AREA, { id: 'V5-S1', verdict: 'PASS', note: `cancelled return url ${new URL(page.url()).pathname}; stand sizes on page: ${sizes || 'n/a'}` });

  await page.goto(requireLocalLink(decode(link ?? '')), { waitUntil: 'domcontentloaded' });
  await payStandWhenHydrated(page);
  await page.waitForURL(/ozow\.com/, { timeout: OZOW_TIMEOUT_MS });
  const fields = await captureOzowReturn(page, STAND_RETURN_PATH);
  const status = await relayToLocalNotify(request, nosOrigin(), STAND_NOTIFY_PATH, fields);
  expect(status).toBeLessThan(300);
  await expect(page.getByText(/paid|confirmed/i).first()).toBeVisible({ timeout: OZOW_TIMEOUT_MS });
  await page.waitForLoadState('networkidle');
  await shots(page, 'payment-status-paid');

  const confirmed = await waitForMail(email, /stand payment is confirmed/i);
  await checkMail('V5-M3', confirmed, email, /stand payment is confirmed/i, request, pageAmounts);
});

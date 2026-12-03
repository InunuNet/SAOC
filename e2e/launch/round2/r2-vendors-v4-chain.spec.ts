// V4 chain C1: submission review via the admin bridge, payment link by email, forged-notify
// probes, Ozow sandbox in headed Chrome, relay to the local notify route, status page.
// Reuses the submission registered by r2-vendors-v3-ui (no new records).
import { expect, test } from '../fixtures';

import { payStandWhenHydrated, requireLocalLink, waitForMail } from '../helpers';
import { captureOzowReturn, relayToLocalNotify, STAND_NOTIFY_PATH, STAND_RETURN_PATH } from '../ozow-relay';
import { apiCall, nosOrigin, recordResult } from './r2-common';
import { bridgeAdmin, findRow } from './r2-vendors';

const AREA = 'vendors';
const SHOTS = '/Users/vetus/ai/SAOC/.agent/memory/scratch/round2-shots-vendors';
const PAYMENT_LINK = /https?:\/\/[^\s"'<>]+\/vendors\/payment\?[^\s"'<>]*/i;
const WIDTHS = [390, 1440];
const OZOW_TIMEOUT_MS = 60_000;
const VENDOR_EMAIL = 'brad+nos-v1-e2e1203v2-s1@inunu.net';

test.describe.configure({ mode: 'serial' });

const decode = (raw: string): string => raw.replace(/&amp;/g, '&');

test('V4-C1 review, payment link, forged notify, Ozow sandbox, paid status', async ({ page, request }) => {
  const list = await bridgeAdmin('GET', '/api/admin/vendors');
  const row = findRow(list.body, 'V3 Register Contact');
  if (!row) throw new Error('no V3 submission');
  const id = String(row.id);

  const early = await bridgeAdmin('POST', `/api/admin/vendors/${id}/review`, { action: 'approve' });
  const start = await bridgeAdmin('POST', `/api/admin/vendors/${id}/review`, { action: 'start-review' });
  const approve = await bridgeAdmin('POST', `/api/admin/vendors/${id}/review`, { action: 'approve' });
  const again = await bridgeAdmin('POST', `/api/admin/vendors/${id}/review`, { action: 'approve' });
  // First run: 409,200,200,409. A rerun finds it already approved: 409,409,409,409 (not a defect).
  const states = early.status === 409 && again.status === 409
    && ((start.status === 200 && approve.status === 200) || (start.status === 409 && approve.status === 409));
  recordResult(AREA, { id: 'V4-01', verdict: states ? 'PASS' : 'FAIL', note: `approve-before-start ${early.status}, start ${start.status}, approve ${approve.status}, approve again ${again.status}` });

  const mail = await waitForMail(VENDOR_EMAIL, /pay for your national orchid show stand/i);
  const link = PAYMENT_LINK.exec(mail.text)?.[0];
  expect(link, 'payment link in email').toBeTruthy();

  // Forged notify: unsigned/garbage posts must not mark anything paid.
  const forged = await apiCall(request, 'POST', `${nosOrigin()}${STAND_NOTIFY_PATH}`, {
    form: { TransactionReference: 'forged', Status: 'Complete', Amount: '1.00', Hash: 'bad' },
  });
  // A gateway notify route may acknowledge with 200 and ignore it; the defect is a state change.
  const after = findRow((await bridgeAdmin('GET', '/api/admin/vendors')).body, 'V3 Register Contact') ?? {};
  const payFields = Object.entries(after).filter(([k]) => /pay|settle|paid/i.test(k)).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  const marked = payFields.some((f) => /"(paid|settled|complete[d]?)"/i.test(f));
  recordResult(AREA, { id: 'V4-02', verdict: marked ? 'FAIL' : 'PASS', note: `forged ozow notify (bad hash) -> ${forged.status()}; payment fields after: ${payFields.join(' ') || 'none'}` });
  expect(marked, 'forged notify must not mark the stand paid').toBe(false);

  await page.goto(requireLocalLink(decode(link ?? '')), { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: `${SHOTS}/stand-payment-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await payStandWhenHydrated(page);
  await page.waitForURL(/ozow\.com/, { timeout: OZOW_TIMEOUT_MS });
  const fields = await captureOzowReturn(page, STAND_RETURN_PATH);
  const status = await relayToLocalNotify(request, nosOrigin(), STAND_NOTIFY_PATH, fields);
  recordResult(AREA, { id: 'V4-03', verdict: status < 300 ? 'PASS' : 'FAIL', note: `relayed ozow notify -> ${status}` });
  expect(status).toBeLessThan(300);
  await expect(page.getByText(/paid|confirmed/i).first()).toBeVisible({ timeout: OZOW_TIMEOUT_MS });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: `${SHOTS}/payment-status-paid-${width}.png`, fullPage: true });
  }
  await waitForMail(VENDOR_EMAIL, /stand payment is confirmed/i);
  recordResult(AREA, { id: 'V4-04', verdict: 'PASS', note: 'paid status shown, confirmation mail received' });
});

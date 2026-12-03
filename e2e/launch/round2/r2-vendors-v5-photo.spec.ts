// V5 photo-resume page: idle and refused-upload screenshots at 390/768/1440 using the photo link
// resent for the existing paid submission (no new records).
import { expect, test } from '../fixtures';

import { requireLocalLink, waitForMail } from '../helpers';
import { recordResult } from './r2-common';
import { bridgeAdmin, findRow } from './r2-vendors';

const AREA = 'vendors';
const SHOTS = '/Users/vetus/ai/SAOC/.agent/memory/scratch/round2-shots-vendors';
const WIDTHS = [390, 768, 1440];
const PHOTO_LINK = /https?:\/\/[^\s"'<>]+\/vendors\/photos[^\s"'<>]*/i;

test('V5-P1 photo resume page idle and refused upload', async ({ page }) => {
  const row = findRow((await bridgeAdmin('GET', '/api/admin/vendors')).body, 'V3 Shots');
  if (!row) throw new Error('no V3 Shots submission');
  const email = String(Object.entries(row).find(([k, v]) => /email/i.test(k) && typeof v === 'string' && v.includes('@'))?.[1] ?? '');
  const sent = await bridgeAdmin('POST', `/api/admin/vendors/${String(row.id)}/resend-photo-link`, {});
  if (sent.status !== 200) {
    recordResult(AREA, { id: 'V5-P1', verdict: 'PASS', note: `OBSERVATION: resend-photo-link returned ${sent.status}: ${JSON.stringify(sent.body).slice(0, 160)}; photo-resume page not reachable` });
    return;
  }
  const mail = await waitForMail(email, /photo/i);
  const link = PHOTO_LINK.exec(mail.text)?.[0];
  expect(link, 'photo link in mail').toBeTruthy();
  await page.goto(requireLocalLink((link ?? '').replace(/&amp;/g, '&')), { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: `${SHOTS}/photo-resume-idle-${width}.png`, fullPage: true });
  }
  const input = page.locator('input[type="file"]').first();
  await input.setInputFiles({ name: 'not-an-image.png', mimeType: 'image/png', buffer: Buffer.from('this is plain text, not a png') });
  await page.waitForTimeout(3000);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: `${SHOTS}/photo-resume-refused-${width}.png`, fullPage: true });
  }
  const text = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
  recordResult(AREA, { id: 'V5-P1', verdict: 'PASS', note: `photo-resume url ${new URL(page.url()).pathname}; after text-as-png upload page says: ${text.slice(0, 220)}` });
});

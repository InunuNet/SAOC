// Admin and door: this run's records show in the admin views, the CSV export carries the run id,
// and a door scan before the show window answers "The show is not open today."
// Uses the saved admin session. Reads only, except the scan, which a closed show refuses.
import { expect, test } from './fixtures';

import { adminContext, apiCall, runId, saocOrigin } from './helpers';

const SHOW_CLOSED = /the show is not open today/i;
const BOOKING_REF = /^SAOC-\d{4}-/;

test('admin tables and CSV show this run', async ({ browser }) => {
  const admin = await adminContext(browser);
  const page = await admin.newPage();
  await page.goto(`${saocOrigin()}/admin/tickets`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText(runId(), { exact: false }).first()).toBeVisible();
  const csv = await apiCall(admin.request, 'GET', `${saocOrigin()}/api/admin/export-csv?type=tickets`);
  expect(csv.status()).toBe(200);
  expect(await csv.text()).toContain(runId());
  await page.goto(`${saocOrigin()}/admin/vendors`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText(runId(), { exact: false }).first()).toBeVisible();
  await admin.close();
});

test('door scan before the show window is refused', async ({ browser }) => {
  const admin = await adminContext(browser);
  try {
    const csv = await apiCall(admin.request, 'GET', `${saocOrigin()}/api/admin/export-csv?type=tickets`);
    expect(csv.status()).toBe(200);
    const row = (await csv.text()).split(/\r?\n/).find((line) => line.includes(runId()));
    expect(row, 'a ticket row for this run in the CSV export').toBeTruthy();
    const bookingRef = (row ?? '').split(',')[0].replace(/^"|"$/g, '');
    expect(bookingRef, 'bookingRef in the first CSV column').toMatch(BOOKING_REF);
    const response = await apiCall(admin.request, 'POST', `${saocOrigin()}/api/admin/checkin`, {
      data: { bookingRef },
    });
    expect(response.status()).toBe(403);
    const body = (await response.json()) as { code?: string; error?: string };
    expect(body.code).toBe('not_show_day');
    expect(body.error ?? '').toMatch(SHOW_CLOSED);
  } finally {
    await admin.close();
  }
});

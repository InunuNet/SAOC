// Admin and door: this run's records show in the admin views, the CSV export carries the run id,
// and a door scan before the show window answers "The show is not open today."
// Uses the saved admin session. Reads only, except the scan, which a closed show refuses.
import { expect, test } from './fixtures';

import { adminContext, apiCall, runId, saocOrigin } from './helpers';

const SHOW_CLOSED = /the show is not open today/i;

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
  test.skip(!process.env.E2E_DOOR_QR, 'E2E_DOOR_QR (a run ticket QR payload) not supplied');
  const admin = await adminContext(browser);
  try {
    const response = await apiCall(admin.request, 'POST', `${saocOrigin()}/api/admin/checkin`, {
      data: { qr: process.env.E2E_DOOR_QR },
    });
    expect(response.status()).toBe(403);
    expect(await response.text()).toMatch(SHOW_CLOSED);
  } finally {
    await admin.close();
  }
});

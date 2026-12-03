// Vendor chain end to end: apply -> admin approves application -> code and link by email ->
// register -> admin approves submission -> payment link by email -> Ozow sandbox -> relay to the
// stand-payment notify route -> status page. Needs the admin storage state (see the run guide).
import { expect, test } from './fixtures';

import { adminContext, apiCall, expectNoVendorFormErrors, fillVendorRegistration, nosOrigin, plusAddress, requireLocalLink, runId, tag, waitForAdminMail, waitForMail } from './helpers';
import { captureOzowReturn, relayToLocalNotify, STAND_NOTIFY_PATH } from './ozow-relay';

const VENDOR_CATEGORY = 'orchids';
const REGISTER_LINK = /https?:\/\/[^\s"'<>]+\/vendors\/register[^\s"'<>]*/i;
const PAYMENT_LINK = /https?:\/\/[^\s"'<>]+\/vendors\/payment\?[^\s"'<>]*/i;

function decodeLink(raw: string): string {
  return raw.replace(/&amp;/g, '&');
}

test.describe.configure({ mode: 'serial' });

test('vendor application to paid stand', async ({ page, request, browser }) => {
  const vendorEmail = plusAddress('nos', 'form', 'vendor');
  const business = tag('Vendor Co');

  // 1. Apply (public API, as the apply form posts it) and read the application id.
  const applied = await apiCall(request, 'POST', `${nosOrigin()}/api/vendors/apply`, {
    data: {
      businessName: business,
      contactPersonName: tag('Vendor Contact'),
      contactEmail: vendorEmail,
      contactCellPhone: '+27821234567',
      vendorCategory: [VENDOR_CATEGORY],
      indicativeBoothCount: 1,
    },
  });
  expect(applied.status()).toBe(201);
  const { id: applicationId } = (await applied.json()) as { id: string };
  await waitForMail(vendorEmail, /received your vendor application/i);
  await waitForAdminMail(/new vendor application submitted/i);

  // 2. Admin approves the application with the saved admin session.
  const admin = await adminContext(browser);
  const approved = await apiCall(admin.request, 'POST', 
    `${nosOrigin()}/api/admin/vendors/applications/${applicationId}/review`,
    { data: { action: 'approve' } },
  );
  expect(approved.status()).toBeLessThan(300);

  // 3. The vendor gets the registration link by email and registers.
  const approvalMail = await waitForMail(vendorEmail, /vendor registration has been approved|approved/i);
  const registerLink = REGISTER_LINK.exec(approvalMail.text)?.[0];
  expect(registerLink, 'registration link in approval email').toBeTruthy();
  await page.goto(requireLocalLink(decodeLink(registerLink ?? '')), { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const codeEntry = page.locator('#vendor-register-code-entry-code');
  if ((await codeEntry.count()) > 0) {
    const spaced = /\b(\d)\s(\d)\s(\d)\s(\d)\b/.exec(approvalMail.text);
    const code =
      new URL(decodeLink(registerLink ?? '')).searchParams.get('code') ??
      (spaced ? spaced.slice(1, 5).join('') : '');
    expect(code, 'registration code in approval email').toMatch(/^\d{4}$/);
    await codeEntry.fill(code);
    await page.getByRole('button', { name: /continue|verify|submit/i }).click();
  }
  await fillVendorRegistration(page, vendorEmail, 'Vendor Register');
  await page.getByRole('button', { name: /submit|register/i }).last().click();
  await expectNoVendorFormErrors(page);
  await waitForMail(vendorEmail, /received your vendor registration/i);

  // 4. Admin finds the submission for this run and approves it.
  const listed = await apiCall(admin.request, 'GET', `${nosOrigin()}/api/admin/vendors`);
  expect(listed.status()).toBe(200);
  const rows = (await listed.json()) as unknown;
  const submission = JSON.stringify(rows).includes(runId())
    ? findSubmissionId(rows, runId())
    : null;
  expect(submission, 'submission for this run in the admin list').toBeTruthy();
  const started = await apiCall(admin.request, 'POST', `${nosOrigin()}/api/admin/vendors/${submission}/review`, {
    data: { action: 'start-review' },
  });
  expect(started.status(), 'start-review before approve').toBeLessThan(300);
  const reviewed = await apiCall(admin.request, 'POST', `${nosOrigin()}/api/admin/vendors/${submission}/review`, {
    data: { action: 'approve' },
  });
  expect(reviewed.status()).toBeLessThan(300);

  // 5. Payment link by email -> Ozow sandbox -> relay to the stand-payment notify route.
  const payMail = await waitForMail(vendorEmail, /pay for your national orchid show stand/i);
  const payLink = PAYMENT_LINK.exec(payMail.text)?.[0];
  expect(payLink, 'payment link in email').toBeTruthy();
  await page.goto(requireLocalLink(decodeLink(payLink ?? '')), { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /pay|continue/i }).first().click();
  await page.waitForURL(/ozow\.com/, { timeout: 60_000 });
  const fields = await captureOzowReturn(page, '/vendors/payment/status');
  const status = await relayToLocalNotify(request, nosOrigin(), STAND_NOTIFY_PATH, fields);
  expect(status).toBeLessThan(300);
  await expect(page.getByText(/paid|confirmed/i).first()).toBeVisible({ timeout: 60_000 });
  await waitForMail(vendorEmail, /stand payment is confirmed/i);
  await admin.close();
});

function findSubmissionId(rows: unknown, run: string): string | null {
  const list = Array.isArray(rows)
    ? rows
    : ((rows as { vendors?: unknown[]; submissions?: unknown[] }).vendors
      ?? (rows as { submissions?: unknown[] }).submissions ?? []);
  for (const row of list as Array<Record<string, unknown>>) {
    if (JSON.stringify(row).toLowerCase().includes(run.toLowerCase()) && typeof row.id === 'string') {
      return row.id;
    }
  }
  return null;
}

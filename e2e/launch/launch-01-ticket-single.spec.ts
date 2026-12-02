// One real Ozow-sandbox order per on-sale product. Asserts the confirmation page, the per-type
// buyer email (with attachments) and the admin notice, which must arrive at the redirect inbox.
import { expect, test } from '@playwright/test';

import { plusAddress } from './helpers';
import { waitForMail } from './helpers';
import { buySingle } from './ticket-flow';

const PRODUCTS = [
  'vip', 'early-bird', 'weekend-pass', 'sunset-cocktails-single', 'saoc-symposium', 'wosa-conference',
];

for (const slug of PRODUCTS) {
  test(`single order: ${slug}`, async ({ page, request }) => {
    const { buyerEmail, reference } = await buySingle(page, request, slug, slug);
    expect(reference).toBeTruthy();

    const buyerMail = await waitForMail(buyerEmail, /order|ticket|confirm/i);
    expect(buyerMail.subject).toMatch(/testing only, not live/i);
    expect(buyerMail.text).toContain(reference);
    expect(buyerMail.attachmentNames.some((name) => /^qr-.*\.png$/i.test(name))).toBe(true);
    expect(buyerMail.attachmentNames.some((name) => /\.pdf$/i.test(name))).toBe(true);
    expect(buyerMail.text).toContain('nos.localhost');

    const adminMail = await waitForMail(plusAddress('nos', 'ticket', slug), /ticket payment received/i);
    expect(adminMail.subject).toMatch(/testing only, not live/i);
  });
}

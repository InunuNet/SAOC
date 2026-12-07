// One mixed multi-line order from the hub order page: one generic buyer email, one admin notice.
import { expect, test } from './fixtures';

import { nosOrigin, plusAddress, waitForAdminMail, waitForMail } from './helpers';
import { payAndRelay, submitCheckout } from './ticket-flow';

const ORDER_ITEMS = 'vip:1,wosa-conference:1';

test('mixed hub order settles and sends one generic confirmation', async ({ page, request }) => {
  const buyerEmail = plusAddress('nos', 'ticket', 'hub');
  await page.goto(`${nosOrigin()}/tickets/order?items=${ORDER_ITEMS}`, { waitUntil: 'domcontentloaded' });
  await submitCheckout(page, buyerEmail, 'hub order');
  const reference = await payAndRelay(page, request);
  expect(reference).toBeTruthy();

  const mail = await waitForMail(buyerEmail, /national orchid show order is confirmed/i);
  expect(mail.text).toContain(reference);
  await waitForAdminMail(/ticket payment received/i, buyerEmail);
});

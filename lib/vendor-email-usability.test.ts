// Vendor usability round 2: the three email wording fixes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createElement, type ReactElement } from 'react';
import { render } from '@react-email/components';

import VendorApprovalConfirmation from '@/emails/VendorApprovalConfirmation';
import VendorPaymentConfirmation from '@/emails/VendorPaymentConfirmation';
import VendorStandPaymentReady from '@/emails/VendorStandPaymentReady';
import { renderWithMailOrigins } from '@/lib/email';

function html(element: ReactElement): Promise<string> {
  return renderWithMailOrigins('live', () => render(element));
}

describe('vendor emails, usability wording', () => {
  it('the pay-for-your-stand email shows the total as R7,620', async () => {
    const out = await html(
      createElement(VendorStandPaymentReady, {
        businessName: 'Acme',
        contactPersonName: 'Sam',
        paymentUrl: 'https://example.test/pay',
        amount: 7620,
      }),
    );
    assert.match(out, /Total to pay/);
    assert.match(out, /R7,620/);
    assert.doesNotMatch(out, /R7620/);
  });

  it('the pay-for-your-stand email leaves the total out when it is unknown', async () => {
    const out = await html(
      createElement(VendorStandPaymentReady, {
        businessName: 'Acme',
        contactPersonName: 'Sam',
        paymentUrl: 'https://example.test/pay',
      }),
    );
    assert.doesNotMatch(out, /Total to pay/);
  });

  it('the payment-confirmed email names the stand, not its number', async () => {
    const out = await html(
      createElement(VendorPaymentConfirmation, {
        businessName: 'Acme',
        boothSize: 2,
        amount: 7620,
        standOrderRef: 'REF1',
        showDetailsUrl: 'https://example.test/show',
      }),
    );
    assert.match(out, /Double/);
    assert.doesNotMatch(out, /Stand size:[^A-Za-z]*2</);
    assert.match(out, /R7,620\.00/);
  });

  it('the payment-confirmed plain text has a space after each label colon', async () => {
    const text = await renderWithMailOrigins('live', () =>
      render(
        createElement(VendorPaymentConfirmation, {
          businessName: 'Acme',
          boothSize: 3,
          amount: 10960,
          standOrderRef: 'REF1',
          showDetailsUrl: 'https://example.test/show',
        }),
        { plainText: true },
      ),
    );
    assert.match(text, /Stand size: Triple/);
    assert.match(text, /Amount paid: R10,960\.00/);
  });

  it('the approval email uses the plain wording and keeps the code and link', async () => {
    const out = await html(
      createElement(VendorApprovalConfirmation, {
        businessName: 'Acme',
        contactPersonName: 'Sam',
        registrationLink: 'https://example.test/register?name=Acme&code=4821',
        registrationCode: '4821',
      }),
    );
    assert.match(out, /Your business name and code are filled in for you/);
    assert.match(out, /20 to 30 minutes/);
    assert.match(out, /4 8 2 1/);
    assert.doesNotMatch(out, /enter your business name and this 4-digit/);
  });
});

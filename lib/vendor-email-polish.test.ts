/**
 * Render tests for the vendor email polish: the approval email's registration button and the NOS
 * header on the admin vendor notices. Run: pnpm exec tsx --test lib/vendor-email-polish.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createElement, type ReactElement } from 'react';
import { render } from '@react-email/components';

import VendorApplicationAdminNotice from '@/emails/VendorApplicationAdminNotice';
import VendorApprovalConfirmation from '@/emails/VendorApprovalConfirmation';
import VendorPaymentAdminNotice from '@/emails/VendorPaymentAdminNotice';
import VendorSubmissionAdminNotice from '@/emails/VendorSubmissionAdminNotice';
import { renderWithMailOrigins } from '@/lib/email';

const REGISTER_URL =
  'https://example.test/national-show/vendors/register?name=Cape%20Orchids&code=4217';
const NOS_HEADER_LOGO = 'nos-full-colour-reversed-horizontal-1120.png';
const REVIEW_URL = 'https://example.test/admin/vendors';

function html(element: ReactElement): Promise<string> {
  return renderWithMailOrigins('live', () => render(element));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function anchorsTo(markup: string, href: string): string[] {
  const escapedHref = escapeRegExp(href.replace(/&/g, '&amp;'));
  return markup.match(new RegExp(`<a [^>]*href="${escapedHref}"[^>]*>[^<]*</a>`, 'g')) ?? [];
}

describe('vendor approval email registration button', () => {
  it('has a styled button to the register URL and keeps the plain link as fallback', async () => {
    const markup = await html(
      createElement(VendorApprovalConfirmation, {
        businessName: 'Cape Orchids',
        contactPersonName: 'Jane',
        registrationLink: REGISTER_URL,
        registrationCode: '4217',
      }),
    );
    const anchors = anchorsTo(markup, REGISTER_URL);
    const button = anchors.filter((a) => a.includes('Continue to registration'));
    const fallback = anchors.filter((a) => a.includes(`>${REGISTER_URL.replace(/&/g, '&amp;')}<`));
    assert.equal(button.length, 1, 'one button anchor');
    assert.equal(fallback.length, 1, 'one plain-text fallback anchor');
    assert.match(fallback[0], /word-break:break-all/, 'fallback link can wrap');
    assert.match(fallback[0], /overflow-wrap:anywhere/, 'fallback link can wrap');
    assert.ok(markup.indexOf(button[0]) < markup.indexOf(fallback[0]), 'button sits above link');
  });

  it('prints the registration URL once in the plain-text version', async () => {
    const text = await renderWithMailOrigins('live', () =>
      render(
        createElement(VendorApprovalConfirmation, {
          businessName: 'Cape Orchids',
          contactPersonName: 'Jane',
          registrationLink: REGISTER_URL,
          registrationCode: '4217',
        }),
        { plainText: true },
      ),
    );
    assert.equal(text.split(REGISTER_URL).length - 1, 1, 'URL appears exactly once');
    assert.ok(!text.includes('Continue to registration'), 'button label not repeated in text');
  });

  it('renders no button on the full-registration branch', async () => {
    const markup = await html(
      createElement(VendorApprovalConfirmation, { businessName: 'Cape Orchids', contactPersonName: 'Jane' }),
    );
    assert.ok(!markup.includes('Continue to registration'));
  });
});

describe('admin vendor notices carry the NOS horizontal logo header', () => {
  const cases: Array<[string, ReactElement]> = [
    [
      'application',
      createElement(VendorApplicationAdminNotice, {
        businessName: 'Cape Orchids',
        contactPersonName: 'Jane',
        applicationId: 'app-1',
        reviewUrl: REVIEW_URL,
      }),
    ],
    [
      'registration',
      createElement(VendorSubmissionAdminNotice, {
        businessName: 'Cape Orchids',
        contactPersonName: 'Jane',
        vendorSubmissionId: 'sub-1',
        reviewUrl: REVIEW_URL,
      }),
    ],
    [
      'stand payment',
      createElement(VendorPaymentAdminNotice, {
        businessName: 'Cape Orchids',
        contactPersonName: 'Jane',
        standOrderRef: 'VSO-1',
        reviewUrl: REVIEW_URL,
      }),
    ],
  ];

  for (const [label, element] of cases) {
    it(`${label} notice has the logo img with non-empty alt`, async () => {
      const markup = await html(element);
      const img = (markup.match(/<img\b[^>]*>/g) ?? []).find((i) => i.includes(NOS_HEADER_LOGO));
      assert.ok(img, 'NOS horizontal logo present');
      const alt = img.match(/\balt="([^"]*)"/)?.[1] ?? '';
      assert.notEqual(alt, '', 'alt is non-empty');
    });
  }
});

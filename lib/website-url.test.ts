import assert from 'node:assert/strict';
import test from 'node:test';

import { validateSponsorEnquiry } from './sponsor-enquiry.ts';
import { buildVendorSubmission, type VendorSubmissionDraft } from './vendor-submissions.ts';
import { withHttpsScheme } from './website-url.ts';

// round2 BUG 15: a website typed without "https://" was refused (sponsor) or silently dropped
// from the public listing (vendor).

const SPONSOR_BASE = {
  contactName: 'Pat',
  email: 'pat@example.com',
  message: 'We would like to sponsor the show.',
  consent: true,
};

function sponsorWebsite(website: string) {
  return validateSponsorEnquiry({ ...SPONSOR_BASE, website });
}

test('withHttpsScheme prepends https only when there is no scheme', () => {
  assert.equal(withHttpsScheme('www.shop.co.za'), 'https://www.shop.co.za');
  assert.equal(withHttpsScheme('  shop.co.za/path  '), 'https://shop.co.za/path');
  assert.equal(withHttpsScheme('shop.co.za:8080'), 'https://shop.co.za:8080');
  assert.equal(withHttpsScheme('http://shop.co.za'), 'http://shop.co.za');
  assert.equal(withHttpsScheme('HTTPS://shop.co.za'), 'HTTPS://shop.co.za');
  assert.equal(withHttpsScheme('javascript:alert(1)'), 'javascript:alert(1)');
  assert.equal(withHttpsScheme(''), '');
});

test('sponsor enquiry: a website without a scheme is accepted and stored with https://', () => {
  const result = sponsorWebsite('www.shop.co.za');
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.website, 'https://www.shop.co.za');
});

test('sponsor enquiry: javascript, mailto and ftp websites stay refused', () => {
  for (const bad of ['javascript:alert(1)', 'mailto:a@b.co', 'ftp://shop.co.za', 'data:text/html,x']) {
    const result = sponsorWebsite(bad);
    assert.equal(result.ok, false, bad);
  }
});

test('vendor submission: a website without a scheme is stored with https://', () => {
  // The builder copies fields one by one; only the website matters here, so the rest of the
  // draft is left absent (the builder strips undefined keys).
  const draft = { website: 'www.shop.co.za' } as unknown as VendorSubmissionDraft;
  const doc = buildVendorSubmission(draft, new Date('2026-12-03T10:00:00Z'));
  assert.equal(doc.website, 'https://www.shop.co.za');
});

test('vendor submission: javascript: websites are not given a scheme', () => {
  const draft = { website: 'javascript:alert(1)' } as unknown as VendorSubmissionDraft;
  const doc = buildVendorSubmission(draft, new Date('2026-12-03T10:00:00Z'));
  assert.equal(doc.website, 'javascript:alert(1)');
});

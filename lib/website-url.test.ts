import assert from 'node:assert/strict';
import test from 'node:test';

import { validateSponsorEnquiry } from './sponsor-enquiry.ts';
import {
  buildVendorSubmission,
  validateVendorSubmissionInput,
  type VendorSubmissionDraft,
} from './vendor-submissions.ts';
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

// QA round 1: the vendor path must refuse every non-http(s) website, like the sponsor path.

const BAD_WEBSITES = [
  'javascript:alert(1)',
  'JAVASCRIPT:alert(1)',
  ' javascript:alert(1)',
  'data:text/html,x',
  '//evil.example',
  'ftp://x.example',
  // round 2: embedded credentials, whitespace and control characters, hosts without a dot
  'http://user:pass@shop.co.za',
  'https://user:pass@shop.co.za',
  'user:123@shop.co.za',
  'user:pass@shop.co.za',
  'www.shop\t.co.za',
  'https://shop.co.za/a\nb',
  'https://shop.co.za/a b',
  'https://shop.co.za/\u0000',
  'https://shop.co.za/\u0085',
  'https://shop.co.za/\u009f',
  'https://shop.co.za/\u200b',
  'https://shop.co.za/\u202e',
  'https://shop.co.za/\ufeff',
  'https://shop.co.za/\ud800',
  'https://localhost',
  'https://x',
  'localhost',
];
const GOOD_WEBSITES = [
  'www.shop.co.za',
  'shop.co.za/path',
  'http://shop.co.za',
  'https://shop.co.za',
  'shop.co.za:8080',
  'www.münchen.example',
];

function vendorWebsiteErrors(website: string): string[] {
  return validateVendorSubmissionInput({ website }).errors.filter((error) => error.startsWith('website'));
}

test('vendor submission: non-http(s) websites are refused with the website error', () => {
  for (const bad of BAD_WEBSITES) {
    assert.deepEqual(vendorWebsiteErrors(bad), ['website must be a valid web address'], bad);
  }
});

test('vendor submission: scheme-less and http(s) websites pass the website check', () => {
  for (const good of [...GOOD_WEBSITES, '']) assert.deepEqual(vendorWebsiteErrors(good), [], good);
});

test('sponsor enquiry: the same list is refused or accepted alike', () => {
  for (const bad of BAD_WEBSITES) assert.equal(sponsorWebsite(bad).ok, false, bad);
  for (const good of GOOD_WEBSITES) assert.equal(sponsorWebsite(good).ok, true, good);
});

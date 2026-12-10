import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { INITIAL_STATE } from '@/lib/vendor-register-form-initial-state';
import { buildVendorReviewGroups } from '@/lib/vendor-register-review';
import {
  describeVendorRegistrationResponse,
  SESSION_EXPIRED_MESSAGE,
} from '@/lib/vendor-register-response';
import { VENDOR_REGISTER_STEPS } from '@/lib/vendor-register-steps';
import { VendorCheckAnswers } from './VendorCheckAnswers';
import { VendorSessionReentryPanel } from './VendorSessionReentryPanel';
import { photoFileProblem, PHOTO_TOO_LARGE_MESSAGE } from './VendorStagedMarketingAssetField';

const FIVE_MB = 5 * 1024 * 1024;

test('a photo over 5 MB is refused before upload with a plain message', () => {
  assert.equal(photoFileProblem('image/jpeg', FIVE_MB + 1), PHOTO_TOO_LARGE_MESSAGE);
  assert.match(PHOTO_TOO_LARGE_MESSAGE, /over 5 MB/);
  assert.equal(photoFileProblem('image/jpeg', FIVE_MB), null);
  assert.equal(photoFileProblem('image/png', 1024), null);
  assert.match(photoFileProblem('application/pdf', 10) ?? '', /JPEG, PNG, or WEBP/);
});

test('a 403 from submit is a session-expired result that says answers are kept', () => {
  const result = describeVendorRegistrationResponse(403, { error: 'Forbidden' });
  assert.equal(result.kind, 'session-expired');
  assert.equal(result.message, SESSION_EXPIRED_MESSAGE);
  assert.match(SESSION_EXPIRED_MESSAGE, /answers are kept/);
});

test('check your answers lists every answered field and Change buttons for each page', () => {
  const state = {
    ...INITIAL_STATE,
    businessName: 'Cape Orchids',
    contactEmail: 'a@example.co.za',
    boothSize: '3x3',
    bio: 'We grow orchids.',
    vendorCategory: ['plants', 'tools'],
    vehicles: [{ registrationNumber: 'CA 1', vehicleType: 'bakkie', vehicleTypeOther: '' }],
    marketingAssets: {
      ...INITIAL_STATE.marketingAssets,
      logo: { ref: 'logo.a1b2c3d4e5f60718293a4b5c6d7e8f90.png', fileName: 'logo.png' },
    },
  };
  const groups = buildVendorReviewGroups(state);
  const rows = groups.flatMap((g) => g.rows.map((r) => `${g.stepId}:${r.fieldKey}:${r.value}`));
  assert.ok(rows.includes('business:businessName:Cape Orchids'));
  assert.ok(rows.includes('contacts:contactEmail:a@example.co.za'));
  assert.ok(rows.includes('stand:boothSize:3x3'));
  assert.ok(rows.includes('sell:vendorCategory:plants, tools'));
  assert.ok(rows.includes('logistics:vehicles:1 vehicle'));
  assert.ok(rows.includes('listing:marketingAssets:Logo: logo.png'));
  assert.ok(!rows.some((r) => r.includes(':tradingName:')), 'unanswered fields are left out');

  const html = renderToStaticMarkup(
    createElement(VendorCheckAnswers, { state, onChange: () => undefined, disabled: false }),
  );
  assert.match(html, /Check your answers/);
  assert.match(html, /Cape Orchids/);
  for (const step of VENDOR_REGISTER_STEPS.filter((s) => ['business', 'address', 'sell', 'contacts', 'stand', 'power', 'logistics', 'listing', 'onday'].includes(s.id))) {
    assert.match(html, new RegExp(`aria-label="Change ${step.title}"`));
  }
});

test('every Change group points at the page that holds its fields', () => {
  const groups = buildVendorReviewGroups({ ...INITIAL_STATE, businessName: 'X' });
  assert.ok(groups.length > 0);
  for (const group of groups) {
    assert.equal(VENDOR_REGISTER_STEPS[group.stepIndex].id, group.stepId);
  }
  const ids = groups.map((g) => g.stepId);
  assert.ok(!ids.includes('start') && !ids.includes('check') && !ids.includes('agree'));
  assert.ok(!ids.includes('food'), 'Food is listed only for a food vendor');
  const foodGroups = buildVendorReviewGroups({ ...INITIAL_STATE, vendorCategory: ['food-beverage-retailer'] });
  assert.ok(foodGroups.some((g) => g.stepId === 'food'));
});

test('the re-entry panel shows the kept-answers message, the typed business name and a contact link', () => {
  const html = renderToStaticMarkup(
    createElement(VendorSessionReentryPanel, {
      initialBusinessName: 'Cape Orchids',
      onVerified: () => undefined,
    }),
  );
  assert.match(html, /Your answers are kept/);
  assert.match(html, /value="Cape Orchids"/);
  assert.match(html, /href="\/national-show\/contact"/);
  assert.doesNotMatch(html, /<form[^>]*>[\s\S]*<form/, 'the panel never nests a form');
});

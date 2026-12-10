import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { INITIAL_STATE } from '@/lib/vendor-register-form-initial-state';
import { buildVendorOrderSummary } from '@/lib/vendor-order-summary';
import { buildVendorReviewGroups } from '@/lib/vendor-register-review';
import {
  describeVendorRegistrationResponse,
  SESSION_EXPIRED_MESSAGE,
} from '@/lib/vendor-register-response';
import { stepAfterSave, VENDOR_REGISTER_STEPS, validateVendorRegisterStep } from '@/lib/vendor-register-steps';
import { withSignatureDefault } from '@/lib/vendor-register-prefill';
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
    boothSize: 'double',
    adjacentBoothRequested: 'false' as const,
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
  assert.ok(rows.includes('stand:boothSize:2 Stands (Double) — 5m x 3m'));
  assert.ok(rows.includes('sell:vendorCategory:plants, tools'));
  assert.ok(rows.includes('logistics:vehicles:1 vehicle'));
  assert.ok(rows.includes('listing:marketingAssets:Logo: logo.png'));
  assert.ok(!rows.some((r) => r.includes(':tradingName:')), 'unanswered fields are left out');

  const html = renderToStaticMarkup(
    createElement(VendorCheckAnswers, {
      state,
      summary: buildVendorOrderSummary(state, null),
      onChange: () => undefined,
      disabled: false,
    }),
  );
  assert.doesNotMatch(html, /<h[1-6][^>]*>Check your answers/, 'the step heading is the only one');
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

test('check your answers shows on-page labels, not stored values', () => {
  const state = { ...INITIAL_STATE, businessName: 'X', boothSize: 'double', adjacentBoothRequested: 'false' as const };
  const rows = buildVendorReviewGroups(state).flatMap((g) => g.rows);
  const size = rows.find((r) => r.fieldKey === 'boothSize')?.value ?? '';
  assert.match(size, /Double/);
  assert.doesNotMatch(size, /^double$/);
  assert.equal(rows.find((r) => r.fieldKey === 'adjacentBoothRequested')?.value, 'No');
});

test('a page opened from Check returns straight to Check once saved', () => {
  const state = { ...INITIAL_STATE, businessName: 'X' };
  const check = VENDOR_REGISTER_STEPS.findIndex((s) => s.id === 'check');
  const business = VENDOR_REGISTER_STEPS.findIndex((s) => s.id === 'business');
  assert.equal(stepAfterSave(business, state, true), check);
  assert.equal(stepAfterSave(business, state, false), business + 1);
});

test('the Your stand page and Check both show the order with a live total', () => {
  const state = { ...INITIAL_STATE, businessName: 'X', boothSize: 'double', tableCount: '2' };
  const summary = buildVendorOrderSummary(state, null);
  const html = renderToStaticMarkup(
    createElement(VendorCheckAnswers, { state, summary, onChange: () => undefined, disabled: false }),
  );
  assert.match(html, /Order summary/);
  assert.match(html, /aria-live="polite"/);
});

test('the signature name is required and starts as the contact name', () => {
  const agree = VENDOR_REGISTER_STEPS.findIndex((s) => s.id === 'agree');
  const blank = { ...INITIAL_STATE, termsAccepted: true, signatureFullName: '' };
  assert.ok(
    validateVendorRegisterStep(blank, agree).some((e) => e.startsWith('signatureFullName')),
  );
  const filled = withSignatureDefault({ ...INITIAL_STATE, contactPersonName: ' Ann Smith ' });
  assert.equal(filled.signatureFullName, 'Ann Smith');
  const typed = withSignatureDefault({
    ...INITIAL_STATE,
    contactPersonName: 'Ann Smith',
    signatureFullName: 'A. Smith',
  });
  assert.equal(typed.signatureFullName, 'A. Smith');
});

test('check your answers shows the form wording for every coded field', () => {
  const state = {
    ...INITIAL_STATE,
    businessName: 'X',
    boothSize: 'double',
    adjacentBoothRequested: 'false' as const,
    powerRequired: 'true' as const,
    businessEntityType: 'close-corporation',
    vendorCategory: ['indoor-plants', 'rare-plants'],
    wasteTypes: ['plant-material', 'food-waste'],
    paymentMethodsAccepted: ['eft', 'not-applicable'],
    foodVendorCertifications: ['mobile-coa', 'fire-safety-compliance'],
    marketingPermission: 'listing-only',
    boothType: 'end-of-row',
    setupDay: '2027-09-23',
    setupSlot: '09:00',
    loadOutSlot: '16:00',
  };
  const rows = new Map(
    buildVendorReviewGroups({ ...state, vendorCategory: [...state.vendorCategory, 'food-beverage-retailer'] })
      .flatMap((g) => g.rows)
      .map((r) => [r.fieldKey, r.value]),
  );
  assert.match(rows.get('boothSize') ?? '', /Double/);
  assert.equal(rows.get('adjacentBoothRequested'), 'No');
  assert.equal(rows.get('businessEntityType'), 'Close Corporation');
  assert.match(rows.get('vendorCategory') ?? '', /Indoor plants, Rare plants/);
  assert.equal(rows.get('wasteTypes'), 'Plant material, Food Waste');
  assert.equal(rows.get('paymentMethodsAccepted'), 'EFT, Not applicable');
  assert.equal(
    rows.get('foodVendorCertifications'),
    'Mobile certificate of acceptability, Fire safety compliance',
  );
  assert.equal(rows.get('marketingPermission'), 'I do not grant permission for use beyond the vendor listing.');
  assert.equal(rows.get('setupDay'), 'Thursday 23 September 2027');
  assert.equal(rows.get('setupSlot'), '09:00–10:00');
  assert.equal(rows.get('loadOutSlot'), '16:00', 'free text stays as typed');
  assert.equal(rows.get('boothType'), 'End-of-row');
});

test('ticking Food on a Change opens Food first, then returns to Check', () => {
  const sell = VENDOR_REGISTER_STEPS.findIndex((s) => s.id === 'sell');
  const food = VENDOR_REGISTER_STEPS.findIndex((s) => s.id === 'food');
  const check = VENDOR_REGISTER_STEPS.findIndex((s) => s.id === 'check');
  const withFood = {
    ...INITIAL_STATE,
    businessName: 'X',
    vendorCategory: ['food-beverage-retailer'],
  };
  assert.equal(stepAfterSave(sell, withFood, true), food);
  assert.equal(stepAfterSave(food, withFood, true), check);
  const answered = { ...withFood, foodVendorCertifications: ['mobile-coa'] };
  assert.equal(stepAfterSave(sell, answered, true), check, 'a Food page already filled is skipped');
  assert.equal(stepAfterSave(sell, { ...INITIAL_STATE, businessName: 'X' }, true), check);
});

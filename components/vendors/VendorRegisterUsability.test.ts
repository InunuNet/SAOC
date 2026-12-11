import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
import { placeVendorRegisterErrors, vendorRegisterErrorTarget } from '@/lib/vendor-register-field-errors';
import { withSignatureDefault } from '@/lib/vendor-register-prefill';
import { VENDOR_PACK_UP_OPTIONS } from '@/lib/vendor-pack-up-options';
import { VendorVehicleFields } from './VendorBoothFieldset';
import { VendorRadioGroupField } from './VendorRadioGroupField';
import { VendorCheckAnswers } from './VendorCheckAnswers';
import { VendorRegisterSubmittingNote } from './VendorRegisterSubmittingNote';
import { VendorRegisterSuccess } from './VendorRegisterSuccess';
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

test('step 8 blocks a bio under 20 words and the error names the bio field', () => {
  const listing = VENDOR_REGISTER_STEPS.findIndex((s) => s.id === 'listing');
  const short = { ...INITIAL_STATE, bio: 'We grow orchids and sell them.' };
  const errors = validateVendorRegisterStep(short, listing);
  assert.deepEqual(errors, ['bio must be between 20 and 100 words']);
  assert.equal(describeVendorRegistrationResponse(400, { error: 'x', fieldErrors: errors }).kind, 'validation-error');
  assert.equal(validateVendorRegisterStep({ ...INITIAL_STATE, bio: '' }, listing).length, 0, 'empty stays optional');
  const ok = { ...INITIAL_STATE, bio: Array.from({ length: 20 }, () => 'word').join(' ') };
  assert.equal(validateVendorRegisterStep(ok, listing).length, 0);
  const long = { ...INITIAL_STATE, bio: Array.from({ length: 101 }, () => 'w').join(' ') };
  assert.equal(validateVendorRegisterStep(long, listing).length, 1);
});

test('a text field over the server cap is caught on its own step', () => {
  const business = VENDOR_REGISTER_STEPS.findIndex((s) => s.id === 'business');
  const state = { ...INITIAL_STATE, businessName: 'x'.repeat(201) };
  assert.deepEqual(validateVendorRegisterStep(state, business), [
    'businessName must be at most 200 characters',
  ]);
});

test('the success card says the link was emailed only when it was', () => {
  const sent = describeVendorRegistrationResponse(201, {
    success: true,
    id: 'a',
    paymentUrl: 'https://pay.example.test/pay?token=x',
    paymentLinkEmailed: true,
  });
  const failed = describeVendorRegistrationResponse(201, {
    success: true,
    id: 'a',
    paymentUrl: 'https://pay.example.test/pay?token=x',
    paymentLinkEmailed: false,
  });
  assert.equal(sent.kind, 'success');
  assert.equal(failed.kind, 'success');
  if (sent.kind !== 'success' || failed.kind !== 'success') return;
  const html = (descriptor: typeof sent) =>
    renderToStaticMarkup(createElement(VendorRegisterSuccess, { descriptor, businessName: 'Cape' }));
  const sentHtml = html(sent);
  const failedHtml = html(failed);
  assert.match(sentHtml, /We have also emailed you this payment link/);
  assert.doesNotMatch(failedHtml, /have also emailed/);
  assert.match(
    failedHtml,
    /We could not email you the payment link just now\. Use the button below to pay\. The office has been told\./,
  );
  assert.match(failedHtml, /data-vendor-register-pay-now/, 'the Pay button stays');
});

test('the short-bio error links to the bio field and the summary names it', () => {
  const placed = placeVendorRegisterErrors(['bio must be between 20 and 100 words']);
  assert.equal(placed.unplaced.length, 0);
  assert.equal(placed.placed.get('bio'), 'Vendor bio is invalid.');
  assert.deepEqual(vendorRegisterErrorTarget('bio'), { kind: 'field', id: 'bio' });
});

test('while sending, a polite live region tells the vendor to wait and keep the page open', () => {
  const idle = renderToStaticMarkup(createElement(VendorRegisterSubmittingNote, { submitting: false }));
  const sending = renderToStaticMarkup(createElement(VendorRegisterSubmittingNote, { submitting: true }));
  assert.match(idle, /aria-live="polite"/);
  assert.match(idle, /role="status"/);
  assert.doesNotMatch(idle, /Sending your registration/);
  assert.match(sending, /aria-live="polite"/);
  assert.match(
    sending,
    /Sending your registration\. This can take up to 15 seconds\. Please keep this page open\./,
  );
});

test('the last page renders the sending note under the submit button', () => {
  const source = readFileSync(new URL('./VendorRegisterForm.tsx', import.meta.url), 'utf8');
  assert.match(source, /isLastStep \? <VendorRegisterSubmittingNote submitting=\{status === 'submitting'\}/);
});

test('pack-up is a two-option day choice that saves its label to loadOutSlot', () => {
  const html = renderToStaticMarkup(
    createElement(VendorVehicleFields, {
      state: { ...INITIAL_STATE, loadOutSlot: VENDOR_PACK_UP_OPTIONS[1].value },
      onFieldChange: () => undefined,
      disabled: false,
    }),
  );
  assert.match(html, /When will you pack up\?/);
  assert.match(html, /Pack-up is on Sunday from when the show closes at 4:30 pm until 7 pm, or on Monday from 8 am to 12 pm\./);
  assert.match(html, /Sunday 26 September, 4:30 pm to 7 pm/);
  assert.match(html, /Monday 27 September, 8 am to 12 pm/);
  assert.doesNotMatch(html, /e\.g\. Sunday 16:00/);
  assert.equal((html.match(/name="loadOutSlot"/g) ?? []).length, 2, 'two radio options');
  assert.match(html, /checked="" value="Monday 27 September, 8 am to 12 pm"/);
  assert.doesNotMatch(html, /id="vendor-register-loadOutSlot-[^"]* /, 'option ids have no spaces');
  assert.deepEqual(
    VENDOR_PACK_UP_OPTIONS.map((o) => o.value),
    VENDOR_PACK_UP_OPTIONS.map((o) => o.label),
    'the stored value is the label text',
  );
});

test('a legacy free-text pack-up slot still shows as stored on review', () => {
  const rows = new Map(
    buildVendorReviewGroups({ ...INITIAL_STATE, businessName: 'X', loadOutSlot: 'Sunday 16:00–18:00' })
      .flatMap((g) => g.rows)
      .map((r) => [r.fieldKey, r.value]),
  );
  assert.equal(rows.get('loadOutSlot'), 'Sunday 16:00–18:00');
});

test('a plain Yes/No radio group keeps its original markup; only pack-up is stacked', () => {
  const yesNo = renderToStaticMarkup(
    createElement(VendorRadioGroupField, {
      fieldKey: 'powerRequired',
      label: 'Power?',
      options: [
        { value: 'true', label: 'Yes' },
        { value: 'false', label: 'No' },
      ],
      value: 'true',
      onChange: () => undefined,
      disabled: false,
      required: true,
    }),
  );
  assert.match(yesNo, /<div class="grid grid-cols-1 gap-2 sm:grid-cols-3">/);
  assert.doesNotMatch(yesNo, /-hint|aria-describedby/);
  assert.match(yesNo, /id="vendor-register-powerRequired-true"/);
  const packUp = renderToStaticMarkup(
    createElement(VendorVehicleFields, {
      state: INITIAL_STATE,
      onFieldChange: () => undefined,
      disabled: false,
    }),
  );
  assert.match(packUp, /<div class="grid grid-cols-1 gap-2"><label for="vendor-register-loadOutSlot-/);
  assert.match(packUp, /id="vendor-register-loadOutSlot-hint" class="font-sans text-\[16px\] leading-relaxed text-ink"/);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { VendorRegisterStepPanels } from '../components/vendors/VendorRegisterStepPanels.tsx';
import { VendorMarketingFieldset, MARKETING_WHY_WE_ASK } from '../components/vendors/VendorMarketingFieldset.tsx';
import {
  GAS_ANSWER_REQUIRED_ERROR,
  GAS_ANSWER_SENTENCE,
  GAS_QUESTION,
  GAS_ROWS_SENTENCE,
  GAS_TABLE_LEGEND,
} from './vendor-gas-answer.ts';
import { INITIAL_STATE } from './vendor-register-form-initial-state.ts';
import { buildVendorRegistrationPayload } from './vendor-register-form-payload.ts';
import { loadVendorRegisterDraft, saveVendorRegisterDraft } from './vendor-register-draft.ts';
import { validateVendorRegisterFormClientSide } from './vendor-register-form-validation.ts';
import { humaniseFieldError } from './vendor-register-response.ts';
import { buildVendorOrderSummary } from './vendor-order-summary.ts';
import { buildVendorSubmission, validateVendorSubmissionInput } from './vendor-submissions.ts';
import { highestLegacyStaffCount, STAFF_COUNT_MAX, STAFF_COUNT_REQUIRED_ERROR } from './vendor-staff-count.ts';
import { VENDOR_CSV_HEADERS } from './vendor-submissions-csv.ts';

const GAS_ROW = { equipmentType: 'Burner', gasType: 'LPG', cylinderSize: '9kg', cylinderCount: '1' };
const BASE = {
  businessName: 'Cape Orchids',
  contactPersonName: 'Jo Grower',
  contactCellPhone: '+27821234567',
  contactEmail: 'jo@example.com',
  productDescription: 'Cattleya hybrids',
  physicalAddress: '1 Orchid Road, Stellenbosch',
  emergencyContactName: 'Sam Grower',
  emergencyContactCellPhone: '+27831234567',
  vendorCategory: ['orchids'],
  powerRequired: false,
  boothSize: 'single',
  staffCount: 2,
  bringsGasEquipment: false,
  paymentMethodsAccepted: [],
  wasteTypes: [],
  termsAccepted: true,
  signatureFullName: 'Jo Grower',
  storageRiskAcknowledged: false,
  tradingNameSameAsBusiness: false,
  postalAddressSameAsPhysical: false,
};
const ENTRY = { equipmentType: 'Burner', gasType: 'LPG', cylinderSize: '9kg', cylinderCount: 1 };

function panelHtml(state: typeof INITIAL_STATE, index: number): string {
  return renderToStaticMarkup(
    createElement(VendorRegisterStepPanels, {
      state,
      onFieldChange: () => {},
      disabled: false,
      summary: buildVendorOrderSummary(state, null),
      currentIndex: index,
      onGoToStep: () => {},
      banner: null,
    }),
  );
}

function clientErrors(patch: Partial<typeof INITIAL_STATE>): string[] {
  return validateVendorRegisterFormClientSide({ ...INITIAL_STATE, ...patch });
}

test('gas: the question is unanswered by default and must be answered', () => {
  assert.equal(INITIAL_STATE.bringsGasEquipment, '');
  const errors = clientErrors({});
  assert.ok(errors.some((e) => e.startsWith('bringsGasEquipment ')));
  assert.equal(humaniseFieldError('bringsGasEquipment is required and must be a boolean'), GAS_ANSWER_SENTENCE);
});

test('gas: Yes needs at least one row, No needs none', () => {
  const yesNoRows = clientErrors({ bringsGasEquipment: 'true', gasEquipmentEntries: [] });
  assert.ok(yesNoRows.some((e) => e.startsWith('gasEquipmentEntries ')));
  assert.equal(humaniseFieldError(yesNoRows.find((e) => e.startsWith('gasEquipmentEntries ')) ?? ''), GAS_ROWS_SENTENCE);
  const yesRows = clientErrors({ bringsGasEquipment: 'true', gasEquipmentEntries: [GAS_ROW] });
  assert.ok(!yesRows.some((e) => e.startsWith('gasEquipmentEntries ')));
  const no = clientErrors({ bringsGasEquipment: 'false' });
  assert.ok(!no.some((e) => e.startsWith('bringsGasEquipment ') || e.startsWith('gasEquipmentEntries ')));
});

test('gas: the payload sends rows only on Yes, an empty list on No, nothing when unanswered', () => {
  const rows = [GAS_ROW];
  const yes = buildVendorRegistrationPayload({ ...INITIAL_STATE, bringsGasEquipment: 'true', gasEquipmentEntries: rows }) as Record<string, unknown>;
  assert.equal(yes.bringsGasEquipment, true);
  assert.equal((yes.gasEquipmentEntries as unknown[]).length, 1);
  const no = buildVendorRegistrationPayload({ ...INITIAL_STATE, bringsGasEquipment: 'false', gasEquipmentEntries: rows }) as Record<string, unknown>;
  assert.equal(no.bringsGasEquipment, false);
  assert.deepEqual(no.gasEquipmentEntries, []);
  const none = buildVendorRegistrationPayload({ ...INITIAL_STATE, gasEquipmentEntries: rows }) as Record<string, unknown>;
  assert.equal(none.gasEquipmentEntries, undefined);
});

test('gas: the server refuses Yes with zero rows, accepts Yes with rows and No', () => {
  const refused = validateVendorSubmissionInput({ ...BASE, bringsGasEquipment: true, gasEquipmentEntries: [] });
  assert.ok(refused.errors.some((e) => e.startsWith('gasEquipmentEntries ')));
  const refusedMissing = validateVendorSubmissionInput({ ...BASE, bringsGasEquipment: true });
  const { bringsGasEquipment: _answer, ...noAnswer } = BASE;
  assert.ok(validateVendorSubmissionInput(noAnswer).errors.includes(GAS_ANSWER_REQUIRED_ERROR));
  assert.ok(validateVendorSubmissionInput({ ...BASE, bringsGasEquipment: null }).errors.includes(GAS_ANSWER_REQUIRED_ERROR));
  assert.ok(refusedMissing.errors.some((e) => e.startsWith('gasEquipmentEntries ')));
  assert.ok(validateVendorSubmissionInput({ ...BASE, bringsGasEquipment: true, gasEquipmentEntries: [ENTRY] }).valid);
  assert.ok(validateVendorSubmissionInput({ ...BASE, bringsGasEquipment: false, gasEquipmentEntries: [] }).valid);
});

test('gas: No with rows sent drops the rows; the answer is stored and never undefined', () => {
  const no = buildVendorSubmission({ ...BASE, bringsGasEquipment: false, gasEquipmentEntries: [ENTRY] } as never, new Date(0));
  assert.equal(no.bringsGasEquipment, false);
  assert.deepEqual(no.gasEquipmentEntries, []);
  const yes = buildVendorSubmission({ ...BASE, bringsGasEquipment: true, gasEquipmentEntries: [ENTRY] } as never, new Date(0));
  assert.equal(yes.bringsGasEquipment, true);
  assert.equal(yes.gasEquipmentEntries?.length, 1);
  const { bringsGasEquipment: _answer, ...stored } = BASE;
  const old = buildVendorSubmission(stored as never, new Date(0));
  assert.equal(old.bringsGasEquipment, null);
  assert.ok(!Object.values(old).some((v) => v === undefined));
});

test('gas: the heading and paragraphs stay either way; the table shows only on Yes', () => {
  const powerIndex = 5;
  const states = {
    unanswered: INITIAL_STATE,
    no: { ...INITIAL_STATE, bringsGasEquipment: 'false' as const },
    yes: { ...INITIAL_STATE, bringsGasEquipment: 'true' as const },
  };
  const html = Object.fromEntries(Object.entries(states).map(([k, s]) => [k, panelHtml(s, powerIndex)]));
  for (const page of Object.values(html)) {
    assert.ok(page.includes('Gas and oil cooking'), 'heading stays');
    assert.ok(page.includes(GAS_QUESTION.replace(/'/g, '&#x27;')) || page.includes(GAS_QUESTION));
  }
  assert.ok(!html.unanswered.includes(GAS_TABLE_LEGEND));
  assert.ok(!html.no.includes(GAS_TABLE_LEGEND));
  assert.ok(html.yes.includes(GAS_TABLE_LEGEND));
});

test('staff: one required number from 1 to 10 on the client', () => {
  const has = (patch: Partial<typeof INITIAL_STATE>) =>
    clientErrors(patch).some((e) => e.startsWith('staffCount '));
  assert.ok(has({ staffCount: '' }));
  assert.ok(has({ staffCount: '0' }));
  assert.ok(has({ staffCount: '11' }));
  assert.ok(has({ staffCount: '2.5' }));
  assert.ok(!has({ staffCount: '1' }));
  assert.ok(!has({ staffCount: String(STAFF_COUNT_MAX) }));
});

test('staff: the server caps staffCount at 1 to 10 from the shared constant', () => {
  for (const bad of [0, 11, -1, 2.5, '4']) {
    const result = validateVendorSubmissionInput({ ...BASE, staffCount: bad });
    assert.ok(result.errors.some((e) => e.startsWith('staffCount ')), `accepted ${String(bad)}`);
  }
  for (const good of [1, 5, STAFF_COUNT_MAX]) {
    assert.ok(validateVendorSubmissionInput({ ...BASE, staffCount: good }).valid, `refused ${good}`);
  }
  const { staffCount: _count, ...noCount } = BASE;
  assert.ok(validateVendorSubmissionInput(noCount).errors.includes(STAFF_COUNT_REQUIRED_ERROR));
  assert.ok(validateVendorSubmissionInput({ ...BASE, staffCount: null }).errors.includes(STAFF_COUNT_REQUIRED_ERROR));
  const built = buildVendorSubmission({ ...BASE, staffCount: 3 } as never, new Date(0));
  assert.equal(built.staffCount, 3);
  assert.equal(buildVendorSubmission(noCount as never, new Date(0)).staffCount, null);
});

test('staff: an old draft with per-day counts comes back as the highest, capped at 10', () => {
  assert.equal(highestLegacyStaffCount({ staffCountDay1: '3', staffCountDay2: '7', staffCountDay3: '' }), '7');
  assert.equal(highestLegacyStaffCount({ staffCountDay1: '25' }), '10');
  assert.equal(highestLegacyStaffCount({}), '');
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  saveVendorRegisterDraft(storage, 'k', { step: 3, state: { ...INITIAL_STATE } });
  const stored = JSON.parse([...store.values()][0] ?? '{}') as { state: Record<string, unknown> };
  delete stored.state.staffCount;
  stored.state.staffCountDay1 = '2';
  stored.state.staffCountBreakdownDay = '6';
  store.set([...store.keys()][0] ?? '', JSON.stringify(stored));
  assert.equal(loadVendorRegisterDraft(storage, 'k')?.state.staffCount, '6');
});

test('staff: the field is one number input with the entry-pass paragraph above it', () => {
  const logisticsIndex = 8;
  const html = panelHtml(INITIAL_STATE, logisticsIndex);
  const note = 'All staff will receive an entry pass for each day that they are working.';
  const at = html.indexOf(note);
  const field = html.indexOf('id="vendor-register-staffCount"');
  assert.ok(at >= 0 && field > at, 'paragraph sits above the field');
  assert.match(html, /How many staff\?/);
  assert.match(html, /<input[^>]*id="vendor-register-staffCount"[^>]*/);
  assert.ok(!html.includes('vendor-register-staffCountDay1'), 'the per-day table is gone');
});

test('staff: the CSV carries a Number of staff column', () => {
  assert.ok(VENDOR_CSV_HEADERS.includes('numberOfStaff'));
});

test('marketing: the "Why we ask" note renders above the two radios', () => {
  const html = renderToStaticMarkup(
    createElement(VendorMarketingFieldset, { state: INITIAL_STATE, onFieldChange: () => {}, disabled: false }),
  );
  const text = MARKETING_WHY_WE_ASK.replace(/'/g, '&#x27;');
  assert.ok(html.includes(text), 'note renders');
  assert.ok(html.indexOf(text) < html.indexOf('id="vendor-register-marketingPermission"'));
  assert.equal(
    MARKETING_WHY_WE_ASK,
    "Why we ask: if you say yes, we can promote your business in our posts on Facebook, Instagram and other social media, and in printed material for the show. If you say no, your business is still listed on the show website's vendor page, but nothing more.",
  );
});

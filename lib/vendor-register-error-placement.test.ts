import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { VendorContactFieldset } from '../components/vendors/VendorContactFieldset';
import { VendorElectricalEquipmentTable } from '../components/vendors/VendorElectricalEquipmentTable';
import { VendorGasEquipmentTable } from '../components/vendors/VendorGasEquipmentTable';
import { VendorRegisterStepPanels } from '../components/vendors/VendorRegisterStepPanels';
import { VendorFieldErrorsContext } from '../components/vendors/VendorFieldErrorsContext';
import { BIO_WORD_COUNT_ERROR } from './vendor-bio';
import { buildVendorOrderSummary } from './vendor-order-summary';
import { INITIAL_STATE } from './vendor-register-form-initial-state';
import {
  placeVendorRegisterErrors,
  rawErrorKey,
  vendorRegisterErrorTarget,
  withoutEditedFields,
} from './vendor-register-field-errors';
import type { VendorRegisterFormState } from './vendor-register-form-payload';

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

/**
 * Every error key the client validator and the server validator can produce, read from their
 * source: the first word of each literal errors.push(...) message, and the field-name argument of
 * each validator helper call (requireNonEmptyString(record, 'x', ...), validatePositiveInteger(
 * row.x, 'x', ...), ...). Plus the shared bio message and the client's staff-count label table.
 */
function reportedKeys(): Set<string> {
  const keys = new Set<string>([rawErrorKey(BIO_WORD_COUNT_ERROR)]);
  const helperCall =
    /\b(?:requireNonEmptyString|validateOptionalNonNegativeInteger|validateOptionalStringMaxLength|validateOptionalPhone|validateOptionalPattern|validateOptionalBoolean|validatePositiveInteger)\(\s*[\w.]+,\s*'(\w+)'/g;
  const pushed = /errors\.push\(\s*[`']([\w$\[\]{}]+)[ `']/g;
  const labelled = /label: '(\w+)'/g;
  const listed = /errors: \['(\w+) /g;
  for (const file of ['./vendor-submissions.ts', './vendor-register-form-validation.ts']) {
    const text = source(file);
    for (const pattern of [helperCall, pushed, labelled, listed]) {
      for (const match of text.matchAll(pattern)) {
        const key = rawErrorKey(match[1].replace('${index}', '0'));
        // "${field}" / "${label}" are the helpers' own parameters, not keys.
        if (!key.includes('$')) keys.add(key);
      }
    }
  }
  return keys;
}

// Keys no place on the registration form carries (level 4, the summary alone): server-only keys
// for legacy fields the form no longer sends or renders, and the whole-body check.
const SUMMARY_ONLY_KEYS = [
  'boothCount',
  // The retired per-day staff counts: the server still checks them on old records only.
  'staffCountSetupDay',
  'staffCountDay1',
  'staffCountDay2',
  'staffCountDay3',
  'staffCountBreakdownDay',
  'carRegistrationNumber',
  'deliveryVanRegistrationNumber',
  'electricalEquipmentContinuousDetails',
  'electricalEquipmentContinuousOperation',
  'electricalEquipmentList',
  'electricalLoad',
  'exhibitorPassesCount',
  'exhibitorPassesRequired',
  'foodCookingOnSite',
  'foodPreparationOnSite',
  'gasCylinderCount',
  'gasCylinderSize',
  'gasEquipmentType',
  'gasFuelType',
  'gasOrHeatEquipmentUsed',
  'gasSafetyInformation',
  'hasPublicLiabilityInsurance',
  'importCountryOfOrigin',
  'input',
  'livePlantTypes',
  'livePlantTypesOther',
  'loadInSlot',
  'otherVehicleDescription',
  'otherVehicleRegistrationNumber',
  'panelVanRegistrationNumber',
  'plantsImportedForEvent',
  'productLiabilityInsuranceStatus',
  'sellsLivePlants',
  'socialMediaHandle',
  'specialWasteRequirements',
  'staffPerDay',
  'suvBakkieRegistrationNumber',
  'trailerAttached',
  'trailerRegistrationNumber',
  'truckRegistrationNumber',
  'vehicleHeight',
  'vehicleLength',
  'vehicleRegistrations',
  // No longer asked on the form (10 Dec usability redesign); the server still validates it.
  'paymentReference',
];

test('the enumeration finds the keys the validators produce', () => {
  const keys = reportedKeys();
  for (const expected of [
    'businessName',
    'termsAccepted',
    'boothSize',
    'quantity',
    'cylinderCount',
    'electricalEquipmentEntries',
    'gasEquipmentEntries',
    'staffCountDay1',
    'bio',
    'input',
  ]) {
    assert.ok(keys.has(expected), `enumeration missed ${expected}`);
  }
  assert.ok(keys.size > 60, `only ${keys.size} keys found`);
});

test('every reported key lands on a field or a table, or is listed as summary-only', () => {
  const summaryOnly: string[] = [];
  for (const key of reportedKeys()) {
    if (vendorRegisterErrorTarget(key).kind === 'summary') summaryOnly.push(key);
  }
  assert.deepEqual(summaryOnly.sort(), [...SUMMARY_ONLY_KEYS].sort());
});

test('table cell keys land on their table, never on a row', () => {
  for (const key of ['equipment', 'quantity', 'wattage', 'runningTimePerDay']) {
    assert.deepEqual(vendorRegisterErrorTarget(key), {
      kind: 'table',
      id: 'electricalEquipmentEntries',
    });
  }
  for (const key of ['equipmentType', 'gasType', 'cylinderSize', 'cylinderCount']) {
    assert.deepEqual(vendorRegisterErrorTarget(key), { kind: 'table', id: 'gasEquipmentEntries' });
  }
  assert.deepEqual(vendorRegisterErrorTarget(rawErrorKey('gasEquipmentEntries[2] must be an object')), {
    kind: 'table',
    id: 'gasEquipmentEntries',
  });
});

test('placing errors keeps the summary-only messages out of the placed map', () => {
  const { placed, unplaced } = placeVendorRegisterErrors([
    'quantity is required and must be a positive integer',
    'equipment is required and must be a non-empty string',
    'quantity is required and must be a positive integer',
    'input must be an object',
  ]);
  assert.equal(placed.get('electricalEquipmentEntries'), 'Quantity is required. Equipment is required.');
  assert.deepEqual(unplaced, ['input must be an object']);
});

// By construction on the page: every key placed on a field or table must find an element that
// shows it, in a form with every conditional field open.
test('every placed key is shown by a rendered element', () => {
  const open: VendorRegisterFormState = {
    ...INITIAL_STATE,
    tradingNameSameAsBusiness: false,
    businessEntityType: 'other',
    postalAddressSameAsPhysical: false,
    vatRegistered: 'true',
    citesListedSpecies: 'true',
    adjacentBoothRequested: 'true',
    wastewaterDrainageRequired: 'true',
    waterRequired: 'true',
    powerRequired: 'true',
    bringsGasEquipment: 'true',
    vendorCategory: ['food-beverage-retailer', 'other'],
    wasteTypes: ['other'],
    electricalEquipmentEntries: [{ equipment: '', quantity: '', wattage: '', runningTimePerDay: '' }],
    gasEquipmentEntries: [{ equipmentType: '', gasType: '', cylinderSize: '', cylinderCount: '' }],
  };
  const placeable = Object.keys(INITIAL_STATE);
  const errors = new Map(placeable.map((key) => [key, `error for ${key}`]));
  // All four step panels stay mounted, so one render covers every field of the form.
  const html = renderToStaticMarkup(
    createElement(
      VendorFieldErrorsContext.Provider,
      { value: errors },
      createElement(VendorRegisterStepPanels, {
        state: open,
        onFieldChange: () => {},
        disabled: false,
        summary: buildVendorOrderSummary(open, null),
        currentIndex: 0,
        onGoToStep: () => {},
        banner: null,
      }),
    ),
  );
  const missing = placeable.filter(
    (key) => vendorRegisterErrorTarget(key).kind !== 'summary' && !html.includes(`id="vendor-register-${key}-error"`),
  );
  assert.deepEqual(missing, []);
});

test('a table with an error marks the group and its inputs, and without one marks nothing', () => {
  const rows = [{ equipment: '', quantity: '', wattage: '', runningTimePerDay: '' }];
  const render = (errors: Map<string, string>) =>
    renderToStaticMarkup(
      createElement(
        VendorFieldErrorsContext.Provider,
        { value: errors },
        createElement(VendorElectricalEquipmentTable, {
          value: rows,
          onChange: () => {},
          disabled: false,
        }),
      ),
    );
  const marked = render(new Map([['electricalEquipmentEntries', 'Quantity is required.']]));
  assert.match(marked, /<fieldset[^>]*aria-invalid="true"[^>]*aria-describedby="vendor-register-electricalEquipmentEntries-error"/);
  assert.match(marked, /<p id="vendor-register-electricalEquipmentEntries-error"[^>]*>Quantity is required\.<\/p>/);
  const clean = render(new Map());
  assert.doesNotMatch(clean, /aria-invalid|aria-describedby|-error"/);
});

// Wherever an input is described by an error it is also aria-invalid, and neither without one.
function inputTags(html: string): string[] {
  return html.match(/<input\b[^>]*>/g) ?? [];
}

test('table inputs carry aria-invalid together with aria-describedby', () => {
  const tables = [
    ['electricalEquipmentEntries', VendorElectricalEquipmentTable, { equipment: '', quantity: '', wattage: '', runningTimePerDay: '' }],
    ['gasEquipmentEntries', VendorGasEquipmentTable, { equipmentType: '', gasType: '', cylinderSize: '', cylinderCount: '' }],
  ] as const;
  for (const [key, table, row] of tables) {
    const render = (errors: Map<string, string>) =>
      renderToStaticMarkup(
        createElement(
          VendorFieldErrorsContext.Provider,
          { value: errors },
          createElement(table as typeof VendorElectricalEquipmentTable, {
            value: [row as never],
            onChange: () => {},
            disabled: false,
          }),
        ),
      );
    const marked = inputTags(render(new Map([[key, 'Required.']])));
    assert.equal(marked.length, 4, key);
    for (const tag of marked) {
      assert.match(tag, /aria-invalid="true"/, key);
      assert.match(tag, new RegExp(`aria-describedby="vendor-register-${key}-error"`), key);
    }
    for (const tag of inputTags(render(new Map()))) {
      assert.doesNotMatch(tag, /aria-invalid|aria-describedby/, key);
    }
  }
});

// The marks are a pure function of the summary's error list (G17 round 2).
const SUMMARY_LIST = [
  'wattage is required and must be a non-empty string',
  'runningTimePerDay is required and must be a non-empty string',
];

test('two table errors in the summary give one table line carrying both', () => {
  const { placed, unplaced } = placeVendorRegisterErrors(SUMMARY_LIST);
  assert.deepEqual([...placed.keys()], ['electricalEquipmentEntries']);
  assert.deepEqual(unplaced, []);
  const line = placed.get('electricalEquipmentEntries') ?? '';
  assert.match(line, /Wattage is required\./);
  assert.match(line, /Running time per day is required\./);
});

test('an edited field drops out of the marks; the others stay', () => {
  const { placed } = placeVendorRegisterErrors([
    'businessName is required and must be a non-empty string',
    ...SUMMARY_LIST,
  ]);
  assert.deepEqual([...withoutEditedFields(placed, new Set()).keys()], [...placed.keys()]);
  const afterName = withoutEditedFields(placed, new Set(['businessName']));
  assert.deepEqual([...afterName.keys()], ['electricalEquipmentEntries']);
  const afterTable = withoutEditedFields(placed, new Set(['electricalEquipmentEntries']));
  assert.deepEqual([...afterTable.keys()], ['businessName']);
  const form = source('../components/vendors/VendorRegisterForm.tsx');
  assert.match(form, /withoutEditedFields\(/);
  assert.match(form, /placeVendorRegisterErrors\(descriptor\.fieldErrors\)/);
});

test('an empty summary list gives no marks and no aria attributes', () => {
  const { placed, unplaced } = placeVendorRegisterErrors([]);
  assert.equal(placed.size, 0);
  assert.deepEqual(unplaced, []);
  const html = renderToStaticMarkup(
    createElement(
      VendorFieldErrorsContext.Provider,
      { value: placed },
      createElement(VendorContactFieldset, {
        state: INITIAL_STATE,
        onFieldChange: () => {},
        disabled: false,
      }),
    ),
  );
  assert.doesNotMatch(html, /aria-invalid|aria-describedby|-error"/);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { VendorAddressFields } from '../components/vendors/VendorAddressFields';
import {
  composeVendorAddress,
  EMPTY_VENDOR_ADDRESS,
  validateVendorAddressParts,
  vendorAddressFromLegacyText,
} from './vendor-address';
import {
  loadVendorRegisterDraft,
  saveVendorRegisterDraft,
  VENDOR_REGISTER_DRAFT_PREFIX,
} from './vendor-register-draft';
import { INITIAL_STATE } from './vendor-register-form-initial-state';
import { buildVendorRegistrationPayload } from './vendor-register-form-payload';
import { buildVendorSubmission, validateVendorSubmissionInput } from './vendor-submissions';

const KEY = 'abcdef0123456789';
const PARTS = {
  street: '12 Protea Road',
  line2: 'Unit 4',
  suburb: 'Newlands',
  city: 'Cape Town',
  province: 'Western Cape',
  postalCode: '7700',
};

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

function render(prefix: 'physicalAddress' | 'postalAddress', inSouthAfrica: boolean): string {
  return renderToStaticMarkup(
    createElement(VendorAddressFields, {
      prefix,
      legend: 'Heading',
      streetLabel: 'Street address',
      value: { ...EMPTY_VENDOR_ADDRESS },
      onChange: () => undefined,
      disabled: false,
      required: prefix === 'physicalAddress',
      inSouthAfrica,
    }),
  );
}

function tokenOf(html: string, name: string): string | null {
  const tag = html.match(new RegExp(`<(?:input|select)[^>]*name="${name}"[^>]*>`));
  return tag?.[0].match(/autoComplete="([^"]*)"|autocomplete="([^"]*)"/i)?.[1] ?? null;
}

test('each physical address field carries its own section-physical token', () => {
  const html = render('physicalAddress', true);
  assert.equal(tokenOf(html, 'physicalAddressStreet'), 'section-physical address-line1');
  assert.equal(tokenOf(html, 'physicalAddressLine2'), 'section-physical address-line2');
  assert.equal(tokenOf(html, 'physicalAddressSuburb'), 'section-physical address-level3');
  assert.equal(tokenOf(html, 'physicalAddressCity'), 'section-physical address-level2');
  assert.equal(tokenOf(html, 'physicalAddressProvince'), 'section-physical address-level1');
  assert.equal(tokenOf(html, 'physicalAddressPostalCode'), 'section-physical postal-code');
});

test('the postal address uses section-postal, and Province becomes free text outside South Africa', () => {
  const sa = render('postalAddress', true);
  assert.equal(tokenOf(sa, 'postalAddressStreet'), 'section-postal address-line1');
  assert.match(sa, /<select[^>]*name="postalAddressProvince"/);
  const abroad = render('postalAddress', false);
  assert.match(abroad, /<input[^>]*name="postalAddressProvince"/);
  assert.equal(tokenOf(abroad, 'postalAddressProvince'), 'section-postal address-level1');
});

test('the composed address is the parts, one per line, blanks left out', () => {
  assert.equal(
    composeVendorAddress(PARTS),
    '12 Protea Road\nUnit 4\nNewlands\nCape Town\nWestern Cape\n7700',
  );
  assert.equal(composeVendorAddress({ ...PARTS, line2: '', province: '' }),
    '12 Protea Road\nNewlands\nCape Town\n7700');
});

test('a draft saved with one address string restores it into Street', () => {
  const storage = memoryStorage();
  const { physicalAddressParts: _a, postalAddressParts: _b, ...rest } = INITIAL_STATE;
  storage.setItem(
    `${VENDOR_REGISTER_DRAFT_PREFIX}${KEY}`,
    JSON.stringify({
      v: 4,
      savedAt: Date.now(),
      step: 1,
      state: { ...rest, physicalAddress: '1 Orchid Road\nStellenbosch', postalAddress: 'PO Box 9' },
    }),
  );
  const draft = loadVendorRegisterDraft(storage, KEY);
  assert.ok(draft);
  assert.deepEqual(draft.state.physicalAddressParts, vendorAddressFromLegacyText('1 Orchid Road\nStellenbosch'));
  assert.equal(draft.state.physicalAddressParts.street, '1 Orchid Road, Stellenbosch');
  assert.equal(draft.state.postalAddressParts.street, 'PO Box 9');
});

test('a draft saved with parts comes back with the same parts', () => {
  const storage = memoryStorage();
  saveVendorRegisterDraft(storage, KEY, {
    step: 1,
    state: { ...INITIAL_STATE, physicalAddressParts: { ...PARTS } },
  });
  assert.deepEqual(loadVendorRegisterDraft(storage, KEY)?.state.physicalAddressParts, PARTS);
});

test('same-as-physical sends no postal address and the server stores none', () => {
  const state = {
    ...INITIAL_STATE,
    physicalAddressParts: { ...PARTS },
    postalAddressParts: { ...PARTS, street: 'Should not be sent' },
    postalAddressSameAsPhysical: true,
  };
  const payload = buildVendorRegistrationPayload(state) as Record<string, unknown>;
  assert.equal(payload.postalAddressParts, undefined);
  assert.equal(payload.postalAddress, undefined);
  assert.equal(payload.physicalAddress, composeVendorAddress(PARTS));
});

test('the server rebuilds the composed string from the parts', () => {
  const state = {
    ...INITIAL_STATE,
    physicalAddressParts: { ...PARTS },
    postalAddressParts: { ...EMPTY_VENDOR_ADDRESS, street: 'PO Box 9', city: 'Paarl', postalCode: '7646' },
  };
  const payload = {
    ...(buildVendorRegistrationPayload(state) as Record<string, unknown>),
    physicalAddress: 'tampered',
  };
  const built = buildVendorSubmission(payload as never, new Date(0));
  assert.equal(built.physicalAddress, composeVendorAddress(PARTS));
  assert.equal(built.postalAddress, 'PO Box 9\nPaarl\n7646');
  assert.ok(!Object.values(built).some((v) => v === undefined), 'no undefined values reach Firestore');
});

test('South African validation: street, suburb or city, and a 4-digit code; the rest optional', () => {
  const sa = { inSouthAfrica: true, required: true };
  assert.deepEqual(validateVendorAddressParts('physicalAddress', PARTS, sa), []);
  assert.ok(validateVendorAddressParts('physicalAddress', { ...PARTS, street: '' }, sa).length > 0);
  assert.ok(validateVendorAddressParts('physicalAddress', { ...PARTS, postalCode: '77' }, sa).length > 0);
  const minimal = { ...EMPTY_VENDOR_ADDRESS, street: '1 Road', city: 'Paarl', postalCode: '7646' };
  assert.deepEqual(validateVendorAddressParts('physicalAddress', minimal, sa), []);
  assert.deepEqual(
    validateVendorAddressParts('postalAddress', { ...EMPTY_VENDOR_ADDRESS }, { inSouthAfrica: true, required: false }),
    [],
  );
  const bad = validateVendorSubmissionInput({ physicalAddressParts: { ...PARTS, postalCode: '77' }, countryOfBusinessRegistration: 'South Africa' });
  assert.ok(bad.errors.some((e) => e.startsWith('physicalAddressPostalCode')), 'the server refuses a short code');
});

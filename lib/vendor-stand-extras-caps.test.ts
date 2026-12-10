import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveVendorOrderCharge } from './vendor-order-charge.ts';
import { INITIAL_STATE } from './vendor-register-form-initial-state.ts';
import { liveStandCapErrors } from './vendor-register-field-errors.ts';
import { validateVendorRegisterFormClientSide } from './vendor-register-form-validation.ts';
import { humaniseFieldError } from './vendor-register-response.ts';
import {
  VENDOR_STAND_EXTRAS_CAPS,
  vendorExtraCap,
  vendorExtraCapHint,
  type VendorStandSizeWord,
} from './vendor-stand-extras-caps.ts';
import { validateVendorSubmissionInput } from './vendor-submissions.ts';

const SIZES: readonly VendorStandSizeWord[] = ['single', 'double', 'triple'];
const NOW = new Date('2027-01-01T00:00:00Z');
const CUTOFF = '2027-03-01T00:00:00Z';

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

test('the caps are the agreed numbers', () => {
  assert.deepEqual(VENDOR_STAND_EXTRAS_CAPS, {
    single: { tables: 2, chairs: 6 },
    double: { tables: 3, chairs: 9 },
    triple: { tables: 4, chairs: 12 },
  });
});

test('the drop-downs offer None up to the cap for the chosen size, Triple when none is chosen', () => {
  assert.equal(vendorExtraCap('single', 'tables'), 2);
  assert.equal(vendorExtraCap('double', 'chairs'), 9);
  assert.equal(vendorExtraCap('triple', 'tables'), 4);
  assert.equal(vendorExtraCap('', 'chairs'), 12);
  assert.equal(vendorExtraCapHint('single', 'tables'), 'Up to 2 on a single stand');
  assert.equal(vendorExtraCapHint('', 'tables'), null);
});

test('the server accepts the cap and refuses one more, for each size', () => {
  for (const size of SIZES) {
    const caps = VENDOR_STAND_EXTRAS_CAPS[size];
    const atCap = validateVendorSubmissionInput({
      ...BASE,
      boothSize: size,
      tableCount: caps.tables,
      chairCount: caps.chairs,
    });
    assert.ok(atCap.valid, `${size}: ${atCap.errors.join('|')}`);
    const tables = validateVendorSubmissionInput({
      ...BASE,
      boothSize: size,
      tableCount: caps.tables + 1,
    });
    assert.ok(tables.errors.some((e) => e.startsWith('tableCount ')), `${size} tables`);
    const chairs = validateVendorSubmissionInput({
      ...BASE,
      boothSize: size,
      chairCount: caps.chairs + 1,
    });
    assert.ok(chairs.errors.some((e) => e.startsWith('chairCount ')), `${size} chairs`);
  }
});

test('chairs are capped by the stand, not by the tables ordered', () => {
  const result = validateVendorSubmissionInput({
    ...BASE,
    boothSize: 'single',
    tableCount: 0,
    chairCount: 6,
  });
  assert.ok(result.valid, result.errors.join('|'));
});

test('the over-cap sentence reads plainly', () => {
  const single = validateVendorSubmissionInput({ ...BASE, boothSize: 'single', tableCount: 3 });
  const tables = single.errors.find((e) => e.startsWith('tableCount '));
  assert.equal(humaniseFieldError(tables ?? ''), 'A single stand has room for up to 2 tables.');
  const double = validateVendorSubmissionInput({ ...BASE, boothSize: 'double', chairCount: 10 });
  const chairs = double.errors.find((e) => e.startsWith('chairCount '));
  assert.equal(humaniseFieldError(chairs ?? ''), 'A double stand has room for up to 9 chairs.');
});

test('choosing a smaller stand shows the error at once and leaves the number alone', () => {
  const state = { ...INITIAL_STATE, boothSize: 'triple', tableCount: '4', chairCount: '12' };
  assert.equal(liveStandCapErrors(state).size, 0);
  const downgraded = { ...state, boothSize: 'single' };
  const live = liveStandCapErrors(downgraded);
  assert.equal(live.get('tableCount'), 'A single stand has room for up to 2 tables.');
  assert.equal(live.get('chairCount'), 'A single stand has room for up to 6 chairs.');
  assert.equal(downgraded.tableCount, '4');
  const client = validateVendorRegisterFormClientSide(downgraded);
  assert.ok(client.some((e) => e.startsWith('tableCount ')));
});

test('a stored sizeless order is charged as stored, never refused for its counts', () => {
  const charge = (counts: Record<string, number>) =>
    resolveVendorOrderCharge({
      submission: counts,
      requestedBoothSize: 2,
      now: NOW,
      cutoffIso: CUTOFF,
    });
  assert.equal(charge({ tableCount: 4, chairCount: 12 }).ok, true);
  const six = charge({ tableCount: 6 });
  assert.equal(six.ok, true);
  assert.notDeepEqual(six, { ok: false, reason: 'order-invalid' });
  assert.equal(charge({ chairCount: 50 }).ok, true);
});

test('an order already stored with a size is charged as stored', () => {
  const result = resolveVendorOrderCharge({
    submission: { boothSize: 'single', tableCount: 50, chairCount: 50 },
    requestedBoothSize: null,
    now: NOW,
    cutoffIso: CUTOFF,
  });
  assert.equal(result.ok, true);
});

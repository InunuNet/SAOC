import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { decideReopen } from './vendor-code-reissue.ts';
import {
  mapStoredSubmissionToFormState,
  withLockedEditValues,
  withoutLockedFieldErrors,
} from './vendor-register-edit-prefill.ts';
import {
  verifyVendorRegistrationCode,
  type VendorRegistrationCodeCandidate,
} from './vendor-registration-code.ts';
import { buildVendorRegistrationPayload } from './vendor-register-form-payload.ts';
import { handleVendorRegistrationEdit, type VendorEditHandlerDeps } from './vendor-registration-edit-handler.ts';
import {
  buildVendorEditPatch,
  claimEditWindow,
  isEditWindowOpen,
  VENDOR_EDIT_PATCHABLE_KEYS,
} from './vendor-registration-edit.ts';
import { buildVendorSubmission, validateVendorSubmissionInput } from './vendor-submissions.ts';

const NOW = new Date('2026-12-12T10:00:00Z');
const EARLIER = new Date('2026-12-10T10:00:00Z');
const DELETE = Symbol('delete');

const BASE = {
  businessName: 'Cape Orchids',
  contactPersonName: 'Jo Grower',
  contactCellPhone: '+27821234567',
  contactEmail: 'jo@example.com',
  productDescription: 'Cattleya hybrids',
  physicalAddress: '1 Orchid Road, Stellenbosch',
  physicalAddressParts: {
    street: '1 Orchid Road',
    line2: '',
    suburb: '',
    city: 'Stellenbosch',
    province: 'Western Cape',
    postalCode: '7600',
  },
  emergencyContactName: 'Sam Grower',
  emergencyContactCellPhone: '+27831234567',
  vendorCategory: ['orchids'],
  powerRequired: false,
  boothSize: 'double',
  tableCount: 2,
  chairCount: 2,
  staffCount: 2,
  bringsGasEquipment: false,
  paymentMethodsAccepted: [],
  wasteTypes: [],
  termsAccepted: true,
  signatureFullName: 'Jo Grower',
  storageRiskAcknowledged: false,
  tradingNameSameAsBusiness: false,
  postalAddressSameAsPhysical: true,
  countryOfBusinessRegistration: 'South Africa',
};

function storedDoc(): Record<string, unknown> {
  assert.equal(validateVendorSubmissionInput(BASE).valid, true);
  return { ...buildVendorSubmission(BASE as never, EARLIER), paymentStatus: 'paid' };
}

function openApplication(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'approved',
    registrationTokenConsumedAt: EARLIER,
    registrationCodeGeneration: 3,
    editReopenedAt: NOW,
    editCompletedAt: null,
    ...overrides,
  };
}

interface Recorded {
  updates: Array<{ id: string; patch: Record<string, unknown> }>;
  notices: string[][];
}

function makeDeps(stored: Record<string, unknown>, recorded: Recorded): VendorEditHandlerDeps {
  return {
    now: NOW,
    stored: { id: 'sub1', data: stored },
    deleteMarker: DELETE,
    historyUnion: (entry) => ({ union: entry }),
    attachMarketingAssets: async () => ({ ok: true, patch: {}, promotedPaths: [] }),
    discardAssets: async () => {},
    update: async (id, patch) => {
      recorded.updates.push({ id, patch });
    },
    sendAdminNotice: async (input) => {
      recorded.notices.push(input.changedFields);
    },
    onEmailError: () => {},
  };
}

function payloadFor(overrides: Record<string, unknown>): Record<string, unknown> {
  const original = buildVendorRegistrationPayload(
    mapStoredSubmissionToFormState(storedDoc()),
  ) as Record<string, unknown>;
  return { ...original, ...overrides };
}

test('decideReopen refuses a vendor who has not registered', () => {
  const result = decideReopen({ status: 'approved' }, {});
  assert.equal(result.ok, false);
});

test('decideReopen refuses an application that is not approved', () => {
  const result = decideReopen({ status: 'pending', registrationTokenConsumedAt: EARLIER }, {});
  assert.equal(result.ok, false);
});

test('decideReopen allows an approved, registered vendor and returns the patch', () => {
  const patch = { editReopenedAt: NOW };
  const result = decideReopen({ status: 'approved', registrationTokenConsumedAt: EARLIER }, patch);
  assert.deepEqual(result, { ok: true, patch });
});

test('isEditWindowOpen: open only for the reopened generation, once', () => {
  assert.equal(isEditWindowOpen(openApplication(), 3), true);
  assert.equal(isEditWindowOpen(undefined, 3), false);
  assert.equal(isEditWindowOpen(openApplication({ status: 'pending' }), 3), false);
  assert.equal(isEditWindowOpen(openApplication({ registrationTokenConsumedAt: null }), 3), false);
  assert.equal(isEditWindowOpen(openApplication({ editReopenedAt: undefined }), 3), false);
  assert.equal(isEditWindowOpen(openApplication(), 2), false, 'a superseded generation');
  assert.equal(isEditWindowOpen(openApplication({ editCompletedAt: NOW }), 3), false, 'already used');
  assert.equal(
    isEditWindowOpen(openApplication({ editCompletedAt: EARLIER }), 3),
    true,
    'a completion older than the reopening does not close it',
  );
});

test('claimEditWindow lets exactly one submit win', async () => {
  let data: Record<string, unknown> = openApplication();
  const ref = {};
  const db = {
    runTransaction: async <T>(
      run: (transaction: {
        get(r: unknown): Promise<{ exists: boolean; data(): Record<string, unknown> }>;
        update(r: unknown, patch: Record<string, unknown>): void;
      }) => Promise<T>,
    ): Promise<T> =>
      run({
        get: async () => ({ exists: true, data: () => data }),
        update: (_r, patch) => {
          data = { ...data, ...patch };
        },
      }),
  };
  const first = await claimEditWindow(db as never, ref as never, {
    expectedGeneration: 3,
    completedAt: new Date(NOW.getTime() + 1000),
  });
  const second = await claimEditWindow(db as never, ref as never, {
    expectedGeneration: 3,
    completedAt: new Date(NOW.getTime() + 2000),
  });
  assert.equal(first, true);
  assert.equal(second, false);
});

test('claimEditWindow refuses a superseded generation', async () => {
  const db = {
    runTransaction: async <T>(
      run: (transaction: {
        get(r: unknown): Promise<{ exists: boolean; data(): Record<string, unknown> }>;
        update(r: unknown, patch: Record<string, unknown>): void;
      }) => Promise<T>,
    ): Promise<T> =>
      run({
        get: async () => ({ exists: true, data: () => openApplication({ registrationCodeGeneration: 4 }) }),
        update: () => assert.fail('must not write'),
      }),
  };
  const won = await claimEditWindow(db as never, {} as never, { expectedGeneration: 3, completedAt: NOW });
  assert.equal(won, false);
});

test('the stored registration round-trips through the form and the payload builder', () => {
  const stored = storedDoc();
  const state = mapStoredSubmissionToFormState(stored);
  const payload = buildVendorRegistrationPayload(state) as Record<string, unknown>;
  assert.equal(validateVendorSubmissionInput(payload).valid, true);
  const { patch, changedFields } = buildVendorEditPatch(
    stored,
    buildVendorSubmission(payload as never, NOW) as Record<string, unknown>,
    DELETE,
  );
  assert.deepEqual(changedFields, []);
  assert.deepEqual(patch, {});
});

test('buildVendorEditPatch lists changed field names only', () => {
  const stored = storedDoc();
  const built = buildVendorSubmission(
    { ...BASE, productDescription: 'Phalaenopsis', contactCellPhone: '+27829999999' } as never,
    NOW,
  ) as Record<string, unknown>;
  const { patch, changedFields } = buildVendorEditPatch(stored, built, DELETE);
  assert.deepEqual([...changedFields].sort(), ['contactCellPhone', 'productDescription']);
  assert.equal(patch.productDescription, 'Phalaenopsis');
});

test('the patchable keys never include locked, payment or status fields', () => {
  for (const key of [
    'boothSize', 'tableCount', 'chairCount', 'bringsGasEquipment', 'gasEquipmentEntries',
    'paymentStatus', 'status', 'applicationId', 'deployEnv', 'marketingAssets',
  ]) {
    assert.equal(VENDOR_EDIT_PATCHABLE_KEYS.includes(key), false, key);
  }
});

test('withLockedEditValues restores the original locked answers', () => {
  const original = mapStoredSubmissionToFormState(storedDoc());
  const tampered = { ...original, boothSize: 'triple', tableCount: '9', bringsGasEquipment: 'true' as const };
  const fixed = withLockedEditValues(tampered, original);
  assert.equal(fixed.boothSize, 'double');
  assert.equal(fixed.tableCount, original.tableCount);
  assert.equal(fixed.bringsGasEquipment, original.bringsGasEquipment);
});

test('an edit updates the submission in place and ignores locked fields in the request', async () => {
  const recorded: Recorded = { updates: [], notices: [] };
  const result = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Phalaenopsis', boothSize: 'triple', tableCount: 9, chairCount: 9 }),
    makeDeps(storedDoc(), recorded),
  );
  assert.equal(result.status, 200);
  assert.equal(recorded.updates.length, 1);
  const { id, patch } = recorded.updates[0];
  assert.equal(id, 'sub1');
  assert.equal(patch.productDescription, 'Phalaenopsis');
  for (const key of ['boothSize', 'tableCount', 'chairCount', 'paymentStatus', 'status', 'deployEnv']) {
    assert.equal(key in patch, false, `${key} must not be written`);
  }
  assert.deepEqual(recorded.notices, [['productDescription']]);
  const history = patch.editHistory as { union: { changedFields: string[] } };
  assert.deepEqual(history.union.changedFields, ['productDescription']);
});

test('an edit with nothing changed writes nothing and sends no notice', async () => {
  const recorded: Recorded = { updates: [], notices: [] };
  const result = await handleVendorRegistrationEdit(payloadFor({}), makeDeps(storedDoc(), recorded));
  assert.equal(result.status, 200);
  assert.equal(recorded.updates.length, 0);
  assert.equal(recorded.notices.length, 0);
});

test('an invalid edit is refused with field errors and nothing is written', async () => {
  const recorded: Recorded = { updates: [], notices: [] };
  const result = await handleVendorRegistrationEdit(
    payloadFor({ contactEmail: 'not-an-email' }),
    makeDeps(storedDoc(), recorded),
  );
  assert.equal(result.status, 400);
  assert.equal(recorded.updates.length, 0);
});

test('a failed write returns 500 and sends no notice', async () => {
  const recorded: Recorded = { updates: [], notices: [] };
  const deps = makeDeps(storedDoc(), recorded);
  deps.update = async () => {
    throw new Error('boom');
  };
  const result = await handleVendorRegistrationEdit(payloadFor({ productDescription: 'X' }), deps);
  assert.equal(result.status, 500);
  assert.equal(recorded.notices.length, 0);
});

function legacyGasStoredDoc(): Record<string, unknown> {
  const stored = storedDoc();
  stored.bringsGasEquipment = null;
  delete stored.gasEquipmentEntries;
  return stored;
}

test('a registration whose gas question was never answered can still be corrected', async () => {
  const recorded: Recorded = { updates: [], notices: [] };
  const result = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Phalaenopsis' }),
    makeDeps(legacyGasStoredDoc(), recorded),
  );
  assert.equal(result.status, 200);
  assert.equal(recorded.updates.length, 1);
  const { patch } = recorded.updates[0];
  assert.equal(patch.productDescription, 'Phalaenopsis');
  assert.equal('bringsGasEquipment' in patch, false);
  assert.equal('gasEquipmentEntries' in patch, false);
});

test('a legacy-gas edit still refuses an error in a field the vendor can change', async () => {
  const recorded: Recorded = { updates: [], notices: [] };
  const result = await handleVendorRegistrationEdit(
    payloadFor({ contactEmail: 'not-an-email' }),
    makeDeps(legacyGasStoredDoc(), recorded),
  );
  assert.equal(result.status, 400);
  assert.equal(recorded.updates.length, 0);
});

test('a request cannot answer the gas question on an edit: locked values stay as stored', async () => {
  const recorded: Recorded = { updates: [], notices: [] };
  const result = await handleVendorRegistrationEdit(
    payloadFor({ bringsGasEquipment: true, gasEquipmentEntries: [{ equipmentType: 'Stove' }] }),
    makeDeps(legacyGasStoredDoc(), recorded),
  );
  assert.equal(result.status, 200);
  assert.equal(recorded.updates.length, 0, 'nothing else changed, so nothing is written');
});

test('withoutLockedFieldErrors drops only locked-field messages', () => {
  assert.deepEqual(
    withoutLockedFieldErrors([
      'bringsGasEquipment is required and must be a boolean',
      'gasEquipmentEntries is required when bringsGasEquipment is true',
      'cylinderCount is required and must be a positive integer',
      'boothSize is required',
      'contactEmail must be a valid email address',
    ]),
    ['contactEmail must be a valid email address'],
  );
});

function registeredCandidate(overrides: Partial<VendorRegistrationCodeCandidate> = {}) {
  return {
    id: 'app1',
    status: 'approved',
    registrationCodeId: '1234',
    registrationCodeNameSlug: 'cape-orchids',
    registrationCodeExpiresAt: new Date('2026-12-20T10:00:00Z'),
    registrationCodeConsumedAt: EARLIER,
    registrationCodeLockedAt: null,
    ...overrides,
  } satisfies VendorRegistrationCodeCandidate;
}

const TYPED = { typedNameSlug: 'cape-orchids', typedCodeId: '1234' };

test('a registered application refuses its code unless the edit window is open', () => {
  assert.deepEqual(verifyVendorRegistrationCode(TYPED, [registeredCandidate()], NOW), { ok: false });
  assert.deepEqual(
    verifyVendorRegistrationCode(TYPED, [registeredCandidate({ editWindowOpen: false })], NOW),
    { ok: false },
  );
});

test('a registered application accepts its code while the edit window is open', () => {
  assert.deepEqual(
    verifyVendorRegistrationCode(TYPED, [registeredCandidate({ editWindowOpen: true })], NOW),
    { ok: true, applicationId: 'app1' },
  );
});

test('an open edit window never bypasses the code, expiry or lock checks', () => {
  const open = { editWindowOpen: true };
  const wrong = { typedNameSlug: 'cape-orchids', typedCodeId: '9999' };
  assert.deepEqual(verifyVendorRegistrationCode(wrong, [registeredCandidate(open)], NOW), { ok: false });
  const expired = registeredCandidate({ ...open, registrationCodeExpiresAt: EARLIER });
  assert.deepEqual(verifyVendorRegistrationCode(TYPED, [expired], NOW), { ok: false });
  const locked = registeredCandidate({ ...open, registrationCodeLockedAt: NOW });
  assert.deepEqual(verifyVendorRegistrationCode(TYPED, [locked], NOW), { ok: false });
});

test('the verify-code route feeds the edit window from the same fresh read, bound to generation', () => {
  const source = readFileSync('app/api/vendors/register/verify-code/route.ts', 'utf8');
  assert.match(source, /editWindowOpen: isEditWindowOpen\(data, readGeneration\(data\)\)/);
  assert.match(source, /generation: generationsById\.get\(applicationId\) \?\? 0/);
});

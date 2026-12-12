import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { DeployEnv } from './deploy-env.ts';
import type { VendorSubmission } from '../types/index.ts';
import {
  canReopenForCorrections,
  decideReissue,
  decideReopen,
  decideReopenLink,
  isRegistrationClosedForCreate,
  REOPEN_APPLICATION_LINKED_ELSEWHERE_ERROR,
  REOPEN_OTHER_SITE_ERROR,
  REOPEN_SUBMISSION_LINKED_ELSEWHERE_ERROR,
} from './vendor-code-reissue.ts';
import {
  mapStoredSubmissionToFormState,
  VENDOR_EDIT_LOCKED_KEYS,
  withLockedEditValues,
  withoutLockedFieldErrors,
} from './vendor-register-edit-prefill.ts';
import {
  verifyVendorRegistrationCode,
  type VendorRegistrationCodeCandidate,
} from './vendor-registration-code.ts';
import { INITIAL_STATE } from './vendor-register-form-initial-state.ts';
import { buildVendorRegistrationPayload } from './vendor-register-form-payload.ts';
import {
  describeVendorEditResponse,
  describeVendorRegistrationResponse,
  VENDOR_EDIT_NO_CHANGES_MESSAGE,
  VENDOR_EDIT_SUCCESS_MESSAGE,
} from './vendor-register-response.ts';
import {
  handleVendorRegistrationEdit,
  VENDOR_EDIT_NO_CHANGES_CODE,
  type VendorEditHandlerDeps,
} from './vendor-registration-edit-handler.ts';
import { claimRegistrationToken } from './vendor-registration-token-claim.ts';
import {
  buildVendorEditPatch,
  commitVendorEdit,
  isBoundSubmissionUsable,
  isEditWindowOpen,
  isVendorEditPatchableKey,
  VENDOR_EDIT_PATCHABLE_KEYS,
} from './vendor-registration-edit.ts';
import { buildVendorSubmission, validateVendorSubmissionInput } from './vendor-submissions.ts';

const NOW = new Date('2026-12-12T10:00:00Z');
const EARLIER = new Date('2026-12-10T10:00:00Z');
const LATER = new Date('2026-12-12T11:00:00Z');
const DELETE = Symbol('delete');
const APP_PATH = 'vendorApplications/app1';
const APPLICATION_EMAIL = 'jo@example.com';
const GATEWAY_REFERENCE = 'VSO-sub1::att1';

const BASE = {
  businessName: 'Cape Orchids',
  contactPersonName: 'Jo Grower',
  contactCellPhone: '+27821234567',
  contactEmail: APPLICATION_EMAIL,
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

function storedDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  assert.equal(validateVendorSubmissionInput(BASE).valid, true);
  return {
    ...buildVendorSubmission(BASE as never, EARLIER),
    applicationId: 'app1',
    paymentReference: GATEWAY_REFERENCE,
    paymentReceived: true,
    contactEmailMismatch: false,
    ...overrides,
  };
}

function openApplication(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'approved',
    contactEmail: APPLICATION_EMAIL,
    registrationTokenConsumedAt: EARLIER,
    registrationCodeGeneration: 3,
    editReopenedAt: NOW,
    editCompletedAt: null,
    editSubmissionId: 'sub1',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// An in-memory Firestore stand-in: a transaction's writes land only when its body resolves and
// the commit does not fail, exactly like the real thing.

interface FakeRef {
  path: string;
}

interface FakeTransaction {
  get(ref: unknown): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
  update(ref: unknown, data: Record<string, unknown>): void;
}

class FakeDb {
  readonly docs = new Map<string, Record<string, unknown>>();
  failNextCommit = false;
  transactions = 0;

  ref(path: string): FakeRef {
    return { path };
  }

  read(path: string): Record<string, unknown> | undefined {
    return this.docs.get(path);
  }

  async runTransaction<T>(body: (transaction: FakeTransaction) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const writes: Array<[string, Record<string, unknown>]> = [];
    const result = await body({
      get: async (ref) => {
        const data = this.docs.get((ref as FakeRef).path);
        return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
      },
      update: (ref, data) => {
        writes.push([(ref as FakeRef).path, data]);
      },
    });
    if (this.failNextCommit) {
      this.failNextCommit = false;
      throw new Error('commit failed');
    }
    for (const [path, data] of writes) {
      const merged: Record<string, unknown> = { ...this.docs.get(path) };
      for (const [key, value] of Object.entries(data)) {
        if (value === DELETE) delete merged[key];
        else merged[key] = value;
      }
      this.docs.set(path, merged);
    }
    return result;
  }
}

function seededDb(
  application: Record<string, unknown> = openApplication(),
  submissions: Record<string, Record<string, unknown>> = { sub1: storedDoc() },
): FakeDb {
  const db = new FakeDb();
  db.docs.set(APP_PATH, application);
  for (const [id, data] of Object.entries(submissions)) db.docs.set(`vendorSubmissions/${id}`, data);
  return db;
}

/** What an admin's reopen writes, as the reopen route's transaction does. */
function reopen(db: FakeDb, at: Date, submissionId = 'sub1'): void {
  const current = db.read(APP_PATH) ?? {};
  const generation = typeof current.registrationCodeGeneration === 'number'
    ? current.registrationCodeGeneration
    : 0;
  db.docs.set(APP_PATH, {
    ...current,
    registrationCodeGeneration: generation + 1,
    editReopenedAt: at,
    editCompletedAt: null,
    editSubmissionId: submissionId,
  });
}

interface Recorded {
  adminNotices: string[][];
  mismatchNotices: Array<{ applicationEmail: string; registrationEmail: string }>;
  discarded: string[][];
}

function emptyRecorded(): Recorded {
  return { adminNotices: [], mismatchNotices: [], discarded: [] };
}

function makeDeps(
  db: FakeDb,
  recorded: Recorded,
  options: {
    generation?: number;
    submissionId?: string;
    beforeCommit?: () => void;
    env?: DeployEnv;
  } = {},
): VendorEditHandlerDeps {
  const submissionId = options.submissionId ?? 'sub1';
  const stored = db.read(`vendorSubmissions/${submissionId}`) ?? {};
  return {
    now: NOW,
    stored: { id: submissionId, data: stored },
    deleteMarker: DELETE,
    historyUnion: (entry) => ({ union: entry }),
    editedAt: NOW,
    attachMarketingAssets: async () => ({ ok: true, patch: {}, promotedPaths: [] }),
    discardAssets: async (paths) => {
      recorded.discarded.push(paths);
    },
    commit: async (plan) => {
      options.beforeCommit?.();
      return commitVendorEdit(db, {
        applicationRef: db.ref(APP_PATH),
        applicationId: 'app1',
        expectedGeneration: options.generation ?? 3,
        completedAt: NOW,
        submissionRefFor: (id) => db.ref(`vendorSubmissions/${id}`),
        // The fixtures carry no deployEnv stamp, which reads as beta (lib/deploy-env.ts).
        env: options.env ?? 'beta',
        plan,
      });
    },
    sendAdminNotice: async (input) => {
      recorded.adminNotices.push(input.changedFields);
    },
    sendEmailMismatchNotice: async (input) => {
      recorded.mismatchNotices.push({
        applicationEmail: input.applicationEmail,
        registrationEmail: input.registrationEmail,
      });
    },
    onEmailError: () => {},
  };
}

function payloadFor(
  overrides: Record<string, unknown>,
  stored: Record<string, unknown> = storedDoc(),
): Record<string, unknown> {
  const original = buildVendorRegistrationPayload(
    mapStoredSubmissionToFormState(stored),
  ) as Record<string, unknown>;
  return { ...original, ...overrides };
}

// ---------------------------------------------------------------------------------------------
// Finding 1: only an explicit allowlist can ever be patched.

/** Every key of the stored registration type. The compiler rejects a missing or extra key, so a
 *  new VendorSubmission field fails type-checking here until it is accounted for. */
const EVERY_SUBMISSION_KEY: Record<keyof VendorSubmission, true> = {
  id: true, photoLinkGeneration: true, businessName: true, tradingName: true,
  contactPersonName: true, contactCellPhone: true, contactEmail: true, physicalAddress: true,
  physicalAddressParts: true, cipcNumber: true, vatNumber: true, website: true,
  socialMediaHandle: true, tradingNameSameAsBusiness: true, businessEntityType: true,
  businessEntityTypeOther: true, vatRegistered: true, countryOfBusinessRegistration: true,
  postalAddressSameAsPhysical: true, postalAddress: true, postalAddressParts: true,
  contactPosition: true, alternativeContactNumber: true, accountsContactName: true,
  accountsContactEmail: true, emergencyContactName: true, emergencyContactRelationship: true,
  emergencyContactCellPhone: true, vendorCategory: true, vendorCategoryOther: true,
  productDescription: true, phytosanitaryPermitNumber: true, citesPermitNumber: true,
  foodHandlingCertificateNumber: true, foodItemList: true, sellsLivePlants: true,
  livePlantTypes: true, livePlantTypesOther: true, plantsImportedForEvent: true,
  importCountryOfOrigin: true, citesListedSpecies: true, foodHealthTradingDocumentation: true,
  boothCount: true, boothType: true, tableCount: true, chairCount: true, powerRequired: true,
  electricalLoad: true, waterRequired: true, staffPerDay: true, vehicleRegistrations: true,
  loadInSlot: true, loadOutSlot: true, boothPositionRequest: true, adjacentBoothRequested: true,
  adjacentBoothVendorName: true, specialDisplayRequirements: true, electricalOutletsRequired: true,
  electricalEquipmentList: true, electricalEquipmentContinuousOperation: true,
  electricalEquipmentContinuousDetails: true, waterIntendedUse: true,
  wastewaterDrainageRequired: true, wastewaterDrainageDetails: true, gasOrHeatEquipmentUsed: true,
  gasEquipmentType: true, gasFuelType: true, gasCylinderSize: true, gasCylinderCount: true,
  gasSafetyInformation: true, foodPreparationOnSite: true, foodCookingOnSite: true,
  staffCount: true, staffCountSetupDay: true, staffCountDay1: true, staffCountDay2: true,
  staffCountDay3: true, staffCountBreakdownDay: true, exhibitorPassesRequired: true,
  exhibitorPassesCount: true, vehicleType: true, vehicleTypeOther: true, vehicles: true,
  setupDay: true, setupSlot: true, vehicleHeight: true, vehicleLength: true, trailerAttached: true,
  storageRiskAcknowledged: true, wasteTypes: true, wasteTypesOther: true,
  specialWasteRequirements: true, bio: true, paymentMethodsAccepted: true, paymentReference: true,
  hasPublicLiabilityInsurance: true, productLiabilityInsuranceStatus: true, termsAccepted: true,
  facebookHandle: true, instagramHandle: true, tiktokHandle: true, youtubeHandle: true,
  otherSocialMediaHandle: true, boothSize: true, electricalEquipmentEntries: true,
  gasEquipmentEntries: true, bringsGasEquipment: true, carRegistrationNumber: true,
  suvBakkieRegistrationNumber: true, panelVanRegistrationNumber: true,
  deliveryVanRegistrationNumber: true, truckRegistrationNumber: true,
  trailerRegistrationNumber: true, otherVehicleRegistrationNumber: true,
  otherVehicleDescription: true, logoPath: true, logoUploadedAt: true, productPhoto1Path: true,
  productPhoto1UploadedAt: true, productPhoto2Path: true, productPhoto2UploadedAt: true,
  productPhoto3Path: true, productPhoto3UploadedAt: true, marketingPermission: true,
  publicLiabilityInsurancePolicyNumber: true, productLiabilityInsurancePolicyNumber: true,
  foodVendorCertifications: true, signatureFullName: true, status: true, submittedAt: true,
  applicationId: true, reviewedBy: true, reviewedAt: true, approvalSource: true, approvedAt: true,
  standPaymentLinkEmailFailedAt: true, contactEmailMismatch: true, editHistory: true,
  lastEditedAt: true, proofOfPaymentPath: true, proofOfPaymentUploadedAt: true, boothNumber: true,
  paymentReceived: true, paymentConfirmedBy: true, paymentConfirmedAt: true,
  listingPublishedAt: true, listingPublishedBy: true, listingDocumentId: true,
  listingSyncedAt: true, listingLogoSyncedAt: true, listingPaid: true, listingHasBio: true,
  listingHasLogo: true, listingLogoWidthPx: true, listingLogoHeightPx: true, deployEnv: true,
};

/** Server-written keys that are not on the VendorSubmission type. */
const SERVER_ONLY_KEYS = ['standPaymentLink', 'paymentStatus', 'marketingAssets'] as const;

/** Form payload keys the edit deliberately never writes. */
const PAYLOAD_KEYS_NEVER_EDITABLE: readonly string[] = [
  ...VENDOR_EDIT_LOCKED_KEYS,
  'paymentReference',
  'marketingAssets',
  'vendorCategoryOther',
];

test('every payload key is either on the allowlist or deliberately never editable', () => {
  const payloadKeys = Object.keys(buildVendorRegistrationPayload(INITIAL_STATE) as object);
  for (const key of payloadKeys) {
    const allowed = isVendorEditPatchableKey(key);
    const excluded = PAYLOAD_KEYS_NEVER_EDITABLE.includes(key);
    assert.equal(allowed !== excluded, true, `${key} must be exactly one of allowlisted or excluded`);
  }
  for (const key of VENDOR_EDIT_PATCHABLE_KEYS) {
    assert.equal(payloadKeys.includes(key), true, `${key} is allowlisted but the form never sends it`);
  }
});

test('walking every stored and payload key: only allowlisted keys can reach the patch', () => {
  const keys = new Set<string>([
    ...Object.keys(EVERY_SUBMISSION_KEY),
    ...SERVER_ONLY_KEYS,
    ...Object.keys(buildVendorRegistrationPayload(INITIAL_STATE) as object),
  ]);
  const stored: Record<string, unknown> = {};
  const hostile: Record<string, unknown> = {};
  for (const key of keys) {
    stored[key] = `stored-${key}`;
    hostile[key] = `hostile-${key}`;
  }
  const changed = buildVendorEditPatch(stored, hostile, DELETE);
  const cleared = buildVendorEditPatch(stored, {}, DELETE);
  for (const key of keys) {
    const allowed = isVendorEditPatchableKey(key);
    assert.equal(key in changed.patch, allowed, `${key} overwrite`);
    assert.equal(key in cleared.patch, allowed, `${key} delete`);
  }
  for (const key of [
    'paymentReference', 'paymentReceived', 'paymentConfirmedAt', 'paymentConfirmedBy', 'status',
    'applicationId', 'deployEnv', 'approvedAt', 'reviewedAt', 'reviewedBy', 'submittedAt',
    'boothSize', 'tableCount', 'chairCount', 'bringsGasEquipment', 'gasEquipmentEntries',
    'contactEmailMismatch', 'editHistory', 'lastEditedAt', 'boothNumber', 'standPaymentLink',
  ]) {
    assert.equal(isVendorEditPatchableKey(key), false, key);
  }
});

test('paymentReference in the request is ignored: neither overwritten nor deleted', async () => {
  for (const body of [
    payloadFor({ paymentReference: 'FAKE-REF', productDescription: 'Phalaenopsis' }),
    payloadFor({ paymentReference: 'x'.repeat(5000), productDescription: 'Phalaenopsis' }),
    (() => {
      const withoutKey = payloadFor({ productDescription: 'Phalaenopsis' });
      delete withoutKey.paymentReference;
      return withoutKey;
    })(),
  ]) {
    const db = seededDb();
    const result = await handleVendorRegistrationEdit(body, makeDeps(db, emptyRecorded()));
    assert.equal(result.status, 200);
    const saved = db.read('vendorSubmissions/sub1') ?? {};
    assert.equal(saved.paymentReference, GATEWAY_REFERENCE);
    assert.equal(saved.paymentReceived, true);
    assert.equal(saved.productDescription, 'Phalaenopsis');
  }
});

test('the stored registration round-trips through the form and the payload builder', () => {
  const stored = storedDoc();
  const payload = buildVendorRegistrationPayload(mapStoredSubmissionToFormState(stored)) as Record<
    string,
    unknown
  >;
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
  const built = buildVendorSubmission(
    { ...BASE, productDescription: 'Phalaenopsis', contactCellPhone: '+27829999999' } as never,
    NOW,
  ) as Record<string, unknown>;
  const { patch, changedFields } = buildVendorEditPatch(storedDoc(), built, DELETE);
  assert.deepEqual([...changedFields].sort(), ['contactCellPhone', 'productDescription']);
  assert.equal(patch.productDescription, 'Phalaenopsis');
});

test('an edit updates the submission in place and ignores locked fields in the request', async () => {
  const db = seededDb();
  const recorded = emptyRecorded();
  const result = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Phalaenopsis', boothSize: 'triple', tableCount: 9, chairCount: 9 }),
    makeDeps(db, recorded),
  );
  assert.equal(result.status, 200);
  const saved = db.read('vendorSubmissions/sub1') ?? {};
  assert.equal(saved.productDescription, 'Phalaenopsis');
  assert.equal(saved.boothSize, 'double');
  assert.equal(saved.tableCount, 2);
  assert.equal(saved.chairCount, 2);
  assert.equal(saved.lastEditedAt, NOW);
  assert.deepEqual(recorded.adminNotices, [['productDescription']]);
  const history = saved.editHistory as { union: { changedFields: string[] } };
  assert.deepEqual(history.union.changedFields, ['productDescription']);
  assert.equal(db.read(APP_PATH)?.editCompletedAt, NOW, 'the window closes in the same commit');
});

test('a submit that changes nothing writes nothing, keeps the window open and says so', async () => {
  const db = seededDb();
  const before = { ...db.read('vendorSubmissions/sub1') };
  const recorded = emptyRecorded();
  const result = await handleVendorRegistrationEdit(payloadFor({}), makeDeps(db, recorded));
  assert.equal(result.status, 422);
  assert.deepEqual(result.body, { error: VENDOR_EDIT_NO_CHANGES_CODE });
  assert.deepEqual(db.read('vendorSubmissions/sub1'), before);
  assert.equal(recorded.adminNotices.length, 0);
  assert.equal(db.read(APP_PATH)?.editCompletedAt, null, 'the one correction is not used up');
  assert.deepEqual(describeVendorEditResponse(result.status, result.body), {
    kind: 'error',
    message: VENDOR_EDIT_NO_CHANGES_MESSAGE,
  });
  assert.equal(
    VENDOR_EDIT_NO_CHANGES_MESSAGE,
    'You have not changed anything yet. Make your corrections, then press Send my corrections.',
  );
  const corrected = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Phalaenopsis' }),
    makeDeps(db, recorded),
  );
  assert.equal(corrected.status, 200, 'the real correction still goes through afterwards');
});

test('an older record missing three yes/no answers shows no phantom changes', async () => {
  const older = storedDoc();
  delete older.tradingNameSameAsBusiness;
  delete older.postalAddressSameAsPhysical;
  delete older.storageRiskAcknowledged;
  // Lists an older record never stored either: the form sends them back empty.
  delete older.paymentMethodsAccepted;
  delete older.wasteTypes;
  delete older.vehicles;
  const db = seededDb(openApplication(), { sub1: older });
  const recorded = emptyRecorded();
  const unchanged = await handleVendorRegistrationEdit(payloadFor({}, older), makeDeps(db, recorded));
  assert.equal(unchanged.status, 422, 'absent and "no" are the same answer');
  const result = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Phalaenopsis' }, older),
    makeDeps(db, recorded),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(recorded.adminNotices, [['productDescription']]);
  const saved = db.read('vendorSubmissions/sub1') ?? {};
  assert.equal('storageRiskAcknowledged' in saved, false, 'nothing written for an unchanged answer');
  const history = saved.editHistory as { union: { changedFields: string[] } }; // test double shape
  assert.deepEqual(history.union.changedFields, ['productDescription']);
});

test('a stored blank and a form blank are the same answer; a real value still counts', () => {
  const stored = storedDoc({ tradingName: '', foodVendorCertifications: [] });
  const built = buildVendorSubmission(BASE as never, NOW) as Record<string, unknown>;
  assert.deepEqual(buildVendorEditPatch(stored, built, DELETE).changedFields, []);
  const named = buildVendorSubmission({ ...BASE, tradingName: 'Cape Orchids Nursery' } as never, NOW);
  assert.deepEqual(
    buildVendorEditPatch(stored, named as Record<string, unknown>, DELETE).changedFields,
    ['tradingName'],
  );
});

test('an older record whose missing answer the vendor now ticks yes records a real change', () => {
  const older = storedDoc();
  delete older.storageRiskAcknowledged;
  const built = buildVendorSubmission({ ...BASE, storageRiskAcknowledged: true } as never, NOW) as Record<
    string,
    unknown
  >;
  assert.deepEqual(buildVendorEditPatch(older, built, DELETE).changedFields, ['storageRiskAcknowledged']);
});

test('an invalid edit is refused with field errors, nothing is written and the window stays open', async () => {
  const db = seededDb();
  const result = await handleVendorRegistrationEdit(
    payloadFor({ contactEmail: 'not-an-email' }),
    makeDeps(db, emptyRecorded()),
  );
  assert.equal(result.status, 400);
  assert.equal(db.transactions, 0);
  assert.equal(isEditWindowOpen(db.read(APP_PATH), 3), true);
});

// ---------------------------------------------------------------------------------------------
// Finding 2: the window check and the write are one transaction; nothing is ever released.

test('a failed commit writes nothing and leaves the window open for a retry', async () => {
  const db = seededDb();
  db.failNextCommit = true;
  const recorded = emptyRecorded();
  const failed = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'X' }),
    makeDeps(db, recorded),
  );
  assert.equal(failed.status, 500);
  assert.equal(recorded.adminNotices.length, 0);
  assert.equal(db.read('vendorSubmissions/sub1')?.productDescription, 'Cattleya hybrids');
  assert.equal(isEditWindowOpen(db.read(APP_PATH), 3), true);
  const retried = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'X' }),
    makeDeps(db, recorded),
  );
  assert.equal(retried.status, 200);
});

test('two submits on one window: exactly one wins', async () => {
  const db = seededDb();
  const first = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'First' }),
    makeDeps(db, emptyRecorded()),
  );
  const second = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Second' }),
    makeDeps(db, emptyRecorded()),
  );
  assert.equal(first.status, 200);
  assert.equal(second.status, 403);
  assert.equal(db.read('vendorSubmissions/sub1')?.productDescription, 'First');
});

test('race: a generation-N request that commits after a reopen to N+1 writes nothing', async () => {
  const db = seededDb();
  const stale = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Stale body' }),
    makeDeps(db, emptyRecorded(), { generation: 3, beforeCommit: () => reopen(db, LATER) }),
  );
  assert.equal(stale.status, 403);
  assert.equal(db.read('vendorSubmissions/sub1')?.productDescription, 'Cattleya hybrids');
  const application = db.read(APP_PATH);
  assert.equal(application?.editCompletedAt, null, 'N must not touch the N+1 window');
  assert.equal(isEditWindowOpen(application, 4), true);
  assert.equal(isEditWindowOpen(application, 3), false);

  const fresh = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Fresh body' }),
    makeDeps(db, emptyRecorded(), { generation: 4 }),
  );
  assert.equal(fresh.status, 200);
  assert.equal(db.read('vendorSubmissions/sub1')?.productDescription, 'Fresh body');
  const again = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Second try' }),
    makeDeps(db, emptyRecorded(), { generation: 4 }),
  );
  assert.equal(again.status, 403, 'the N+1 code gives exactly one correction');
});

test('race: a generation-N request that fails after a reopen to N+1 leaves N+1 intact', async () => {
  const db = seededDb();
  const failing = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Stale body' }),
    makeDeps(db, emptyRecorded(), {
      generation: 3,
      beforeCommit: () => {
        reopen(db, LATER);
        db.failNextCommit = true;
      },
    }),
  );
  assert.equal(failing.status, 500);
  const application = db.read(APP_PATH);
  assert.equal(application?.editCompletedAt, null);
  assert.equal(isEditWindowOpen(application, 4), true);
  assert.equal(isEditWindowOpen(application, 3), false, 'N reopened nothing');
  const fresh = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Fresh body' }),
    makeDeps(db, emptyRecorded(), { generation: 4 }),
  );
  assert.equal(fresh.status, 200);
  const again = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Third' }),
    makeDeps(db, emptyRecorded(), { generation: 4 }),
  );
  assert.equal(again.status, 403);
});

test('a refused commit discards files it promoted for this request', async () => {
  const db = seededDb(openApplication({ editCompletedAt: LATER }));
  const recorded = emptyRecorded();
  const deps = makeDeps(db, recorded);
  deps.attachMarketingAssets = async () => ({
    ok: true,
    patch: { logoPath: 'promoted/new-logo.png', logoUploadedAt: NOW },
    promotedPaths: ['promoted/new-logo.png'],
  });
  const result = await handleVendorRegistrationEdit(
    payloadFor({ marketingAssets: { logo: `logo.${'a'.repeat(32)}.png` } }),
    deps,
  );
  assert.equal(result.status, 403);
  assert.equal('logoPath' in (db.read('vendorSubmissions/sub1') ?? {}), false);
  assert.deepEqual(recorded.discarded, [['promoted/new-logo.png']]);
});

test('the edit route no longer claims and releases outside its write', () => {
  const route = readFileSync('app/api/vendors/register/edit/route.ts', 'utf8');
  assert.doesNotMatch(route, /releaseEditWindowClaim|claimEditWindow/);
  assert.match(route, /commitVendorEdit\(db,/);
});

// ---------------------------------------------------------------------------------------------
// Finding 3: the reopen binds one submission; the edit loads exactly that one.

test('decideReopenLink refuses an application already linked to a different submission', () => {
  assert.deepEqual(
    decideReopenLink({
      submissionId: 'S2',
      submissionApplicationId: undefined,
      applicationId: 'app1',
      linkedSubmissionIds: ['S1'],
      submissionDeployEnv: 'live',
      applicationDeployEnv: 'live',
    }),
    { ok: false, error: REOPEN_APPLICATION_LINKED_ELSEWHERE_ERROR },
  );
});

test('decideReopenLink refuses a submission that names a different application', () => {
  assert.deepEqual(
    decideReopenLink({
      submissionId: 'S1',
      submissionApplicationId: 'app9',
      applicationId: 'app1',
      linkedSubmissionIds: [],
      submissionDeployEnv: 'live',
      applicationDeployEnv: 'live',
    }),
    { ok: false, error: REOPEN_SUBMISSION_LINKED_ELSEWHERE_ERROR },
  );
});

test('decideReopenLink allows the linked submission, and stamps an older unlinked one', () => {
  assert.deepEqual(
    decideReopenLink({
      submissionId: 'S1',
      submissionApplicationId: 'app1',
      applicationId: 'app1',
      linkedSubmissionIds: ['S1'],
      submissionDeployEnv: 'live',
      applicationDeployEnv: 'live',
    }),
    { ok: true, stampApplicationId: false },
  );
  assert.deepEqual(
    decideReopenLink({
      submissionId: 'S1',
      submissionApplicationId: undefined,
      applicationId: 'app1',
      linkedSubmissionIds: [],
      submissionDeployEnv: 'live',
      applicationDeployEnv: 'live',
    }),
    { ok: true, stampApplicationId: true },
  );
});

test('the edit writes only the exact submission the admin reopened', async () => {
  const db = seededDb(openApplication({ editSubmissionId: 'S2' }), {
    S1: storedDoc({ productDescription: 'S1 original' }),
    S2: storedDoc({ productDescription: 'S2 original' }),
  });
  const result = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Corrected' }, storedDoc()),
    makeDeps(db, emptyRecorded(), { submissionId: 'S2' }),
  );
  assert.equal(result.status, 200);
  assert.equal(db.read('vendorSubmissions/S1')?.productDescription, 'S1 original');
  assert.equal(db.read('vendorSubmissions/S2')?.productDescription, 'Corrected');
});

test('the edit is refused when the bound submission no longer belongs to the application', async () => {
  const db = seededDb(openApplication(), { sub1: storedDoc({ applicationId: 'app9' }) });
  const result = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Corrected' }),
    makeDeps(db, emptyRecorded()),
  );
  assert.equal(result.status, 403);
  assert.equal(db.read('vendorSubmissions/sub1')?.productDescription, 'Cattleya hybrids');
  assert.equal(db.read(APP_PATH)?.editCompletedAt, null);
});

test('no window is open without a bound submission', () => {
  assert.equal(isEditWindowOpen(openApplication({ editSubmissionId: undefined }), 3), false);
  assert.equal(isEditWindowOpen(openApplication({ editSubmissionId: '' }), 3), false);
});

test('the edit route and the form page load the bound submission by id, never by query', () => {
  const route = readFileSync('app/api/vendors/register/edit/route.ts', 'utf8');
  const page = readFileSync('app/(nos)/national-show/vendors/register/page.tsx', 'utf8');
  const reopenRoute = readFileSync('app/api/admin/vendors/[id]/reopen-form/route.ts', 'utf8');
  assert.doesNotMatch(route, /where\('applicationId'/);
  assert.doesNotMatch(page, /where\('applicationId'/);
  assert.match(reopenRoute, /editSubmissionId: submissionRef\.id/);
  assert.match(reopenRoute, /decideReopenLink\(/);
});

// ---------------------------------------------------------------------------------------------
// Finding 4: an edited email is checked against the application's, as the create path does.

test('an email edited away from the application email sets the flag and tells the application', async () => {
  const db = seededDb();
  const recorded = emptyRecorded();
  const result = await handleVendorRegistrationEdit(
    payloadFor({ contactEmail: 'other@example.co.za' }),
    makeDeps(db, recorded),
  );
  assert.equal(result.status, 200);
  assert.equal(db.read('vendorSubmissions/sub1')?.contactEmailMismatch, true);
  assert.deepEqual(recorded.mismatchNotices, [
    { applicationEmail: APPLICATION_EMAIL, registrationEmail: 'other@example.co.za' },
  ]);
});

test('an email corrected back to the application email clears the flag and sends no notice', async () => {
  const mismatched = storedDoc({ contactEmail: 'other@example.co.za', contactEmailMismatch: true });
  const db = seededDb(openApplication(), { sub1: mismatched });
  const recorded = emptyRecorded();
  const result = await handleVendorRegistrationEdit(
    payloadFor({ contactEmail: APPLICATION_EMAIL }, mismatched),
    makeDeps(db, recorded),
  );
  assert.equal(result.status, 200);
  assert.equal(db.read('vendorSubmissions/sub1')?.contactEmailMismatch, false);
  assert.deepEqual(recorded.mismatchNotices, []);
});

test('an unchanged mismatched email keeps its flag and sends no second notice', async () => {
  const mismatched = storedDoc({ contactEmail: 'other@example.co.za', contactEmailMismatch: true });
  const db = seededDb(openApplication(), { sub1: mismatched });
  const recorded = emptyRecorded();
  const result = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Phalaenopsis' }, mismatched),
    makeDeps(db, recorded),
  );
  assert.equal(result.status, 200);
  assert.equal(db.read('vendorSubmissions/sub1')?.contactEmailMismatch, true);
  assert.deepEqual(recorded.mismatchNotices, []);
});

// ---------------------------------------------------------------------------------------------
// Finding 5: one shared meaning of "registered" for the reopen and the edit window.

const REGISTERED_SHAPES: Array<[string, Record<string, unknown>]> = [
  ['token stamp', { registrationTokenConsumedAt: EARLIER }],
  ['older code stamp only', { registrationTokenConsumedAt: undefined, registrationCodeConsumedAt: EARLIER }],
  ['both stamps', { registrationTokenConsumedAt: EARLIER, registrationCodeConsumedAt: EARLIER }],
  ['neither', { registrationTokenConsumedAt: undefined }],
];

test('the reopen and the edit window agree on what "registered" means, for every record shape', () => {
  for (const [label, shape] of REGISTERED_SHAPES) {
    const application = openApplication(shape);
    const reopened = decideReopen(application as never, {}).ok;
    assert.equal(isEditWindowOpen(application, 3), reopened, label);
  }
});

test('an older record (code stamp only) can be reopened and its new code verifies', () => {
  const older = openApplication({ registrationTokenConsumedAt: undefined, registrationCodeConsumedAt: EARLIER });
  assert.equal(decideReopen(older as never, {}).ok, true);
  assert.equal(isEditWindowOpen(older, 3), true);
  const candidate = registeredCandidate({ editWindowOpen: isEditWindowOpen(older, 3) });
  assert.deepEqual(verifyVendorRegistrationCode(TYPED, [candidate], NOW), {
    ok: true,
    applicationId: 'app1',
  });
});

const RECORD_SHAPES: Array<[string, Record<string, unknown>]> = [
  ['token stamp', { registrationTokenConsumedAt: EARLIER }],
  ['older code stamp only', { registrationTokenConsumedAt: undefined, registrationCodeConsumedAt: EARLIER }],
];

function registeredApplication(
  shape: Record<string, unknown>,
  reopened: boolean,
): Record<string, unknown> {
  const base = {
    status: 'approved',
    contactEmail: APPLICATION_EMAIL,
    registrationCodeGeneration: 3,
    registrationCodeId: '1234',
    registrationCodeNameSlug: 'cape-orchids',
    ...shape,
  };
  return reopened
    ? { ...base, editReopenedAt: NOW, editCompletedAt: null, editSubmissionId: 'sub1' }
    : base;
}

/** The candidate the verify-code route builds from the same document (route.ts candidateFromData). */
function verifyCandidateFor(application: Record<string, unknown>): VendorRegistrationCodeCandidate {
  const consumed = application.registrationTokenConsumedAt ?? application.registrationCodeConsumedAt;
  return registeredCandidate({
    registrationCodeConsumedAt: consumed instanceof Date ? consumed : null,
    editWindowOpen: isEditWindowOpen(application, 3),
  });
}

async function claimOn(application: Record<string, unknown>): Promise<{ won: boolean; unchanged: boolean }> {
  const db = seededDb(application);
  const before = { ...db.read(APP_PATH) };
  const ref = { path: APP_PATH, update: async () => assert.fail('the claim writes only in its transaction') };
  const won = await claimRegistrationToken(db, ref, { consumedAt: LATER, expectedGeneration: 3 });
  return { won, unchanged: JSON.stringify(db.read(APP_PATH)) === JSON.stringify(before) };
}

for (const [label, shape] of RECORD_SHAPES) {
  test(`${label}, registered: reopen offered and allowed; no reissue, no code, no new registration`, async () => {
    const application = registeredApplication(shape, false);
    assert.equal(canReopenForCorrections(application), true, 'admin button shown');
    assert.equal(decideReopen(application, {}).ok, true, 'reopen route allows');
    assert.equal(decideReissue(application, {}).ok, false, 'reissue refused');
    assert.equal(isEditWindowOpen(application, 3), false);
    assert.deepEqual(verifyVendorRegistrationCode(TYPED, [verifyCandidateFor(application)], NOW), {
      ok: false,
    });
    assert.equal(isRegistrationClosedForCreate(application), true);
    assert.deepEqual(await claimOn(application), { won: false, unchanged: true });
  });

  test(`${label}, reopened: the code verifies for the edit, but can never create a registration`, async () => {
    const application = registeredApplication(shape, true);
    assert.equal(isEditWindowOpen(application, 3), true);
    assert.deepEqual(verifyVendorRegistrationCode(TYPED, [verifyCandidateFor(application)], NOW), {
      ok: true,
      applicationId: 'app1',
    });
    assert.equal(isRegistrationClosedForCreate(application), true, 'create route refuses up front');
    assert.deepEqual(await claimOn(application), { won: false, unchanged: true }, 'claim refuses');
    const db = seededDb(application);
    const result = await handleVendorRegistrationEdit(
      payloadFor({ productDescription: 'Phalaenopsis', boothSize: 'triple' }),
      makeDeps(db, emptyRecorded()),
    );
    assert.equal(result.status, 200, 'the edit path is the one that works');
    assert.equal(db.read('vendorSubmissions/sub1')?.boothSize, 'double');
  });
}

test('an approved application that has not registered: no reopen, and its claim still works', async () => {
  const application = registeredApplication({}, false);
  assert.equal(canReopenForCorrections(application), false);
  assert.equal(isRegistrationClosedForCreate(application), false);
  assert.deepEqual(await claimOn(application), { won: true, unchanged: false });
});

// ---------------------------------------------------------------------------------------------
// Environment: a live record never pairs with a beta one.

test('decideReopenLink refuses a live submission with a beta application, and the reverse', () => {
  for (const [submissionDeployEnv, applicationDeployEnv] of [
    ['live', 'beta'],
    ['live', undefined],
    ['beta', 'live'],
    [undefined, 'live'],
  ]) {
    assert.deepEqual(
      decideReopenLink({
        submissionId: 'S1',
        submissionApplicationId: undefined,
        applicationId: 'app1',
        linkedSubmissionIds: [],
        submissionDeployEnv,
        applicationDeployEnv,
      }),
      { ok: false, error: REOPEN_OTHER_SITE_ERROR },
      `${String(submissionDeployEnv)} submission, ${String(applicationDeployEnv)} application`,
    );
  }
});

test('the edit is refused when the application and submission belong to different sites', async () => {
  const cases: Array<[DeployEnv, unknown, unknown]> = [
    ['live', 'live', 'beta'],
    ['live', 'beta', 'live'],
    ['beta', 'live', 'beta'],
    ['beta', 'beta', 'live'],
  ];
  for (const [env, applicationEnv, submissionEnv] of cases) {
    const db = seededDb(openApplication({ deployEnv: applicationEnv }), {
      sub1: storedDoc({ deployEnv: submissionEnv }),
    });
    const result = await handleVendorRegistrationEdit(
      payloadFor({ productDescription: 'Corrected' }),
      makeDeps(db, emptyRecorded(), { env }),
    );
    assert.equal(result.status, 403, `${env} host, ${String(applicationEnv)}/${String(submissionEnv)}`);
    assert.equal(db.read('vendorSubmissions/sub1')?.productDescription, 'Cattleya hybrids');
  }
  const live = seededDb(openApplication({ deployEnv: 'live' }), { sub1: storedDoc({ deployEnv: 'live' }) });
  const ok = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Corrected' }),
    makeDeps(live, emptyRecorded(), { env: 'live' }),
  );
  assert.equal(ok.status, 200);
});

test('isBoundSubmissionUsable: both records must be visible on the host and linked', () => {
  const application = openApplication({ deployEnv: 'live' });
  const submission = storedDoc({ deployEnv: 'live' });
  assert.equal(isBoundSubmissionUsable({ env: 'live', applicationId: 'app1', application, submission }), true);
  assert.equal(isBoundSubmissionUsable({ env: 'beta', applicationId: 'app1', application, submission }), false);
  assert.equal(
    isBoundSubmissionUsable({
      env: 'live',
      applicationId: 'app1',
      application,
      submission: storedDoc({ deployEnv: 'beta' }),
    }),
    false,
  );
  assert.equal(
    isBoundSubmissionUsable({ env: 'live', applicationId: 'app2', application, submission }),
    false,
  );
});

// ---------------------------------------------------------------------------------------------
// Finding 6: a saved correction says so, in its own words.

test('a saved correction shows its own message, never "registration received"', () => {
  const edited = describeVendorEditResponse(200, {
    success: true,
    id: 'sub1',
    changedFields: ['productDescription'],
    paymentUrl: 'https://example.com/pay',
  });
  assert.deepEqual(edited, { kind: 'success', id: 'sub1', message: VENDOR_EDIT_SUCCESS_MESSAGE });
  assert.equal(VENDOR_EDIT_SUCCESS_MESSAGE, 'Thank you. Your corrections have been saved.');
  const created = describeVendorRegistrationResponse(201, { success: true, id: 'sub1' });
  assert.equal(created.kind === 'success' ? created.message : '', 'Your vendor registration has been received.');
});

test('an edit failure reads the same as a registration failure', () => {
  const body = { error: 'Invalid vendor registration submission.', fieldErrors: ['contactEmail x'] };
  assert.deepEqual(describeVendorEditResponse(400, body), describeVendorRegistrationResponse(400, body));
  const refused = { error: 'This registration link is no longer valid.' };
  assert.deepEqual(describeVendorEditResponse(403, refused), describeVendorRegistrationResponse(403, refused));
});

test('the form maps an edit answer through the edit mapper', () => {
  const form = readFileSync('components/vendors/VendorRegisterForm.tsx', 'utf8');
  assert.match(form, /describeVendorEditResponse\(res\.status, body\)/);
  assert.doesNotMatch(form, /CREATED_STATUS/);
});

// ---------------------------------------------------------------------------------------------
// Unchanged behaviour carried over from round 1.

test('decideReopen refuses a vendor who has not registered, or is not approved', () => {
  assert.equal(decideReopen({ status: 'approved' }, {}).ok, false);
  assert.equal(decideReopen({ status: 'pending', registrationTokenConsumedAt: EARLIER }, {}).ok, false);
  const patch = { editReopenedAt: NOW };
  assert.deepEqual(
    decideReopen({ status: 'approved', registrationTokenConsumedAt: EARLIER }, patch),
    { ok: true, patch },
  );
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
    false,
    'any completion closes it: only a reopen clears it, so no clock comparison can skew',
  );
});

test('withLockedEditValues restores the original locked answers', () => {
  const original = mapStoredSubmissionToFormState(storedDoc());
  const tampered = { ...original, boothSize: 'triple', tableCount: '9', bringsGasEquipment: 'true' as const };
  const fixed = withLockedEditValues(tampered, original);
  assert.equal(fixed.boothSize, 'double');
  assert.equal(fixed.tableCount, original.tableCount);
  assert.equal(fixed.bringsGasEquipment, original.bringsGasEquipment);
});

function legacyGasStoredDoc(): Record<string, unknown> {
  const stored = storedDoc();
  stored.bringsGasEquipment = null;
  delete stored.gasEquipmentEntries;
  return stored;
}

test('a registration whose gas question was never answered can still be corrected', async () => {
  const legacy = legacyGasStoredDoc();
  const db = seededDb(openApplication(), { sub1: legacy });
  const result = await handleVendorRegistrationEdit(
    payloadFor({ productDescription: 'Phalaenopsis' }, legacy),
    makeDeps(db, emptyRecorded()),
  );
  assert.equal(result.status, 200);
  const saved = db.read('vendorSubmissions/sub1') ?? {};
  assert.equal(saved.productDescription, 'Phalaenopsis');
  assert.equal(saved.bringsGasEquipment, null);
  assert.equal('gasEquipmentEntries' in saved, false);
});

test('a legacy-gas edit still refuses an error in a field the vendor can change', async () => {
  const legacy = legacyGasStoredDoc();
  const db = seededDb(openApplication(), { sub1: legacy });
  const result = await handleVendorRegistrationEdit(
    payloadFor({ contactEmail: 'not-an-email' }, legacy),
    makeDeps(db, emptyRecorded()),
  );
  assert.equal(result.status, 400);
});

test('a request cannot answer the gas question on an edit: locked values stay as stored', async () => {
  const legacy = legacyGasStoredDoc();
  const db = seededDb(openApplication(), { sub1: legacy });
  const before = { ...legacy };
  const result = await handleVendorRegistrationEdit(
    payloadFor({ bringsGasEquipment: true, gasEquipmentEntries: [{ equipmentType: 'Stove' }] }, legacy),
    makeDeps(db, emptyRecorded()),
  );
  assert.equal(result.status, 422, 'only locked answers differed, so nothing changed');
  assert.deepEqual(db.read('vendorSubmissions/sub1'), before);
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

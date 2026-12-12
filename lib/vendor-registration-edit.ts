// Vendor corrections after registering (Task 6). Pure pieces: when the edit window is open, the
// one transaction that closes it and writes the correction, and the patch that updates the stored
// submission in place.
// The window is opened by an admin ("Reopen form for corrections") and closed by one successful
// edit, so a vendor cannot keep changing their registration on their own.
import { formRecordVisibleIn, type DeployEnv } from './deploy-env';
import type { ClaimRunnerLike } from './vendor-registration-token-claim';
import { isRegistrationConsumed } from './vendor-code-reissue';
import type { VendorSubmission } from '@/types/index';

/**
 * The ONLY stored keys a vendor's correction may write: the fields the edit form renders and lets
 * the vendor change. An explicit list, never derived from the payload, so a new payload or stored
 * key stays unpatchable until someone adds it here on purpose. Never on this list: the locked
 * stand answers (boothSize, tableCount, chairCount, bringsGasEquipment, gasEquipmentEntries),
 * paymentReference (written by payment settlement, never asked on the form), payment and review
 * status, approval fields, applicationId, deployEnv and every timestamp. Uploads have their own
 * path fields, written only from the session's own staged files.
 */
export const VENDOR_EDIT_PATCHABLE_KEYS = [
  'businessName',
  'tradingName',
  'tradingNameSameAsBusiness',
  'businessEntityType',
  'businessEntityTypeOther',
  'contactPersonName',
  'contactPosition',
  'contactCellPhone',
  'alternativeContactNumber',
  'contactEmail',
  'accountsContactName',
  'accountsContactEmail',
  'physicalAddress',
  'physicalAddressParts',
  'postalAddressSameAsPhysical',
  'postalAddress',
  'postalAddressParts',
  'cipcNumber',
  'vatRegistered',
  'vatNumber',
  'countryOfBusinessRegistration',
  'website',
  'facebookHandle',
  'instagramHandle',
  'tiktokHandle',
  'youtubeHandle',
  'otherSocialMediaHandle',
  'emergencyContactName',
  'emergencyContactRelationship',
  'emergencyContactCellPhone',
  'vendorCategory',
  'productDescription',
  'phytosanitaryPermitNumber',
  'citesPermitNumber',
  'foodHandlingCertificateNumber',
  'foodItemList',
  'citesListedSpecies',
  'foodHealthTradingDocumentation',
  'foodVendorCertifications',
  'boothType',
  'boothPositionRequest',
  'adjacentBoothRequested',
  'adjacentBoothVendorName',
  'specialDisplayRequirements',
  'powerRequired',
  'electricalEquipmentEntries',
  'electricalOutletsRequired',
  'waterRequired',
  'waterIntendedUse',
  'wastewaterDrainageRequired',
  'wastewaterDrainageDetails',
  'staffCount',
  'setupDay',
  'setupSlot',
  'vehicles',
  'loadOutSlot',
  'bio',
  'marketingPermission',
  'publicLiabilityInsurancePolicyNumber',
  'productLiabilityInsurancePolicyNumber',
  'paymentMethodsAccepted',
  'termsAccepted',
  'signatureFullName',
  'wasteTypes',
  'wasteTypesOther',
  'storageRiskAcknowledged',
] as const satisfies readonly (keyof VendorSubmission)[];

export type VendorEditPatchableKey = (typeof VENDOR_EDIT_PATCHABLE_KEYS)[number];

const PATCHABLE_KEY_SET: ReadonlySet<string> = new Set(VENDOR_EDIT_PATCHABLE_KEYS);

export function isVendorEditPatchableKey(key: string): key is VendorEditPatchableKey {
  return PATCHABLE_KEY_SET.has(key);
}

export interface VendorEditHistoryEntry {
  at: Date;
  /** Field names only, never the values (they hold personal details). */
  changedFields: string[];
}

function readGeneration(data: Record<string, unknown>): number {
  const raw = data['registrationCodeGeneration'];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

/** The submission an admin reopened, as stored on the application by the reopen; null when unset. */
export function boundEditSubmissionId(application: Record<string, unknown> | undefined): string | null {
  const raw = application?.['editSubmissionId'];
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

/**
 * True while a registered vendor may correct their details: the application is approved and
 * registered (the same test the reopen uses), an admin reopened it and bound it to one stored
 * submission, the session is from the code issued with that reopening, and no edit has been
 * submitted since.
 */
export function isEditWindowOpen(
  application: Record<string, unknown> | undefined,
  sessionGeneration: number,
): boolean {
  if (!application) return false;
  if (application['status'] !== 'approved') return false;
  if (!isRegistrationConsumed(application)) return false;
  if (boundEditSubmissionId(application) === null) return false;
  if (readGeneration(application) !== sessionGeneration) return false;
  if (!application['editReopenedAt']) return false;
  // Every reopen writes editCompletedAt: null and the one correction sets it in the same
  // transaction that checks this, so null is the whole test (no clock comparison to skew).
  return application['editCompletedAt'] === null || application['editCompletedAt'] === undefined;
}

/**
 * Whether the reopened application and its bound submission may be shown or corrected from a
 * request in `env`: both records belong to that environment (live or beta) and the submission
 * still names this application. The edit route, its commit and the form page all use this.
 */
export function isBoundSubmissionUsable(input: {
  env: DeployEnv;
  applicationId: string;
  application: Record<string, unknown> | undefined;
  submission: Record<string, unknown> | undefined;
}): boolean {
  const { env, application, submission } = input;
  if (!application || !submission) return false;
  if (!formRecordVisibleIn(env, application['deployEnv'])) return false;
  if (!formRecordVisibleIn(env, submission['deployEnv'])) return false;
  return submission['applicationId'] === input.applicationId;
}

/** What the commit reads fresh inside its transaction and hands to the plan. */
export interface VendorEditFreshRead {
  submission: Record<string, unknown>;
  /** The email on the approved application, or null when it has none. */
  applicationEmail: string | null;
}

/** What every plan carries: the submission write and the vendor-visible fields it changes. */
export interface VendorEditPlanShape {
  submissionPatch: Record<string, unknown>;
  changedFields: readonly string[];
}

export interface CommitVendorEditOptions<P extends VendorEditPlanShape> {
  applicationRef: unknown;
  /** The application id the session was signed for. */
  applicationId: string;
  expectedGeneration: number;
  /** Written to `editCompletedAt`: closes the window in the same commit as the correction. */
  completedAt: unknown;
  submissionRefFor(submissionId: string): unknown;
  /** The request's environment; both records must belong to it. */
  env: DeployEnv;
  /** Pure: Firestore may run the transaction body more than once. */
  plan(fresh: VendorEditFreshRead): P;
}

export type CommitVendorEditResult<P> =
  | { ok: true; plan: P; submissionId: string }
  /** 'window-closed': no open window for this session. 'no-changes': the vendor changed nothing,
   *  so nothing is written and the window stays open for their real correction. */
  | { ok: false; reason: 'window-closed' | 'no-changes' };

const WINDOW_CLOSED = { ok: false, reason: 'window-closed' } as const;

/**
 * Checks the window and writes the correction in ONE transaction: the application is re-read, the
 * window must still be open for this session's generation, the submission is the exact document
 * the admin reopened and still belongs to this application, and then `editCompletedAt` and the
 * submission patch are written together. A stale or superseded request writes nothing, and since
 * nothing is claimed ahead of the write there is nothing to release on a failure. A submit that
 * changes nothing writes nothing and leaves the window open. Throws when Firestore does (the
 * caller answers 500 and the window stays as it was).
 */
export async function commitVendorEdit<P extends VendorEditPlanShape>(
  db: ClaimRunnerLike,
  options: CommitVendorEditOptions<P>,
): Promise<CommitVendorEditResult<P>> {
  return db.runTransaction(async (transaction): Promise<CommitVendorEditResult<P>> => {
    const applicationSnapshot = await transaction.get(options.applicationRef);
    const application = applicationSnapshot.exists ? applicationSnapshot.data() : undefined;
    if (!isEditWindowOpen(application, options.expectedGeneration)) return WINDOW_CLOSED;
    const submissionId = boundEditSubmissionId(application);
    if (submissionId === null) return WINDOW_CLOSED;

    const submissionRef = options.submissionRefFor(submissionId);
    const submissionSnapshot = await transaction.get(submissionRef);
    const submission = submissionSnapshot.exists ? submissionSnapshot.data() : undefined;
    const usable = isBoundSubmissionUsable({
      env: options.env,
      applicationId: options.applicationId,
      application,
      submission,
    });
    if (!usable || !application || !submission) return WINDOW_CLOSED;

    const applicationEmail =
      typeof application['contactEmail'] === 'string' ? application['contactEmail'] : null;
    const plan = options.plan({ submission, applicationEmail });
    if (plan.changedFields.length === 0) return { ok: false, reason: 'no-changes' };
    transaction.update(options.applicationRef, { editCompletedAt: options.completedAt });
    transaction.update(submissionRef, plan.submissionPatch);
    return { ok: true, plan, submissionId };
  });
}

/** Own entries whose value is not undefined (an absent key and an undefined one are the same). */
function definedEntries(value: object): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = Object.entries(value);
  return entries.filter(([, entry]) => entry !== undefined);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = definedEntries(a);
  const right = new Map(definedEntries(b));
  if (left.length !== right.size) return false;
  return left.every(([key, entry]) => right.has(key) && sameValue(entry, right.get(key)));
}

/**
 * Tick-box answers that older registrations never stored. The form reads a missing one as
 * unticked (lib/vendor-register-edit-prefill.ts), so a missing stored value and `false` are the
 * same answer.
 */
const ABSENT_MEANS_FALSE_KEYS: ReadonlySet<string> = new Set([
  'tradingNameSameAsBusiness',
  'postalAddressSameAsPhysical',
  'storageRiskAcknowledged',
]);

/** An answer that says nothing: blank text, an empty list, or an address with every part blank. */
function isBlankAnswer(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return definedEntries(value).every(([, entry]) => isBlankAnswer(entry));
  return false;
}

function isEmptyAnswer(key: string, value: unknown): boolean {
  return isBlankAnswer(value) || (ABSENT_MEANS_FALSE_KEYS.has(key) && value === false);
}

/**
 * True when the stored value and the form's value are both empty: a field an older registration
 * never stored, read back by the form as unticked, blank or an empty list (or the reverse). Not a
 * change the vendor made, so it is neither written nor listed in the history or Lee-Ann's notice.
 */
function bothEmpty(key: string, previous: unknown, next: unknown): boolean {
  return isEmptyAnswer(key, previous) && isEmptyAnswer(key, next);
}

export interface VendorEditPatch {
  /** Changed keys only: the new value, or the delete marker when the vendor cleared the field. */
  patch: Record<string, unknown>;
  changedFields: string[];
}

/**
 * The in-place update: for every allowlisted key, compares what the form now says (`built`, from
 * buildVendorSubmission) with what is stored. Only VENDOR_EDIT_PATCHABLE_KEYS are ever read from
 * `built`, so no other key can reach the patch, whatever the request held.
 */
export function buildVendorEditPatch(
  stored: Record<string, unknown>,
  built: Record<string, unknown>,
  deleteMarker: unknown,
): VendorEditPatch {
  const patch: Record<string, unknown> = {};
  const changedFields: string[] = [];
  for (const key of VENDOR_EDIT_PATCHABLE_KEYS) {
    const next = built[key];
    const previous = stored[key];
    if (bothEmpty(key, previous, next)) continue;
    if (next === undefined) {
      if (previous !== undefined && previous !== null) {
        patch[key] = deleteMarker;
        changedFields.push(key);
      }
    } else if (!sameValue(next, previous)) {
      patch[key] = next;
      changedFields.push(key);
    }
  }
  return { patch, changedFields };
}

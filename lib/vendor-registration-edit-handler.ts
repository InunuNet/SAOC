// Pure orchestrator for POST /api/vendors/register/edit: a registered vendor correcting their
// details after an admin reopened the form. Fully injectable (no Firebase, no Resend), so it is
// proven offline. The window check and the write happen together in the injected `commit`
// (lib/vendor-registration-edit.ts commitVendorEdit), so there is no claim to release.
import { deliverConfirmationEmailAfterCommit } from './confirmation-email';
import { emailsDiffer } from './vendor-email-mismatch';
import {
  mapStoredSubmissionToFormState,
  VENDOR_EDIT_LOCKED_KEYS,
  withoutLockedFieldErrors,
} from './vendor-register-edit-prefill';
import { buildVendorRegistrationPayload } from './vendor-register-form-payload';
import {
  buildVendorEditPatch,
  isVendorEditPatchableKey,
  type VendorEditFreshRead,
  type VendorEditHistoryEntry,
} from './vendor-registration-edit';
import { MARKETING_ASSET_SLOTS, type MarketingAssetSlot } from './vendor-marketing-upload';
import { parseMarketingAssetRefs, type MarketingAssetRefs } from './vendor-staged-marketing-assets';
import {
  buildVendorSubmission,
  validateVendorSubmissionInput,
  type VendorSubmissionDraft,
} from './vendor-submissions';

export const VENDOR_EDIT_ASSET_FIELDS = {
  logo: { path: 'logoPath', uploadedAt: 'logoUploadedAt' },
  'product-photo-1': { path: 'productPhoto1Path', uploadedAt: 'productPhoto1UploadedAt' },
  'product-photo-2': { path: 'productPhoto2Path', uploadedAt: 'productPhoto2UploadedAt' },
  'product-photo-3': { path: 'productPhoto3Path', uploadedAt: 'productPhoto3UploadedAt' },
} as const satisfies Record<MarketingAssetSlot, { path: string; uploadedAt: string }>;

/** The same refusal the route gives for a missing or stale session. */
export const VENDOR_EDIT_INVALID_LINK_MESSAGE = 'This registration link is no longer valid.';

/** Error code for a submit that changed nothing (mapped to plain words in the browser). */
export const VENDOR_EDIT_NO_CHANGES_CODE = 'no-changes';
const NO_CHANGES_STATUS = 422;

/** The planned write, worked out from the submission and application as the commit reads them. */
export interface VendorEditPlan {
  /** Everything written to the submission (empty: nothing is written to it). */
  submissionPatch: Record<string, unknown>;
  /** Vendor-visible field names that changed, for the history entry and the admin notice. */
  changedFields: string[];
  /** Upload paths the correction replaced, deleted only after the commit. */
  replacedPaths: string[];
  /** Set when the correction changed the email to one that differs from the application's. */
  mismatchNotice: { applicationEmail: string; registrationEmail: string } | null;
}

export type VendorEditCommitOutcome =
  | { ok: true; plan: VendorEditPlan }
  | { ok: false; reason: 'window-closed' | 'no-changes' };

export interface VendorEditHandlerDeps {
  now: Date;
  /** The submission the admin reopened, as read before the commit (plain stored values). Its
   *  locked answers are put back over the request; the diff itself runs on the commit's read. */
  stored: { id: string; data: Record<string, unknown> };
  /** Firestore's field-delete marker, injected so this module stays free of firebase-admin. */
  deleteMarker: unknown;
  /** Wraps one history entry in Firestore's array-union marker. */
  historyUnion(entry: VendorEditHistoryEntry): unknown;
  /** Firestore's representation of `now`, written to lastEditedAt. */
  editedAt: unknown;
  attachMarketingAssets(
    submissionId: string,
    refs: MarketingAssetRefs,
  ): Promise<
    | { ok: true; patch: Record<string, string | Date>; promotedPaths: string[] }
    | { ok: false; error: string }
  >;
  discardAssets(paths: string[]): Promise<void>;
  /**
   * One transaction: re-checks the window, re-reads the bound submission, runs `plan` on it and
   * writes the plan's patch together with the window's close. `window-closed` when the window
   * is no longer open for this session, `no-changes` when the plan changes nothing (nothing is
   * written); throws when the write fails.
   */
  commit(plan: (fresh: VendorEditFreshRead) => VendorEditPlan): Promise<VendorEditCommitOutcome>;
  sendAdminNotice(input: {
    businessName: string;
    vendorSubmissionId: string;
    changedFields: string[];
  }): Promise<void>;
  /** The #415 notice to the application's own address, same as the create path sends. */
  sendEmailMismatchNotice(input: {
    businessName: string;
    applicationEmail: string;
    registrationEmail: string;
  }): Promise<void>;
  onEmailError(error: unknown): void;
}

export interface VendorEditHandlerResult {
  status: number;
  body:
    | { success: true; id: string; changedFields: string[] }
    | { error: string; fieldErrors?: string[] };
}

function invalid(fieldErrors: string[]): VendorEditHandlerResult {
  return { status: 400, body: { error: 'Invalid vendor registration submission.', fieldErrors } };
}

/**
 * The request cut down to what an edit may carry: the allowlisted fields and the staged-upload
 * refs, with the locked answers put back to what is stored. Every other key the client sent
 * (paymentReference, status, anything else) is dropped before validation, so it can neither be
 * written nor change what is.
 */
/** A plain object as a string-keyed record, or null for anything else (array, null, primitive). */
function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entries: Array<[string, unknown]> = Object.entries(value);
  return Object.fromEntries(entries);
}

function editableInput(
  raw: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const original = asPlainRecord(
    buildVendorRegistrationPayload(mapStoredSubmissionToFormState(stored)),
  ) ?? {};
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isVendorEditPatchableKey(key) || key === 'marketingAssets') next[key] = value;
  }
  for (const key of VENDOR_EDIT_LOCKED_KEYS) next[key] = original[key];
  return next;
}

interface PlanInputs {
  built: Record<string, unknown> & { businessName: string; contactEmail: string };
  assetPatch: Record<string, string | Date>;
  assetSlots: MarketingAssetSlot[];
}

/** Pure: the commit may run it more than once. */
function planEdit(
  fresh: VendorEditFreshRead,
  inputs: PlanInputs,
  deps: VendorEditHandlerDeps,
): VendorEditPlan {
  const { patch, changedFields } = buildVendorEditPatch(
    fresh.submission,
    inputs.built,
    deps.deleteMarker,
  );
  const submissionPatch: Record<string, unknown> = { ...patch, ...inputs.assetPatch };
  const replacedPaths: string[] = [];
  for (const slot of inputs.assetSlots) {
    const { path } = VENDOR_EDIT_ASSET_FIELDS[slot];
    changedFields.push(path);
    const previous = fresh.submission[path];
    if (typeof previous === 'string' && previous !== '') replacedPaths.push(previous);
  }

  // #415: judged exactly as the create path judges it, on the email as it now stands.
  const contactEmailMismatch = emailsDiffer(fresh.applicationEmail, inputs.built.contactEmail);
  if (fresh.submission['contactEmailMismatch'] !== contactEmailMismatch) {
    submissionPatch['contactEmailMismatch'] = contactEmailMismatch;
  }
  if (changedFields.length > 0) {
    submissionPatch['editHistory'] = deps.historyUnion({ at: deps.now, changedFields });
    submissionPatch['lastEditedAt'] = deps.editedAt;
  }
  const mismatchNotice =
    contactEmailMismatch && changedFields.includes('contactEmail') && fresh.applicationEmail !== null
      ? { applicationEmail: fresh.applicationEmail, registrationEmail: inputs.built.contactEmail }
      : null;
  return { submissionPatch, changedFields, replacedPaths, mismatchNotice };
}

async function sendPostCommitNotices(
  plan: VendorEditPlan,
  businessName: string,
  submissionId: string,
  deps: VendorEditHandlerDeps,
): Promise<void> {
  if (plan.changedFields.length > 0) {
    await deliverConfirmationEmailAfterCommit(
      () =>
        deps.sendAdminNotice({
          businessName,
          vendorSubmissionId: submissionId,
          changedFields: plan.changedFields,
        }),
      deps.onEmailError,
    );
  }
  const notice = plan.mismatchNotice;
  if (notice !== null) {
    await deliverConfirmationEmailAfterCommit(
      () => deps.sendEmailMismatchNotice({ businessName, ...notice }),
      deps.onEmailError,
    );
  }
}

export async function handleVendorRegistrationEdit(
  rawInput: unknown,
  deps: VendorEditHandlerDeps,
): Promise<VendorEditHandlerResult> {
  const raw = asPlainRecord(rawInput);
  if (raw === null) return invalid(['input must be an object']);
  const input = editableInput(raw, deps.stored.data);

  const parsedRefs = parseMarketingAssetRefs(input['marketingAssets']);
  if (!parsedRefs.ok) return invalid([`marketingAssets ${parsedRefs.error}`]);

  // Locked fields were just put back to their stored values, so a stored answer that never
  // passed today's rules (an unanswered gas question) is not the vendor's to fix here.
  const validation = validateVendorSubmissionInput(input);
  const remainingErrors = withoutLockedFieldErrors(validation.errors);
  if (remainingErrors.length > 0) return invalid(remainingErrors);

  // Assertion: validateVendorSubmissionInput just proved this shape but is not a type guard
  // (the create path relies on it the same way, lib/vendor-registration-handler.ts).
  const built = buildVendorSubmission(input as VendorSubmissionDraft, deps.now);

  let assetPatch: Record<string, string | Date> = {};
  let promotedPaths: string[] = [];
  const refs = parsedRefs.refs;
  const assetSlots = MARKETING_ASSET_SLOTS.filter((slot) => refs[slot] !== undefined);
  if (assetSlots.length > 0) {
    const attached = await deps.attachMarketingAssets(deps.stored.id, parsedRefs.refs);
    if (!attached.ok) return invalid([`marketingAssets ${attached.error}`]);
    assetPatch = attached.patch;
    promotedPaths = attached.promotedPaths;
  }

  let outcome: VendorEditCommitOutcome;
  try {
    outcome = await deps.commit((fresh) => planEdit(fresh, { built, assetPatch, assetSlots }, deps));
  } catch {
    if (promotedPaths.length > 0) await deps.discardAssets(promotedPaths);
    return { status: 500, body: { error: 'Failed to save your changes. Please try again.' } };
  }
  if (!outcome.ok) {
    if (promotedPaths.length > 0) await deps.discardAssets(promotedPaths);
    return outcome.reason === 'no-changes'
      ? { status: NO_CHANGES_STATUS, body: { error: VENDOR_EDIT_NO_CHANGES_CODE } }
      : { status: 403, body: { error: VENDOR_EDIT_INVALID_LINK_MESSAGE } };
  }

  const { plan } = outcome;
  if (plan.replacedPaths.length > 0) await deps.discardAssets(plan.replacedPaths);
  await sendPostCommitNotices(plan, built.businessName, deps.stored.id, deps);
  return { status: 200, body: { success: true, id: deps.stored.id, changedFields: plan.changedFields } };
}

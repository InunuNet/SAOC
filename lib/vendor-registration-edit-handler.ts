// Pure orchestrator for POST /api/vendors/register/edit: a registered vendor correcting their
// details after an admin reopened the form. Fully injectable (no Firebase, no Resend), so it is
// proven offline. The single-use window claim is taken by the route before this runs.
import { deliverConfirmationEmailAfterCommit } from './confirmation-email';
import {
  mapStoredSubmissionToFormState,
  VENDOR_EDIT_LOCKED_KEYS,
  withoutLockedFieldErrors,
} from './vendor-register-edit-prefill';
import { buildVendorRegistrationPayload } from './vendor-register-form-payload';
import { buildVendorEditPatch, type VendorEditHistoryEntry } from './vendor-registration-edit';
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
} as const;

export interface VendorEditHandlerDeps {
  now: Date;
  /** The submission this application's registration created (plain stored values). */
  stored: { id: string; data: Record<string, unknown> };
  /** Firestore's field-delete marker, injected so this module stays free of firebase-admin. */
  deleteMarker: unknown;
  /** Wraps one history entry in Firestore's array-union marker. */
  historyUnion(entry: VendorEditHistoryEntry): unknown;
  attachMarketingAssets(
    submissionId: string,
    refs: MarketingAssetRefs,
  ): Promise<
    | { ok: true; patch: Record<string, string | Date>; promotedPaths: string[] }
    | { ok: false; error: string }
  >;
  discardAssets(paths: string[]): Promise<void>;
  /** Updates the existing document in place (route: ref.update(), never set/create). */
  update(submissionId: string, patch: Record<string, unknown>): Promise<void>;
  sendAdminNotice(input: {
    businessName: string;
    vendorSubmissionId: string;
    changedFields: string[];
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

/** The request with the locked fields put back to what is stored, whatever the client sent. */
function withStoredLockedValues(
  raw: Record<string, unknown>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const original = buildVendorRegistrationPayload(mapStoredSubmissionToFormState(stored)) as Record<
    string,
    unknown
  >;
  const next = { ...raw };
  for (const key of VENDOR_EDIT_LOCKED_KEYS) next[key] = original[key];
  return next;
}

export async function handleVendorRegistrationEdit(
  rawInput: unknown,
  deps: VendorEditHandlerDeps,
): Promise<VendorEditHandlerResult> {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return invalid(['input must be an object']);
  }
  const input = withStoredLockedValues(rawInput as Record<string, unknown>, deps.stored.data);

  const parsedRefs = parseMarketingAssetRefs(input['marketingAssets']);
  if (!parsedRefs.ok) return invalid([`marketingAssets ${parsedRefs.error}`]);

  // Locked fields were just put back to their stored values, so a stored answer that never
  // passed today's rules (an unanswered gas question) is not the vendor's to fix here.
  const validation = validateVendorSubmissionInput(input);
  const remainingErrors = withoutLockedFieldErrors(validation.errors);
  if (remainingErrors.length > 0) return invalid(remainingErrors);

  const built = buildVendorSubmission(input as VendorSubmissionDraft, deps.now);
  const { patch, changedFields } = buildVendorEditPatch(deps.stored.data, built, deps.deleteMarker);

  let promotedPaths: string[] = [];
  const replacedPaths: string[] = [];
  if (Object.keys(parsedRefs.refs).length > 0) {
    const attached = await deps.attachMarketingAssets(deps.stored.id, parsedRefs.refs);
    if (!attached.ok) return invalid([`marketingAssets ${attached.error}`]);
    promotedPaths = attached.promotedPaths;
    Object.assign(patch, attached.patch);
    for (const slot of Object.keys(parsedRefs.refs) as Array<keyof typeof VENDOR_EDIT_ASSET_FIELDS>) {
      const { path } = VENDOR_EDIT_ASSET_FIELDS[slot];
      changedFields.push(path);
      const previous = deps.stored.data[path];
      if (typeof previous === 'string' && previous !== '') replacedPaths.push(previous);
    }
  }

  if (changedFields.length > 0) {
    patch['editHistory'] = deps.historyUnion({ at: deps.now, changedFields });
    try {
      await deps.update(deps.stored.id, patch);
    } catch {
      if (promotedPaths.length > 0) await deps.discardAssets(promotedPaths);
      return { status: 500, body: { error: 'Failed to save your changes. Please try again.' } };
    }
    if (replacedPaths.length > 0) await deps.discardAssets(replacedPaths);
    await deliverConfirmationEmailAfterCommit(
      () =>
        deps.sendAdminNotice({
          businessName: built.businessName,
          vendorSubmissionId: deps.stored.id,
          changedFields,
        }),
      deps.onEmailError,
    );
  }

  return { status: 200, body: { success: true, id: deps.stored.id, changedFields } };
}

// Vendor corrections after registering (Task 6). Pure pieces: when the edit window is open, the
// single-use claim on it, and the patch that updates the stored submission in place.
// The window is opened by an admin ("Reopen form for corrections") and closed by one successful
// edit, so a vendor cannot keep changing their registration on their own.
import type { ClaimDocumentRefLike, ClaimRunnerLike } from './vendor-registration-token-claim';
import { VENDOR_EDIT_LOCKED_KEYS } from './vendor-register-edit-prefill';
import { INITIAL_STATE } from './vendor-register-form-initial-state';
import { buildVendorRegistrationPayload } from './vendor-register-form-payload';

/** Keys the edit never writes: the locked fields and the uploads, which have their own path. */
const NEVER_PATCHED_KEYS: readonly string[] = [
  ...VENDOR_EDIT_LOCKED_KEYS,
  'marketingAssets',
  // Not a stored field: the validator no longer accepts it (see buildVendorSubmission).
  'vendorCategoryOther',
];

/** Stored keys the vendor form owns: every payload key except the ones above. Derived from the
 *  payload builder so a new form field is covered without a second list to keep in step. */
export const VENDOR_EDIT_PATCHABLE_KEYS: readonly string[] = Object.keys(
  buildVendorRegistrationPayload(INITIAL_STATE) as Record<string, unknown>,
).filter((key) => !NEVER_PATCHED_KEYS.includes(key));

export interface VendorEditHistoryEntry {
  at: Date;
  /** Field names only, never the values (they hold personal details). */
  changedFields: string[];
}

function toMillis(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'object' && value !== null) {
    const withToDate = value as { toDate?: () => Date };
    if (typeof withToDate.toDate === 'function') return withToDate.toDate().getTime();
  }
  return null;
}

function readGeneration(data: Record<string, unknown>): number {
  const raw = data['registrationCodeGeneration'];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

/**
 * True while a registered vendor may correct their details: the application is approved and
 * registered, an admin reopened it, the session is from the code issued with that reopening, and
 * no edit has been submitted since.
 */
export function isEditWindowOpen(
  application: Record<string, unknown> | undefined,
  sessionGeneration: number,
): boolean {
  if (!application) return false;
  if (application['status'] !== 'approved') return false;
  if (!application['registrationTokenConsumedAt']) return false;
  if (readGeneration(application) !== sessionGeneration) return false;
  const reopenedAt = toMillis(application['editReopenedAt']);
  if (reopenedAt === null) return false;
  const completedAt = toMillis(application['editCompletedAt']);
  return completedAt === null || completedAt < reopenedAt;
}

/**
 * Closes the window with one transaction, so two submits cannot both win. Returns true for the
 * single winner. Released on a failed submit so the vendor can fix a validation error and retry.
 */
export async function claimEditWindow(
  db: ClaimRunnerLike,
  applicationRef: ClaimDocumentRefLike,
  options: { expectedGeneration: number; completedAt: unknown; onError?: (error: unknown) => void },
): Promise<boolean> {
  try {
    return await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(applicationRef);
      if (!snapshot.exists || !isEditWindowOpen(snapshot.data(), options.expectedGeneration)) {
        return false;
      }
      transaction.update(applicationRef, { editCompletedAt: options.completedAt });
      return true;
    });
  } catch (error) {
    options.onError?.(error);
    return false;
  }
}

/** Re-opens the window after a failed submit. Never throws. */
export async function releaseEditWindowClaim(
  applicationRef: ClaimDocumentRefLike,
  onError?: (error: unknown) => void,
): Promise<void> {
  try {
    await applicationRef.update({ editCompletedAt: null });
  } catch (error) {
    onError?.(error);
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => sameValue(left[key], right[key]));
}

export interface VendorEditPatch {
  /** Changed keys only: the new value, or the delete marker when the vendor cleared the field. */
  patch: Record<string, unknown>;
  changedFields: string[];
}

/**
 * The in-place update: for every form-owned key, compares what the form now says (`built`, from
 * buildVendorSubmission) with what is stored. Locked fields, status, approval, payment, the stand
 * order and deployEnv are never in the patch, whatever the request held.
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

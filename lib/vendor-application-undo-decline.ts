import { FieldValue } from 'firebase-admin/firestore';

/**
 * Undo a vendor-application decline (Brad, 1 Dec 2026: an application was declined by mistake and
 * the declined list had no way back). Server-only; the route supplies the authorisation, this
 * decides and writes.
 *
 * A decline only ever happens from `pending` (lib/vendor-application-review.ts), and it issues
 * nothing (no code, stand or email), so there is nothing to revoke and nothing to re-grant here:
 * the application simply returns to `pending` and the admin approves it through the normal flow,
 * which issues the code afresh. No email is sent. The status change and the audit entry share one
 * transaction; a second undo finds `pending` and is refused with 409, so it cannot double-write.
 */
export const VENDOR_APPLICATION_AUDIT_COLLECTION = 'vendorApplicationAudit';
export const UNDO_DECLINE_RESTORED_STATUS = 'pending';

interface TransactionLike {
  get: (ref: unknown) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
  update: (ref: unknown, patch: Record<string, unknown>) => unknown;
  set: (ref: unknown, data: Record<string, unknown>) => unknown;
}

export interface UndoDeclineDb {
  collection: (name: string) => {
    doc: (id?: string) => unknown;
  };
  runTransaction: <T>(fn: (transaction: TransactionLike) => Promise<T>) => Promise<T>;
}

export type UndoDeclineAuthorisation =
  | { ok: true; uid: string; email: string }
  | { ok: false; status: 401 | 403 | 500; error: string };

export type UndoDeclineOutcome =
  | { status: 200; body: { success: true; status: typeof UNDO_DECLINE_RESTORED_STATUS } }
  | { status: 401 | 403 | 404 | 409 | 500; body: { error: string } };

export interface UndoDeclineDeps {
  authorise: () => Promise<UndoDeclineAuthorisation>;
  db: UndoDeclineDb;
  applicationsCollection: string;
  /** Whether the stored record is visible in the request's environment; a hidden one is not found. */
  isVisible: (record: Record<string, unknown> | undefined) => boolean;
}

export async function undoVendorApplicationDecline(
  id: string,
  deps: UndoDeclineDeps,
): Promise<UndoDeclineOutcome> {
  const auth = await deps.authorise();
  if (!auth.ok) return { status: auth.status, body: { error: auth.error } };

  const ref = deps.db.collection(deps.applicationsCollection).doc(id);
  const auditRef = deps.db.collection(VENDOR_APPLICATION_AUDIT_COLLECTION).doc();

  return deps.db.runTransaction<UndoDeclineOutcome>(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists || !deps.isVisible(snapshot.data())) {
      return { status: 404, body: { error: 'Vendor application not found.' } };
    }
    const current = snapshot.data()?.status;
    if (current !== 'declined') {
      return {
        status: 409,
        body: { error: `Only a declined application can be reinstated (this one is '${String(current)}').` },
      };
    }

    transaction.update(ref, {
      status: UNDO_DECLINE_RESTORED_STATUS,
      reviewedBy: null,
      reviewedAt: null,
      declinedFromStatus: null,
    });
    transaction.set(auditRef, {
      action: 'undo-decline',
      applicationId: id,
      from: 'declined',
      to: UNDO_DECLINE_RESTORED_STATUS,
      byUid: auth.uid,
      byEmail: auth.email,
      at: FieldValue.serverTimestamp(),
    });
    return { status: 200, body: { success: true, status: UNDO_DECLINE_RESTORED_STATUS } };
  });
}

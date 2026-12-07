import { randomBytes } from 'node:crypto';

import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { initAdmin } from '@/lib/firebase-admin';
import { photoLinkIsCurrent } from '@/lib/vendor-photo-link-generation';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { createVersionedUploadSink, type VersionedUploadSink } from '@/lib/vendor-upload-promote';
import { isUploadLockedStatus } from '@/lib/vendor-upload-lock';

/**
 * REFERENCE GOLDEN for lib/vendor-upload-io.ts (vendor-upload-hardening, ADR-1 v2). Server-only: the
 * Storage and Firestore side of the write-once upload, shared by both public vendor upload routes so
 * the transaction's predicate cannot drift between them. Called only after authoriseVendorUpload
 * passed, with the generation the verified token carries.
 */
export function vendorUploadSink(request: Request, tokenGeneration: number): VersionedUploadSink {
  const bucket = () => getStorage(initAdmin()).bucket();
  const db = () => getFirestore(initAdmin());

  return createVersionedUploadSink(
    {
      createObject: async (path, bytes, contentType) => {
        // ifGenerationMatch 0: create only, never replace an existing object.
        await bucket().file(path).save(bytes, { contentType, resumable: false, preconditionOpts: { ifGenerationMatch: 0 } });
      },
      deleteObject: async (path) => {
        await bucket().file(path).delete({ ignoreNotFound: true });
      },
      commitIfUploadable: async (submissionId, patch, pathField) => {
        const ref = db().collection(VENDOR_SUBMISSIONS_COLLECTION).doc(submissionId);
        // Admin SDK transactions lock what they read: the review route's decision transaction and the
        // resend route's rotation transaction cannot commit between this read and this write.
        return db().runTransaction(async (tx) => {
          const snapshot = await tx.get(ref);
          const data = snapshot.data();
          if (
            !snapshot.exists ||
            !formRecordVisibleToRequest(request, data) ||
            isUploadLockedStatus(data?.status) ||
            !photoLinkIsCurrent(tokenGeneration, data)
          ) {
            return { committed: false } as const;
          }
          tx.update(ref, patch);
          return { committed: true, previousPath: data?.[pathField] } as const;
        });
      },
      reportCleanupFailure: (path, error) => {
        console.error(
          '[vendors/upload] best-effort cleanup failed; object left in place:',
          path,
          error instanceof Error ? error.name : 'unknown error',
        );
      },
    },
    () => randomBytes(16).toString('hex'),
  );
}

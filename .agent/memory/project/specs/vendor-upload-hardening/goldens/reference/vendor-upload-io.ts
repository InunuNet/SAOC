import { randomBytes } from 'node:crypto';

import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { initAdmin } from '@/lib/firebase-admin';
import { photoLinkIsCurrent } from '@/lib/vendor-photo-link-generation';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { createStagedUploadSink, type StagedUploadSink } from '@/lib/vendor-upload-promote';
import { isUploadLockedStatus } from '@/lib/vendor-upload-lock';

/**
 * REFERENCE GOLDEN for lib/vendor-upload-io.ts (vendor-upload-hardening, ADR-1). Server-only: the
 * Storage and Firestore side of the staged promote, shared by both public vendor upload routes so
 * the transaction's predicate cannot drift between them. Called only after authoriseVendorUpload
 * passed, with the generation the verified token carries.
 */
export function vendorUploadSink(request: Request, tokenGeneration: number): StagedUploadSink {
  const bucket = () => getStorage(initAdmin()).bucket();
  const db = () => getFirestore(initAdmin());

  return createStagedUploadSink(
    {
      saveObject: async (path, bytes, contentType) => {
        await bucket().file(path).save(bytes, { contentType });
      },
      moveObject: async (from, to) => {
        await bucket().file(from).move(to);
      },
      deleteObject: async (path) => {
        await bucket().file(path).delete({ ignoreNotFound: true });
      },
      commitIfUploadable: async (submissionId, patch) => {
        const ref = db().collection(VENDOR_SUBMISSIONS_COLLECTION).doc(submissionId);
        // Admin SDK transactions lock what they read: the review route's decision transaction
        // cannot commit between this read and this write.
        return db().runTransaction(async (tx) => {
          const snapshot = await tx.get(ref);
          const data = snapshot.data();
          if (
            !snapshot.exists ||
            !formRecordVisibleToRequest(request, data) ||
            isUploadLockedStatus(data?.status) ||
            !photoLinkIsCurrent(tokenGeneration, data)
          ) {
            return false;
          }
          tx.update(ref, patch);
          return true;
        });
      },
    },
    () => randomBytes(16).toString('hex'),
  );
}

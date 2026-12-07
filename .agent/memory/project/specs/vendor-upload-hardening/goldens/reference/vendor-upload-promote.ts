/**
 * REFERENCE GOLDEN for lib/vendor-upload-promote.ts (vendor-upload-hardening, ADR-1). The dev may
 * restructure internals; every exported name and signature, and the behaviour pinned by
 * goldens/staged-promote.test.mjs, must hold.
 *
 * Staged promote: a public vendor upload never writes the real object path directly. The bytes go
 * to a unique staging object first; the submission's path fields are written only inside the
 * Firestore transaction that confirms, on a fresh read, that the submission is still visible,
 * undecided and still on the photo-link generation the uploader's token carries; only after that
 * commit is the staging object moved over the real path. A transaction that refuses discards the
 * staging object, so a decision (or a link rotation) that lands mid-upload leaves the real object
 * and the fields exactly as they were.
 *
 * Restores bef9927dc (4 Dec, lost in a later merge) for BOTH upload routes, as a pure module so the
 * ordering is proven offline. Pure: no Firebase import; Storage and the transaction are injected.
 */

/** Separator between the real path and the staging nonce. Ownership checks never accept it. */
export const STAGING_MARKER = '.staging-';

const NONCE_SHAPE = /^[0-9a-f]{32}$/;

/** `<finalPath>.staging-<32 hex>`: same folder as the real object, never a planned path. */
export function stagingPathFor(finalPath: string, nonce: string): string {
  if (typeof finalPath !== 'string' || finalPath.length === 0 || finalPath.includes(STAGING_MARKER)) {
    throw new Error('vendor-upload-promote: invalid final path');
  }
  if (!NONCE_SHAPE.test(nonce)) throw new Error('vendor-upload-promote: nonce must be 32 lowercase hex');
  return `${finalPath}${STAGING_MARKER}${nonce}`;
}

export function isStagingPath(path: unknown): boolean {
  return typeof path === 'string' && path.includes(STAGING_MARKER);
}

export type SubmissionPatch = Record<string, string | Date>;

/** What the route injects. Every method may throw; deleteObject must treat not-found as success. */
export interface StagedUploadIO {
  saveObject(path: string, bytes: Buffer, contentType: string): Promise<void>;
  moveObject(from: string, to: string): Promise<void>;
  deleteObject(path: string): Promise<void>;
  /**
   * One Firestore transaction: re-read the submission, and write `patch` only when it still accepts
   * this upload (exists, visible to this host, not approved/rejected, photo-link generation equal to
   * the token's). true = patch written; false = refused, nothing written.
   */
  commitIfUploadable(submissionId: string, patch: SubmissionPatch): Promise<boolean>;
}

/** The two handler callbacks the sink provides (same names as the handlers' deps). */
export interface StagedUploadSink {
  uploadFile(plan: { storagePath: string }, fileBase64: string, mimeType: string): Promise<void>;
  /** true = committed and promoted; false = refused (staging object already discarded). */
  updateSubmission(submissionId: string, patch: SubmissionPatch): Promise<boolean>;
}

async function discardQuietly(io: StagedUploadIO, path: string, cause: unknown): Promise<never> {
  try {
    await io.deleteObject(path);
  } catch {
    // The original failure is the one that matters; the staging object is left for the purge.
  }
  throw cause;
}

/**
 * One sink per request. uploadFile stages; updateSubmission commits in the transaction, then
 * promotes (or discards on refusal). A second uploadFile, or updateSubmission before uploadFile,
 * is a programming error and throws.
 */
export function createStagedUploadSink(io: StagedUploadIO, newNonce: () => string): StagedUploadSink {
  let staged: { stagingPath: string; finalPath: string } | null = null;
  let used = false;

  return {
    async uploadFile(plan, fileBase64, mimeType) {
      if (used) throw new Error('vendor-upload-promote: one upload per sink');
      used = true;
      const stagingPath = stagingPathFor(plan.storagePath, newNonce());
      staged = { stagingPath, finalPath: plan.storagePath };
      try {
        await io.saveObject(stagingPath, Buffer.from(fileBase64, 'base64'), mimeType);
      } catch (error) {
        await discardQuietly(io, stagingPath, error);
      }
    },

    async updateSubmission(submissionId, patch) {
      if (staged === null) throw new Error('vendor-upload-promote: nothing staged to commit');
      const { stagingPath, finalPath } = staged;
      staged = null;

      let committed: boolean;
      try {
        committed = await io.commitIfUploadable(submissionId, patch);
      } catch (error) {
        return discardQuietly(io, stagingPath, error);
      }

      if (!committed) {
        await io.deleteObject(stagingPath);
        return false;
      }

      try {
        await io.moveObject(stagingPath, finalPath);
      } catch (error) {
        return discardQuietly(io, stagingPath, error);
      }
      return true;
    },
  };
}

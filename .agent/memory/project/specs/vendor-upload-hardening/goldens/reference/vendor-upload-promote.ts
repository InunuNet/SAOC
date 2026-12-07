/**
 * REFERENCE GOLDEN for lib/vendor-upload-promote.ts (vendor-upload-hardening, ADR-1 v2). The dev may
 * restructure internals; every exported name and signature, and the behaviour pinned by
 * goldens/vendor-upload-promote.test.mjs, must hold.
 *
 * Write-once revisions, pointer swap in the transaction. Every public vendor upload creates a NEW,
 * never-overwritten object `<slot>.<32 hex revision>.<ext>` in the vendor's own folder. The submission's
 * path field is the pointer: it moves to the new object only inside the Firestore transaction that
 * re-confirms, on a fresh read, that the submission still accepts this link's upload. Nothing that a
 * pointer can reference changes after the commit, so a decision or a link rotation that commits
 * after the upload's transaction sees exactly the bytes the pointer names, and two uploads to one slot
 * end with the pointer, the bytes and the timestamp of the LAST commit.
 *
 * After the transaction, cleanup is best effort and never changes the answer: a refused upload's own
 * object is deleted; a committed upload deletes the object the pointer used to name, only when that
 * object is this vendor's own object for the same slot. A cleanup failure is reported, not thrown.
 * A transaction that throws deletes nothing (its outcome may be unknown; an orphan is harmless, a
 * pointer to a deleted object is not).
 *
 * Pure: no Firebase import; Storage and the transaction are injected.
 */

/** 128-bit revision, lowercase hex. */
export const REVISION_PATTERN = /^[0-9a-f]{32}$/;

/** Every extension a planned vendor upload path can end in (marketing images, proof of payment). */
const ASSET_EXTENSIONS = ['jpg', 'png', 'webp', 'pdf'] as const;

function splitPlannedPath(plannedPath: string): { stem: string; extension: string } {
  if (typeof plannedPath !== 'string') throw new Error('vendor-upload-promote: planned path must be a string');
  const dot = plannedPath.lastIndexOf('.');
  const slash = plannedPath.lastIndexOf('/');
  if (dot <= slash + 1 || dot === plannedPath.length - 1) {
    throw new Error('vendor-upload-promote: planned path has no extension');
  }
  const extension = plannedPath.slice(dot + 1);
  if (!(ASSET_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new Error('vendor-upload-promote: planned path has an unknown extension');
  }
  return { stem: plannedPath.slice(0, dot), extension };
}

/** `vendor-marketing/<id>/logo.png` + rev -> `vendor-marketing/<id>/logo.<rev>.png`. */
export function revisionedAssetPath(plannedPath: string, revision: string): string {
  if (!REVISION_PATTERN.test(revision)) throw new Error('vendor-upload-promote: revision must be 32 lowercase hex');
  const { stem, extension } = splitPlannedPath(plannedPath);
  if (/\.[0-9a-f]{32}$/.test(stem)) throw new Error('vendor-upload-promote: planned path is already a revision');
  return `${stem}.${revision}.${extension}`;
}

/**
 * True when `candidate` is an object of the same vendor and slot as `plannedPath`: the legacy
 * deterministic name with any asset extension, or any revision of it. Whole-string match against
 * the planned stem (which the planners build only from a safe submission id), so another vendor's
 * folder, another slot, traversal or a foreign prefix never match. Gate for the post-commit delete.
 */
export function isSameSlotObject(plannedPath: string, candidate: unknown): candidate is string {
  if (typeof candidate !== 'string') return false;
  const { stem } = splitPlannedPath(plannedPath);
  if (!candidate.startsWith(`${stem}.`)) return false;
  const rest = candidate.slice(stem.length + 1);
  return new RegExp(`^(?:[0-9a-f]{32}\\.)?(?:${ASSET_EXTENSIONS.join('|')})$`).test(rest);
}

export type SubmissionPatch = Record<string, string | Date>;

export type CommitOutcome = { committed: true; previousPath: unknown } | { committed: false };

/** What the route injects. */
export interface VersionedUploadIO {
  /** Create-only write: must fail rather than replace an object that already exists. */
  createObject(path: string, bytes: Buffer, contentType: string): Promise<void>;
  /** Not-found counts as success. */
  deleteObject(path: string): Promise<void>;
  /**
   * One Firestore transaction: re-read the submission; when it still accepts this upload (exists,
   * visible to this host, not approved/rejected, photo-link generation equal to the token's) read
   * `pathField`'s current value as previousPath, write `patch`, and return committed. Otherwise
   * write nothing and return { committed: false }.
   */
  commitIfUploadable(submissionId: string, patch: SubmissionPatch, pathField: string): Promise<CommitOutcome>;
  /** A best-effort cleanup failed; log it. Must not throw. */
  reportCleanupFailure(path: string, error: unknown): void;
}

/** The handler callbacks the sink provides (same names as the handlers' deps). */
export interface VersionedUploadSink {
  /** Creates the revision object and returns its path, which the handler writes into the patch. */
  uploadFile(plan: { storagePath: string }, fileBase64: string, mimeType: string): Promise<string>;
  /** true = the pointer now names this upload's object; false = refused, nothing written. */
  updateSubmission(submissionId: string, patch: SubmissionPatch, pathField?: string): Promise<boolean>;
}

/**
 * One sink per request. A second uploadFile, an updateSubmission before uploadFile, a missing path
 * field, or a patch whose path field does not name this upload's object is a programming error and
 * throws.
 */
export function createVersionedUploadSink(io: VersionedUploadIO, newRevision: () => string): VersionedUploadSink {
  let created: { objectPath: string; plannedPath: string } | null = null;
  let used = false;

  const cleanUp = async (path: string): Promise<void> => {
    try {
      await io.deleteObject(path);
    } catch (error) {
      io.reportCleanupFailure(path, error);
    }
  };

  return {
    async uploadFile(plan, fileBase64, mimeType) {
      if (used) throw new Error('vendor-upload-promote: one upload per sink');
      used = true;
      const objectPath = revisionedAssetPath(plan.storagePath, newRevision());
      // A failed create leaves nothing referenced (no pointer names it yet); never delete here, since
      // a create-only failure means the name exists and is not ours.
      await io.createObject(objectPath, Buffer.from(fileBase64, 'base64'), mimeType);
      created = { objectPath, plannedPath: plan.storagePath };
      return objectPath;
    },

    async updateSubmission(submissionId, patch, pathField) {
      if (created === null) throw new Error('vendor-upload-promote: nothing uploaded to commit');
      if (typeof pathField !== 'string' || patch[pathField] !== created.objectPath) {
        throw new Error('vendor-upload-promote: the patch must point the path field at this upload');
      }
      const { objectPath, plannedPath } = created;
      created = null;

      const outcome = await io.commitIfUploadable(submissionId, patch, pathField);
      if (!outcome.committed) {
        await cleanUp(objectPath);
        return false;
      }
      const previous = outcome.previousPath;
      if (previous !== objectPath && isSameSlotObject(plannedPath, previous)) await cleanUp(previous);
      return true;
    },
  };
}

/**
 * Round 2 BUG 17 -- the review routes used to read, decide and write as three separate steps,
 * so two admins acting at once both passed the decision and both wrote (two codes minted, two
 * emails sent). This helper does read, decide and write inside ONE Firestore transaction: the
 * second admin's transaction re-reads the committed status and is refused.
 *
 * Pure of any Firebase initialisation: only the type-only imports below touch firebase-admin.
 */

import type { DocumentData, DocumentReference, Firestore } from 'firebase-admin/firestore';

export type ReviewDecisionLike =
  | { ok: true; patch: object }
  | { ok: false; error: string };

export type ReviewTransitionOutcome =
  | { kind: 'not-found' }
  | { kind: 'refused'; error: string }
  | { kind: 'committed'; data: DocumentData };

/**
 * Reads `ref`, asks `decide` about the data just read and, when allowed, writes the patch in the
 * same transaction. `decide` may run more than once (Firestore retries on contention) so it must
 * be pure. Returns the pre-write document data on commit, for the post-commit emails.
 */
export async function commitReviewTransition(
  db: Firestore,
  ref: DocumentReference,
  decide: (data: DocumentData) => ReviewDecisionLike,
): Promise<ReviewTransitionOutcome> {
  return db.runTransaction(async (transaction): Promise<ReviewTransitionOutcome> => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return { kind: 'not-found' };
    const data = snapshot.data() ?? {};
    const decision = decide(data);
    if (!decision.ok) return { kind: 'refused', error: decision.error };
    transaction.update(ref, decision.patch);
    return { kind: 'committed', data };
  });
}

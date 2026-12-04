import type {
  CollectionReference,
  DocumentReference,
  Firestore,
  Transaction,
} from 'firebase-admin/firestore';

import { envOfFormRecord } from './deploy-env.ts';

import { plantEntryDigest } from './plant-entry-digest.ts';
import {
  PLANT_ENTRIES_COLLECTION,
  buildPlantEntry,
  type PlantEntryDraft,
} from './plant-entry.ts';

/**
 * Admin SDK side of the plant entry form. One transaction takes the next grower number from the
 * single counter and creates the entry at `plantEntries/{growerCode}`. The number is never
 * shared or reused: two concurrent submits read the same counter, so Firestore aborts and retries
 * one of them against the new value. `create` fails if the id exists, and that error is thrown,
 * never swallowed. The counter is written with an explicit `last`, never FieldValue.increment.
 */

export const PLANT_ENTRY_COUNTER_PATH = 'plantEntryCounters/growerNumber'; // field `last`
/** Beta numbers from its own counter in the same collection, so it never spends a live number. */
export const PLANT_ENTRY_BETA_COUNTER_PATH = 'plantEntryCounters/growerNumber-beta';
const BETA_ENTRY_ID_PREFIX = 'beta-';

/** The live counter keeps its id; beta has its own. Anything else throws and touches nothing. */
export function plantEntryCounterPath(env: 'live' | 'beta'): string {
  if (env === 'live') return PLANT_ENTRY_COUNTER_PATH;
  if (env === 'beta') return PLANT_ENTRY_BETA_COUNTER_PATH;
  throw new Error('plant entry counter: environment must be live or beta');
}

/**
 * The document id of an entry. Live keeps the grower code; beta is prefixed, because its own
 * counter repeats the same numbers and the two would otherwise collide at plantEntries/{code}.
 * The grower code shown to the person is unchanged.
 */
export function plantEntryDocId(env: 'live' | 'beta', growerCode: string): string {
  return env === 'beta' ? `${BETA_ENTRY_ID_PREFIX}${growerCode}` : growerCode;
}

function nextGrowerNumber(snapshot: { exists: boolean; data(): unknown }): number {
  if (!snapshot.exists) return 1;
  const data = snapshot.data();
  // Narrowed to a non-null object by the typeof check; `last` is validated just below.
  const last = typeof data === 'object' && data !== null ? (data as { last?: unknown }).last : undefined;
  if (typeof last !== 'number' || !Number.isSafeInteger(last) || last < 0) {
    throw new Error('plant entry counter holds an invalid value');
  }
  return last + 1;
}

export const PLANT_ENTRY_SUBMISSIONS_COLLECTION = 'plantEntrySubmissions';

interface IssuedEntry {
  growerCode: string;
  plantIds: string[];
  /** Digest of the content the token was first used with; undefined on a record without one. */
  digest: string | undefined;
  /** The environment stamp the token record was written with; undefined on a legacy record. */
  deployEnv: unknown;
}

function issuedFrom(snapshot: { exists: boolean; data(): unknown }): IssuedEntry | undefined {
  if (!snapshot.exists) return undefined;
  const data = snapshot.data();
  // Narrowed to a non-null object by the typeof check; each field read below is type-checked.
  const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  const { growerCode, plantIds, digest, deployEnv } = record;
  if (typeof growerCode !== 'string' || !Array.isArray(plantIds)) {
    throw new Error('plant entry submission record is malformed');
  }
  if (!plantIds.every((id): id is string => typeof id === 'string')) {
    throw new Error('plant entry submission record is malformed');
  }
  return { growerCode, plantIds, digest: typeof digest === 'string' ? digest : undefined, deployEnv };
}

/**
 * The id of a submission-token record. Live keeps the token; beta is prefixed (a token is a UUID,
 * so the two can never collide), which means a beta record can never block a live token.
 */
export function plantEntryTokenDocId(env: 'live' | 'beta', token: string): string {
  if (env === 'live') return token;
  if (env === 'beta') return `${BETA_ENTRY_ID_PREFIX}${token}`;
  throw new Error('plant entry token: environment must be live or beta');
}

interface TokenRecordLookup {
  earlier: ReturnType<typeof issuedFrom>;
  /** A record at the token's id carries a stamp this build does not know. */
  blockedByUnknownStamp: boolean;
  /** The write replaces a beta record an older build left at the live id. */
  replacesRecord: boolean;
}

/**
 * Finds the record this environment issued for a token. Records of the other environment are
 * invisible: a live write is never blocked by a beta record and the reverse. A beta record an
 * older build left at the bare token id still answers beta replays.
 */
async function findTokenRecord(
  tx: Transaction,
  submissions: CollectionReference,
  env: 'live' | 'beta',
  token: string,
  ownRef: DocumentReference,
): Promise<TokenRecordLookup> {
  const own = issuedFrom(await tx.get(ownRef));
  if (own !== undefined && envOfFormRecord(own.deployEnv) === env) {
    return { earlier: own, blockedByUnknownStamp: false, replacesRecord: false };
  }
  if (env === 'beta') {
    const legacy = issuedFrom(await tx.get(submissions.doc(token)));
    const legacyIsBeta = legacy !== undefined && envOfFormRecord(legacy.deployEnv) === 'beta';
    return { earlier: legacyIsBeta ? legacy : undefined, blockedByUnknownStamp: false, replacesRecord: false };
  }
  if (own === undefined) return { earlier: undefined, blockedByUnknownStamp: false, replacesRecord: false };
  const stamp = envOfFormRecord(own.deployEnv);
  return { earlier: undefined, blockedByUnknownStamp: stamp === 'unknown', replacesRecord: stamp === 'beta' };
}

/**
 * What a call to commitPlantEntry decided. `closed`: the token is new and the closing instant has
 * passed, nothing was written. Otherwise an entry: `replayed` is true when the token already
 * issued it, and `sameContent` is false when a replay carries different content than the first
 * use (the handler refuses those and shows no code). A new entry is always `sameContent: true`.
 */
export type CommitOutcome =
  | { closed: true }
  | { closed: false; growerCode: string; plantIds: string[]; replayed: boolean; sameContent: boolean };

/**
 * One form session is at most one entry. `submissionToken` (already validated as a random UUID)
 * names a record at `plantEntrySubmissions/{token}` that is read INSIDE the same transaction that
 * takes the counter: if it exists the entry already issued is returned and nothing is written,
 * whatever else this call carries (the first write wins); if not, the entry, the counter step and
 * the token record are committed together. Two concurrent calls with one token read the same
 * missing record, so Firestore retries the loser, which then finds it. The token is used for
 * nothing else. The token record also holds a SHA-256 digest of the canonical content (T2), so a
 * replay reports whether it carries the same content; the closing instant is applied only when the
 * token record does not exist (T3), inside the transaction.
 */
export async function commitPlantEntry(
  db: Firestore,
  input: PlantEntryDraft,
  now: Date,
  submissionToken: string,
  isOpen: (now: Date) => boolean,
  /** Environment stamp (split F5), taken from the request host by the route. */
  deployEnv: 'live' | 'beta',
): Promise<CommitOutcome> {
  const counterPath = plantEntryCounterPath(deployEnv);
  const digest = plantEntryDigest(input);
  return db.runTransaction(async (tx): Promise<CommitOutcome> => {
    const submissions = db.collection(PLANT_ENTRY_SUBMISSIONS_COLLECTION);
    const tokenRef = submissions.doc(plantEntryTokenDocId(deployEnv, submissionToken));
    const counterRef = db.doc(counterPath);
    const found = await findTokenRecord(tx, submissions, deployEnv, submissionToken, tokenRef);
    const earlier = found.earlier;
    // A replay is answered whatever the time: the closing instant stops NEW entries only.
    if (earlier !== undefined) {
      const { growerCode, plantIds } = earlier;
      return { closed: false, growerCode, plantIds, replayed: true, sameContent: earlier.digest === digest };
    }
    if (found.blockedByUnknownStamp) {
      // The token names a record this build cannot classify: answered as a replay with different
      // content (the route's generic failure), nothing is written and nothing leaves it.
      return { closed: false, growerCode: '', plantIds: [], replayed: true, sameContent: false };
    }
    if (!isOpen(now)) return { closed: true };
    const growerNumber = nextGrowerNumber(await tx.get(counterRef));
    const entry = buildPlantEntry(input, { growerNumber, now });
    const plantIds = entry.plants.map((plant) => plant.plantId);
    tx.create(db.collection(PLANT_ENTRIES_COLLECTION).doc(plantEntryDocId(deployEnv, entry.growerCode)), {
      ...entry,
      deployEnv,
    });
    // The digest binds this token to this one content; the content itself is not stored here.
    const tokenRecord = { growerCode: entry.growerCode, plantIds, digest, deployEnv };
    // A live write may land on a beta record an older build left at the live id: replace it.
    if (found.replacesRecord) tx.set(tokenRef, tokenRecord);
    else tx.create(tokenRef, tokenRecord);
    tx.set(counterRef, { last: growerNumber });
    return { closed: false, growerCode: entry.growerCode, plantIds, replayed: false, sameContent: true };
  });
}

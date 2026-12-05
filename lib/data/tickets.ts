import { getFirestore, Timestamp, type Transaction } from 'firebase-admin/firestore';

import { paymentRecordHoldsSeatIn, type DeployEnv } from '../deploy-env.ts';

// F6 (conference-workshop-tickets, M4) — changed from the `@/lib/firebase-admin` alias to
// a relative, explicit-`.ts`-extension specifier (zero behaviour change; Next.js resolves
// both identically). lib/view-models/load-ticket-card.ts statically imports
// lib/data/pool-remaining.ts, which statically imports THIS file — under this feature's
// own contracts/checks/*.mjs harness (a bare tsx/esm/api register(), no tsconfig option;
// see lib/data/pool-remaining.ts's own header comment on the same limitation), resolving a
// deep, fully-static `@/...` import chain in one linking pass fails with
// `Cannot find module '@/lib/firebase-admin'` — this was never exercised end-to-end before
// (every prior check against this file's import chain was a source-text check, never a
// real `import()`). Scoped to this one file/line, not the other 35 call sites still using
// the alias elsewhere in the codebase.
import { initAdmin } from '../firebase-admin.ts';

// F2 (ticketing-pages): server-only helper — imports firebase-admin, so it must only
// ever be called from Server Components or Route Handlers, never from a 'use client'
// file. Used by /tickets to compute per-type "sold out" state (page-states.golden.md).
// 'checked-in' is a sold seat too: the door flips a paid ticket to it (lib/checkin.ts), and a
// counter that drops it hands that seat back out to the next buyer (launch-day E2E, 29 Nov).
const RESERVED_OR_PAID = ['reserved', 'paid', 'checked-in'] as const;

const RESERVED_STATUS = 'reserved';

/**
 * Gateway "buyer did not pay" verdicts that free a reserved seat at once. lib/orders.ts stamps the
 * verdict on the order AND on each of its position docs (never touching `status`), so this count
 * reads it straight off the ticket docs it already loads: no extra read per ticket or per order.
 */
export const DEAD_HOLD_VERDICTS: ReadonlySet<string> = new Set(['cancelled', 'failed', 'abandoned']);

/**
 * An abandoned checkout must not hold its seat forever (S1). Expiry is LAZY: a
 * reservation carries an `expiresAt` Timestamp written at creation, and it simply stops
 * counting the instant that time passes. No sweeper, no cron, no status write — a
 * background writer flipping `reserved -> cancelled` would race the ITN and is the
 * obvious way to cancel a seat somebody has paid for.
 *
 * A `reserved` hold whose gateway verdict is cancelled, failed or abandoned stops counting at
 * once, exactly as if `expiresAt` had passed. A missing verdict field fails closed (the hold
 * counts until `expiresAt`). `paid` and `checked-in` ignore the verdict, so a late Complete after
 * a cancel still settles and keeps its seat.
 *
 * `paid` is never filtered: a payment that lands after the reservation window still wins
 * its seat. A `reserved` document with no `expiresAt` still counts — fails closed, so a
 * writer that forgets the field cannot silently release seats (A24 catches that writer).
 *
 * Filtered in memory, not with `.where('expiresAt', '>', now)`: a range filter alongside
 * the two existing equality filters needs a composite index this project does not deploy.
 */
export function stillHoldsSeat(data: FirebaseFirestore.DocumentData): boolean {
  if (data['status'] !== RESERVED_STATUS) return true;
  const verdict = data['gatewayReportedStatus'];
  if (typeof verdict === 'string' && DEAD_HOLD_VERDICTS.has(verdict)) return false;
  const expiresAt = data['expiresAt'];
  if (!(expiresAt instanceof Timestamp)) return true;
  return expiresAt.toMillis() > Date.now();
}

/**
 * live-beta-split F4 -- a seat counts only in the environment that issued it, decided in memory
 * from the record's own `issuedInTestMode` stamp (no new index, no extra read). A malformed
 * stamp, or an unknown request environment, holds its seat everywhere (paymentRecordHoldsSeatIn).
 * `env` omitted means no environment filter (every record counts), the pre-split behaviour.
 */
function holdsSeatInEnv(data: FirebaseFirestore.DocumentData, env: DeployEnv | undefined): boolean {
  return env === undefined || paymentRecordHoldsSeatIn(env, data['issuedInTestMode']);
}

/**
 * Count reserved + paid tickets for `showId`, grouped by ticket type slug. A ticket
 * counts toward capacity the moment it's reserved (not only once paid) — otherwise
 * two buyers mid-checkout for the last seat could both be shown an available type.
 *
 * Pass `transaction` from the checkout route so the count is a transactional read and
 * the reservation write that follows it cannot race another buyer
 * (contracts/golden/ticketing-hardening/capacity-transaction.golden.md). This stays the
 * single counting path: /tickets uses it for its sold-out badges, and a second,
 * divergent counter is how badge and gate drift apart.
 */
export async function getSoldCountsByTicketType(
  showId: string,
  transaction?: Transaction,
  env?: DeployEnv
): Promise<Record<string, number>> {
  const db = getFirestore(initAdmin());
  const counts: Record<string, number> = {};

  const queries = RESERVED_OR_PAID.map((status) =>
    db.collection('tickets').where('showId', '==', showId).where('status', '==', status)
  );

  // Reads inside a transaction are issued sequentially: they take read locks, and
  // interleaving them with anything else in the same transaction risks a deadlock.
  const snapshots = transaction
    ? await sequentialGet(transaction, queries)
    : await Promise.all(queries.map((query) => query.get()));

  for (const snapshot of snapshots) {
    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (!stillHoldsSeat(data) || !holdsSeatInEnv(data, env)) continue;
      const ticketType = data['ticketType'] as string;
      counts[ticketType] = (counts[ticketType] ?? 0) + 1;
    }
  }

  return counts;
}

async function sequentialGet(
  transaction: Transaction,
  queries: FirebaseFirestore.Query[]
): Promise<FirebaseFirestore.QuerySnapshot[]> {
  const snapshots: FirebaseFirestore.QuerySnapshot[] = [];
  for (const query of queries) {
    snapshots.push(await transaction.get(query));
  }
  return snapshots;
}

/**
 * F4 (conference-workshop-tickets, M2) — day-qualified sibling to
 * getSoldCountsByTicketType() above, for TRUE per-day capacity caps (e.g. Day Visitor's
 * 1000-per-day pool). Reuses the EXACT SAME query shape (tickets collection, showId
 * equality, reserved/paid status, stillHoldsSeat() filter) — this is intentionally not a
 * second, differently-constructed query. For each matching document whose `ticketType`
 * is a member of `dayQualifiedTypes` AND which carries a `chosenDay`, the count is keyed
 * `${ticketType}::${chosenDay}` instead of plain `ticketType`; every other document
 * (either a non-day-qualified type, or a day-qualified type with no chosenDay recorded)
 * keeps a plain `ticketType` key. This means the two functions' outputs can be merged
 * with `Object.assign()` with no key collision — a day-qualified document never produces
 * the same key as a plain one. See
 * .agent/memory/project/specs/conference-workshop-tickets/goldens/f4-capacity-pricing-engine.golden.md
 * §2.
 */
export async function getSoldCountsByTicketTypeAndDay(
  showId: string,
  dayQualifiedTypes: Set<string>,
  transaction?: Transaction,
  env?: DeployEnv
): Promise<Record<string, number>> {
  const db = getFirestore(initAdmin());
  const counts: Record<string, number> = {};

  const queries = RESERVED_OR_PAID.map((status) =>
    db.collection('tickets').where('showId', '==', showId).where('status', '==', status)
  );

  const snapshots = transaction
    ? await sequentialGet(transaction, queries)
    : await Promise.all(queries.map((query) => query.get()));

  for (const snapshot of snapshots) {
    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (!stillHoldsSeat(data) || !holdsSeatInEnv(data, env)) continue;
      const ticketType = data['ticketType'] as string;
      const chosenDay = data['chosenDay'] as string | null | undefined;
      const key =
        dayQualifiedTypes.has(ticketType) && chosenDay ? `${ticketType}::${chosenDay}` : ticketType;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }

  return counts;
}

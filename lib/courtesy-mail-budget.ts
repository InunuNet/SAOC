/**
 * Durable global daily budget for the mail the public forms send on their own (security H1).
 *
 * Every public form (contact, sponsor enquiry, vendor application, plant entry) sends a courtesy
 * acknowledgement to the submitter and a notice to the committee. The only limit on those was
 * per IP, and Resend's free plan allows 100 mails a day in total, so a spread of addresses could
 * use the quota up and make ticket receipts and vendor payment links fail.
 *
 * This is a global cap, one Firestore document per SAST day, `courtesyMail/{YYYY-MM-DD}`, with two
 * counters. One transaction per send: a read, and a write only when the slot is granted.
 *
 *  - `courtesy`: the acknowledgement to the submitter. Over the cap the acknowledgement is
 *    skipped, the submission is still stored and the success screen is unchanged. It fails
 *    CLOSED: when the counter cannot be read the acknowledgement is skipped.
 *  - `adminNotice`: the notice to the committee. A separate, higher cap, so spam of
 *    acknowledgements never silences real notices. It fails OPEN: a counter outage must not hide
 *    a real enquiry from the committee, and the per-IP limits still bound it.
 *
 * Transactional mail (ticket receipts, vendor approval and codes, payment links, password
 * resets, admin mail) never passes through here and is never counted or blocked.
 *
 * Cap reasoning: 30 + 40 = 70 form mails at worst, leaving 30 of Resend's 100 for transactional
 * mail. Genuine volume is a handful of form submissions a day. The counter is raised before the
 * send, so a send Resend rejects still uses its slot (conservative). Logs carry the kind, the
 * day and the exception type only: never an address, a name or message text.
 *
 * firebase-admin is imported lazily so the pure parts run in tests without it.
 */

export const COURTESY_MAIL_COLLECTION = 'courtesyMail';

/** Acknowledgements to submitters per SAST day, all public forms together. */
export const COURTESY_MAIL_DAILY_CAP = 30;
/** Committee notices per SAST day, all public forms together; higher than the acknowledgements. */
export const ADMIN_NOTICE_DAILY_CAP = 40;

/** Longest a Firestore call may take before the counter counts as unavailable. */
export const COURTESY_BUDGET_TIMEOUT_MS = 1500;

const MS_PER_HOUR = 3_600_000;
/** South Africa is UTC+2 all year and has no daylight saving. */
const SAST_OFFSET_HOURS = 2;
const DAY_KEY_LENGTH = 10;

export type CourtesyMailKind = 'courtesy' | 'adminNotice';

const CAP_BY_KIND: Record<CourtesyMailKind, number> = {
  courtesy: COURTESY_MAIL_DAILY_CAP,
  adminNotice: ADMIN_NOTICE_DAILY_CAP,
};

/** `YYYY-MM-DD` of the SAST day, so the counter resets at South African midnight. */
export function sastDayKey(now: Date): string {
  return new Date(now.getTime() + SAST_OFFSET_HOURS * MS_PER_HOUR).toISOString().slice(0, DAY_KEY_LENGTH);
}

export interface CourtesyMailStore {
  /**
   * Atomically: when the day's `kind` counter is below `cap`, raise it by one and return true;
   * otherwise change nothing and return false. Rejects when the store fails.
   */
  consume(dayKey: string, kind: CourtesyMailKind, cap: number, now: Date): Promise<boolean>;
}

interface BudgetTransaction {
  get(ref: object): Promise<{ data(): Record<string, unknown> | undefined }>;
  set(ref: object, data: Record<string, unknown>, options: { merge: true }): unknown;
}

interface BudgetDb {
  collection(name: string): { doc(id: string): object };
  runTransaction<T>(fn: (tx: BudgetTransaction) => Promise<T>): Promise<T>;
}

function readCounter(data: Record<string, unknown> | undefined, kind: CourtesyMailKind): number {
  const value = data?.[kind];
  // Missing is a day with no sends; any other type is unreadable and counts as full (fail closed).
  if (value === undefined) return 0;
  return typeof value === 'number' ? value : Number.POSITIVE_INFINITY;
}

/** Firestore-backed store. Every written field is defined: no undefined reaches Firestore. */
export function createFirestoreCourtesyMailStore(getDb: () => Promise<BudgetDb>): CourtesyMailStore {
  return {
    consume: async (dayKey, kind, cap, now) => {
      const db = await getDb();
      const ref = db.collection(COURTESY_MAIL_COLLECTION).doc(dayKey);
      return db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        const count = readCounter(snapshot.data(), kind);
        if (count >= cap) return false;
        tx.set(ref, { day: dayKey, [kind]: count + 1, updatedAt: now }, { merge: true });
        return true;
      });
    },
  };
}

async function defaultStore(): Promise<CourtesyMailStore> {
  const { getFirestore } = await import('firebase-admin/firestore');
  const { initAdmin } = await import('./firebase-admin');
  // Cast, with reason: the Admin SDK Firestore satisfies this structural subset, but its
  // overloaded generics do not unify with the narrower interface under strict checking.
  return createFirestoreCourtesyMailStore(async () => getFirestore(initAdmin()) as unknown as BudgetDb);
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('courtesy mail budget timed out')), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export interface CourtesyMailDeps {
  store?: CourtesyMailStore;
  now?: () => Date;
  timeoutMs?: number;
}

function logBudget(event: string, kind: CourtesyMailKind, dayKey: string, error?: unknown): void {
  console.warn(
    JSON.stringify({
      event,
      kind,
      day: dayKey,
      ...(error === undefined ? {} : { exceptionType: error instanceof Error ? error.name : typeof error }),
    }),
  );
}

/** True when one more `kind` mail may go out today. Never throws. */
export async function reserveCourtesyMailSlot(
  kind: CourtesyMailKind,
  deps: CourtesyMailDeps = {},
): Promise<boolean> {
  const now = (deps.now ?? (() => new Date()))();
  const dayKey = sastDayKey(now);
  try {
    const store = deps.store ?? (await defaultStore());
    const granted = await withTimeout(
      store.consume(dayKey, kind, CAP_BY_KIND[kind], now),
      deps.timeoutMs ?? COURTESY_BUDGET_TIMEOUT_MS,
    );
    if (!granted) logBudget('courtesy-mail-budget-exhausted', kind, dayKey);
    return granted;
  } catch (error) {
    logBudget('courtesy-mail-budget-unavailable', kind, dayKey, error);
    return kind === 'adminNotice';
  }
}

export type BudgetedSend<T> = { state: 'sent'; value: T } | { state: 'skipped' };

/**
 * Runs `send` only when the day's budget for `kind` has a slot. A skipped send is not an error:
 * the caller has already stored the submission and carries on. `send` errors propagate unchanged,
 * to the caller's own non-fatal handling.
 */
export async function sendWithinCourtesyBudget<T>(
  kind: CourtesyMailKind,
  send: () => Promise<T>,
  deps: CourtesyMailDeps = {},
): Promise<BudgetedSend<T>> {
  if (!(await reserveCourtesyMailSlot(kind, deps))) return { state: 'skipped' };
  return { state: 'sent', value: await send() };
}

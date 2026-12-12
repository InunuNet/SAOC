/**
 * Durable global daily budget for the mail the public forms send on their own (security H1).
 *
 * Every public form (contact, sponsor enquiry, vendor application, plant entry) sends a courtesy
 * acknowledgement to the submitter and a notice to the committee. The only limit on those was
 * per IP, and Resend's free plan allows 100 mails a day in total, so a spread of addresses could
 * use the quota up and make ticket receipts and vendor payment links fail.
 *
 * What is counted is REAL SENDS. The budget sits on the mailer a sender uses, so one committee
 * notice that fans out to three recipients costs three slots, exactly what Resend counts.
 * `createBudgetedMailer` wraps `mailerFor(env)`; the form routes hand it to the existing senders
 * through their `deps.mailer`, so no sender and no email copy changes.
 *
 * One Firestore document per environment and UTC day, `courtesyMail/{env}-{UTC YYYY-MM-DD}`, with
 * two counters, updated in a transaction (a read, and a write only when the slot is granted):
 *  - `courtesy`: acknowledgements to submitters.
 *  - `adminNotice`: notices to the committee, a separate counter so acknowledgement spam never
 *    silences real notices.
 *
 * Only LIVE is budgeted. Beta and local already have their own cap of BETA_DAILY_MAIL_CAP in
 * lib/mail-budget.ts, and live and beta share one Firestore, so a beta flood must not burn the
 * live slots and a beta send is never charged here before that cap refuses it. Unknown sends
 * nothing at all (refused by sendEmail).
 *
 * Over budget the send is skipped, not failed: the submission is already stored and the caller
 * carries on. FAIL CLOSED: when the counter cannot be read or written (retried only on a
 * transaction abort, never after a timeout), the
 * send is skipped for both kinds. The submission is stored and visible in the admin, so the
 * committee loses only the email. A counter raised before the send stays raised if Resend then
 * rejects the send (conservative).
 *
 * Transactional mail (ticket receipts, vendor approval and codes, payment links, password
 * resets, admin mail) never passes through here and is never counted or blocked.
 *
 * Logs carry the kind, the environment and the day only, plus the exception type on a store
 * failure: never an address, a name or message text.
 *
 * firebase-admin is imported lazily so the pure parts run in tests without it.
 */
import type { DeployEnv } from './deploy-env.ts';
import { utcDayKey } from './mail-budget.ts';
import type { SendEmailInput, mailerFor } from './email.ts';

export const COURTESY_MAIL_COLLECTION = 'courtesyMail';

// Worst-case budget arithmetic. Resend allows 100 mails per UTC day, for everything, and live
// and beta share one Resend key. Live form mail may use at most
// COURTESY_MAIL_DAILY_CAP + ADMIN_NOTICE_DAILY_CAP = 20 + 30 = 50 sends. Beta has its own cap of
// BETA_DAILY_MAIL_CAP = 30 (lib/mail-budget.ts), so the worst day is 50 live + 30 beta = 80,
// which leaves 20 for receipts, vendor codes, payment links and password resets. Beta use is
// normally near zero, so in practice about 50 are left.
// A notice costs one send per recipient (two or three on live), so 30 sends is about ten real
// submissions a day, far above genuine volume of a handful.
/** Acknowledgement sends to submitters per UTC day, all public forms together. */
export const COURTESY_MAIL_DAILY_CAP = 20;
/** Committee notice sends (one per recipient) per UTC day, all public forms together. */
export const ADMIN_NOTICE_DAILY_CAP = 30;
/** Most live form mail on any day. */
export const FORM_MAIL_DAILY_TOTAL_CAP = COURTESY_MAIL_DAILY_CAP + ADMIN_NOTICE_DAILY_CAP;

/**
 * Longest one Firestore attempt may take before it counts as failed. Generous so a cold-start
 * gRPC setup is not a failure. After a timeout the outcome is unknown, so it is never retried.
 */
export const COURTESY_BUDGET_TIMEOUT_MS = 5000;
/** Tries at the counter after a transaction abort (contention) before the send is skipped. */
export const COURTESY_BUDGET_ATTEMPTS = 3;
/** gRPC status code 10 (ABORTED): Firestore guarantees nothing was committed. */
const GRPC_ABORTED = 10;

export type CourtesyMailKind = 'courtesy' | 'adminNotice';

const CAP_BY_KIND: Record<CourtesyMailKind, number> = {
  courtesy: COURTESY_MAIL_DAILY_CAP,
  adminNotice: ADMIN_NOTICE_DAILY_CAP,
};

/** The counter document id: the environment keeps beta and live apart in the shared Firestore. */
export function courtesyBudgetDocId(env: DeployEnv, now: Date): string {
  return `${env}-${utcDayKey(now)}`;
}

export interface CourtesyMailStore {
  /**
   * Atomically: when the document's `kind` counter is below `cap`, raise it by one and return
   * true; otherwise change nothing and return false. Rejects when the store fails.
   */
  consume(docId: string, kind: CourtesyMailKind, cap: number, now: Date): Promise<boolean>;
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
    consume: async (docId, kind, cap, now) => {
      const db = await getDb();
      const ref = db.collection(COURTESY_MAIL_COLLECTION).doc(docId);
      return db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        const count = readCounter(snapshot.data(), kind);
        if (count >= cap) return false;
        tx.set(ref, { docId, [kind]: count + 1, updatedAt: now }, { merge: true });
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

class BudgetTimeoutError extends Error {
  constructor() {
    super('courtesy mail budget timed out');
    this.name = 'BudgetTimeoutError';
  }
}

/** True only for a transaction abort, where nothing was committed and a retry is safe. */
function isSafeToRetry(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code; // Cast, with reason: Firestore errors carry `code`.
  return code === GRPC_ABORTED || code === 'aborted';
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BudgetTimeoutError()), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export interface CourtesyMailDeps {
  store?: CourtesyMailStore;
  now?: () => Date;
  timeoutMs?: number;
  attempts?: number;
}

function logBudget(event: string, kind: CourtesyMailKind, docId: string, error?: unknown): void {
  console.warn(
    JSON.stringify({
      event,
      kind,
      doc: docId,
      ...(error === undefined ? {} : { exceptionType: error instanceof Error ? error.name : typeof error }),
    }),
  );
}

/**
 * True when one more `kind` send may go out today in `env`. Never throws. Beta and local are not
 * budgeted here (their own cap applies in sendEmail) and always return true; unknown returns
 * false. A store failure, after retries, returns false for both kinds (fail closed).
 */
export async function reserveCourtesyMailSlot(
  env: DeployEnv,
  kind: CourtesyMailKind,
  deps: CourtesyMailDeps = {},
): Promise<boolean> {
  if (env === 'unknown') return false;
  if (env !== 'live') return true;
  const now = (deps.now ?? (() => new Date()))();
  const docId = courtesyBudgetDocId(env, now);
  const attempts = deps.attempts ?? COURTESY_BUDGET_ATTEMPTS;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const store = deps.store ?? (await defaultStore());
      const granted = await withTimeout(
        store.consume(docId, kind, CAP_BY_KIND[kind], now),
        deps.timeoutMs ?? COURTESY_BUDGET_TIMEOUT_MS,
      );
      if (!granted) logBudget('courtesy-mail-budget-exhausted', kind, docId);
      return granted;
    } catch (error) {
      lastError = error;
      // A timeout or any other failure may have committed late: skip this one mail, no retry.
      if (!isSafeToRetry(error)) break;
    }
  }
  logBudget('courtesy-mail-budget-unavailable', kind, docId, lastError);
  return false;
}

/**
 * What the form senders pass to their mailer: the real input without `env`, with `from` optional
 * because the plant-entry senders leave it to the default sender address.
 */
type BudgetedSendInput = Omit<SendEmailInput, 'env' | 'from'> & { from?: string };

export interface BudgetedMailer {
  /** Sends one mail when the budget has a slot; otherwise resolves without sending. */
  send(input: BudgetedSendInput): Promise<void>;
  /** Mails actually handed to the underlying mailer. */
  sentCount(): number;
  /** Mails skipped because the budget was used or unavailable. */
  skippedCount(): number;
}

export interface BudgetedMailerDeps extends CourtesyMailDeps {
  /** The underlying mailer; defaults to lib/email.ts `mailerFor(env)`. */
  mailer?: { send(input: BudgetedSendInput): Promise<void> };
}

/**
 * A mailer for one form send, to pass as a sender's `deps.mailer`. Each `send` takes one slot of
 * `kind` before it goes out. Errors from the underlying mailer propagate unchanged.
 */
export function createBudgetedMailer(
  env: DeployEnv,
  kind: CourtesyMailKind,
  deps: BudgetedMailerDeps = {},
): BudgetedMailer {
  let sent = 0;
  let skipped = 0;
  return {
    send: async (input) => {
      if (!(await reserveCourtesyMailSlot(env, kind, deps))) {
        skipped += 1;
        return;
      }
      const mailer = deps.mailer ?? (await import('./email')).mailerFor(env);
      sent += 1;
      // Cast, with reason: mailerFor's input type requires `from`, but the senders that omit it
      // are already passed through the same default mailer unchanged; behaviour is identical.
      await mailer.send(input as Parameters<ReturnType<typeof mailerFor>['send']>[0]);
    },
    sentCount: () => sent,
    skippedCount: () => skipped,
  };
}

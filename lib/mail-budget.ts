/**
 * Daily mail cap for the non-live environments (split F5, spec section F5 "beta mail cap").
 *
 * Live mail is never counted and never refused here. Beta and local mail is capped at
 * BETA_DAILY_MAIL_CAP per UTC day by `mailAllowed` (lib/deploy-env.ts). The counter is ONE
 * document per UTC day, `mailBudget/{YYYY-MM-DD}`, with one numeric field per environment
 * (`beta`, `local`). A beta send costs one transaction: one document read and one document
 * write (two operations, at most 30 a day on the free Firestore quota of 50,000 reads and
 * 20,000 writes). A refused send reads once and writes nothing. No new index, secret or service.
 *
 * Fail closed: when the counter cannot be read or written the slot is not granted and the send
 * does not happen. The counter is raised before the send, so a send that Resend then rejects
 * still uses its slot (conservative: the cap protects Resend's shared 100 a day).
 */
import { getFirestore } from 'firebase-admin/firestore';

import { mailAllowed } from '@/lib/deploy-env';
import type { DeployEnv } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';

export const MAIL_BUDGET_COLLECTION = 'mailBudget';

/** The two environments that are counted. Live is uncapped, unknown never sends. */
type CountedEnv = 'beta' | 'local';

export interface MailBudgetStore {
  /**
   * Atomically: read today's count for `env`; when `allowed(count)` is true raise it by one and
   * return true, otherwise change nothing and return false. Rejects when the store fails.
   */
  consume(dayKey: string, env: CountedEnv, allowed: (sentToday: number) => boolean): Promise<boolean>;
}

export class MailRefusedError extends Error {
  constructor(readonly reason: 'unknown-environment' | 'daily-cap') {
    super(`Mail refused: ${reason}`);
    this.name = 'MailRefusedError';
  }
}

/** `YYYY-MM-DD` of the UTC day. */
export function utcDayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function readCount(data: Record<string, unknown> | undefined, env: CountedEnv): number {
  const value = data?.[env];
  // A missing field is a day with no sends. A field of any other type is unreadable: NaN makes
  // mailAllowed refuse (fail closed) rather than reset the counter.
  if (value === undefined) return 0;
  return typeof value === 'number' ? value : Number.NaN;
}

export function createFirestoreMailBudgetStore(): MailBudgetStore {
  return {
    async consume(dayKey, env, allowed) {
      initAdmin();
      const db = getFirestore();
      const ref = db.collection(MAIL_BUDGET_COLLECTION).doc(dayKey);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const count = readCount(snap.data(), env);
        if (!allowed(count)) return false;
        tx.set(ref, { [env]: count + 1 }, { merge: true });
        return true;
      });
    },
  };
}

/**
 * Grants or refuses one send for `env`. Throws MailRefusedError when the environment is unknown
 * or the daily cap is used; any store error propagates (fail closed). Live returns at once
 * without touching the store.
 */
export async function reserveMailSlot(
  env: DeployEnv,
  deps: { store?: MailBudgetStore; now?: () => Date } = {},
): Promise<void> {
  if (env === 'unknown') throw new MailRefusedError('unknown-environment');
  if (env === 'live') return;
  const store = deps.store ?? createFirestoreMailBudgetStore();
  const now = (deps.now ?? (() => new Date()))();
  const granted = await store.consume(utcDayKey(now), env, (sent) => mailAllowed(env, sent));
  if (!granted) throw new MailRefusedError('daily-cap');
}

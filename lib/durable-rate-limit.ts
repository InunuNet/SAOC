import { createHash, createHmac } from 'node:crypto';

/**
 * Durable, cross-instance rate limit for the mail-sending public routes, backed by Firestore.
 *
 * Fixed-window counter: one document per (scope, key, window) in `rateLimitWindows`. A request
 * runs one transaction: read the counter, and if it is below the cap write count + 1. A denied
 * request is read-only, so a flood above the cap costs reads, never writes, and an allowed
 * request costs exactly one write. `expiresAt` is the window end; a Firestore TTL policy on that
 * field (set up by the operator, see docs/durable-rate-limit.md) deletes old windows.
 *
 * This is a gate IN FRONT OF the existing per-instance limiter, not a replacement. When the
 * store errors or times out the decision is `unavailable`, the caller carries on, and the
 * in-memory limiter the route already runs still applies: it never fails fully open, and a
 * limiter outage never blocks every submission.
 *
 * Keys are hashed (HMAC when a secret is supplied) so no raw address is stored.
 * firebase-admin is imported lazily, so importing this module costs nothing and the pure parts
 * run in tests without it.
 */

export const RATE_LIMIT_WINDOWS_COLLECTION = 'rateLimitWindows';

/** Longest a Firestore call may take before the limiter counts as unavailable. */
export const DURABLE_LIMIT_TIMEOUT_MS = 1500;

const MS_PER_SECOND = 1000;
const KEY_HASH_LENGTH = 32;

export interface DurableLimitInput {
  /** Route label, e.g. `contact`. Part of the document id. */
  scope: string;
  /** Actor key, e.g. the output of rateLimitKeyFromHeaders, or `unknown`. */
  key: string;
  maxAttempts: number;
  windowMs: number;
  now?: Date;
}

export type DurableLimitDecision =
  | { state: 'allowed' }
  | { state: 'denied'; retryAfterSeconds: number }
  | { state: 'unavailable' };

export interface WindowCounterDoc {
  scope: string;
  count: number;
  windowStart: Date;
  expiresAt: Date;
  updatedAt: Date;
}

/** Atomic counter store. `consume` returns false, writing nothing, when the cap is reached. */
export interface WindowCounterStore {
  consume(docId: string, doc: Omit<WindowCounterDoc, 'count'>, maxAttempts: number): Promise<boolean>;
  /** Read-only current count for a window document (0 when absent). Optional so stores that
   *  only count attempts keep working; `peekDurableRateLimit` treats a missing peek as unavailable. */
  peek?(docId: string): Promise<number>;
}

export interface DurableLimitDeps {
  store?: WindowCounterStore;
  /** HMAC key for the document id; unset falls back to an unkeyed SHA-256. */
  secret?: string;
  timeoutMs?: number;
}

export function windowDocId(secret: string | undefined, scope: string, key: string, windowIndex: number): string {
  const material = `${scope}\0${key}`;
  const digest = secret
    ? createHmac('sha256', secret).update(material).digest('hex')
    : createHash('sha256').update(material).digest('hex');
  return `${scope}:${digest.slice(0, KEY_HASH_LENGTH)}:${windowIndex}`;
}

interface CounterTransaction {
  get(ref: object): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
  set(ref: object, data: Record<string, unknown>): unknown;
}

interface CounterDb {
  collection(name: string): {
    doc(id: string): object & {
      get(): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
    };
  };
  runTransaction<T>(fn: (tx: CounterTransaction) => Promise<T>): Promise<T>;
}

/** Firestore-backed store. */
export function createFirestoreCounterStore(getDb: () => Promise<CounterDb>): WindowCounterStore {
  return {
    consume: async (docId, doc, maxAttempts) => {
      const db = await getDb();
      const ref = db.collection(RATE_LIMIT_WINDOWS_COLLECTION).doc(docId);
      return db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        const stored = snapshot.exists ? snapshot.data()?.count : 0;
        const count = typeof stored === 'number' ? stored : 0;
        if (count >= maxAttempts) return false;
        tx.set(ref, { ...doc, count: count + 1 });
        return true;
      });
    },
    peek: async (docId) => {
      const db = await getDb();
      const snapshot = await db.collection(RATE_LIMIT_WINDOWS_COLLECTION).doc(docId).get();
      const stored = snapshot.exists ? snapshot.data()?.count : 0;
      return typeof stored === 'number' ? stored : 0;
    },
  };
}

async function defaultStore(): Promise<WindowCounterStore> {
  const { getFirestore } = await import('firebase-admin/firestore');
  const { initAdmin } = await import('./firebase-admin');
  // Cast, with reason: the Admin SDK Firestore satisfies this structural subset, but its
  // overloaded generics do not unify with the narrower interface under strict checking.
  return createFirestoreCounterStore(async () => getFirestore(initAdmin()) as unknown as CounterDb);
}

async function defaultSecret(): Promise<string | undefined> {
  const { getSecret } = await import('./secrets');
  return getSecret('RECOVERY_TOKEN_SECRET') || undefined;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('durable rate limit timed out')), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Counts one attempt for (scope, key) in the current fixed window. Never throws: any store,
 * secret or timeout failure returns `{ state: 'unavailable' }` and logs the exception type only.
 */
export async function consumeDurableRateLimit(
  input: DurableLimitInput,
  deps: DurableLimitDeps = {},
): Promise<DurableLimitDecision> {
  const nowMs = (input.now ?? new Date()).getTime();
  const windowIndex = Math.floor(nowMs / input.windowMs);
  const windowStartMs = windowIndex * input.windowMs;
  const windowEndMs = windowStartMs + input.windowMs;
  try {
    const decision = await withTimeout(
      (async (): Promise<boolean> => {
        const store = deps.store ?? (await defaultStore());
        const secret = 'secret' in deps ? deps.secret : await defaultSecret();
        const docId = windowDocId(secret, input.scope, input.key, windowIndex);
        return store.consume(
          docId,
          {
            scope: input.scope,
            windowStart: new Date(windowStartMs),
            expiresAt: new Date(windowEndMs),
            updatedAt: new Date(nowMs),
          },
          input.maxAttempts,
        );
      })(),
      deps.timeoutMs ?? DURABLE_LIMIT_TIMEOUT_MS,
    );
    if (decision) return { state: 'allowed' };
    return {
      state: 'denied',
      retryAfterSeconds: Math.max(1, Math.ceil((windowEndMs - nowMs) / MS_PER_SECOND)),
    };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'durable-rate-limit-unavailable',
        scope: input.scope,
        exceptionType: error instanceof Error ? error.name : typeof error,
      }),
    );
    return { state: 'unavailable' };
  }
}

export type DurablePeekDecision =
  | { state: 'blocked'; retryAfterSeconds: number }
  | { state: 'open' }
  | { state: 'unavailable' };

/**
 * Reads the current window count for (scope, key) without counting an attempt. `blocked` when
 * the count has reached `maxAttempts`. Used where only failures count: the caller peeks before
 * work and calls `consumeDurableRateLimit` only on a failure. Never throws; a missing `peek` on
 * the store, a store error or a timeout returns `{ state: 'unavailable' }` (fail open).
 */
export async function peekDurableRateLimit(
  input: DurableLimitInput,
  deps: DurableLimitDeps = {},
): Promise<DurablePeekDecision> {
  const nowMs = (input.now ?? new Date()).getTime();
  const windowIndex = Math.floor(nowMs / input.windowMs);
  const windowEndMs = (windowIndex + 1) * input.windowMs;
  try {
    const count = await withTimeout(
      (async (): Promise<number> => {
        const store = deps.store ?? (await defaultStore());
        if (!store.peek) throw new Error('store has no peek');
        const secret = 'secret' in deps ? deps.secret : await defaultSecret();
        return store.peek(windowDocId(secret, input.scope, input.key, windowIndex));
      })(),
      deps.timeoutMs ?? DURABLE_LIMIT_TIMEOUT_MS,
    );
    if (count >= input.maxAttempts) {
      return {
        state: 'blocked',
        retryAfterSeconds: Math.max(1, Math.ceil((windowEndMs - nowMs) / MS_PER_SECOND)),
      };
    }
    return { state: 'open' };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'durable-rate-limit-peek-unavailable',
        scope: input.scope,
        exceptionType: error instanceof Error ? error.name : typeof error,
      }),
    );
    return { state: 'unavailable' };
  }
}

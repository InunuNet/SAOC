import { randomInt } from 'node:crypto';

import { constantTimeEqual } from './recovery-token.ts';
import {
  VENDOR_DAILY_MAX_FAILURES,
  VENDOR_DAILY_WINDOW_MS,
  VENDOR_LIMIT_MAX_ATTEMPTS,
  VENDOR_LIMIT_WINDOW_MS,
} from './vendor-lockout-limits.ts';
import { VENDOR_REGISTRATION_TOKEN_DEFAULT_TTL_MS } from './vendor-registration-token.ts';
import type {
  ClaimDocumentRefLike,
  ClaimRunnerLike,
} from './vendor-registration-token-claim.ts';

/**
 * Human-readable vendor registration code (mission vendor-gated-registration-flow, M4/F22).
 * See contracts/golden/vendor-gated-registration-flow-m4/README.md for the full decision
 * record -- why a 4-digit code is safe by construction, why the code is stored in cleartext,
 * and the threshold reasoning below.
 *
 * Pure mechanism module: normalizeVendorCodeName() and verifyVendorRegistrationCode() are
 * side-effect-free (no Firestore, no network, no Date.now()/new Date() call). The one I/O
 * function, recordFailedVendorRegistrationCodeAttempt(), takes an injected Firestore-like
 * transaction runner, mirroring lib/vendor-registration-token-claim.ts's
 * claimRegistrationToken() shape exactly -- same structural interfaces, reused rather than
 * redefined.
 */

/** Failed guesses allowed per application inside one rolling VENDOR_REGISTRATION_CODE_LOCK_MS
 *  window; the next guess after the cap is blocked. Tuned in lib/vendor-lockout-limits.ts.
 *  Was 5 failures with no auto-expiry (only an operator reissue cleared it), which kept locking
 *  Brad and Lee-Ann out for hours during testing -- relaxed on Brad's request, 30 Nov 2026. */
export const VENDOR_REGISTRATION_CODE_LOCK_THRESHOLD = VENDOR_LIMIT_MAX_ATTEMPTS;

/** A lock clears itself this long after the failure that caused it. Reissue still clears it
 *  at once. A lock is never extended by further guesses made while it is active. */
export const VENDOR_REGISTRATION_CODE_LOCK_MS = VENDOR_LIMIT_WINDOW_MS;

/** Reuses the exact 14-day value already used for VENDOR_REGISTRATION_TOKEN_DEFAULT_TTL_MS --
 *  the vendor-facing TTL is unchanged by this mission; only what gets issued changes. */
export const VENDOR_REGISTRATION_CODE_DEFAULT_TTL_MS = VENDOR_REGISTRATION_TOKEN_DEFAULT_TTL_MS;

/**
 * Deterministic slug normalisation, applied identically at code-issue time (from
 * `businessName`) and at verify time (from whatever the vendor typed). Lowercases,
 * Unicode-NFD-normalises and strips combining marks (handles accents), then strips every
 * character that is not `[a-z0-9]`. Never fuzzy -- two different names never normalise to the
 * same slug, so this cannot widen the 4-digit guess space. See
 * contracts/golden/vendor-gated-registration-flow-m4/vendor-registration-code-name-normalization.expected.md
 * for the exact test table.
 */
export function normalizeVendorCodeName(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * CSPRNG code generation -- zero arguments, node:crypto's randomInt (never a non-cryptographic
 * PRNG), zero-padded to 4 digits. Never a function of applicationId, an incrementing counter, or the
 * current timestamp: a sequential or derived code would make guessing trivial regardless of
 * every rate limit this module also provides. Codes are not required to be globally unique
 * across all applications -- see the golden README's "Why two vendors can share a 4-digit
 * code, safely".
 */
export function generateVendorRegistrationCodeId(): string {
  return String(randomInt(0, 10000)).padStart(4, '0');
}

/** The subset of a VendorApplication a verification/lockout decision needs -- deliberately
 *  narrow, same "structural interface" approach as lib/vendor-registration-token-claim.ts's
 *  ApplicationSnapshotLike. */
export interface VendorRegistrationCodeCandidate {
  id: string;
  status: string;
  registrationCodeId: string | null | undefined;
  registrationCodeNameSlug: string | null | undefined;
  registrationCodeExpiresAt: Date | null | undefined;
  registrationCodeConsumedAt: Date | null | undefined;
  /** True only while an admin has reopened this registered application for one correction (the
   *  caller computes it from the SAME fresh read the verification runs on). A consumed
   *  application is eligible solely in that case. Absent = false. */
  editWindowOpen?: boolean;
  registrationCodeLockedAt: Date | null | undefined;
  /** Epoch-ms times of recent failed guesses, for the rolling daily cap. Absent = none. */
  registrationCodeDailyFailureTimes?: readonly unknown[] | null;
}

export interface VerifyVendorRegistrationCodeInput {
  /** Already normalised via normalizeVendorCodeName() by the caller -- this function does not
   *  normalise again. */
  typedNameSlug: string;
  typedCodeId: string;
}

export type VerifyVendorRegistrationCodeResult =
  | { ok: true; applicationId: string }
  | { ok: false };

function isLockActive(lockedAt: Date | null | undefined, nowMs: number): boolean {
  if (!lockedAt) return false;
  return nowMs < lockedAt.getTime() + VENDOR_REGISTRATION_CODE_LOCK_MS;
}

/** The failure times still inside the rolling daily window. */
function recentDailyFailures(stored: unknown, nowMs: number): number[] {
  return (Array.isArray(stored) ? stored : [])
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
    .filter((t) => nowMs - t < VENDOR_DAILY_WINDOW_MS);
}

function isDailyCapReached(stored: unknown, nowMs: number): boolean {
  return recentDailyFailures(stored, nowMs).length >= VENDOR_DAILY_MAX_FAILURES;
}

function isEligibleCandidate(
  candidate: VendorRegistrationCodeCandidate,
  typedNameSlug: string,
  now: Date,
): boolean {
  if (candidate.registrationCodeNameSlug !== typedNameSlug) return false;
  if (candidate.status !== 'approved') return false;
  if (isLockActive(candidate.registrationCodeLockedAt, now.getTime())) return false;
  if (isDailyCapReached(candidate.registrationCodeDailyFailureTimes, now.getTime())) return false;
  if (candidate.registrationCodeConsumedAt && !candidate.editWindowOpen) return false;
  if (!candidate.registrationCodeExpiresAt) return false;
  if (now.getTime() >= candidate.registrationCodeExpiresAt.getTime()) return false;
  if (!candidate.registrationCodeId) return false;
  return true;
}

/**
 * Pure verification over caller-supplied candidates (the caller already ran ONE Firestore
 * query by registrationCodeNameSlug, regardless of outcome -- see the golden README's
 * "Enumeration blindness"). Succeeds ONLY for an approved/unlocked/unconsumed/unexpired
 * candidate whose code matches; every failure path -- no candidate, wrong code, locked,
 * consumed, expired, not-approved, never-issued -- returns the exact same `{ok: false}` shape,
 * no reason field, so a caller cannot distinguish why verification failed from the return
 * value alone. Digit comparison reuses constantTimeEqual from lib/recovery-token.ts -- a short
 * secret is still a secret, and a length/early-exit timing difference must not leak which
 * digit position first diverges.
 */
export function verifyVendorRegistrationCode(
  input: VerifyVendorRegistrationCodeInput,
  candidates: VendorRegistrationCodeCandidate[],
  now: Date,
): VerifyVendorRegistrationCodeResult {
  const typedBuffer = Buffer.from(input.typedCodeId, 'utf8');

  for (const candidate of candidates) {
    if (!isEligibleCandidate(candidate, input.typedNameSlug, now)) continue;

    const storedBuffer = Buffer.from(candidate.registrationCodeId as string, 'utf8');
    if (constantTimeEqual(typedBuffer, storedBuffer)) {
      return { ok: true, applicationId: candidate.id };
    }
  }

  return { ok: false };
}

/** Reads a stored lock/attempt time (Firestore Timestamp, Date or epoch ms) as epoch ms. */
function toEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'object' && value !== null) {
    const withToDate = value as { toDate?: () => Date };
    if (typeof withToDate.toDate === 'function') return withToDate.toDate().getTime();
  }
  return null;
}

/** The patch one failed guess produces, over a rolling window: keeps the epoch-ms times of the
 *  last failures still inside VENDOR_REGISTRATION_CODE_LOCK_MS (at most the threshold), and
 *  stamps the lock when the count reaches VENDOR_REGISTRATION_CODE_LOCK_THRESHOLD. While a lock
 *  is active it returns an empty patch -- no write, and no extension of the lock. Shared by the
 *  standalone counter and the atomic verification so the two can never disagree. Never writes
 *  an undefined value (docs/firestore-undefined-write-safety.md). */
function failedAttemptPatch(
  data: Record<string, unknown>,
  attemptedAt: unknown,
  now: Date,
): { patch: Record<string, unknown>; locked: boolean } {
  const nowMs = now.getTime();
  const lockedAtMs = toEpochMs(data['registrationCodeLockedAt']);
  if (lockedAtMs !== null && nowMs < lockedAtMs + VENDOR_REGISTRATION_CODE_LOCK_MS) {
    return { patch: {}, locked: true };
  }
  const dailyStored = data['registrationCodeDailyFailureTimes'];
  if (isDailyCapReached(dailyStored, nowMs)) {
    return { patch: {}, locked: true };
  }
  const dailyTimes = [...recentDailyFailures(dailyStored, nowMs), nowMs].slice(
    -VENDOR_DAILY_MAX_FAILURES,
  );

  const stored = data['registrationCodeFailedAttemptTimes'];
  const recent = (Array.isArray(stored) ? stored : [])
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
    .filter((t) => nowMs - t < VENDOR_REGISTRATION_CODE_LOCK_MS);
  const times = [...recent, nowMs].slice(-VENDOR_REGISTRATION_CODE_LOCK_THRESHOLD);
  const locked = times.length >= VENDOR_REGISTRATION_CODE_LOCK_THRESHOLD;

  return {
    patch: {
      registrationCodeFailedAttempts: times.length,
      registrationCodeFailedAttemptTimes: times,
      registrationCodeDailyFailureTimes: dailyTimes,
      registrationCodeLockedAt: locked ? attemptedAt : null,
    },
    locked,
  };
}

export interface RecordFailedVendorRegistrationCodeAttemptOptions {
  /** Timestamp value written to `registrationCodeLockedAt` when this attempt crosses the
   *  threshold. The caller converts its own `now` into whatever Firestore representation it
   *  uses -- this module never constructs a Timestamp itself, mirroring
   *  lib/vendor-registration-token-claim.ts's claimRegistrationToken() `consumedAt` option. */
  attemptedAt: unknown;
  /** The same instant as `attemptedAt`, as a Date, for the rolling-window arithmetic. */
  now: Date;
  onError?: (error: unknown) => void;
}

export interface RecordFailedVendorRegistrationCodeAttemptResult {
  locked: boolean;
}

/**
 * Transactional, race-safe failed-attempt counter: reads the candidate application, increments
 * `registrationCodeFailedAttempts`, and sets `registrationCodeLockedAt` on crossing
 * VENDOR_REGISTRATION_CODE_LOCK_THRESHOLD -- all inside one `db.runTransaction()`, mirroring
 * lib/vendor-registration-token-claim.ts's `claimRegistrationToken()` shape exactly, so
 * concurrent failed guesses against the same application cannot race past the counter (no
 * lost update). A transaction failure is reported through `onError` and treated as an
 * unlocked, non-incrementing no-op -- fail-closed on the write, never a thrown 500.
 */
export async function recordFailedVendorRegistrationCodeAttempt(
  db: ClaimRunnerLike,
  applicationRef: ClaimDocumentRefLike,
  options: RecordFailedVendorRegistrationCodeAttemptOptions,
): Promise<RecordFailedVendorRegistrationCodeAttemptResult> {
  try {
    return await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(applicationRef);
      const data = snapshot.data() ?? {};

      const { patch, locked } = failedAttemptPatch(data, options.attemptedAt, options.now);

      if (Object.keys(patch).length > 0) transaction.update(applicationRef, patch);
      return { locked };
    });
  } catch (error) {
    options.onError?.(error);
    return { locked: false };
  }
}

export interface VendorRegistrationCodeApplicationRef {
  id: string;
  ref: unknown;
}

export interface VerifyVendorRegistrationCodeAtomicallyOptions {
  /** Builds a candidate from the document's data as read INSIDE the transaction. */
  toCandidate: (id: string, data: Record<string, unknown>) => VendorRegistrationCodeCandidate;
  /** Same meaning as RecordFailedVendorRegistrationCodeAttemptOptions.attemptedAt. */
  attemptedAt: unknown;
  onError?: (error: unknown) => void;
}

/**
 * The lock check, the code comparison and the failed-attempt count in ONE transaction over the
 * candidate applications. verifyVendorRegistrationCode() on a snapshot read before the
 * transaction let every concurrent guess see the same unlocked, under-the-cap state and be
 * compared against the code, so parallel guesses defeated the attempt cap. Here each candidate
 * is read fresh, eligibility (including the lock) and the constant-time comparison run on that
 * fresh data, and a miss increments every candidate's counter in the same transaction; Firestore
 * retries the loser of any contention, so once the count reaches the limit the next guess reads
 * the lock and is never compared. A match writes nothing, exactly as before. A transaction
 * failure is reported through `onError` and treated as a miss that records nothing: fail
 * closed, never a verification.
 */
export async function verifyVendorRegistrationCodeAtomically(
  db: ClaimRunnerLike,
  applications: VendorRegistrationCodeApplicationRef[],
  input: VerifyVendorRegistrationCodeInput,
  now: Date,
  options: VerifyVendorRegistrationCodeAtomicallyOptions,
): Promise<VerifyVendorRegistrationCodeResult> {
  try {
    return await db.runTransaction(async (transaction) => {
      const fresh: { candidate: VendorRegistrationCodeCandidate; ref: unknown; data: Record<string, unknown> }[] = [];
      for (const application of applications) {
        const snapshot = await transaction.get(application.ref);
        const data = snapshot.data();
        if (!snapshot.exists || !data) continue;
        fresh.push({ candidate: options.toCandidate(application.id, data), ref: application.ref, data });
      }

      const verification = verifyVendorRegistrationCode(
        input,
        fresh.map((entry) => entry.candidate),
        now,
      );
      if (verification.ok) return verification;

      for (const entry of fresh) {
        const { patch } = failedAttemptPatch(entry.data, options.attemptedAt, now);
        if (Object.keys(patch).length > 0) transaction.update(entry.ref, patch);
      }
      return verification;
    });
  } catch (error) {
    options.onError?.(error);
    return { ok: false };
  }
}

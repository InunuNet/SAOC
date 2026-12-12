/**
 * Pure handler behind POST /api/vendors/register/verify-code (mission
 * vendor-gated-registration-flow, M4/F23). Same injected-deps shape as
 * lib/vendor-registration-handler.ts (F5/M1), so rate-limit-shields-I/O and response-shape are
 * provable without a Firestore instance. See
 * contracts/golden/vendor-gated-registration-flow-m4/README.md for the full decision record.
 *
 * POPIA finding (see the golden README): the response body is byte-identical in shape on
 * success (`{ok:true}`) and on every failure branch (the one generic error string) --  never
 * containing any VendorApplication field. The session artifact minted on success travels ONLY
 * as a separate `sessionToken`/`sessionExpiresAt` result field, never serialised into `body` --
 * the route layer is responsible for setting it as an HttpOnly cookie.
 */

import { normalizeVendorCodeName, verifyVendorRegistrationCode } from './vendor-registration-code.ts';
import type {
  VendorRegistrationCodeCandidate,
  VerifyVendorRegistrationCodeResult,
} from './vendor-registration-code.ts';
import { decideVendorRegistrationCodeVerifyRateLimit } from './vendor-registration-code-verify-rate-limit.ts';

/** Deliberately generic: no such name slug, wrong 4 digits, locked, consumed, expired, or
 *  not-approved all funnel into this ONE message, at the same 403 status -- see the golden
 *  README's "Enumeration blindness". The "call the show office" clause is baked into the copy
 *  itself (not conditional on lock state) so a genuinely locked-out vendor has a recovery path
 *  without the response ever revealing that lock state exists. */
export const GENERIC_CODE_VERIFICATION_ERROR_MESSAGE =
  "That code didn't match. Double-check the business name and 4-digit code, or call the show office.";

export const IP_CAP_MESSAGE =
  'Too many tries from this connection. Please wait an hour and try again.';

const RATE_LIMITED_MESSAGE =
  'Too many attempts. Please wait 15 minutes before trying again, or contact the show office.';

/** The internal, HttpOnly-cookie-delivered session artifact -- F3's HMAC token, repointed to a
 *  new role. The cookie NAME is defined here (rather than in the route) so the register page,
 *  the verify-code route, and the register route all read/write the same single constant. */
export const VENDOR_REGISTRATION_SESSION_COOKIE_NAME = 'vendor_registration_session';

/** 4-hour internal session, NOT the 14-day vendor-facing code TTL -- see the golden
 *  README's "Migration". */
export const VENDOR_REGISTRATION_SESSION_TTL_MS = 4 * 60 * 60 * 1000;

export interface VendorRegistrationCodeVerificationInput {
  businessName: string;
  codeId: string;
}

export interface MintedVendorRegistrationSession {
  token: string;
  expiresAt: Date;
}

export interface VendorRegistrationCodeVerificationDeps {
  now: Date;
  rateLimitKey: string;
  getPriorAttempts: (key: string) => { key: string; at: Date }[];
  recordAttempt: (key: string, at: Date) => void;
  /** Runs the ONE Firestore query by registrationCodeNameSlug + status=='approved', ALWAYS
   *  executed regardless of outcome -- no query-skipping branch for a not-obviously-real name
   *  (see the golden README's "Enumeration blindness"). */
  findCandidates: (normalizedNameSlug: string) => Promise<VendorRegistrationCodeCandidate[]>;
  mintSession: (applicationId: string) => MintedVendorRegistrationSession;
  /** Optional durable per-IP hourly cap on FAILED codes across all applications. `reserve`
   *  atomically takes one failure slot BEFORE the code is compared: `blocked` when the cap is
   *  reached, `held` when a slot was taken (given back by `release` if the code is correct),
   *  `unchecked` when the store is unavailable (fail open, nothing to give back). */
  ipFailureGuard?: {
    reserve: () => Promise<'blocked' | 'held' | 'unchecked'>;
    release: () => Promise<void>;
  };
}

/** The two ways a deployment can judge the typed code. Production uses `verifyAtomically` (lock
 *  check, comparison and failure count in one transaction, safe under parallel requests); the
 *  pure-verify-then-record pair is kept for the contract checks that drive this handler with
 *  in-memory fakes. */
export type VendorRegistrationCodeVerifyStrategy =
  | {
      verifyAtomically: (
        candidateIds: string[],
        typedNameSlug: string,
        typedCodeId: string,
      ) => Promise<VerifyVendorRegistrationCodeResult>;
      recordFailedAttempt?: undefined;
    }
  | {
      verifyAtomically?: undefined;
      recordFailedAttempt: (applicationId: string) => Promise<void>;
    };

export type VendorRegistrationCodeVerificationResult =
  | { status: 429; body: { error: string } }
  | { status: 403; body: { error: string } }
  | { status: 200; body: { ok: true }; sessionToken: string; sessionExpiresAt: Date };

export async function handleVendorRegistrationCodeVerification(
  input: VendorRegistrationCodeVerificationInput,
  deps: VendorRegistrationCodeVerificationDeps & VendorRegistrationCodeVerifyStrategy,
): Promise<VendorRegistrationCodeVerificationResult> {
  // Rate limiting FIRST, before any Firestore lookup -- shields the write/read path exactly
  // like lib/vendor-registration-handler.ts's own rate-limit-shields-write rule.
  // deps.getPriorAttempts(key) is contractually already scoped to that key (the real
  // in-memory store filters on it) -- re-keyed here defensively so decideRateLimit's own
  // per-record key filter can never silently disagree with the scoping getPriorAttempts
  // already performed.
  const priorAttempts = deps
    .getPriorAttempts(deps.rateLimitKey)
    .map((attempt) => ({ key: deps.rateLimitKey, at: attempt.at }));
  const rateLimitDecision = decideVendorRegistrationCodeVerifyRateLimit(
    deps.rateLimitKey,
    deps.now,
    priorAttempts,
  );
  if (!rateLimitDecision.allowed) {
    return { status: 429, body: { error: RATE_LIMITED_MESSAGE } };
  }

  // Reserve a failure slot for this IP before judging the code. The reservation is one atomic
  // step, so overlapping guesses cannot all pass a check made before any of them is counted.
  // At the cap: refused before any lookup, so no further guess is judged. The reply says so
  // plainly (429), because a vendor with the RIGHT code must not be told it "didn't match". It
  // leaks nothing: the cap depends only on the connection, never on the business or the code.
  const slot = deps.ipFailureGuard ? await deps.ipFailureGuard.reserve() : 'unchecked';
  if (slot === 'blocked') {
    return { status: 429, body: { error: IP_CAP_MESSAGE } };
  }

  const typedNameSlug = normalizeVendorCodeName(input.businessName);
  const typedCodeId = input.codeId;

  const candidates = await deps.findCandidates(typedNameSlug);
  const verification = deps.verifyAtomically
    ? await deps.verifyAtomically(
        candidates.map((candidate) => candidate.id),
        typedNameSlug,
        typedCodeId,
      )
    : verifyVendorRegistrationCode({ typedNameSlug, typedCodeId }, candidates, deps.now);

  if (!verification.ok) {
    // Only FAILED guesses count against the per-IP limit -- a correct code never does
    // (Brad, 30 Nov 2026: testers were locked out by their own successful logins).
    deps.recordAttempt(deps.rateLimitKey, deps.now);
    // A failed guess records against every candidate this slug matched -- so the
    // per-application lockout counter actually advances, even if the vendor typed the wrong
    // 4 digits against a real business name. (The atomic strategy already recorded it inside
    // the verifying transaction.)
    if (deps.recordFailedAttempt) {
      const record = deps.recordFailedAttempt;
      await Promise.all(candidates.map((candidate) => record(candidate.id)));
    }
    return { status: 403, body: { error: GENERIC_CODE_VERIFICATION_ERROR_MESSAGE } };
  }

  // A correct code never counts against the per-IP limit: give the reserved slot back.
  if (slot === 'held' && deps.ipFailureGuard) await deps.ipFailureGuard.release();

  const session = deps.mintSession(verification.applicationId);
  return {
    status: 200,
    body: { ok: true },
    sessionToken: session.token,
    sessionExpiresAt: session.expiresAt,
  };
}

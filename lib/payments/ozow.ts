import { secretsEnv } from '@/lib/secrets';
import {
  buildOzowConcatString,
  generateOzowHash,
  OZOW_NOTIFY_FIELD_ORDER,
  OZOW_OUTBOUND_FIELD_ORDER,
  OZOW_PAY_URL,
  OZOW_TRANSACTION_STATUS_URL,
} from '@/lib/ozow';
import { BOOKING_REF_PREFIX } from '@/lib/booking-ref';
import { clientIpFromHeaders } from '@/lib/client-ip';
import {
  ozowIsTestField,
  ozowKeyNames,
  ozowNoticeIsTestMatches,
} from '@/lib/deploy-env';
import type { GatewayMode } from '@/lib/deploy-env';
import { constantTimeStringEqual } from '@/lib/recovery-token';
import { OZOW_FIELD_MAX_LENGTH, findFieldLengthViolations } from './gateway-field-limits';
import {
  VENDOR_STAND_ORDER_REF_PREFIX,
  parseAttemptIdFromStandOrderRef,
} from '@/lib/vendor-stand-orders';

import type {
  ConfirmResult,
  InitiateInput,
  InitiateResult,
  NotificationRequestLike,
  PaymentProvider,
  PaymentStatus,
  ProviderNotification,
  ProviderOperation,
  ProviderReadiness,
  RefundInput,
  RefundResult,
  VerifyNotificationResult,
} from './types';

/**
 * Ozow adapter — a second implementation of the gateway-neutral PaymentProvider surface. This is
 * the ONLY file under lib/payments/ permitted to name Ozow, and it must remain fully independent
 * of any other gateway's adapter (different fields, different digest, different secret-placement
 * convention).
 *
 * F1 (mission ozow-payment-provider M1/F1) shipped this entirely additive, with refund() and
 * confirmNotification() both declared stubs (see their doc comments) rather than invented
 * integrations against unverified endpoint contracts. F2b superseded the confirmNotification()
 * half of that decision once Ozow's live GetTransactionByReference status API was independently
 * verified (contracts/golden/ozow-m1-f2b/README.md) — refund() is still a declared stub, unrelated
 * to that change. See contracts/golden/ozow-m1-f1/README.md for F1's original decision record.
 */

/** Ozow's six documented Status values (F31 maps all six; anything else is 'unknown'). */
const STATUS_REQUEST_TIMEOUT_MS = 10_000;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;
const TRANSIENT_CLIENT_STATUSES: ReadonlySet<number> = new Set([
  HTTP_REQUEST_TIMEOUT,
  HTTP_TOO_MANY_REQUESTS,
]);
const STATUS_COMPLETE = 'Complete';
const STATUS_PENDING = 'Pending';
const STATUS_PENDING_INVESTIGATION = 'PendingInvestigation';
const STATUS_ABANDONED = 'Abandoned';

/**
 * Reads a field off a GetTransactionByReference row. Ozow's docs show PascalCase keys but the
 * live API returns camelCase (transactionReference, transactionId, status, ...), so camelCase is
 * accepted with the documented PascalCase as fallback. A row carrying BOTH casings with
 * different values is ambiguous and yields undefined, so it can never match or confirm.
 * Status-response rows only -- the hash-verified notify POST stays PascalCase.
 */
function statusField(row: Record<string, unknown>, pascalKey: string): unknown {
  const camelKey = pascalKey.charAt(0).toLowerCase() + pascalKey.slice(1);
  const camelValue = row[camelKey];
  const pascalValue = row[pascalKey];
  if (camelValue !== undefined && pascalValue !== undefined && camelValue !== pascalValue) {
    return undefined;
  }
  return camelValue ?? pascalValue;
}

const CONFIRM_STATUS_FIELDS = ['TransactionReference', 'TransactionId', 'Status'] as const;

/**
 * True when any field the confirm path relies on carries both casings with different values.
 * Applied to the row filter up front so no later branch can skip the ambiguity check.
 */
function hasConflictingCasings(row: Record<string, unknown>): boolean {
  return CONFIRM_STATUS_FIELDS.some((key) => {
    const camelKey = key.charAt(0).toLowerCase() + key.slice(1);
    return row[camelKey] !== undefined && row[key] !== undefined && row[camelKey] !== row[key];
  });
}
const STATUS_CANCELLED = 'Cancelled';
const STATUS_ERROR = 'Error';

/** Adapter-owned constants, not caller input. IsTest comes from the provider's mode. */
const OZOW_COUNTRY_CODE = 'ZA';
const OZOW_CURRENCY_CODE = 'ZAR';
/** A provider built without a mode is the sandbox one: the safe side, never live. */
const DEFAULT_OZOW_MODE: GatewayMode = 'sandbox';

/**
 * The environment keys each operation needs, per operation and NOT globally. Ozow reuses
 * OZOW_SANDBOX_PRIVATE_KEY for both directions, but readiness still answers per-operation:
 * `initiate` needs the site code too, while `verify-notification` only ever needs the private key
 * to recompute an inbound digest.
 *
 * `initiate` ALSO requires OZOW_SANDBOX_API_KEY (added alongside F2b's real confirmNotification()):
 * ProviderOperation has no `confirm-notification` variant of its own (readiness() is never called
 * for it — the checkout route's only call site is `readiness('initiate')`,
 * app/api/tickets/checkout/route.ts:647), so `initiate`'s readiness check is the only gate that
 * ever runs before a buyer can select this gateway. Without the API key listed here, a deployment
 * missing ONLY OZOW_SANDBOX_API_KEY would report Ozow as ready, let a buyer pay, and then have
 * every notification for that order fail confirmNotification()'s own `not-configured` guard
 * (line ~270) with no way for the order to ever settle. Requiring it here, even though `initiate`
 * itself never reads it, is what makes readiness() answer the question callers actually ask —
 * "can a purchase started right now complete?" — not just "can the hand-off form be built?".
 */
function requiredKeysFor(mode: GatewayMode, operation: ProviderOperation): readonly string[] {
  const names = ozowKeyNames(mode);
  switch (operation) {
    case 'initiate':
      return [names.siteCode, names.privateKey, names.apiKey];
    case 'verify-notification':
      return [names.privateKey];
    default:
      // Fail closed on an operation this adapter does not recognise: a requirement no
      // environment can satisfy.
      return [`unsupported operation: ${String(operation)}`];
  }
}

export interface OzowProviderDeps {
  /** Which gateway this provider talks to. Decides the key NAMES it reads, the IsTest it sends
   *  and the IsTest it accepts. Defaults to 'sandbox'; live is always asked for explicitly. */
  readonly mode?: GatewayMode;
  /** Defaults to process.env. Resolved PER CALL, never captured at module load — Firebase App
   *  Hosting supplies these variables with RUNTIME availability only, so a snapshotting factory
   *  would refuse every real purchase in production while passing every offline test. */
  readonly env?: Record<string, string | undefined>;
  /** Defaults to globalThis.fetch. confirmNotification() calls this (F2b) against Ozow's
   *  GetTransactionByReference status API; refund() still does not — it remains a declared stub. */
  readonly fetch?: typeof fetch;
}

/**
 * Resolve the real-world client IP of an App Hosting request. The platform appends three entries
 * to X-Forwarded-For (client, proxy, proxy) and sets `x-fah-client-ip` (observed 2026-11-22); the
 * rule lives in lib/client-ip.ts (clientIpFromHeaders). Only the `x-real-ip` fallback stays here.
 */
function getOzowClientIp(request: NotificationRequestLike): string | null {
  const resolved = clientIpFromHeaders(request.headers);
  if (resolved) return resolved;
  const realIp = request.headers.get('x-real-ip');
  return realIp?.trim() ?? null;
}

/**
 * Parses a decimal ZAR amount string, as Ozow sends it (e.g. "250.00"), into an integer number of
 * cents by string manipulation — never a float round-trip. Returns null for anything that isn't a
 * plain non-negative decimal with at most two fraction digits.
 */
function parseAmountToCents(raw: string): number | null {
  const trimmed = raw.trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const wholePart = match[1];
  const fractionPart = (match[2] ?? '').padEnd(2, '0');
  return Number(wholePart) * 100 + Number(fractionPart);
}

/**
 * Parse an Ozow notification's raw form-urlencoded body into (fields, hash), preserving POSTED
 * order and excluding the posted 'Hash' field itself (the inbound signing field — NOT
 * 'HashCheck', which is only the outbound field name).
 */
function parseOzowNotifyFields(raw: string): {
  fields: Record<string, string>;
  hash: string | null;
} {
  const params = new URLSearchParams(raw);
  const fields: Record<string, string> = {};
  let hash: string | null = null;
  for (const [key, value] of params) {
    if (key === 'Hash') {
      hash = value;
      continue;
    }
    fields[key] = value;
  }
  return { fields, hash };
}

function fieldOrNull(fields: Record<string, string>, key: string): string | null {
  const value = fields[key];
  return value === undefined ? null : value;
}

const OZOW_BANK_REFERENCE_MAX_LENGTH = 20;
// VENDOR_STAND_ORDER_REF_PREFIX (4 chars) + 16 = OZOW_BANK_REFERENCE_MAX_LENGTH.
const OZOW_BANK_REFERENCE_VSO_ATTEMPT_CHARS = 16;

/**
 * Ozow documents BankReference as String(20) — a hard cap. The full booking reference
 * (BOOKING_REF_PREFIX + a 12-char random segment) is always 22 characters, 2 over that
 * cap, and Ozow's sandbox silently rejects an over-length value before ever offering a
 * payment method (contracts/golden/ozow-m1-f1/README.md §4 amendment, F3). Strip the
 * prefix and send only the random segment, which is unique on its own and safely under
 * the limit. TransactionReference is unaffected — it keeps the full reference, well
 * within its own 50-char limit.
 *
 * Vendor stand references (`VSO-<20-char submission id>::<16-hex attempt id>`, 42 chars) hit the
 * same cap and the same silent request-error. They are sent as `VSO-` + the first
 * OZOW_BANK_REFERENCE_VSO_ATTEMPT_CHARS of the attempt id — exactly 20 chars, no `::`. The attempt
 * id is per-payment random, so it is unique on its own; the full reference still travels as
 * TransactionReference, which is what settlement matches on (BankReference is never read back).
 *
 * Any other shape over the cap THROWS rather than truncating: a blind truncation could collide
 * two different payments onto one BankReference, and sending it over-length just reproduces the
 * silent sandbox rejection. A thrown error surfaces as a logged 500 at initiate time, which is
 * loud and safe; a truncated or over-length value fails quietly at the gateway.
 */
function deriveOzowBankReference(reference: string): string {
  if (reference.startsWith(BOOKING_REF_PREFIX)) {
    return reference.slice(BOOKING_REF_PREFIX.length);
  }
  const attemptId = parseAttemptIdFromStandOrderRef(reference);
  if (attemptId !== null) {
    return `${VENDOR_STAND_ORDER_REF_PREFIX}${attemptId.slice(0, OZOW_BANK_REFERENCE_VSO_ATTEMPT_CHARS)}`;
  }
  if (reference.length > OZOW_BANK_REFERENCE_MAX_LENGTH) {
    throw new Error(
      `[payments/ozow] Reference of ${reference.length} chars exceeds Ozow's BankReference cap ` +
        `of ${OZOW_BANK_REFERENCE_MAX_LENGTH} and has no known derivation.`
    );
  }
  return reference;
}

export function createOzowProvider(deps?: OzowProviderDeps): PaymentProvider {
  const mode: GatewayMode = deps?.mode ?? DEFAULT_OZOW_MODE;
  const keyNames = ozowKeyNames(mode);
  // Every accessor below is called PER REQUEST, not at construction — see OzowProviderDeps.env.
  const readEnv = (): Record<string, string | undefined> => deps?.env ?? secretsEnv();
  const readFetch = (): typeof fetch => deps?.fetch ?? globalThis.fetch;

  return {
    id: 'ozow',

    readiness(operation: ProviderOperation): ProviderReadiness {
      // SYNCHRONOUS and OFFLINE by contract — see PaymentProvider's own doc comment. Config is
      // read HERE, per call, never captured at construction.
      const env = readEnv();
      const missing = requiredKeysFor(mode, operation).filter((key) => !env[key]);
      if (missing.length > 0) {
        return { ready: false, reason: 'not-configured', missing };
      }
      return { ready: true };
    },

    async initiate(input: InitiateInput): Promise<InitiateResult> {
      const env = readEnv();
      const siteCode = env[keyNames.siteCode];
      const privateKey = env[keyNames.privateKey];

      // Fail closed by RETURN VALUE, never by throwing, and the refusal carries nothing a caller
      // could mistake for a postable form. Empty string counts as missing, same as unset.
      if (!siteCode || !privateKey) {
        console.error('[payments/ozow] Missing the site code or private key for this mode.', {
          mode,
        });
        return { ok: false, reason: 'not-configured' };
      }

      // Field mapping decisions fixed by this contract (README §4, amended F3): InitiateInput has
      // no direct equivalent for BankReference or ErrorUrl. BankReference = the reference's random
      // segment only (deriveOzowBankReference) — Ozow documents BankReference as String(20), and
      // the full reference is always 22 chars, so reusing it verbatim overflowed the cap and
      // silently failed every live transaction. ErrorUrl = cancelUrl (InitiateInput carries no
      // separate error URL). itemName is NOT sent — Ozow has no line-item-name concept in its post
      // variables.
      const signedFields: Record<string, string> = {
        SiteCode: siteCode,
        CountryCode: OZOW_COUNTRY_CODE,
        CurrencyCode: OZOW_CURRENCY_CODE,
        Amount: input.amountFormatted,
        TransactionReference: input.reference,
        BankReference: deriveOzowBankReference(input.reference),
        Optional1: '',
        Optional2: '',
        Optional3: '',
        Optional4: '',
        Optional5: '',
        Customer: '',
        CancelUrl: input.cancelUrl,
        ErrorUrl: input.cancelUrl,
        SuccessUrl: input.returnUrl,
        NotifyUrl: input.notifyUrl,
        IsTest: ozowIsTestField(mode),
      };
      // Ozow silently rejects over-length fields with a bare request-error. Fail loudly here
      // instead, naming lengths only (never values, which can carry URLs and references).
      const violations = findFieldLengthViolations(signedFields, OZOW_FIELD_MAX_LENGTH);
      if (violations.length > 0) {
        throw new Error(
          '[payments/ozow] Outbound field(s) exceed Ozow caps: ' +
            violations.map((v) => `${v.field} is ${v.length} chars (max ${v.max})`).join('; ')
        );
      }
      const hashCheck = generateOzowHash(signedFields, OZOW_OUTBOUND_FIELD_ORDER, privateKey);

      return {
        ok: true,
        processUrl: OZOW_PAY_URL,
        method: 'POST',
        fields: { ...signedFields, HashCheck: hashCheck },
      };
    },

    async verifyNotification(request: NotificationRequestLike): Promise<VerifyNotificationResult> {
      const { fields, hash: receivedHash } = parseOzowNotifyFields(request.rawBody);
      const reference = fieldOrNull(fields, 'TransactionReference');

      // 1. The private key MUST be present, BEFORE any digest is computed — never compute a
      // digest against `undefined`.
      const privateKey = readEnv()[keyNames.privateKey];
      if (!privateKey) {
        console.error('[payments/ozow] Missing the private key for this mode — rejecting.', {
          mode,
        });
        return { verified: false, reason: 'not-configured', reference };
      }

      // 2. Hash presence, then recomputed over the fields using the DOCUMENTED inbound order
      // (OZOW_NOTIFY_FIELD_ORDER) — never the posted order, and never the outbound order/field
      // set (a real risk category this project has hit before with a different gateway).
      if (!receivedHash) {
        return { verified: false, reason: 'missing-signature', reference };
      }
      if (!constantTimeStringEqual(generateOzowHash(fields, OZOW_NOTIFY_FIELD_ORDER, privateKey), receivedHash)) {
        return { verified: false, reason: 'signature-mismatch', reference };
      }

      // 2b. The notice's own IsTest must equal this mode (a sandbox-signed notice that claims
      // IsTest=false, or the reverse, is never accepted).
      if (!ozowNoticeIsTestMatches(mode, fields.IsTest)) {
        return { verified: false, reason: 'mode-mismatch', reference };
      }

      // 3. Reference — checked AFTER the signature, so a forged body cannot change the reason.
      if (!reference) {
        return { verified: false, reason: 'missing-reference', reference: null };
      }

      const grossAmount = fieldOrNull(fields, 'Amount');
      const sourceIp = getOzowClientIp(request);
      const notification: ProviderNotification = {
        reference,
        rawStatus: fieldOrNull(fields, 'Status'),
        grossAmount,
        grossAmountCents: grossAmount === null ? null : parseAmountToCents(grossAmount),
        gatewayPaymentId: fieldOrNull(fields, 'TransactionId'),
        sourceIp,
        // Ozow's docs do not publish a fixed notification-source IP/host list — there is nothing
        // to resolve against, so this is always null ("could not be determined"), which the
        // interface already treats as advisory-only.
        sourceIpTrusted: null,
        raw: fields,
      };
      return { verified: true, notification };
    },

    async confirmNotification(notification: ProviderNotification): Promise<ConfirmResult> {
      // REAL, FAIL-CLOSED CALL (F2b) against Ozow's own documented anti-spoofing status API —
      // see contracts/golden/ozow-m1-f2b/README.md for the evidence this supersedes the F1 stub
      // decision with. The response shape is an evidence-based inference, not a captured live
      // response (README §2), so anything that doesn't exactly match expectation fails closed —
      // never a false confirmed:true.
      const env = readEnv();
      const siteCode = env[keyNames.siteCode];
      const apiKey = env[keyNames.apiKey];
      if (!siteCode || !apiKey) {
        console.error('[payments/ozow] Missing the site code or API key for this mode — rejecting.', {
          mode,
        });
        return { confirmed: false, reason: 'not-configured' };
      }

      // Ozow's live docs (https://ozow.com/integrations, Step 3) document IsTest as an optional
      // GetTransactionByReference query param defaulting to false — omitting it silently scopes
      // the lookup to real (non-test) transactions only, which is why a real, hash-verified
      // IsTest=true transaction 404'd (contracts/golden/ozow-m1-f4/README.md §8.1). Ozow posts the
      // field with .NET bool casing ("True"), so it is compared to "true" case-insensitively — but
      // still against the already-hash-verified `raw.IsTest` field with no truthy-string shortcut
      // ("1"/"yes" never count). Real transactions send byte-identical requests to before.
      const isTest = ozowIsTestField(mode) === 'true';
      const url = `${OZOW_TRANSACTION_STATUS_URL}?siteCode=${encodeURIComponent(siteCode)}&transactionReference=${encodeURIComponent(notification.reference)}${isTest ? '&IsTest=true' : ''}`;

      let response: Response;
      try {
        response = await readFetch()(url, {
          method: 'GET',
          headers: { ApiKey: apiKey, Accept: 'application/json' },
          signal: AbortSignal.timeout(STATUS_REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        console.error('[payments/ozow] Transaction status request failed:', {
          reference: notification.reference,
          error,
        });
        return { confirmed: false, reason: 'request-failed' };
      }

      if (!response.ok) {
        console.error('[payments/ozow] Transaction status response was not ok.', {
          reference: notification.reference,
          status: response.status,
        });
        // A 5xx (or 408/429) says nothing about the payment; the gateway must retry the
        // notification. Any other non-2xx is a definitive refusal and stays 'not-valid'.
        const transient =
          response.status >= HTTP_SERVER_ERROR_MIN ||
          TRANSIENT_CLIENT_STATUSES.has(response.status);
        return { confirmed: false, reason: transient ? 'request-failed' : 'not-valid' };
      }

      // response.json() rejects with a SyntaxError only for a body that ARRIVED in full but is not
      // valid JSON: a definitive refusal. Any other rejection (the 10s timeout firing mid-body,
      // a dropped connection) means the body was never received: transient, so retryable.
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        console.error('[payments/ozow] Transaction status response body was not usable.', {
          reference: notification.reference,
          error,
        });
        return {
          confirmed: false,
          reason: error instanceof SyntaxError ? 'not-valid' : 'request-failed',
        };
      }
      if (!Array.isArray(body)) {
        console.error('[payments/ozow] Transaction status response was not an array.', {
          reference: notification.reference,
        });
        return { confirmed: false, reason: 'not-valid' };
      }

      // Ozow does not prevent duplicate merchant references (contracts/golden/ozow-m1-f2b/
      // README.md §1: "Both return 'an array of the transaction object' — an array because Ozow
      // does not prevent duplicate merchant references, so a caller must match on the specific
      // reference, not merely take the first result."). A buyer retrying/cancelling and
      // re-attempting checkout under the same TransactionReference is realistic, and this status
      // API can return one row per attempt — blindly taking body.find()'s first hit could confirm
      // against a stale/cancelled attempt instead of the one this notification is actually for.
      const rows = body.filter(
        (transaction): transaction is Record<string, unknown> =>
          typeof transaction === 'object' && transaction !== null
      );

      // A row for this reference (in either casing) whose casings disagree makes the whole
      // lookup untrustworthy -- aborting rather than dropping it, so a clean row for a different
      // attempt can never be confirmed in its place.
      const hasAmbiguousRow = rows.some(
        (row) =>
          hasConflictingCasings(row) &&
          (row.transactionReference === notification.reference ||
            row.TransactionReference === notification.reference)
      );
      if (hasAmbiguousRow) {
        console.error('[payments/ozow] Status response row has conflicting field casings.', {
          reference: notification.reference,
        });
        return { confirmed: false, reason: 'not-valid' };
      }

      const referenceMatches = rows.filter(
        (row) => statusField(row, 'TransactionReference') === notification.reference
      );

      // A single row matching the reference is the common, unambiguous case — same behaviour as
      // before this fix. Disambiguation only matters once MORE THAN ONE row shares the reference.
      let matched: Record<string, unknown> | undefined;
      if (referenceMatches.length <= 1) {
        matched = referenceMatches[0];
      } else if (notification.gatewayPaymentId !== null) {
        // notification.gatewayPaymentId is Ozow's TransactionId, read off the inbound notification
        // in verifyNotification() (fieldOrNull(fields, 'TransactionId')) — a field distinct from
        // TransactionReference in Ozow's own documented 13-field notification-response table
        // (contracts/golden/ozow-m1-f1/README.md §1). It is the specific identifier for THIS
        // attempt, so among the ambiguous rows require an exact match on it too.
        const disambiguated = referenceMatches.filter(
          (transaction) =>
            statusField(transaction, 'TransactionId') === notification.gatewayPaymentId
        );
        if (disambiguated.length === 1) {
          matched = disambiguated[0];
        } else {
          console.error(
            '[payments/ozow] Ambiguous TransactionReference match — TransactionId did not uniquely disambiguate.',
            {
              reference: notification.reference,
              gatewayPaymentId: notification.gatewayPaymentId,
              matchCount: referenceMatches.length,
              disambiguatedCount: disambiguated.length,
            }
          );
          return { confirmed: false, reason: 'not-valid' };
        }
      } else {
        // No TransactionId to disambiguate with, and more than one row shares this
        // TransactionReference — picking one arbitrarily could confirm against the wrong attempt.
        // Fail closed rather than guess; this is an ordinary, diagnosable production condition
        // (order stays reserved, loudly logged), not a silent wrong-transaction confirmation.
        console.error(
          '[payments/ozow] Ambiguous TransactionReference match (multiple rows, no TransactionId to disambiguate).',
          { reference: notification.reference, matchCount: referenceMatches.length }
        );
        return { confirmed: false, reason: 'not-valid' };
      }

      if (!matched) {
        console.error('[payments/ozow] No matching TransactionReference in status response.', {
          reference: notification.reference,
        });
        return { confirmed: false, reason: 'not-valid' };
      }

      // Strict, case-sensitive equality — same discipline as mapStatus. No fuzzy match.
      if (statusField(matched, 'Status') !== STATUS_COMPLETE) {
        return { confirmed: false, reason: 'not-valid' };
      }

      return { confirmed: true };
    },

    mapStatus(rawStatus: string | null): PaymentStatus {
      // Strict, case-sensitive, untrimmed — a case/whitespace "improvement" here would widen the
      // one way an order becomes paid. Abandoned is deliberately NOT folded into 'cancelled':
      // Ozow does not document it as terminal, so callers must be able to tell it apart.
      switch (rawStatus) {
        case STATUS_COMPLETE:
          return 'paid';
        case STATUS_PENDING:
        case STATUS_PENDING_INVESTIGATION:
          return 'pending';
        case STATUS_CANCELLED:
          return 'cancelled';
        case STATUS_ERROR:
          return 'failed';
        case STATUS_ABANDONED:
          return 'abandoned';
        default:
          return 'unknown';
      }
    },

    async refund(_input: RefundInput): Promise<RefundResult> {
      // DECLARED SIGNATURE ONLY. Ozow's refund API is real and documented to exist, but its
      // field-level request/response shape and float/fee mechanics are open vendor questions out
      // of scope for this feature — refuse honestly, call nothing.
      return { ok: false, reason: 'not-supported' };
    },
  };
}

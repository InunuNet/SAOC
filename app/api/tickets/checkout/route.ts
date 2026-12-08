import { getSecret, secretsEnv } from '@/lib/secrets';
import { NextRequest, NextResponse } from 'next/server';
import { isDeclaredLengthWithinLimit, readJsonBodyWithinLimit } from '@/lib/request-guards';
import { rateLimitKeyFromHeaders, rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore, scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { generateBookingRef } from '@/lib/booking-ref';
import { CONTACT_FIELD_MAX_LENGTHS } from '@/lib/contact-input';
import {
  aggregateRequestedQuantities,
  buildMultiReservationDocs,
  effectiveCapacity,
  isChosenDayExcluded,
  isNamedAttendeeSatisfied,
  lineItemsMatchExistingPositions,
  planPooledCapacity,
  resolveChosenDayForPosition,
  resolveDayQualifiedPoolKey,
  resolveEffectivePrice,
  writeMultiReservationPair,
  type CapacityPoolConfig,
  type CheckoutLineItemInputLike,
  type LineItemPlan,
} from '@/lib/checkout-reservation';
import { CURRENT_TERMS_VERSIONS, checkTermsAcceptance } from '@/lib/checkout-terms';
import { initAdmin } from '@/lib/firebase-admin';
import {
  applyRegistrations,
  registrationGroups,
  validateRegistrationGroup,
  type RegistrationPerson,
} from '@/lib/registration';
import { ORDERS_COLLECTION } from '@/lib/orders';
import { resolveProvider } from '@/lib/payments';
import type { PaymentProvider, ProviderReadiness } from '@/lib/payments';
import { resolveGatewayForMode } from '@/lib/payments/active-gateway';
import {
  isOzowSandboxTestModeEnabled,
  resolveExpectedGatewayAmount,
  resolveOzowInitiateAmount,
} from '@/lib/ozow-sandbox-test-mode';
import { mintRecoveryToken, recoveryTokenTtlMs } from '@/lib/recovery-token';
import { buildShowWindow, isValidChosenDay } from '@/lib/show-window-lookup';
import { client } from '@/sanity/lib/client';
import {
  activeShowWindowQuery,
  nationalShowSalesQuery,
  ticketTypeBySlugQuery,
  ticketTypesByPoolQuery,
  ticketsPageQuery,
} from '@/sanity/queries';
import {
  DEAD_HOLD_VERDICTS,
  getSoldCountsByTicketType,
  getSoldCountsByTicketTypeAndDay,
  stillHoldsSeat,
} from '@/lib/data/tickets';
import {
  DAY_VISITOR_DAY_CAP_POOL_KEY,
  DAY_VISITOR_SHAPED_SLUGS,
} from '@/lib/provisional-figures';
import { resolveActiveShow } from '@/lib/show-resolution';
import {
  type DeployEnv,
  issuedInTestModeFor,
  orderModeMatches,
  originsFor,
  sandboxAmountOverrideAllowed,
} from '@/lib/deploy-env';
import { currentPaymentMode, requestHostContext } from '@/lib/request-deploy-env';
import {
  isTicketOnSale,
  qaFixturesAllowed,
  ticketTypeMatchesActiveShow as sharedTicketTypeMatchesActiveShow,
} from '@/lib/ticket-on-sale';
import {
  hasSpeakersPartnerAccess,
  isRestrictedTicketSlug,
  SPEAKERS_PARTNER_COOKIE_NAME,
  SPEAKERS_PARTNER_FIXED_QUANTITY,
} from '@/lib/speakers-partner';
import {
  BUYER_HOLD_SCAN_MAX_PAGES,
  BUYER_HOLD_SCAN_PAGE,
  HELD_SEAT_CAP_PER_ACTOR,
  MAX_LINE_ITEMS,
  NATIONAL_SHOW_ID,
  RESERVATION_TTL_MINUTES,
} from '@/lib/tickets-constants';
import {
  HOLD_EMAIL_FIELD,
  HOLD_IP_FIELD,
  hashHoldBuyerEmail,
  hashHoldIpKey,
  isOverHeldSeatCap,
  normaliseHoldEmail,
} from '@/lib/held-seat-cap';

// Re-exported (not just imported) so contracts/checks/ticketing-multi-line-item-cart/
// check-parse-line-items-cap.mjs, which imports MAX_LINE_ITEMS from this route module,
// keeps working — the single source of truth is still lib/tickets-constants.ts.
export { MAX_LINE_ITEMS };

const TICKET_ITEM_LABEL = 'The National Orchid Show Ticket';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Duplicate-POST protection is keyed on this header ALONE — never on the buyer's email,
 * which would silently refuse a genuine second purchase.
 * See contracts/golden/ticketing-hardening/idempotency-and-booking-ref.golden.md.
 */
const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The nil and max UUIDs are the two constants a client sends when it has no real key.
 *  A constant key is not an idempotency key — it deduplicates unrelated buyers onto one
 *  reservation and returns the first buyer's door code to all of them. */
const FORBIDDEN_IDEMPOTENCY_KEYS = new Set([
  '00000000-0000-0000-0000-000000000000',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
]);

const TICKETS_COLLECTION = 'tickets';

/** The only status from which a reservation can still be paid for. */
const RESERVED_STATUS = 'reserved';

/**
 * Firestore's default is 5. The capacity read locks every reserved/paid document for the
 * show, so a burst of buyers for the last seats contends hard by design; a few extra
 * attempts turn that contention into the intended 409, not a 500.
 */
const TRANSACTION_MAX_ATTEMPTS = 10;

// Not `number` — Sanity does not enforce field types at the API level, so a document
// written by the seed script or the HTTP API can carry a string or null here. Typing
// these as `number` is the assertion that produced the defect.
interface SanityTicketType {
  _id: string;
  name: string;
  slug: string | null;
  // Selected so the on-sale predicate can see them (a field the GROQ never selects reads as
  // absent). `demo` is the QA-fixture marker; `active` is already filtered by the query.
  demo: boolean | null;
  active: unknown;
  price: unknown;
  regularPrice: unknown;
  capacity: unknown;
  show: { _ref: string } | null | undefined;
  releasedQuantity: unknown;
  earlyBirdCutoff: unknown;
  requiresDaySelection: unknown;
  requiresAttendeeNames: unknown;
  requiresRegistration: unknown;
  // F5 (ticketing-conferences-and-events, M2): optional pooled-capacity fields — unknown for
  // the same reason as every other field above, Sanity does not enforce types at the API level.
  capacityPool: unknown;
  headcountPerUnit: unknown;
  // F3 (conference-workshop-tickets, M2): optional day-exclusion list — unknown for the same
  // reason as every other field above.
  excludedDays: unknown;
  // Computed in the GROQ query: a workshopSession links this ticket type (not yet on sale).
  isWorkshopSession: unknown;
  category: unknown;
}

// F1 (ticketing-foundation): the currently sellable `show`, per resolveActiveShow()'s
// fail-closed contract — never a guess. Kept minimal (matches
// lib/show-resolution.ts's ShowActivationFields) rather than reusing SanityTicketType.
interface TicketTypeShowRef {
  _id: string;
  show?: { _ref: string } | null;
}

/**
 * Additive gate sitting next to the existing capacity/price validity checks below
 * (same shape, same failure mode, no change to the reservation transaction). Rejects
 * whenever the ticket type's `show` reference doesn't match the currently active show
 * — including "no active show at all" (`activeShowId === null`) and "ticket type
 * predates the `show` reference field" (no `show` at all).
 */
export function ticketTypeMatchesActiveShow(
  ticketType: TicketTypeShowRef,
  activeShowId: string | null
): boolean {
  // The rule lives once, in lib/ticket-on-sale.ts, where the shared on-sale predicate also uses
  // it. This export stays because other contracts' checks import it from this route module.
  return sharedTicketTypeMatchesActiveShow(ticketType, activeShowId);
}

// Sanity `validation:` is a Studio-authoring guard, not a read-time guarantee — the seed
// script and the HTTP API both write documents that never see it. A missing capacity
// previously compared as `held > undefined === false` and oversold silently; a missing
// price committed the reservation and then threw on `amount.toFixed(2)`, holding the seat
// and burning the idempotency key on every retry. Reject before anything is written.
//
// The `typeof` half is load-bearing twice: at runtime it rejects the string `"50"` that
// actually reproduces the oversell, and at compile time it is what narrows `unknown` to
// `number` — `Number.isFinite` alone does not narrow. Do NOT `Number(...)`-coerce first;
// `Number("50")` is `50` and puts the defect straight back.
function isUsableAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// F5: `capacity` must be a non-negative INTEGER, matching the schema's own
// `Rule.required().integer().min(0)` (sanity/schemas/documents/ticketType.ts) — unlike
// `price`, capacity is a seat count and cannot carry a fraction. A document written outside
// Studio could otherwise persist a fractional capacity that Studio validation never saw,
// which effectiveCapacity()/planPooledCapacity() (lib/checkout-reservation.ts) would then
// silently carry into pooled-capacity math. Same typeof-load-bearing-twice reasoning as
// isUsableAmount() above.
function isUsableCapacity(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

// F4 (multi-line-item-cart, M2): `releasedQuantity` is optional and 0 is a real value — this
// narrows `unknown` to `number | null` (never `undefined`, which effectiveCapacity() also
// accepts, but Sanity's GROQ response uses `null` for an absent field). Same
// typeof-load-bearing-twice reasoning as isUsableAmount() above: reject a stray string before
// it reaches effectiveCapacity().
function isUsableReleasedQuantity(value: unknown): value is number | null {
  if (value === null || value === undefined) return true;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// F4: `earlyBirdCutoff` is optional — null/undefined means no early-bird restriction.
function isUsableEarlyBirdCutoff(value: unknown): value is string | null {
  if (value === null || value === undefined) return true;
  return typeof value === 'string' && value.trim().length > 0;
}

// F1 (ticketing-flow-redesign, M1): `regularPrice` is optional — null/undefined means this
// ticket type has no post-cutoff price (sale simply closes at the cutoff).
function isUsableRegularPrice(value: unknown): value is number | null {
  if (value === null || value === undefined) return true;
  return typeof value === 'number' && value >= 0;
}

// F5 (ticketing-conferences-and-events, M2): `capacityPool` is optional — null/undefined means
// this ticket type is its own singleton pool.
function isUsableCapacityPool(value: unknown): value is string | null {
  if (value === null || value === undefined) return true;
  return typeof value === 'string' && value.trim().length > 0;
}

// F5: `headcountPerUnit` is optional — null/undefined defaults to 1 (resolved below, not here).
// Must be a positive integer, matching the schema's own `Rule.integer().min(1)` constraint
// (sanity/schemas/documents/ticketType.ts) — a document written outside Studio (e.g. a future
// migration script) could otherwise persist a fractional value that Studio validation never saw,
// which planPooledCapacity() would then silently multiply into pooled-capacity math.
function isUsableHeadcountPerUnit(value: unknown): value is number | null {
  if (value === null || value === undefined) return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

// F3 (conference-workshop-tickets, M2): `excludedDays` is optional — null/undefined means no
// exclusion (the "optional, defaults to no exclusion" invariant). Same
// fail-closed-on-garbage, typeof-load-bearing-twice posture as its sibling isUsableX
// validators above: a non-array, or an array containing a non-string, is unusable rather than
// silently coerced.
function isUsableExcludedDays(value: unknown): value is string[] | null {
  if (value === null || value === undefined) return true;
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * 500, not 400: the request was well-formed and the CMS document is misconfigured, so a
 * 4xx would tell the buyer to fix something they cannot see.
 */
function unusableTicketType(
  slug: string,
  field:
    | 'capacity'
    | 'price'
    | 'regularPrice'
    | 'show'
    | 'releasedQuantity'
    | 'earlyBirdCutoff'
    | 'showWindow'
    | 'capacityPool'
    | 'headcountPerUnit'
    | 'excludedDays'
): NextResponse {
  console.error(
    `[tickets/checkout] ticketType '${slug}' has an unusable ${field}; refusing before any Firestore write.`
  );
  return NextResponse.json(
    { error: 'This ticket type is not available for purchase. Please contact us.' },
    { status: 500 }
  );
}

interface SanityNationalShowSales {
  salesOpen: boolean | null;
}

interface CheckoutRequestBody {
  showId: unknown;
  lineItems: unknown;
  termsAccepted?: unknown;
  termsVersion?: unknown;
  refundPolicyVersion?: unknown;
}

export interface CheckoutLineItemInput {
  ticketType: string;
  attendeeName: string;
  attendeeEmail: string;
  /** F5 (ticketing-f5-day-attendees) — absent is fine for any type; when present, must
   *  match CHOSEN_DAY_PATTERN or the whole cart is rejected. */
  chosenDay?: string;
  /** registration-forms: the raw, unvalidated person a flagged ticket type needs. Only carried
   *  when sent; resolveRegistrations() validates it or drops it. */
  registration?: unknown;
}

const CHOSEN_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Pure — no Firestore, no Sanity, no network. Returns null for: not an array; length 0;
 * length > MAX_LINE_ITEMS; or ANY single item failing the per-field rules (non-empty
 * ticketType, non-empty attendeeName, EMAIL_PATTERN-valid attendeeEmail, and — when
 * present — CHOSEN_DAY_PATTERN-valid chosenDay) — one bad item rejects the WHOLE cart,
 * never silently drops it and proceeds with the rest.
 */
function parseAttendee(
  candidate: Record<string, unknown>
): { attendeeName: string; attendeeEmail: string } | null {
  const { attendeeName, attendeeEmail } = candidate;
  if (
    typeof attendeeName !== 'string' ||
    attendeeName.trim().length === 0 ||
    attendeeName.length > CONTACT_FIELD_MAX_LENGTHS.name ||
    typeof attendeeEmail !== 'string' ||
    !EMAIL_PATTERN.test(attendeeEmail) ||
    attendeeEmail.length > CONTACT_FIELD_MAX_LENGTHS.email
  ) {
    return null;
  }
  return { attendeeName, attendeeEmail };
}

export function parseLineItems(raw: unknown): CheckoutLineItemInput[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LINE_ITEMS) {
    return null;
  }

  const lineItems: CheckoutLineItemInput[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return null;
    const candidate = entry as Record<string, unknown>;
    const { ticketType, chosenDay, registration } = candidate;
    if (typeof ticketType !== 'string' || ticketType.trim().length === 0) return null;
    // ticketType is left unbounded: an unknown slug is rejected after the Sanity lookup (route.ts:566).
    // A flagged type's attendee fields come from its registration and the client's are ignored, so
    // an item carrying a registration may send none or bad ones: they read as empty here and the
    // route re-checks them below for any item whose type turns out not to be flagged.
    const attendee = parseAttendee(candidate);
    if (!attendee && registration === undefined) return null;
    const { attendeeName, attendeeEmail } = attendee ?? { attendeeName: '', attendeeEmail: '' };
    if (chosenDay !== undefined && (typeof chosenDay !== 'string' || !CHOSEN_DAY_PATTERN.test(chosenDay))) {
      return null;
    }
    lineItems.push({
      ticketType,
      attendeeName,
      attendeeEmail,
      ...(chosenDay === undefined ? {} : { chosenDay }),
      ...(registration === undefined ? {} : { registration }),
    });
  }
  return lineItems;
}

/**
 * showId must be the known pinned nationalShow singleton id, not merely "a non-empty
 * string" — getSoldCountsByTicketType(showId) scopes its capacity ledger by this exact
 * value, so an unvalidated showId lets a spoofed value pick a fresh, always-empty ledger
 * and bypass the capacity gate entirely. Same posture as amount/salesOpen: the request
 * body is never the authority.
 */
function isValidShowId(showId: unknown): showId is string {
  return typeof showId === 'string' && showId === NATIONAL_SHOW_ID;
}

/**
 * Idempotent-replay guard (Codex GPT-5.5 review, 2026-08-22, F2). The ORIGINAL stored
 * order.gateway must win over a replaying request's own providerId — a retry that resubmits
 * with a different providerId (browser back-button, network retry) must never hand an
 * already-created order off to a different gateway than the one it was created under, while
 * `gateway` in Firestore still reads the original value. `storedGateway === undefined` (an
 * order predating this field) is NOT a mismatch — there is nothing to compare against, so the
 * pre-F2 behaviour of trusting the request's providerId is unchanged for those orders. Pure and
 * exported so it can be exercised directly, without a live Firestore round trip.
 */
export function replayGatewayMatches(
  storedGateway: string | undefined,
  requestedGateway: string
): boolean {
  if (storedGateway === undefined) return true;
  return storedGateway === requestedGateway;
}

/**
 * Outcome of the reservation transaction. `over-capacity` is an ordinary business
 * outcome, so it comes back as a sentinel rather than a thrown error — the caller needs
 * to fetch Sanity copy for the 409, and Sanity must never be called from inside a
 * transaction body that Firestore may retry.
 */
type ReservationPosition = { bookingRef: string; ticketType: string };

type ReservationOutcome =
  | {
      kind: 'created';
      reference: string;
      amount: number;
      positions: ReservationPosition[];
      /** ozow-sandbox-toggle F1 (README §3c) — the SAME value already written onto the order
       *  in this transaction (input.expectedGatewayAmount), surfaced here so the handoff below
       *  never needs a second, independent flag read to compute the initiate() amount. */
      expectedGatewayAmount: number | null;
    }
  | {
      kind: 'replayed';
      reference: string;
      amount: number;
      positions: ReservationPosition[];
      /** ozow-sandbox-toggle F1 (README §3c) — sourced from the EXISTING order's own stored
       *  field, never from a fresh flag read: the order was created under whatever flag state
       *  was true THEN, and a replay must send Ozow the same amount as the original request. */
      expectedGatewayAmount: number | null;
    }
  | { kind: 'over-capacity'; ticketTypes: string[] }
  // Held-seat cap (audit F1): this actor already holds too many unpaid seats.
  | { kind: 'held-seat-cap' }
  | { kind: 'key-payload-mismatch' }
  | { kind: 'key-not-payable'; reason: 'status' | 'expired' }
  // F2 Codex GPT-5.5 review (2026-08-22): a replay whose request providerId disagrees with
  // the order's ALREADY-STORED `gateway` field must never silently hand the order off to the
  // new provider — see the guard in the reservation transaction below.
  | { kind: 'key-provider-mismatch' };

interface ReservationInput {
  showId: string;
  showEnd: Date | null;
  lineItems: CheckoutLineItemInputLike[];
  amountByType: Record<string, number>;
  /** F5: keyed by resolved pool key (capacityPool ?? slug), not always by slug. */
  capacityByType: Record<string, number>;
  poolConfigByType: Record<string, CapacityPoolConfig>;
  idempotencyKey: string;
  /** The versions the buyer accepted (already verified as current), stamped on the order. */
  termsVersion: string;
  refundPolicyVersion: string;
  recoveryTokenSecret: string;
  /** Held-seat cap (audit F1) — the limiter's IP key for this request (null when unresolved).
   *  Hashed before it is stored; never written raw. */
  holdIpKey: string | null;
  /** F2 (ozow-payment-provider) — the resolved providerId, threaded onto the order's own
   *  `gateway` field. Never re-derived, never defaulted — see checkout-reservation.ts's
   *  BuildMultiReservationDocsInput.gateway. */
  gateway: string;
  /** ozow-sandbox-toggle F1 — resolveExpectedGatewayAmount's result, from the same
   *  sandbox-test-mode flag read that also feeds resolveOzowInitiateAmount below. See
   *  README §3b. */
  expectedGatewayAmount: number | null;
  /** live-beta-split F4 -- issuedInTestModeFor(payment mode), stamped on the order and positions. */
  issuedInTestMode: boolean;
  /** live-beta-split F4 -- the request environment: the capacity count covers its own seats only. */
  env: DeployEnv;
  /** F4 (conference-workshop-tickets, M2) — the TRUE per-day cap check's own
   *  requested/pool/capacity maps, built pre-transaction from live Sanity reads exactly
   *  like capacityByType/poolConfigByType above. Empty objects when the cart has no
   *  day-selection line items, in which case reserveTicket() skips this second,
   *  independent planPooledCapacity() call entirely — nothing to check. See
   *  goldens/f4-capacity-pricing-engine.golden.md §2. */
  dayCapRequestedQtyByType: Record<string, number>;
  dayCapPoolConfigByType: Record<string, CapacityPoolConfig>;
  dayCapCapacityByType: Record<string, number>;
}

/** F2 (ozow-payment-provider) — each provider's own NotifyUrl path. Ozow's NotifyUrl is set by
 *  this app at initiate() time and is under no obligation to match PayFast's; two dedicated
 *  routes (app/api/tickets/itn, app/api/tickets/ozow-itn) exist for exactly this reason — see
 *  contracts/golden/ozow-m1-f2/README.md §4. */
const NOTIFY_PATH_BY_PROVIDER_ID: Readonly<Record<string, string>> = {
  payfast: '/api/tickets/itn',
  ozow: '/api/tickets/ozow-itn',
};

/**
 * Visitor-facing copy comes from Sanity (ticketsPage.soldOutMessage), the same field
 * /tickets already uses for its cosmetic badge — not a new hardcoded string.
 */
async function fetchSoldOutMessage(): Promise<string> {
  if (!client) return 'Sold out.';
  try {
    const copy = await client.fetch<{ soldOutMessage?: string | null } | null>(ticketsPageQuery);
    return copy?.soldOutMessage ?? 'Sold out.';
  } catch (error) {
    console.error('[tickets/checkout] Failed to fetch soldOutMessage, using fallback:', error);
    return 'Sold out.';
  }
}

// Cap on the request body: a declared Content-Length over it is refused up front, and the
// bytes actually read are counted as they stream in.
// This cap is the effective ceiling for attendeeName, which parseLineItems() does not bound.
const MAX_BODY_BYTES = 131072;

// Per-IP checkout limit (security audit F1): each call reads every reserved/paid ticket, makes
// several Sanity calls and holds up to 20 seats for the reservation TTL. 10 per 10 minutes is
// ample for a real buyer (and a venue address with a few of them). Per server instance, like
// the status route's limiter.
//
// Over the limit is one uniform 429 with the limiter's Retry-After, for every request: no
// Firestore read, no body parse, no exemption for any Idempotency-Key. An idempotent retry that
// hits the limit is refused like any other request and succeeds as a normal replay once
// Retry-After has passed. This is deliberate (lead ruling 21 Nov 2026): it keeps the over-limit
// path free of I/O and of any signal that tells an existing key from an unused one.
const CHECKOUT_RATE_LIMIT_MAX_ATTEMPTS = 10;
const CHECKOUT_RATE_LIMIT_WINDOW_MS = 10 * 60_000;

const checkoutAttempts = createAttemptStore(CHECKOUT_RATE_LIMIT_WINDOW_MS);

/** Shared by the rate limiter and the held-seat cap: one body for both 429 refusals. */
const TOO_MANY_ATTEMPTS_MESSAGE = 'Too many attempts. Please try again later.';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const ip = rateLimitKeyFromHeaders(request.headers);
  const limit = consumeRateLimit(
    { now: new Date(), ...scopeAttemptsToRequest(checkoutAttempts) },
    `ticket-checkout:${rateLimitKeyOrUnknown(request.headers, 'ticket-checkout')}`,
    CHECKOUT_RATE_LIMIT_MAX_ATTEMPTS,
    CHECKOUT_RATE_LIMIT_WINDOW_MS
  );
  if (!limit.allowed) {
    return NextResponse.json(
      { error: TOO_MANY_ATTEMPTS_MESSAGE },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } }
    );
  }

  if (!isDeclaredLengthWithinLimit(request.headers.get('content-length'), MAX_BODY_BYTES)) {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  // Before anything is read or written: without a well-formed key, duplicate protection
  // is opt-in, and therefore absent for exactly the callers that retry.
  const idempotencyKey = request.headers.get(IDEMPOTENCY_KEY_HEADER)?.trim() ?? '';
  if (
    !UUID_PATTERN.test(idempotencyKey) ||
    FORBIDDEN_IDEMPOTENCY_KEYS.has(idempotencyKey.toLowerCase())
  ) {
    return NextResponse.json(
      { error: `A valid UUID ${IDEMPOTENCY_KEY_HEADER} header is required.` },
      { status: 400 }
    );
  }

  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok && parsed.reason === 'too-large') {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  if (!parsed.ok || parsed.value === null) {
    console.error(
      '[tickets/checkout] Failed to parse request body:',
      parsed.ok ? 'null-body' : parsed.reason,
    );
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }
  // Untrusted JSON, never null here. Property reads on any other JSON value are safe (they
  // give undefined), and every field is validated below before use, as with request.json().
  const body = parsed.value as CheckoutRequestBody;

  if (!isValidShowId(body.showId)) {
    return NextResponse.json(
      { error: 'showId, lineItems (1-20 valid line items) are required.' },
      { status: 400 }
    );
  }
  const showId = body.showId;

  const parsedLineItems = parseLineItems(body.lineItems);
  if (!parsedLineItems) {
    return NextResponse.json(
      { error: 'showId, lineItems (1-20 valid line items) are required.' },
      { status: 400 }
    );
  }

  // Terms 5.1 and 7: acceptance of the current Terms and Refund policy is confirmed before paying.
  // Refused after the body shape check (a malformed body keeps its own 400) and before any CMS
  // read, reservation or paymentProvider.initiate().
  const termsCheck = checkTermsAcceptance(body);
  if (!termsCheck.ok) {
    return NextResponse.json({ error: termsCheck.error }, { status: 400 });
  }

  // The hidden Speakers Partner ticket is bought only by someone who passed the password prompt
  // (a signed, short-lived httpOnly cookie), one ticket per order. Checked here, before any CMS or
  // Firestore work, so posting this checkout directly cannot reach the ticket. The refusal for a
  // missing or invalid session is the same one an unknown ticket type gets.
  if (parsedLineItems.some((lineItem) => isRestrictedTicketSlug(lineItem.ticketType))) {
    const hasAccess = hasSpeakersPartnerAccess(
      request.cookies.get(SPEAKERS_PARTNER_COOKIE_NAME)?.value,
      secretsEnv(),
      new Date()
    );
    if (!hasAccess) {
      return NextResponse.json({ error: 'Unknown ticketType.' }, { status: 400 });
    }
    // (Entries are objects: parseLineItems above rejected anything else.) A line item is one ticket, so quantity is 1 by construction; a client that sends its own
    // quantity on the raw line item must send exactly 1 (it is never trusted otherwise).
    const rawQuantitiesOk = (body.lineItems as Record<string, unknown>[]).every(
      (raw) => raw.quantity === undefined || raw.quantity === SPEAKERS_PARTNER_FIXED_QUANTITY
    );
    const onlyOneTicket =
      rawQuantitiesOk &&
      parsedLineItems.length === SPEAKERS_PARTNER_FIXED_QUANTITY &&
      parsedLineItems.every((lineItem) => isRestrictedTicketSlug(lineItem.ticketType));
    if (!onlyOneTicket) {
      return NextResponse.json(
        { error: 'A Speakers Partner ticket is one ticket per order, on its own.' },
        { status: 400 }
      );
    }
  }

  // gateway-picker-admin-only F1: the gateway is resolved server-side from the admin-set
  // Firestore doc, never trusted from the client — validated BEFORE the client/CMS guard
  // below, same positioning the old client-supplied providerId validation occupied. See
  // contracts/golden/gateway-picker-admin-only-f1/README.md §3-4.
  // live-beta-split F4: the payment mode comes from the request's environment and the launch
  // flag, never from a stored setting or the notify host. 'off' (live with the flag unset, or an
  // unknown host) refuses with the existing body before any read, reservation or write, and
  // never falls back to sandbox.
  const { env } = await requestHostContext();
  const paymentMode = currentPaymentMode(env);
  if (paymentMode === 'off') {
    console.error('[tickets/checkout] Payments are off for this environment.', { env });
    return NextResponse.json(
      { error: 'Payment gateway is not configured. Please try again later.' },
      { status: 500 }
    );
  }
  // The origins this order's gateway URLs and mail links use (originsFor never sees 'unknown':
  // paymentMode 'off' returned above). 'local' is a sandbox environment and shares beta's origins.
  const orderOrigins = originsFor(paymentMode === 'live' ? 'live' : 'beta');

  const activeGateway = await resolveGatewayForMode(paymentMode);
  if (!activeGateway) {
    console.error('[tickets/checkout] No active payment gateway is configured.');
    return NextResponse.json(
      { error: 'Payment gateway is not configured. Please try again later.' },
      { status: 500 }
    );
  }
  const providerId = activeGateway;
  const paymentProvider = resolveProvider(providerId, paymentMode) as PaymentProvider;

  if (!client) {
    console.error('[tickets/checkout] Sanity client is not configured (missing project id).');
    return NextResponse.json({ error: 'CMS is not configured.' }, { status: 500 });
  }

  // Payment security boundary: sales-open is a functional gate checked server-side on
  // every direct POST, not just hidden in the UI. Amount is ALWAYS derived below from a
  // fresh Sanity ticketType lookup — never from the client — this is the second half of
  // that same boundary.
  let salesOpen: SanityNationalShowSales | null;
  try {
    salesOpen = await client.fetch<SanityNationalShowSales | null>(nationalShowSalesQuery);
  } catch (error) {
    console.error('[tickets/checkout] Failed to fetch nationalShow sales state:', error);
    return NextResponse.json(
      { error: 'Unable to verify ticket sales state. Please try again.' },
      { status: 500 }
    );
  }
  if (salesOpen?.salesOpen !== true) {
    return NextResponse.json({ error: 'Ticket sales are currently closed.' }, { status: 403 });
  }

  // F1 (ticketing-foundation): additive active-show gate, same failure shape as the
  // capacity/price checks below. resolveActiveShow() fails closed to null, so a stale
  // ticket type (or a ticket type predating the `show` reference field) is refused
  // rather than silently sold against the wrong show.
  // F5 (ticketing-f5-day-attendees): activeShowWindowQuery replaces allShowActivationQuery
  // — same activation fields PLUS startDate/endDate, so this is one Sanity round-trip for
  // show-activation state, not two. resolveActiveShow() itself is unchanged.
  let allShows: { _id: string; active: boolean | null; startDate?: unknown; endDate?: unknown }[];
  try {
    allShows =
      (await client.fetch<
        { _id: string; active: boolean | null; startDate?: unknown; endDate?: unknown }[]
      >(activeShowWindowQuery)) ?? [];
  } catch (error) {
    console.error('[tickets/checkout] Failed to fetch show activation state:', error);
    return NextResponse.json(
      { error: 'Unable to verify ticket sales state. Please try again.' },
      { status: 500 }
    );
  }
  const activeShowId = resolveActiveShow(allShows);
  const activeShowDoc = activeShowId ? allShows.find((show) => show._id === activeShowId) : null;
  const showWindow = buildShowWindow(activeShowDoc ?? null);

  // ticketing-multi-line-item-cart (F2): one Sanity fetch PER DISTINCT ticketType the cart
  // references (dedupe by slug — two line items of the same type fetch its Sanity doc
  // once, not twice), same capacity/price/show validation as before, applied per type. Any
  // one bad type refuses the WHOLE request before any Firestore write.
  const distinctTicketTypes = [...new Set(parsedLineItems.map((lineItem) => lineItem.ticketType))];
  const amountByType: Record<string, number> = {};
  const capacityByType: Record<string, number> = {};
  // F5 (ticketing-f5-day-attendees): captured per distinct type, enforced per LINE item below
  // (a line item's own chosenDay is what's being validated, not the type as a whole).
  const requiresDaySelectionByType: Record<string, boolean> = {};
  const requiresAttendeeNamesByType: Record<string, boolean> = {};
  const requiresRegistrationByType: Record<string, boolean> = {};
  // F3 (conference-workshop-tickets, M2): per-type exclusion list, same population pattern as
  // requiresDaySelectionByType/requiresAttendeeNamesByType above — enforced per LINE item below.
  const excludedDaysByType: Record<string, string[]> = {};
  // F5 (ticketing-conferences-and-events, M2): capacityByType below is now keyed by resolved
  // POOL KEY (capacityPool ?? slug), not always by slug — see
  // goldens/f5-checkout.golden.md "Route.ts wiring".
  const poolConfigByType: Record<string, CapacityPoolConfig> = {};
  // F4 round 3 (Codex + team-lead, 2026-10-07): day-visitor has NO unqualified pool at
  // all (golden §2 "Unqualified-check product list") — its per-day cap below is its
  // ONLY ceiling. Its own effective capacity is still needed (the day-cap block's reuse,
  // avoiding a second Sanity round-trip when day-visitor IS in the cart), so it is
  // captured into this dedicated variable INSTEAD of being written into
  // capacityByType/poolConfigByType, which feed the UNQUALIFIED planPooledCapacity()
  // call further down — an entry there would wrongly apply this figure as a whole-show
  // aggregate on top of the correct per-day cap (the live bug Codex found).
  let dayVisitorOwnCapacity: number | undefined;

  for (const slug of distinctTicketTypes) {
    let ticketTypeDoc: SanityTicketType | null;
    try {
      ticketTypeDoc = await client.fetch<SanityTicketType | null>(ticketTypeBySlugQuery, {
        slug,
      });
    } catch (error) {
      console.error('[tickets/checkout] Failed to fetch ticketType from Sanity:', error);
      return NextResponse.json(
        { error: 'Unable to look up ticket pricing. Please try again.' },
        { status: 500 }
      );
    }
    if (!ticketTypeDoc) {
      return NextResponse.json({ error: `Unknown ticketType: ${slug}` }, { status: 400 });
    }

    // A demo / QA-fixture product is refused with the SAME response a nonexistent slug gets, so
    // a refusal never confirms a fixture exists. Only the demo reason is acted on here: every
    // other refusal below keeps its existing status and body, and the sold-out verdict stays
    // with the reservation transaction. The policy is read per request, never at module load.
    const onSale = isTicketOnSale({
      doc: ticketTypeDoc,
      activeShowId,
      salesOpen: true,
      soldOut: false,
      now: new Date(),
      qaFixturesAllowed: qaFixturesAllowed(process.env, paymentMode !== 'sandbox'),
    });
    if (onSale.reason === 'demo') {
      return NextResponse.json({ error: `Unknown ticketType: ${slug}` }, { status: 400 });
    }
    // Workshop tickets are not on sale yet (lib/workshop-sales.ts): refused whatever the client sent.
    if (onSale.reason === 'coming-soon') {
      return NextResponse.json(
        { error: 'Workshop tickets are coming soon and cannot be bought yet.' },
        { status: 403 }
      );
    }

    // 500, not 400: the request was well-formed and the CMS document is misconfigured, so
    // a 4xx would tell the buyer to fix something they cannot see.
    const {
      capacity,
      price,
      regularPrice,
      releasedQuantity,
      earlyBirdCutoff,
      capacityPool,
      headcountPerUnit,
      excludedDays,
    } = ticketTypeDoc;
    if (!isUsableCapacity(capacity)) return unusableTicketType(slug, 'capacity');
    if (!isUsableAmount(price)) return unusableTicketType(slug, 'price');
    if (!isUsableRegularPrice(regularPrice)) return unusableTicketType(slug, 'regularPrice');
    if (!ticketTypeMatchesActiveShow(ticketTypeDoc, activeShowId)) {
      return unusableTicketType(slug, 'show');
    }
    if (!isUsableReleasedQuantity(releasedQuantity)) {
      return unusableTicketType(slug, 'releasedQuantity');
    }
    if (!isUsableEarlyBirdCutoff(earlyBirdCutoff)) {
      return unusableTicketType(slug, 'earlyBirdCutoff');
    }
    if (!isUsableCapacityPool(capacityPool)) {
      return unusableTicketType(slug, 'capacityPool');
    }
    if (!isUsableHeadcountPerUnit(headcountPerUnit)) {
      return unusableTicketType(slug, 'headcountPerUnit');
    }
    if (!isUsableExcludedDays(excludedDays)) {
      return unusableTicketType(slug, 'excludedDays');
    }

    // F5: capacityByType is keyed by resolved POOL KEY, not always by slug. Math.min against
    // any value already present at that key is a defensive floor — the pool-data invariant
    // (contracts/checks/ticketing-conferences-and-events-f5/check-pool-data-invariant.mjs)
    // already requires every pool member to declare an identical capacity/releasedQuantity, so
    // this should be a no-op in the correct case; it fails safe toward the LOWER ceiling if
    // that invariant is ever violated by a future edit.
    const poolKey = capacityPool ?? slug;
    const thisTypeCeiling = effectiveCapacity(capacity, releasedQuantity);
    if (slug === DAY_VISITOR_DAY_CAP_POOL_KEY) {
      // See the dayVisitorOwnCapacity declaration above — captured, never written into
      // the unqualified capacityByType/poolConfigByType maps.
      dayVisitorOwnCapacity = thisTypeCeiling;
    } else {
      capacityByType[poolKey] =
        poolKey in capacityByType
          ? Math.min(capacityByType[poolKey], thisTypeCeiling)
          : thisTypeCeiling;
      poolConfigByType[slug] = {
        pool: capacityPool ?? null,
        headcountPerUnit: headcountPerUnit ?? 1,
      };
    }
    requiresDaySelectionByType[slug] = ticketTypeDoc.requiresDaySelection === true;
    requiresAttendeeNamesByType[slug] = ticketTypeDoc.requiresAttendeeNames === true;
    requiresRegistrationByType[slug] = ticketTypeDoc.requiresRegistration === true;
    excludedDaysByType[slug] = excludedDays ?? [];

    // F1 (ticketing-flow-redesign, M1): a closed early-bird window with no regularPrice
    // refuses the WHOLE cart, same "any one bad type refuses the whole request" posture as
    // the capacity/price/show checks above — with a 409 (a legitimate, time-based business
    // state, not a 500 misconfiguration and not a 400 client error), before any Firestore
    // write is attempted. See lib/checkout-reservation.ts's resolveEffectivePrice().
    const effectivePrice = resolveEffectivePrice({
      price,
      regularPrice,
      earlyBirdCutoff,
      now: new Date(),
    });
    if (effectivePrice === null) {
      return NextResponse.json(
        // `ticketTypes` names the failing type so a multi-line order can mark its line.
        { error: 'Early-bird pricing for this ticket type has closed.', ticketTypes: [slug] },
        { status: 409 }
      );
    }
    amountByType[slug] = effectivePrice;
  }

  // F5 defect repair (ticketing-conferences-and-events, M2, Codex GPT-5.5 cross-model review
  // 2026-08-21): poolConfigByType above is built ONLY from the cart's own distinct ticketType
  // slugs. But getSoldCountsByTicketType() below returns sold counts for EVERY ticketType ever
  // sold for this show, including pool siblings the current buyer isn't purchasing. Without a
  // poolConfigByType entry, planPooledCapacity() resolves an unrecognised sold slug's pool key
  // as itself (`poolConfigByType[slug]?.pool ?? slug`) rather than the shared pool — so, e.g.,
  // already-sold sunset-cocktails-couple heads would never count against a fresh
  // sunset-cocktails-single request's shared ceiling. Complete poolConfigByType here with every
  // OTHER active ticketType sharing a pool the cart touches, before planPooledCapacity() runs.
  const poolKeysTouchedByCart = new Set(
    Object.values(poolConfigByType)
      .map((config) => config.pool)
      .filter((pool): pool is string => pool !== null)
  );
  for (const poolKey of poolKeysTouchedByCart) {
    let siblingDocs: { slug: string | null; capacityPool: unknown; headcountPerUnit: unknown }[];
    try {
      siblingDocs =
        (await client.fetch<{ slug: string | null; capacityPool: unknown; headcountPerUnit: unknown }[]>(
          ticketTypesByPoolQuery,
          { pool: poolKey, showId: activeShowId }
        )) ?? [];
    } catch (error) {
      console.error('[tickets/checkout] Failed to fetch pool siblings from Sanity:', error);
      return NextResponse.json(
        { error: 'Unable to look up ticket pricing. Please try again.' },
        { status: 500 }
      );
    }
    for (const sibling of siblingDocs) {
      if (!sibling.slug || sibling.slug in poolConfigByType) continue;
      if (!isUsableHeadcountPerUnit(sibling.headcountPerUnit)) {
        return unusableTicketType(sibling.slug, 'headcountPerUnit');
      }
      poolConfigByType[sibling.slug] = {
        pool: poolKey,
        headcountPerUnit: sibling.headcountPerUnit ?? 1,
      };
    }
  }

  // registration-forms: every line item of a flagged ticket type must carry a valid registration
  // (one buyer, or buyer plus partner; 3 or more is refused). Runs before any Firestore write.
  // The attendee name and email of those items are derived here from the registration and the
  // client-sent values are discarded; a `registration` on an unflagged item is dropped.
  const validatedRegistrations = new Map<string, RegistrationPerson[]>();
  for (const [slug, group] of registrationGroups(parsedLineItems, requiresRegistrationByType)) {
    const validation = validateRegistrationGroup(group, slug);
    if (!validation.ok) {
      return NextResponse.json(
        { error: 'Please complete the registration form.', fields: validation.errors },
        { status: 400 }
      );
    }
    validatedRegistrations.set(slug, validation.people);
  }
  const lineItems = applyRegistrations(parsedLineItems, validatedRegistrations);
  // An item that sent a registration but whose type is not flagged keeps the ordinary rule: it
  // needs a valid attendee name and email of its own.
  if (lineItems.some((item) => !item.registration && !parseAttendee(item))) {
    return NextResponse.json(
      { error: 'showId, lineItems (1-20 valid line items) are required.' },
      { status: 400 }
    );
  }

  // F5 (ticketing-f5-day-attendees): a NEW per-LINE-ITEM validation pass — every line item,
  // not just distinct types, since each line item may carry its own chosenDay — ahead of the
  // reservation attempt below. A stored-but-ignored requiresDaySelection/requiresAttendeeNames
  // flag is the same failure mode F4's non-negotiable #4 already ruled out for this route.
  for (const lineItem of lineItems) {
    if (requiresDaySelectionByType[lineItem.ticketType]) {
      if (!lineItem.chosenDay) {
        return NextResponse.json(
          { error: 'A day selection is required for this ticket type.' },
          { status: 400 }
        );
      }
      if (!showWindow) {
        return unusableTicketType(lineItem.ticketType, 'showWindow');
      }
      if (!isValidChosenDay(lineItem.chosenDay, showWindow)) {
        return NextResponse.json(
          { error: 'The chosen day is outside the show dates.' },
          { status: 400 }
        );
      }
      // F3 (conference-workshop-tickets, M2): additive — isValidChosenDay() above is
      // UNCHANGED; this is a second, additive check, not a modification of it. Rejects a
      // chosenDay this specific ticket type excludes (e.g. day-visitor on Thursday,
      // 2027-09-23), even though that day is within the show window generally.
      if (isChosenDayExcluded(lineItem.chosenDay, excludedDaysByType[lineItem.ticketType])) {
        return NextResponse.json(
          { error: 'Day Pass is not available on this day.' },
          { status: 400 }
        );
      }
    }
    if (requiresAttendeeNamesByType[lineItem.ticketType]) {
      if (!isNamedAttendeeSatisfied(true, lineItem.attendeeName)) {
        return NextResponse.json(
          { error: 'An attendee name is required for this ticket type.' },
          { status: 400 }
        );
      }
    }
  }

  // F4 (conference-workshop-tickets, M2): TRUE per-day capacity for day-visitor-shaped
  // products — day-visitor and early-bird share ONE physical 1000-seat-per-day pool (see
  // goldens/f4-capacity-pricing-engine.golden.md §2). Built here, pre-transaction, from
  // live Sanity reads — same posture as capacityByType/poolConfigByType above — and fed
  // into reserveTicket() as a SECOND, independent planPooledCapacity() input. The
  // existing capacityByType/poolConfigByType above are untouched: they serve the
  // UNQUALIFIED shared admission-early-bird pool check only (§1), never the day cap.
  // Every chosenDay read below was already validated present/in-window/not-excluded by
  // the per-line-item pass just above — a requiresDaySelectionByType-true line item
  // either reached here with a valid chosenDay or this function already returned.
  const dayCapLineItems = lineItems.filter(
    (lineItem) => requiresDaySelectionByType[lineItem.ticketType] === true
  );
  const dayCapRequestedQtyByType: Record<string, number> = {};
  const dayCapPoolConfigByType: Record<string, CapacityPoolConfig> = {};
  const dayCapCapacityByType: Record<string, number> = {};

  if (dayCapLineItems.length > 0) {
    // day-visitor's OWN capacity is the day-cap ceiling, read regardless of whether
    // day-visitor itself is in THIS cart — an early-bird-only purchase still draws
    // against it. Reuse the already-captured value when day-visitor IS in the cart (F4
    // round 3: captured into `dayVisitorOwnCapacity` by the main loop above, never into
    // capacityByType — see that declaration for why); otherwise fetch its ticketType
    // document directly, same validation posture as the main loop above.
    let dayCapCapacity: number;
    if (dayVisitorOwnCapacity !== undefined) {
      dayCapCapacity = dayVisitorOwnCapacity;
    } else {
      let dayVisitorDoc: SanityTicketType | null;
      try {
        dayVisitorDoc = await client.fetch<SanityTicketType | null>(ticketTypeBySlugQuery, {
          slug: DAY_VISITOR_DAY_CAP_POOL_KEY,
        });
      } catch (error) {
        console.error(
          '[tickets/checkout] Failed to fetch day-visitor ticketType for the day-cap check:',
          error
        );
        return NextResponse.json(
          { error: 'Unable to look up ticket pricing. Please try again.' },
          { status: 500 }
        );
      }
      if (!dayVisitorDoc) {
        return unusableTicketType(DAY_VISITOR_DAY_CAP_POOL_KEY, 'capacity');
      }
      if (!isUsableCapacity(dayVisitorDoc.capacity)) {
        return unusableTicketType(DAY_VISITOR_DAY_CAP_POOL_KEY, 'capacity');
      }
      if (!isUsableReleasedQuantity(dayVisitorDoc.releasedQuantity)) {
        return unusableTicketType(DAY_VISITOR_DAY_CAP_POOL_KEY, 'releasedQuantity');
      }
      dayCapCapacity = effectiveCapacity(dayVisitorDoc.capacity, dayVisitorDoc.releasedQuantity);
    }

    for (const lineItem of dayCapLineItems) {
      // Type assertion, not a guess: the per-line-item validation pass above already
      // refused the request with a 400 if this line item's chosenDay were missing or
      // invalid, so every lineItem reaching this loop carries a real string.
      const chosenDay = lineItem.chosenDay as string;
      const requestKey = resolveDayQualifiedPoolKey(lineItem.ticketType, chosenDay, true);
      const poolKey = resolveDayQualifiedPoolKey(DAY_VISITOR_DAY_CAP_POOL_KEY, chosenDay, true);
      dayCapRequestedQtyByType[requestKey] = (dayCapRequestedQtyByType[requestKey] ?? 0) + 1;
      dayCapCapacityByType[poolKey] = dayCapCapacity;

      // Fix (post-F4, Codex review): `getSoldCountsByTicketTypeAndDay()` tags EVERY
      // DAY_VISITOR_SHAPED_SLUGS document for this day with its own day-qualified key —
      // e.g. an already-sold early-bird position on Friday comes back keyed
      // `early-bird::2027-09-24`, a day-visitor one `day-visitor::2027-09-24` — never
      // only the slug that happens to be in THIS cart. planPooledCapacity() only pools a
      // sold document's key into the SAME pool as a requested key if poolConfigByType
      // has an entry for it; building dayCapPoolConfigByType from only this cart's own
      // ticketType would leave the OTHER day-visitor-shaped slug's prior sales for this
      // day resolving to their own, unpooled key (their own slug::day), so they would
      // never count against the shared day cap at all. Registering every
      // DAY_VISITOR_SHAPED_SLUGS slug for this chosenDay — regardless of cart contents —
      // closes that gap: both products' sold counts for the same day always resolve to
      // the one shared `day-visitor::<day>` pool key.
      for (const slug of DAY_VISITOR_SHAPED_SLUGS) {
        const siblingKey = resolveDayQualifiedPoolKey(slug, chosenDay, true);
        dayCapPoolConfigByType[siblingKey] = { pool: poolKey, headcountPerUnit: 1 };
      }
    }
  }

  // The gateway credential guard, BEFORE any Firestore write — the position
  // contracts/golden/payment-seam-f1/fail-closed-guards.golden.md pins. initiate() cannot serve
  // here: it needs the booking reference and the server-derived amount, which only exist after
  // the reservation transaction runs, so refusing there would already have burned a seat that nobody can pay for
  // until its TTL expires. readiness('initiate') asks the same question with nothing but config,
  // so the route refuses early without ever reading a gateway credential itself.
  //
  // Wrapped, because the wrong answer to "is the gateway configured?" is an optimistic one: an
  // adapter that throws must mean REFUSE, never "assume fine".
  let gatewayReadiness: ProviderReadiness;
  try {
    gatewayReadiness = paymentProvider.readiness('initiate');
  } catch (error) {
    console.error('[tickets/checkout] Payment provider readiness probe threw:', error);
    gatewayReadiness = { ready: false, reason: 'not-configured', missing: [] };
  }
  if (!gatewayReadiness.ready) {
    console.error('[tickets/checkout] Payment gateway is not configured.', {
      reason: gatewayReadiness.reason,
      missing: gatewayReadiness.missing,
    });
    return NextResponse.json(
      { error: 'Payment gateway is not configured. Please try again later.' },
      { status: 500 }
    );
  }

  const recoveryTokenSecret = getSecret('RECOVERY_TOKEN_SECRET');

  // Fail closed, same posture as the gateway credential refusal above: an unset secret must
  // refuse the purchase before any Firestore write, never silently mint a never-verifiable-
  // again recovery token. See contracts/golden/ticketing-checkout-orders/README.md, section
  // "recoveryToken minting", for the full reasoning. This guard deliberately stays HERE, ahead
  // of the reservation write, where
  // contracts/checks/ticketing-checkout-orders/check-fail-closed-secret-guard.sh proves it by
  // source position.
  if (!recoveryTokenSecret) {
    console.error('[tickets/checkout] Missing RECOVERY_TOKEN_SECRET env var.');
    return NextResponse.json(
      { error: 'Ticket recovery is not configured. Please try again later.' },
      { status: 500 }
    );
  }

  // ozow-sandbox-toggle F1 (README section 3b) — read ONCE, here, before the reservation
  // transaction below, so the single resulting boolean can feed both
  // resolveExpectedGatewayAmount (written onto the order in the same transaction as the rest
  // of the reservation) and resolveOzowInitiateAmount (for the initiate() call, further
  // below). A second, independent read of the flag here would let the order's stored
  // expectation and what we actually send the gateway disagree if the flag changed between
  // the two reads.
  // live-beta-split F4: the R0.01 override exists in sandbox only. On live the stored flag is not
  // even read, so a stored `true` can never reach a live order.
  const ozowSandboxTestModeEnabled =
    sandboxAmountOverrideAllowed(paymentMode) && (await isOzowSandboxTestModeEnabled());

  let outcome: ReservationOutcome;
  try {
    outcome = await reserveTicket({
      showId,
      showEnd: showWindow?.endDate ?? null,
      lineItems: lineItems.map((lineItem) => ({
        ticketType: lineItem.ticketType,
        attendeeName: lineItem.attendeeName.trim(),
        attendeeEmail: lineItem.attendeeEmail.trim().toLowerCase(),
        chosenDay: resolveChosenDayForPosition(
          lineItem.chosenDay,
          requiresDaySelectionByType[lineItem.ticketType]
        ),
        ...(lineItem.registration ? { registration: lineItem.registration } : {}),
      })),
      amountByType,
      capacityByType,
      poolConfigByType,
      idempotencyKey,
      termsVersion: CURRENT_TERMS_VERSIONS.termsVersion,
      refundPolicyVersion: CURRENT_TERMS_VERSIONS.refundPolicyVersion,
      recoveryTokenSecret,
      holdIpKey: ip,
      gateway: providerId,
      expectedGatewayAmount: resolveExpectedGatewayAmount(providerId, ozowSandboxTestModeEnabled),
      issuedInTestMode: issuedInTestModeFor(paymentMode),
      env,
      dayCapRequestedQtyByType,
      dayCapPoolConfigByType,
      dayCapCapacityByType,
    });
  } catch (error) {
    console.error('[tickets/checkout] Failed to reserve ticket:', error);
    return NextResponse.json(
      { error: 'Failed to reserve ticket. Please try again.' },
      { status: 500 }
    );
  }

  if (outcome.kind === 'held-seat-cap') {
    console.error('[tickets/checkout] held-seat cap reached for this actor');
    return NextResponse.json({ error: TOO_MANY_ATTEMPTS_MESSAGE }, { status: 429 });
  }

  if (outcome.kind === 'over-capacity') {
    console.error('[tickets/checkout] over-capacity for types:', outcome.ticketTypes);
    return NextResponse.json(
      { error: await fetchSoldOutMessage(), ticketTypes: outcome.ticketTypes },
      { status: 409 }
    );
  }

  // Refusals carry no bookingRef and no hand-off fields: leaking the original buyer's
  // reference is the whole defect, and a 409 that still echoes it fixes nothing.
  if (outcome.kind === 'key-payload-mismatch') {
    return NextResponse.json(
      { error: `This ${IDEMPOTENCY_KEY_HEADER} was already used for a different purchase.` },
      { status: 409 }
    );
  }
  if (outcome.kind === 'key-not-payable') {
    return NextResponse.json(
      {
        error:
          outcome.reason === 'expired'
            ? 'This reservation expired. Please start again.'
            : 'This ticket has already been paid for.',
        // Machine-readable, never shown: tells the client this key is finished, so the next press
        // starts a fresh order instead of replaying the same refusal.
        ...(outcome.reason === 'expired' ? { reservationExpired: true } : {}),
      },
      { status: 409 }
    );
  }
  if (outcome.kind === 'key-provider-mismatch') {
    return NextResponse.json(
      {
        error: `This ${IDEMPOTENCY_KEY_HEADER} was already used to start checkout with a different payment method.`,
      },
      { status: 409 }
    );
  }

  // A replay is re-authenticated here from the STORED, server-derived amount — never from a
  // stored hand-off payload and never from the request body.
  const { reference, amount, positions, expectedGatewayAmount } = outcome;
  const amountFormatted = amount.toFixed(2);

  // F2 (payment-provider-seam): this route no longer knows which gateway it is handing off to.
  // Assembling the fields, ordering them and authenticating them all belong to the provider
  // (lib/payments/); what stays here is the reference, the server-derived amount and our own
  // callback URLs. Nothing below may reach for a gateway-specific field name again.
  // ozow-sandbox-toggle F1 (README §3c) — derived from the RESERVATION OUTCOME's own
  // expectedGatewayAmount, never from ozowSandboxTestModeEnabled (whose only remaining use is
  // the resolveExpectedGatewayAmount(...) call above, before reserveTicket()). This is what
  // guarantees a replay sends Ozow the same amount already committed to its order.
  const initiateAmountFormatted = resolveOzowInitiateAmount(expectedGatewayAmount, amountFormatted);
  const initiation = await paymentProvider.initiate({
    reference,
    amountFormatted: initiateAmountFormatted,
    itemName: TICKET_ITEM_LABEL,
    returnUrl: `${orderOrigins.nos}/tickets/confirmation?ref=${reference}`,
    cancelUrl: `${orderOrigins.nos}/tickets/cancelled?ref=${reference}`,
    notifyUrl: `${orderOrigins.nos}${NOTIFY_PATH_BY_PROVIDER_ID[providerId]}`,
  });

  // The gateway credential guard again, and this is DEFENCE IN DEPTH rather than redundancy:
  // config is read per call by design, so it can genuinely change between the readiness probe
  // above and this hand-off. 500 and not 4xx is deliberate: the request was well-formed and the
  // misconfiguration is ours, so a 4xx would tell the buyer to fix something they cannot see.
  // Status and message are byte-identical to the pre-F2 refusal
  // (contracts/golden/payment-seam-f1/fail-closed-guards.golden.md).
  if (!initiation.ok) {
    // Compile-time exhaustiveness, not decoration: 'not-configured' is the only refusal the
    // interface can currently produce, and this annotation breaks the build if it ever grows
    // another — forcing this route to decide what that new refusal means rather than silently
    // folding it into the same 500.
    const refusal: 'not-configured' = initiation.reason;
    console.error('[tickets/checkout] Payment provider refused the hand-off', {
      reference,
      reason: refusal,
    });
    return NextResponse.json(
      { error: 'Payment gateway is not configured. Please try again later.' },
      { status: 500 }
    );
  }

  return NextResponse.json(
    {
      // Kept as the top-level field name/semantics — it is what the confirmation page's
      // `?ref=` param and the PayFast hand-off already key on, and (per the order-reference
      // decision, see README) it resolves to a REAL position document for N=1, byte-identical
      // to today. `positions` is purely additive.
      bookingRef: reference,
      positions,
      processUrl: initiation.processUrl,
      fields: initiation.fields,
      // F2 Codex GPT-5.5 review (2026-08-22): a provider-neutral echo of the server-derived
      // amount, kept OUTSIDE `fields` — `fields` is each provider's own wire-format payload
      // (PayFast's `amount`, Ozow's `Amount`, signature/hash order load-bearing per adapter)
      // and must never be read for display. This is the same `amountFormatted` string already
      // passed into paymentProvider.initiate() above, not re-derived.
      amount: amountFormatted,
      providerId,
    },
    // A fresh reservation is 201, an idempotent replay is 200, so the two remain
    // distinguishable to a client that wants to know whether it actually created one.
    { status: outcome.kind === 'created' ? 201 : 200 }
  );
}

/**
 * Count, idempotency probe and reservation write in ONE transaction. Previously these
 * were an unguarded read-then-write: @qa reproduced 5 concurrent POSTs for the last seat
 * all returning 201, ending at 54 seats held against a capacity of 50.
 *
 * Firestore requires every read before any write, so both reads happen up front and the
 * decision is taken afterwards. Nothing but Firestore is touched in here — the body is
 * retried on contention, and an external call would be re-issued with it.
 *
 * Declared AFTER POST() (a hoisted function declaration, so POST() can still call it) so
 * that POST()'s `if (!recoveryTokenSecret)` fail-closed guard appears, textually, before
 * the order/position pair-write call below — see
 * contracts/checks/ticketing-checkout-orders/check-fail-closed-secret-guard.sh, which
 * proves the guard by source position alone.
 */
async function reserveTicket(input: ReservationInput): Promise<ReservationOutcome> {
  const db = getFirestore(initAdmin());
  const tickets = db.collection(TICKETS_COLLECTION);
  const orders = db.collection(ORDERS_COLLECTION);

  return db.runTransaction(
    async (transaction): Promise<ReservationOutcome> => {
      const soldCounts = await getSoldCountsByTicketType(input.showId, transaction, input.env);

      // ticketing-multi-line-item-cart (F2): `.limit(1)` removed. Once one idempotency key
      // can produce N positions, `.limit(1)` here would silently see only one of them — see
      // README "Why .limit(1) must go".
      const duplicate = await transaction.get(
        tickets.where('idempotencyKey', '==', input.idempotencyKey)
      );

      if (!duplicate.empty) {
        const requested = input.lineItems.map((lineItem) => ({
          ticketType: lineItem.ticketType,
          attendeeEmail: lineItem.attendeeEmail,
          chosenDay: lineItem.chosenDay,
        }));
        const existing = duplicate.docs.map((doc) => {
          const data = doc.data();
          return {
            ticketType: data['ticketType'] as string,
            attendeeEmail: data['attendeeEmail'] as string,
            chosenDay: (data['chosenDay'] as string | null | undefined) ?? null,
          };
        });

        // Rule 1: the key is bound to the payload it first created. Matching on the key
        // alone handed a replaying stranger the original buyer's bookingRef — which is the
        // door code — and re-signed a payment at the original ticket type's price.
        // attendeeName is deliberately excluded: correcting a typo in your own name on a
        // retry is a legitimate replay, and the name is not a security boundary. Compared
        // as a full order-independent multiset, not just the first line item — see README
        // "Order becomes the state authority for replay".
        if (!lineItemsMatchExistingPositions(requested, existing)) {
          return { kind: 'key-payload-mismatch' };
        }

        // Rule 2: the replay branch hands back a live, authenticated payment hand-off, so it
        // may only run while the reservation can still be paid for. State authority for
        // replay is the ORDER, not an arbitrary position — see README "Order becomes the
        // state authority for replay".
        const orderId = duplicate.docs[0].data()['orderId'] as string | undefined;
        const orderDoc = orderId ? await transaction.get(orders.doc(orderId)) : null;
        const orderData = orderDoc?.exists ? orderDoc.data() : undefined;
        if (!orderData) return { kind: 'key-not-payable', reason: 'status' };

        if (orderData['status'] !== RESERVED_STATUS) {
          return { kind: 'key-not-payable', reason: 'status' };
        }
        const orderExpiresAt = orderData['expiresAt'];
        if (orderExpiresAt instanceof Timestamp && orderExpiresAt.toMillis() <= Date.now()) {
          return { kind: 'key-not-payable', reason: 'expired' };
        }
        // A cancelled / failed / abandoned verdict has already released this seat for resale
        // (lib/data/tickets.ts stillHoldsSeat), so a replay must not re-sign a payment for it: the
        // buyer starts afresh and goes through capacity, exactly as for an expired hold.
        const orderVerdict = orderData['gatewayReportedStatus'];
        if (typeof orderVerdict === 'string' && DEAD_HOLD_VERDICTS.has(orderVerdict)) {
          return { kind: 'key-not-payable', reason: 'expired' };
        }

        // Rule 3 (Codex GPT-5.5 review, 2026-08-22): the ORIGINAL stored order.gateway wins,
        // never the new request's providerId. Without this, a retry that resubmits with a
        // different providerId (browser back-button, network retry) could hand an order off
        // to a DIFFERENT gateway than the one it was created under, while `gateway` in
        // Firestore still reads the original value — a money-routing integrity bug, not a
        // legitimate use case. A genuine provider switch is a new checkout attempt and must
        // mint a new idempotency key, not reuse this one.
        const storedGateway = orderData['gateway'] as string | undefined;
        if (!replayGatewayMatches(storedGateway, input.gateway)) {
          return { kind: 'key-provider-mismatch' };
        }

        // live-beta-split F4: an order is only ever handed off in the mode it was created in. A
        // key first used in the other environment (or carrying a malformed stamp) is refused with
        // the existing key-mismatch refusal, which echoes no reference. Wording gap: no sentence
        // of its own exists for this case (spec F4, "Stamp issuedInTestMode").
        if (!orderModeMatches(orderData['issuedInTestMode'], input.issuedInTestMode ? 'sandbox' : 'live')) {
          return { kind: 'key-payload-mismatch' };
        }

        return {
          kind: 'replayed',
          reference: orderData['m_payment_id'] as string,
          amount: orderData['amount'] as number,
          positions: duplicate.docs.map((doc) => ({
            bookingRef: doc.id,
            ticketType: doc.data()['ticketType'] as string,
          })),
          // ozow-sandbox-toggle F1 (README §3c) — the ORIGINAL request's stored expectation,
          // never input.expectedGatewayAmount (which reflects THIS request's fresh flag read).
          expectedGatewayAmount:
            (orderData['expectedGatewayAmount'] as number | null | undefined) ?? null,
        };
      }

      // F4 (conference-workshop-tickets, M2): the day-qualified TRUE per-day cap check —
      // INDEPENDENT of, and run alongside, the unqualified shared-pool check below. Both
      // must pass; either failing refuses the whole reservation before any write. Reads
      // via getSoldCountsByTicketTypeAndDay(), never getSoldCountsByTicketType() (the
      // unqualified check's own sold-count source) — a day-qualified count must never be
      // substituted into the unqualified check or vice versa. See golden §2.
      if (Object.keys(input.dayCapRequestedQtyByType).length > 0) {
        const soldCountsByTypeAndDay = await getSoldCountsByTicketTypeAndDay(
          input.showId,
          new Set(DAY_VISITOR_SHAPED_SLUGS),
          transaction,
          input.env
        );

        // Legacy carve-out (team-lead/QA, post-F4): early-bird's requiresDaySelection
        // flipped false -> true in this very mission's own M1 (commit cbac259c,
        // 2026-10-07) — any early-bird position reserved/paid before that deploy has no
        // chosenDay field at all (docs/f5-day-selection-attendees.md "Decision 2" already
        // treats such a document as chosenDay: null elsewhere in this route).
        // getSoldCountsByTicketTypeAndDay() keeps such a document under its plain,
        // unqualified slug key — which day it actually occupied can never be recovered,
        // so it is added to EVERY day-cap pool this request is checking, never dropped
        // and never guessed onto a single day.
        const legacyNoChosenDayHeads = DAY_VISITOR_SHAPED_SLUGS.reduce(
          (total, slug) => total + (soldCountsByTypeAndDay[slug] ?? 0),
          0
        );
        const soldCountsByTypeAndDayWithLegacy = { ...soldCountsByTypeAndDay };
        if (legacyNoChosenDayHeads > 0) {
          const dayCapPoolKeys = new Set(
            Object.values(input.dayCapPoolConfigByType)
              .map((config) => config.pool)
              .filter((pool): pool is string => pool !== null)
          );
          for (const poolKey of dayCapPoolKeys) {
            soldCountsByTypeAndDayWithLegacy[poolKey] =
              (soldCountsByTypeAndDayWithLegacy[poolKey] ?? 0) + legacyNoChosenDayHeads;
          }
        }

        const dayCapResult = planPooledCapacity({
          requestedQtyByType: input.dayCapRequestedQtyByType,
          soldCountsByType: soldCountsByTypeAndDayWithLegacy,
          capacityByType: input.dayCapCapacityByType,
          poolConfigByType: input.dayCapPoolConfigByType,
        });
        if (dayCapResult.kind === 'over-capacity') {
          return { kind: 'over-capacity', ticketTypes: dayCapResult.ticketTypes };
        }
      }

      // F4 round 3: day-visitor's own slug must never reach the UNQUALIFIED check at
      // all (golden §2) — it has no unqualified pool, and input.capacityByType/
      // input.poolConfigByType already carry no entry for it (see the main loop's
      // dayVisitorOwnCapacity capture above). Filtering it out of requestedQtyByType
      // here too, rather than leaving it to resolve against an absent capacity (which
      // would read as capacity 0 and wrongly refuse every day-visitor purchase), is
      // what actually excludes it — every other product is unchanged.
      const requestedQtyByType = aggregateRequestedQuantities(
        input.lineItems.filter((lineItem) => lineItem.ticketType !== DAY_VISITOR_DAY_CAP_POOL_KEY)
      );
      const capacityResult = planPooledCapacity({
        requestedQtyByType,
        soldCountsByType: soldCounts,
        capacityByType: input.capacityByType,
        poolConfigByType: input.poolConfigByType,
      });
      if (capacityResult.kind === 'over-capacity') {
        return { kind: 'over-capacity', ticketTypes: capacityResult.ticketTypes };
      }

      // Held-seat cap (audit F1 stop-gap): refuse before any write when this checkout would
      // take the limiter key's IP, or the buyer email, above HELD_SEAT_CAP_PER_ACTOR unpaid
      // seats. Reads only. Each query asks Firestore for unexpired `reserved` holds of ONE actor
      // (composite indexes in firestore.indexes.json) and stops at cap + 1, so expired holds are
      // never read and the read volume is bounded per checkout. Paid orders never match.
      const holdIpHash = hashHoldIpKey(input.recoveryTokenSecret, input.holdIpKey);
      const holdBuyerEmailHash = hashHoldBuyerEmail(
        input.recoveryTokenSecret,
        normaliseHoldEmail(input.lineItems[0].attendeeEmail)
      );
      const requestedSeats = input.lineItems.length;
      // A hold whose gateway verdict is cancelled / failed / abandoned no longer counts (same rule
      // as the seat count, stillHoldsSeat), so the results are filtered in memory: no new index.
      // Dead holds can crowd a fixed-size window, so the scan pages through the results counting
      // only live holds. It stops once the live count passes the cap, and fails closed as a full cap
      // only if BUYER_HOLD_SCAN_MAX_PAGES full pages were read with more still to come.
      const activeHoldsOf = async (field: string, value: string) => {
        const base = tickets
          .where('status', '==', RESERVED_STATUS)
          .where(field, '==', value)
          .where('expiresAt', '>', Timestamp.now());
        let live = 0;
        let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
        for (let page = 0; page < BUYER_HOLD_SCAN_MAX_PAGES; page += 1) {
          const limited = base.limit(BUYER_HOLD_SCAN_PAGE);
          const snapshot: FirebaseFirestore.QuerySnapshot = await transaction.get(
            cursor ? limited.startAfter(cursor) : limited
          );
          live += snapshot.docs.filter((doc) => stillHoldsSeat(doc.data())).length;
          if (live > HELD_SEAT_CAP_PER_ACTOR) return { size: live };
          if (snapshot.docs.length < BUYER_HOLD_SCAN_PAGE) return { size: live };
          cursor = snapshot.docs[snapshot.docs.length - 1];
        }
        // Every page was full: fail closed only if a document really exists beyond the ceiling.
        if (!cursor) return { size: live };
        const beyond = await transaction.get(base.limit(1).startAfter(cursor));
        return { size: beyond.empty ? live : HELD_SEAT_CAP_PER_ACTOR + 1 };
      };
      const overCap = await isOverHeldSeatCap(
        {
          ip: holdIpHash ? () => activeHoldsOf(HOLD_IP_FIELD, holdIpHash) : null,
          email: () => activeHoldsOf(HOLD_EMAIL_FIELD, holdBuyerEmailHash),
        },
        requestedSeats,
        console.warn
      );
      if (overCap) return { kind: 'held-seat-cap' };

      // Every line item mints its own, independent bookingRef (own door code) — the
      // document id is derived from it, so a collision fails the create instead of
      // silently issuing a duplicate door code. The order-level reference is the FIRST
      // line item's own bookingRef, never a newly invented identifier — see README "Why
      // the order reference is the first line item's own bookingRef, not a new identifier".
      const lineItemPlans: LineItemPlan[] = input.lineItems.map((lineItem) => ({
        ticketType: lineItem.ticketType,
        attendeeName: lineItem.attendeeName,
        attendeeEmail: lineItem.attendeeEmail,
        amount: input.amountByType[lineItem.ticketType],
        bookingRef: generateBookingRef(),
        chosenDay: lineItem.chosenDay,
        ...(lineItem.registration ? { registration: lineItem.registration } : {}),
      }));
      const reference = lineItemPlans[0].bookingRef;

      const orderRef = orders.doc();
      const positionRefs = lineItemPlans.map((lineItemPlan) => tickets.doc(lineItemPlan.bookingRef));

      // One `now` shared by the reservation expiry and the recovery-token mint — see
      // contracts/golden/ticketing-checkout-orders/README.md F2 "mint the recovery token
      // via ... the same Date used for expiresAt below".
      const now = new Date();
      const expiresAt = Timestamp.fromMillis(
        now.getTime() + RESERVATION_TTL_MINUTES * 60_000
      );
      const minted = mintRecoveryToken({
        orderId: orderRef.id,
        secret: input.recoveryTokenSecret,
        now,
        ttlMs: recoveryTokenTtlMs(now, input.showEnd),
      });

      const docs = buildMultiReservationDocs({
        orderId: orderRef.id,
        reference,
        showId: input.showId,
        lineItems: lineItemPlans,
        issuedInTestMode: input.issuedInTestMode,
        idempotencyKey: input.idempotencyKey,
        expiresAt,
        recoveryToken: minted.token,
        recoveryTokenExpiresAt: Timestamp.fromDate(minted.expiresAt),
        now: Timestamp.fromDate(now),
        terms: {
          termsAcceptedAt: Timestamp.fromDate(now),
          termsVersion: input.termsVersion,
          refundPolicyVersion: input.refundPolicyVersion,
        },
        gateway: input.gateway,
        expectedGatewayAmount: input.expectedGatewayAmount,
        holdIpHash,
        holdBuyerEmailHash,
      });

      writeMultiReservationPair(transaction, { orderRef, positionRefs }, docs);

      const totalAmount = lineItemPlans.reduce((sum, lineItemPlan) => sum + lineItemPlan.amount, 0);
      return {
        kind: 'created',
        reference,
        amount: totalAmount,
        positions: lineItemPlans.map((lineItemPlan) => ({
          bookingRef: lineItemPlan.bookingRef,
          ticketType: lineItemPlan.ticketType,
        })),
        // ozow-sandbox-toggle F1 (README §3c) — the same value already written onto the order
        // above via buildMultiReservationDocs, not a second, independently-computed value.
        expectedGatewayAmount: input.expectedGatewayAmount,
      };
    },
    { maxAttempts: TRANSACTION_MAX_ATTEMPTS }
  );
}

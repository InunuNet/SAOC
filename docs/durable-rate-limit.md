# Durable rate limit for the mail-sending public routes

`lib/durable-rate-limit.ts` adds a Firestore-backed counter in front of the existing per-instance
limiter, so a limit holds across instances (`maxInstances: 2`) and across deploys.

## Covered routes (same numbers as before)

| Route | Scope | Key | Limit |
|---|---|---|---|
| `POST /api/contact` | `contact` | client IP | 5 / hour |
| `POST /api/newsletter/subscribe` | `newsletter-subscribe` | `newsletter-public-form:<ip>` | 5 / hour |
| `POST /api/sponsors/enquire` | `sponsor-enquiry` | client IP | 5 / hour |
| `POST /api/events/submit` | `event-submit`, `event-submit-ip` | uid, client IP | 5 / hour each |
| `POST /api/vendors/apply` | `vendor-apply` | client IP | 10 / hour |
| `POST /api/vendors/register` | `vendor-register` | client IP | the vendor-register constants |

Not covered: checkout, stand-initiate, status, PDF, vendor verify-code, proof-of-payment,
marketing-asset, newsletter unsubscribe and preferences, speakers-partner auth. They keep the
in-memory limiter. Client IP comes from `rateLimitKeyFromHeaders` (`lib/client-ip.ts`).

## Firestore

Collection `rateLimitWindows`, one document per (scope, key, window), id
`<scope>:<32 hex of HMAC-SHA256(RECOVERY_TOKEN_SECRET, scope NUL key)>:<windowIndex>`. No raw
address is stored. Fields: `scope`, `count`, `windowStart`, `expiresAt` (window end),
`updatedAt`; no undefined values.

A request runs one transaction: read, and write `count + 1` only if `count < max`. An allowed
request costs 1 read and 1 write; a denied request costs 1 read and no write.

The window is fixed, so a caller can spend the cap at the end of one window and again at the
start of the next (at most 2x the cap across the boundary). The old in-memory limiter was a
sliding window.

## Failure behaviour

A Firestore error or a call slower than 1.5 s returns `unavailable`. The route then carries on
to its existing in-memory limiter, so an outage neither blocks every submission nor removes all
limiting. Only a `denied` decision short-circuits.

## Operator step: TTL policy

Needed, not created by this change: a Firestore TTL policy on collection group
`rateLimitWindows`, field `expiresAt`. Without it the documents are never deleted (they are tiny
and bounded by distinct keys per window, but they accumulate). Admin-SDK only; no client rules.

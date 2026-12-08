# SEC-22 route scenarios: input to expected outcome

Each row is executed by `checks/check-sec22-routes.mjs --case <case>` against the real routes (route-runner harness: Firestore, gateway, mailer and admin auth faked). "Generic 403" is `403 {"error":"This payment link is no longer valid."}`. "Pending 409" is `409 {"error":"We're still waiting for payment confirmation. Please don't refresh or submit payment again."}` (existing `PENDING_NOTICE_BODY`, verbatim). Pure decisions behind each row are pinned in `vectors.json`.

## in-flight: double initiate, then an in-flight re-initiate

| # | Input | Expected |
|---|---|---|
| 1 | Approved submission, valid link, `initiate(boothSize 1)` | 200, order `pending` with attemptId A1, one gateway hand-off |
| 2 | Same link, `initiate` again at once (double click, second tab) | Pending 409. Order still A1. No second gateway hand-off |
| 3 | Order `createdAt` 31 minutes old, `initiate(boothSize 2)` | 200, new attemptId A2. `supersededAttempts` ends with `{attemptId A1, boothSize 1, amount <A1 amount>, gateway, issuedInTestMode}`. `paymentExceptions` written (array). No undefined field |

A `failed` or `cancelled` attempt never blocks (vectors `outcome`). A gateway-Pending hold (72 h) still outranks the window. A missing, unreadable or far-future `createdAt` never blocks.

## link: supersede, revoke, auth

| # | Input | Expected |
|---|---|---|
| 1 | Admin "Get new payment link" (resend route) | 200 with `paymentUrl`. `standPaymentLink = {nonce: <new token nonce>, issuedAt, expiresAt, issuedBy: admin email, revokedAt: null, revokedBy: null}` |
| 2 | Initiate with the link minted before row 1 | Generic 403. No stand order written |
| 3 | Initiate with the row 1 link | 200 |
| 4 | Admin revoke | 200. Record keeps its nonce, gains `revokedAt` and `revokedBy`. No stand order write |
| 5 | Initiate with the row 1 link | Generic 403. No stand order written |
| 6 | Revoke again | 200. `revokedAt` unchanged (first revoke wins) |
| 7 | Get new payment link, initiate with it | 200 |
| 8 | Revoke with no admin session | 401. Record unchanged |
| 9 | Revoke an unknown submission | 404 |
| 10 | Revoke a submission with no record (a link emailed before this feature) | 200. A fresh revoked record with a random nonce; the old emailed link now gets the generic 403 |

## expired

| Input | Expected |
|---|---|
| Link minted 31 days ago | Generic 403. No order, no gateway call (behaviour kept from main) |

## late-paid: late paid ITN for a superseded attempt

Setup: attempt A (1 stand) started; 31 minutes later attempt B (2 stands) started; both reached the bank.

| # | Input | Expected |
|---|---|---|
| 1 | Paid ITN for A (gateway confirms, amount = A's) | Order `paid` on A's terms: attemptId A, boothSize 1, amount A, `gatewayPaymentId` A, `settledFromEarlierAttempt: true`, `gatewayPending: null`. B moves into `supersededAttempts`. Submission `paymentReceived: true`. One admin "payment received" notice (no `exception`), one vendor receipt for 1 stand |
| 2 | Paid ITN for B (gateway confirms) | Order unchanged (still A). `paymentExceptions = [{kind: 'duplicate', attemptId B, gatewayPaymentId B, grossAmountCents B, provider, recordedAt}]`. Admin notice with `exception: 'duplicate'`. No second vendor receipt |
| 3 | Gateway retries row 2 | Nothing new recorded, no email, no confirm call |
| 4 | Gateway retries row 1 | Replay: no confirm call, no write |
| 5 | Paid ITN for an unknown attempt, gateway says not valid | Nothing recorded |
| 6 | Paid ITN for an unknown attempt, confirm request fails | 503 (gateway retries), nothing recorded |
| 7 | Same ITN, gateway confirms | Recorded as `duplicate` (the stand is already paid), admin emailed |

## revoked-attempt

| Input | Expected |
|---|---|
| Attempt started with a link, admin revokes the link, then the paid ITN for that attempt arrives | Settles normally. Revocation stops new attempts only; it never refuses money already at the bank |

## approval

| Input | Expected |
|---|---|
| Admin approves an under-review submission | Record written before the email is sent; the emailed link's nonce equals the record's nonce; `issuedBy` is the reviewer; the emailed link works; a link minted before approval gets the generic 403 |

## unmatched

| Input | Expected |
|---|---|
| Stand unpaid (attempt pending), confirmed paid ITN for an attempt never issued | Order unchanged (`pending`, same attemptId). `paymentExceptions = [{kind: 'unmatched', ...}]`. Admin notice with `exception: 'unmatched'`. No vendor receipt |

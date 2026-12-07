# Resend ticket email

Admin staff can send an order's original confirmation email and ticket PDFs again from the
ticket drawer on `/admin/tickets` (post-golive-fixes-dec5 F12). The email goes to the buyer
address stored on the order and nowhere else.

## Who can use it

The `resend-ticket-email` capability (`lib/admin-roles.ts`): manager and owner hold it, door staff
do not. The page hides the button without it and `POST /api/admin/tickets/resend` checks it again
with `strictCapabilityAllowed` (no legacy no-roles fallback).

## Request

`POST /api/admin/tickets/resend` takes exactly `{ bookingRef, idempotencyKey, confirmSent? }`.
Any other key, a recipient included, is a 400. `bookingRef` is any ticket of the order.
Answers carry codes only, never an address or an error message.

## Rules, in order

`decideResend` (`lib/ticket-resend.ts`) applies them in this order:

1. Replay: the same idempotency key returns its recorded outcome and sends nothing.
2. Environment: a real order is resent from live only; a test order from beta or local only. An
   order not provably one or the other is never resent. The environment comes from the request
   host, never the body.
3. Paid: the order must be `paid`.
4. Tickets: at least one confirmed ticket.
5. Limit: at most 5 claims per order for its lifetime (429 `limit-reached`).
6. Cooldown: 120 seconds between claims (429 `cooldown`, with `Retry-After`).
7. Confirm: if the last email is recorded as `sent` or `timed_out`, the request needs
   `confirmSent: true` (409 `confirm-needed`). The control shows a second step for this.

## Idempotency

The control mints one key per open of the confirm step and reuses it while that step stays open,
so a retry after a lost answer cannot send twice. The key is stored only as
`sha256(orderId:key)`, as the id of the audit document `orders/{id}/resends/{hash}`.

## Claim and outcome

A Firestore transaction re-reads the order, re-decides on the fresh facts and writes the audit
document plus `orders/{id}.resendMeta { claimCount, lastClaimAtMs }`. A lost race answers 429
`cooldown`. The send is capped at 20 seconds; a capped send is recorded `timed-out` because it
may still have delivered. The outcome is written to the audit document and to the order's
`receiptEmail` (the status the drawer shows). Resend never writes order status, amount or gateway
and imports no payment module.

## Beta

On beta, mail goes through the same `sendConfirmationEmail` as everywhere, so the beta marker and
beta mail cap apply. Only test orders can be resent there; a real order from beta is refused with
`wrong-environment`.

## Staff script

`scripts/ops/resend-receipt.mts` shares the decision core. It runs as live only, keeps its exit
codes (3 wrong environment or not paid, 2 no tickets, 4 already sent without `--force`) and does
not use the cooldown or the cap, which need the audit trail the route writes.

## Wording

The labels in `components/admin/TicketResendControl.tsx` match `goldens/f12/resend-labels.json`,
which Brad approved as proposed. They live in one block of constants at the top of the control.

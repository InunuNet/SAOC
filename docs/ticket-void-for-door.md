# Void a refunded ticket for the door (door plan F6)

Refunds stay manual: the owner refunds in the payment provider's portal. This feature only lets a
manager or the owner mark that ticket VOID so the door refuses it. It never calls a payment
provider and never changes `status`, the order, totals or reconciliation.

## Route

`POST /api/admin/tickets/void`, body `{ bookingRef, reason? }` (reason at most 200 characters).

Order of checks: cross-site guard, admin session, strict `issue-refund` capability (managers and
the owner; door staff, and legacy admins with no roles claim, are refused 403), then the body.

| Case | Answer |
|---|---|
| Voided now | 200 `{ success: true, bookingRef, alreadyVoided: false }` |
| Already voided (idempotent) | 200 `alreadyVoided: true`, nothing written, first void kept |
| No such reference, or another show | 404 `Ticket not found` (the door's own answer) |
| `reserved` (never paid) | 409 `{ code: 'not-voidable' }` |
| Door staff, unauthenticated, cross-site | 403 / 401 / 403 |

## Data

On `tickets/{id}`: `voidedAt`, `voidedByUid`, `voidReason` (null when none given) and
`doorUpdatedAt` (`FieldValue.serverTimestamp()` in the same write as the void; the field F4's delta reads). One-way: no code clears `voidedAt`. Each void also appends one document to
`ticketVoids` (ticket id, reference, order id, acting uid and email, reason, time), written with
`create` in the same transaction as the ticket update. Admin SDK only; Firestore rules deny clients.

## Door

`POST /api/admin/checkin` refuses a ticket with `voidedAt` set with code `void` (HTTP 403, audit
outcome `void`), after the test-ticket check and before the day rules. The sentence is the existing
"This ticket has not been paid for."

Offline phones: the F4 manifest entry builder (`lib/door-offline/manifest-entry.ts`) reads `voidedAt`
and emits `s: 'void'`; `doorUpdatedAt` puts the ticket in the next delta (within 60 s online).

## Admin

/admin/tickets, ticket drawer footer: a Void control shown only when the server says the session
holds `issue-refund`. It opens a reason field and a confirming Void button plus Cancel (the
newsletter unsubscribe drawer-footer pattern; no `window.confirm`). A voided ticket shows a
Voided pill and the voided time.

## Wording gaps (spec offline-door-checkin B9 G11, G13)

No approved wording exists for: the Void action word, the Reason label, the Voided state word
(`components/admin/TicketVoidControl.tsx`, `components/admin/TicketsTable.tsx`), the not-voidable
answer (`app/api/admin/tickets/void/route.ts`) and a distinct door sentence for a voided ticket
(`lib/checkin.ts` REFUSALS `void`, which reuses the unpaid sentence). The designer decides.

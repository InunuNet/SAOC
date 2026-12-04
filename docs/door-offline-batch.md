# Door offline batch upload (door plan F5)

A door phone that lost its signal queues each admission it decided from its downloaded list
([door-offline-manifest.md](door-offline-manifest.md)). When the signal returns it uploads the queue
to `POST /api/admin/door/offline-batch`. The server records what it finds. It never refuses an
event for a conflict, because the person is already inside.

## Gate

Same as `POST /api/admin/checkin`: cross-site guard, valid admin session, then the `scan-checkin`
capability through `adminHasCapability` (which also carries the check-in testing switch). Nothing is
read before both pass. A failure is audited as `not-authorized`.

## Request and answer

```json
{ "deviceId": "door-phone-1", "events": [ { "eventId": "<uuid>", "k": "<64 hex>",
  "outcome": "admit", "day": "2027-09-24", "deviceScannedAt": "<ISO Z>", "clockOffsetMs": 0,
  "scannedByUid": "<uid>", "manifestServerNow": "<ISO Z>" } ] }
```

- At most 200 events and 256 KB. Any malformed event refuses the whole batch with 400 and writes
  nothing. Unknown fields on an event are dropped.
- `outcome` is `admit` or a refusal code the phone decided (`offline-expired`, `not-on-device`,
  `void`, `test_ticket`, `not_show_day`, `wrong_day`, `already-checked-in`, `unpaid`).
- Answer `200 {success, serverNow, results: [{eventId, recorded, conflict}]}` in request order. A
  fault stops the batch with 500 and the `results` so far; the phone retries the rest, and a repeat
  is a no-op.

## What happens to each event

One Firestore transaction per event. It reads `checkinAttempts/{eventId}` (and
`doorTestAttempts/{eventId}`), then the ticket by `doorKey` in `tickets`, else in `doorTestTickets`,
decides with the pure `reconcileQueuedEvent` or `reconcileTestEvent`, then writes the ticket update
and the audit document together. A concurrent online admit between the read and the write makes
Firestore retry the body, so the loser records `duplicate-admit`.

Order of the decision: duplicate upload, refusal (audit only), unknown key, wrong show, event
already applied, voided, test ticket in live mode, day rules, apply.

| Conflict | Meaning |
|---|---|
| `duplicate-upload` | this event id was already recorded; nothing written |
| `unknown-at-sync` | no ticket has that key |
| `wrong-show-at-sync` | the ticket belongs to another show |
| `already-applied` | the ticket already carries this event id (an online admit committed) |
| `void-at-sync` | refunded or voided since the phone's list; status is never changed back |
| `test-at-sync` | a test ticket the server would refuse now |
| `duplicate-admit` | already admitted that day; the first timestamp is kept |
| `not_show_day-at-sync`, `wrong_day-at-sync`, `unpaid-at-sync` | the day rules refuse |

## Time

The phone's scan time plus its measured server offset is clamped into
`[manifestServerNow, uploadServerNow]`, where `manifestServerNow` is no earlier than 48 hours before
the upload. A clamp that moves the time by more than 5 minutes sets `clockSuspect`. The audit keeps
the phone's claimed time (`deviceScannedAt`), the corrected time (`effectiveScannedAt`) and the
server receive time (`syncedAt`).

## Audit and attribution

Audit document id is the event id, written with `create()`, so it can never be overwritten.
`source` is `offline-queued`, `scannedByUid` is the phone's claim and `uploadedByUid` is the session
uid. `refusalReason` holds a code, never prose. A phone `not-on-device` refusal is audited as
`not-found`; `void` and `offline-expired` are two added outcomes. Test tickets audit to
`doorTestAttempts` only.

## Online check-in changes

`POST /api/admin/checkin` accepts optional `eventId` and `deviceId` (a malformed value is a 400). With
an `eventId` the admission writes `checkinEventIds[day]` in the same transaction, and the audit uses
the event id as its document id. Every admit now also writes `doorUpdatedAt`. The success body is
trimmed to `{success, firstAdmission, serverNow, ticket: {attendeeName, ticketType, bookingRef,
day, checkInDays}}`; refusals add `serverNow`.

## Conflict report

`pnpm exec tsx scripts/ops/door-conflict-report.mts` is read-only. It lists every offline record with
a conflict or a suspect clock, with a count per conflict.

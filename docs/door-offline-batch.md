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
  "scannedByUid": "<uid>", "listStamp": "v1.<ms>.<64 hex>", "scanProof": "<64 hex>" } ] }
```

- At most 200 events and 256 KB, counted as the body streams in, so a chunked body is bounded as
  well as a declared one (`readJsonBodyWithinLimit`). Any malformed event refuses the whole batch with 400 and writes
  nothing. Unknown fields on an event are dropped.
- `listStamp` is the signed stamp of the door list the phone decided against (`list-stamp.ts`); `scanProof`
  is the phone's proof that it scanned the booking reference itself (`doorScanProof`). A missing or
  malformed one does not refuse the batch: the event is recorded as `unverified-time-at-sync` or
  `no-scan-proof-at-sync` and never applied, so the phone's queue always drains.
- `outcome` is `admit` or a refusal code the phone decided (`offline-expired`, `not-on-device`,
  `void`, `test_ticket`, `not_show_day`, `wrong_day`, `already-checked-in`, `unpaid`).
- Answer `200 {success, serverNow, results: [{eventId, recorded, conflict}]}` in request order. A
  fault stops the batch with 500 and the `results` so far; the phone retries the rest, and a repeat
  is a no-op.
- Rate limit: 30 requests per 10 minutes per signed-in account, then `429` with `Retry-After`. A
  phone sends one request per 200 events, so even 2,000 queued admissions is 10 requests, and a
  retry loop on a poor link (one try every 20 s) stays under the cap. The limiter is the project's
  per-instance in-memory one (`lib/newsletter-rate-limit.ts`): each server instance counts alone and
  a restart clears it.

## What happens to each event

One Firestore transaction per event. It reads `checkinAttempts/{eventId}` (and
`doorTestAttempts/{eventId}`), then the ticket by `doorKey` in `tickets`, else in `doorTestTickets`,
decides with the pure `reconcileQueuedEvent` or `reconcileTestEvent`, then writes the ticket update
and the audit document together. A concurrent online admit between the read and the write makes
Firestore retry the body, so the loser records `duplicate-admit`.

Order of the decision: duplicate upload, refusal (audit only), unverified time, unknown key, wrong
show, no scan proof, event already applied, voided, test ticket in live mode, day rules, apply.

| Conflict | Meaning |
|---|---|
| `duplicate-upload` | a DECIDED outcome (an admit or a final refusal) was already recorded under this event id; nothing written |
| `unverified-time-at-sync` | the list stamp is missing, forged, for another show, newer than the upload or more than 48 h older; never applied |
| `no-scan-proof-at-sync` | the proof does not match the found ticket's own booking reference; never applied |
| `unknown-at-sync` | no ticket has that key |
| `wrong-show-at-sync` | the ticket belongs to another show |
| `already-applied` | the ticket already carries this event id, or the id is bound to this ticket (an online admit committed) |
| `void-at-sync` | refunded or voided since the phone's list; status is never changed back |
| `test-at-sync` | a test ticket the server would refuse now |
| `duplicate-admit` | already admitted that day; the first timestamp is kept |
| `not_show_day-at-sync`, `wrong_day-at-sync`, `unpaid-at-sync` | the day rules refuse |

An event id counts as processed only when a decided outcome was recorded under it
(`lib/door-offline/decided-outcome.ts`). An online attempt that ended in `infra-error` or `malformed`
is audited under an ordinary auto id, not the event id, so the phone's queued upload still admits
the ticket. A leftover `infra-error` document under an event id is replaced by the upload. Whether a
ticket is already admitted is answered by its own `checkinEventIds`, never by an audit line.

## One event id, one ticket

`doorEventBindings/{eventId}` holds `{ticketPath, day, firstAdmission}` and is created in the SAME
transaction that admits, by the online scan and the upload alike (`lib/door-offline/admit-write.ts`,
`readEventBinding` and `writeEventBinding`). Cost: one read and one write per admission that carries
an event id. If the record names the same ticket the event is a replay (online: the first answer,
no write; upload: `already-applied`). If it names a different ticket, or cannot be read, nothing is
admitted: online answers 400 `event-id-conflict` with the shipped sentence 'Invalid request body.'
(the scanner shows any non-5xx JSON `error` as its banner; audited as `malformed`, so the id stays bound);
the upload answers `duplicate-upload` and writes nothing. The binding survives a lost audit write, so an id that an
online admission used can never admit another ticket by upload.

An event id with any DECIDED outcome (admit or a refusal, not infra-error or malformed) is spent:
the admitting transaction also reads `checkinAttempts/{eventId}` and `doorTestAttempts/{eventId}`
when no binding exists (`readEventStateForAdmission`). A spent id with no binding for this ticket
is refused with nothing admitted (online 400, upload `duplicate-upload`). The sequence online
`not-found` with the answer lost, then an offline decision with the same id, then upload still
answers `duplicate-upload`. The door-test path binds and audits its event id exactly as the real
path does (same collection and rules; test attempts under `doorTestAttempts/{eventId}`), and the admitted
test ticket records the id under `checkinEventIds` like a real one.

A binding makes the id spent for every kind of event: an uploaded refusal or unmatched event whose
id has a binding (the admit's own audit write having failed) answers `duplicate-upload` and writes
nothing (one extra read). The online path closes the mirror case the same way: a not-found under a
bound id is refused as `event-id-conflict` and never audited under that id.

## Which day an admission counts for

The day an admission counts for is never re-derived from `checkedInAt` when a `checkIns` map
exists, because its real time can fall after the SAST midnight of the list day (ruling C2). The
legacy backfill (`checkedInAt` recorded under its own SAST day, never over an existing key) runs
only when the map does not already hold that exact instant, which includes a ticket with no map or
an empty one. The write, the duplicate tests and the manifest `c` list all use the same predicate,
`unmappedFirstDay` in `lib/checkin-day-policy.ts`.

## Time

The phone's own time claim is never trusted. Each event carries the `listStamp` of the list it was
decided against: `v1.<ms>.<HMAC-SHA256>` signed with the key in `doorStampKeys/{showId}`, which only
the server holds. The route verifies it (constant time) and uses the stamp time as
`manifestServerNow`; a stamp that fails, is newer than the upload or is older than the upload minus
48 hours leaves the event `unverified-time-at-sync`, with the effective time set to the upload time
and `clockSuspect` true. Otherwise the phone's scan time plus its measured server offset is clamped
into `[stamp, min(uploadServerNow, stamp + 12 h, cutoff)]`, where `cutoff` is one ms before the first
02:00 SAST (00:00 UTC) after the stamp: a list's grant never outlives 12 hours or the end of its
night. The day rules (`decideDayAdmission`) then run at `min(effectiveScannedAt, last ms of the SAST
calendar day of the stamp)`, so nothing a phone claims moves an admission off its list's calendar
day; the stored scan time stays `effectiveScannedAt` (ruling C2). A clamp
that moves the time by more than 5 minutes sets `clockSuspect`. The audit keeps
the phone's claimed time (`deviceScannedAt`), the corrected time (`effectiveScannedAt`) and the
server receive time (`syncedAt`).

## Audit and attribution

Audit document id is the event id, written with `create()`, so it can never be overwritten.
`source` is `offline-queued`, `scannedByUid` is the phone's claim and `uploadedByUid` is the session
uid. `refusalReason` holds a code, never prose. A phone `not-on-device` refusal is audited as
`not-found`; `void` and `offline-expired` are two added outcomes. Test tickets audit to
`doorTestAttempts` only.

## What a dishonest door-staff account can do

Two design points trust the phone. Both are deliberate; this is what each allows and what it leaves.

- **An upload must prove the booking reference was scanned.** The list gives every phone every
  key, so a key alone proves nothing. Each admit carries `scanProof`, an HMAC of the event id and key
  under a `scanKey` that is the second half of the same PBKDF2 derivation as the key. The phone
  computes it at scan time and never stores the reference or the `scanKey`; the `scanKey` is never in
  a list, a response, a log or an audit record. The route derives the proof again from the found
  ticket's own booking reference (one extra PBKDF2 per admit event, at most 200 per request) and
  compares in constant time. A wrong or missing proof is recorded as `no-scan-proof-at-sync` and
  nothing is admitted. An account therefore cannot admit a ticket it only holds a key for; it
  would need the reference itself, which is what the online door needs too. It still cannot admit a
  void, refunded, unpaid, other-show or wrong-day ticket. Record left: a
  `checkinAttempts/{eventId}` document with `source: offline-queued`, `uploadedByUid` (the session
  uid, set by the server), the claimed `scannedByUid` and `deviceId`, `deviceScannedAt`,
  `effectiveScannedAt`, `syncedAt`, and the ticket's booking reference and order id. The ticket
  carries `checkinEventIds[day]` and `doorUpdatedAt`.
- **Time comes from a server signature, not the phone.** An account cannot forge or alter a list
  stamp. Residual, accepted: a tampered phone can replay an older genuine stamp (at most 48 hours
  old). Its admissions are then placed no later than that list's stamp plus 12 hours, so a replayed
  Saturday list can only record a Saturday admission, and the event is flagged `clockSuspect` when
  the clamp moved it by more than 5 minutes. Record left: `deviceScannedAt`, the clamped
  `effectiveScannedAt`, the real `syncedAt` and `uploadedByUid`.
  `scripts/ops/door-conflict-report.mts` lists these.

Neither lets an account change money, tickets sold, capacity, or any ticket's payment state.

## Online check-in changes

`POST /api/admin/checkin` accepts optional `eventId` and `deviceId` (a malformed value is a 400). With
an `eventId` the admission writes `checkinEventIds[day]` in the same transaction, and the audit of a decided
outcome (admit or a final refusal) uses the event id as its document id. Every admit now also writes `doorUpdatedAt`. The success body is
trimmed to `{success, firstAdmission, serverNow, ticket: {attendeeName, ticketType, bookingRef,
day, checkInDays}}`; refusals add `serverNow`.

## Conflict report

`pnpm exec tsx scripts/ops/door-conflict-report.mts` is read-only. It lists every offline record with
a conflict or a suspect clock, with a count per conflict.

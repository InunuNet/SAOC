# Door list download (door plan F4)

`GET /api/admin/door/manifest` returns the ticket list a door phone keeps so check-in works when
the venue internet fails. Same gate as `POST /api/admin/checkin`: cross-site guard, admin session,
`scan-checkin` capability, all before any read. `Cache-Control: private, no-store`.

## Response

`door-manifest/v1`: `full`, `showId`, `serverNow`, `cursor`, `salt`, `iterations`, `window`,
`daySelectionTypes`, `excludedDaysByType`, `testing` (always `null` until F2), `liveMode`,
`grantExpiresAt`, `uid`, `complete`, `pending`, `listStamp` (signed `serverNow`, key in
`doorStampKeys/{showId}`, never returned), `entries`. Each entry is exactly `{k,t,s,d,c,x}`, built field by field in
`lib/door-offline/manifest-entry.ts`. No names, e-mails, orders, payments or booking references.

## Door key

`k` = PBKDF2-HMAC-SHA256 (10,000 iterations, 32 bytes, lowercase hex) of the normalised booking
reference with the per-show salt in `doorConfig/{showId}`. The salt is not a secret; it needs no
environment variable or secret bundle key. Changing the salt or iteration count means re-keying
every stored `doorKey`.

## Delta

`?since=<cursor>` returns tickets with `doorUpdatedAt > cursor` or `purchasedAt > cursor - 5 min`
(settlement writes `purchasedAt` from the app clock). An absent, invalid, future or
before-today-SAST cursor gives a full list. The cursor is the Firestore read time.

Spec: B8 and interfaces.md say 12 hours after the last sync and never past 02:00 SAST the next
day; route row M13 says min(serverNow + 12 h, next 02:00 SAST). Both keep the 12-hour cap; we
implement M13. `grantExpiresAt` = min(serverNow + 12 h, the first 02:00 Africa/Johannesburg after serverNow).
The spec's M13 ("next 02:00 SAST") and B8 ("02:00 next day") disagree for a sync made between
00:00 and 02:00; we keep the M13 reading, so a phone synced at 01:00 holds a grant until 02:00,
not until 02:00 the next day. A grant that is too short only forces an earlier sync.

## What a stolen list reveals

Parameters, fixed in `lib/door-offline/door-key.ts` and `doorConfig/{showId}`:
PBKDF2-HMAC-SHA256, 10,000 iterations, 32-byte output (64 lowercase hex characters), salt = 16
random bytes (32 hex characters) shared by every ticket of the show, input = the normalised
booking reference. The salt travels in every response, so it protects nothing by itself.

A booking reference is `SAOC-2027-` plus 12 characters of a 32-letter alphabet: 60 bits, about
1.15 x 10^18 possibilities. Someone holding a phone's list can:

- Test guesses offline. Because the salt is shared, each guess is checked against every entry in
  the list at once, so the cost per guess does not grow with the list. Our estimate, not a
  measurement: a current GPU does on the order of 10^6 guesses per second at 10,000 iterations.
  For a list of about 5,000 tickets the expected work to hit one reference is 2^60 / 5,000, about
  2.3 x 10^14 guesses: roughly 7 GPU-years, so days on a rented fleet of a few thousand GPUs.
  It is expensive but not impossible for a well-funded attacker; it is not a casual attack.
- Learn per entry the ticket type, status (paid, checked in, void), chosen day, admitted days and
  whether it is a test ticket.

They cannot:

- Read a name, e-mail, phone, order, payment or amount: none is in the list.
- Read a booking reference from the list without guessing it. Legacy six-digit references are
  never in the list, because they could be brute-forced in seconds.
- Admit anyone online: the server re-checks every scan, and queued offline admits are reconciled
  (F5) with duplicates flagged.

What a recovered reference is worth: one admission for that ticket, the same as photographing the
QR code. Raising `iterations` makes guessing slower but needs every stored `doorKey` re-derived,
and slows every phone's first sync, so it is a deliberate change.

## Key derivation per request

A key costs about 10 ms, so a request derives at most `MAX_KEYS_PER_REQUEST` (200). Tickets still
unkeyed are left out of that response, which then carries `complete: false` and `pending: N`. The
phone must upsert the entries, sync again at once, and not decide "not a ticket" from the list
(an unknown key means "cannot decide offline, use online") until it stores a response with
`complete: true`. The returned `cursor` is the caller's own (or the epoch
for a full list), so the phone's next sync selects them again. Keys are not written at settlement:
that is payment code, and the spec writes `doorKey` lazily (B1). Run the backfill script before
doors open so no phone ever sees a partial list. Each stored key carries `doorKeyParams`
(`<iterations>:<salt>`) written in the same update; a key whose parameters differ from
`doorConfig` is treated as missing and re-derived.

## Testing header

`buildManifest` takes an optional `testing` source and defaults to "off" (`testing: null`, no
`z` entries). F2 wiring: pass `testing` from the route.

## Writes

The route writes `doorKey` on tickets that lack one and creates `doorConfig/{showId}` on first
call. `lib/checkin.ts` sets `doorUpdatedAt` on every online admit. Run
`scripts/ops/backfill-door-keys.mts` (dry run by default, `--apply` writes) before doors open.
Deploy the two new `tickets` indexes (`showId` + `doorUpdatedAt`, `showId` + `purchasedAt`) first.

## Parameter change forces a full list

`doorConfig/{showId}.paramsChangedAt` records when the salt or iteration count last changed
(written at creation; any change to either must set it in the same write). When the caller's
`since` cursor is older than it, the answer is a full list with `full: true` whatever was asked,
so the phone replaces its list (never merges) and uses the `salt` and `iterations` in that
response. A document without the field is treated as changed at its `createdAt`; one with
neither field has an unknown change time and always gets a full list. `getOrCreateConfig` is the
only code that writes salt or iterations and it sets `paramsChangedAt` in the same write. A
manual edit of either field MUST set `paramsChangedAt` in the same write; the backfill dry run
prints a warning when the field is missing. The limiter counts what is served: a delta request
answered as a full list is billed against the full-list allowance. Refused requests are not
counted and never lengthen the wait; the full-list check covers hourly and daily together.

## A keyed ticket is never dropped

A ticket that has a current door key and is selected by a delta is always sent. If it is no longer
admittable (back to reserved, unknown status) it is sent as `s: 'void'`, so the phone overwrites
its entry. Only tickets that never had a key are left out.

## Rate limits and read budget

Per signed-in account, counted per server instance: full lists 6 an hour and 12 a day, deltas 60
an hour. The 429 body is `{ success: false, code: 'rate-limited' }` with `Retry-After`. A real
phone needs one full list at sign-in, after a wipe and after a parameter change; a delta every
minute is 60 an hour. A request is "full" when its cursor is absent, invalid, future or before
today (SAST). Run the backfill script before doors open: a list with `complete: false` makes the
phone ask for another full list at once, and 1,000 unkeyed tickets need five of them.

Firestore free tier: 50,000 document reads a day. Cost of a full list is N reads (every ticket of
the show). A delta costs 2 reads at minimum (one per query, even when empty) plus one per changed
ticket. Assumption for the table: one full list per phone per day, a delta every minute for a
12-hour door day (1,440 reads) plus about 500 changed-ticket reads, so about N + 2,000 per phone.

| Phones | 1,000 tickets | 5,000 tickets |
|---|---|---|
| 4 | 12,000 reads | 28,000 reads |
| 10 | 30,000 reads | 70,000 reads |

Ten phones at 5,000 tickets do NOT fit: 70,000 reads, and one full list each already uses
50,000, before the admin pages, online check-ins and ticket sales that share the same quota.
Options at that size: fewer phones syncing a full list, a delta interval of 2 minutes, or
enabling billing for reads above the free tier. The rate limits do not guard the daily total:
one account at its cap (12 full lists) costs 12,000 reads at 1,000 tickets and 60,000 at 5,000.

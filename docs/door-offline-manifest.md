# Door list download (door plan F4)

`GET /api/admin/door/manifest` returns the ticket list a door phone keeps so check-in works when
the venue internet fails. Same gate as `POST /api/admin/checkin`: cross-site guard, admin session,
`scan-checkin` capability, all before any read. `Cache-Control: private, no-store`.

## Response

`door-manifest/v1`: `full`, `showId`, `serverNow`, `cursor`, `salt`, `iterations`, `window`,
`daySelectionTypes`, `excludedDaysByType`, `testing` (always `null` until F2), `liveMode`,
`grantExpiresAt`, `uid`, `entries`. Each entry is exactly `{k,t,s,d,c,x}`, built field by field in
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

`grantExpiresAt` = min(serverNow + 12 h, the first 02:00 SAST after serverNow).

## Writes

The route writes `doorKey` on tickets that lack one and creates `doorConfig/{showId}` on first
call. `lib/checkin.ts` sets `doorUpdatedAt` on every online admit. Run
`scripts/ops/backfill-door-keys.mts` (dry run by default, `--apply` writes) before doors open.
Deploy the two new `tickets` indexes (`showId` + `doorUpdatedAt`, `showId` + `purchasedAt`) first.

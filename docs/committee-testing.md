# Committee testing (treatment retired)

Mission `committee-testing` (M1/F1, 2026-10-23) put a "Testing only, not live" treatment on every
ticketing surface and added the `BETA_PASSWORD_WALL_OFF` switch. Mission `live-beta-split` F2
(2026-12-05) removed all of the visible treatment on every host, because the site goes live on
saoc.co.za with real money and no test wording may show to the public.

## What was removed

- The sticky amber bar (`TicketingTestBar`, `TicketingTestBarView`) and the pay notice
  (`TicketingTestPayNotice`).
- The `[Testing only, not live]` page-title prefix (`lib/ticketing-test-metadata.ts` and the
  pass-through layouts under `app/(nos)/national-show/*`).
- The email subject prefix and notice block on public mail.
- The ticket PDF test band and diagonal watermark.
- The Ozow "TEST MODE" banner (`OzowSandboxTestModeBanner`) and its public status route
  `/api/tickets/ozow-sandbox-test-mode`.
- `lib/admin-viewer.ts` (it only served the banner).
- `BETA_PASSWORD_WALL_OFF` in `apphosting.yaml`. The beta password prompt is back on.

## What stays

- Door-test (rehearsal) tickets keep their test marking in the mail, with the same words as before:
  `lib/checkin-testing/test-marking.ts` and `emails/_shared/DoorTestNotice.tsx`. Only the door-test
  mail path may import them (`contracts/checks/door-test-marking/check-import-boundary.mjs`).
- `TICKETING_PAYMENTS_LIVE` and `isTicketingTestMode()` in `lib/ticketing-test-mode.ts`. They are
  data and gating inputs (the data stamp and the door guard), not wording.
- The data stamp on orders and tickets, and the door guard that refuses test tickets
  (see `docs/door-reject-test-tickets.md`).
- The admin Payments page and the `adminSettings/ozowSandboxTestMode` R0.01 setting. The
  setting still makes Ozow charge R0.01 in sandbox; nothing public shows it.
- The adapters stay sandbox-only until live keys are proven (see `docs/launch-flip-inventory.md`).

## Going live

Prove the live payment adapters, flip `TICKETING_PAYMENTS_LIVE` in `lib/ticketing-test-mode.ts`,
then set `SITE_PUBLIC_LAUNCH=true`. No wording needs removing at that point; it is already gone.

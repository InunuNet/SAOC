# Door-test tickets (door plan F3)

Lets the owner rehearse the door with committee members before the show. Stacked on the testing
switch (`docs/checkin-testing-switch.md`, #321).

## What it is

- The owner issues a test ticket to an address they type. It gets a reference `TEST-2027-<12 chars>`
  and a QR code, and is emailed through the existing Resend setup and `OrderConfirmation` with
  `testMode: true` (test subject prefix).
- Test tickets live only in `doorTestTickets`; every scan is audited to `doorTestAttempts`. Real
  `tickets`, `orders` and `checkinAttempts` are never read or written by this path.
- A test ticket can never pass as real: `isLookupableRef` refuses `TEST-` references, so the real
  check-in never finds one. A real ticket is unaffected by the switch.
- A test scan is admitted only when the testing switch is on for that environment, the ticket was
  issued on that environment, and (live) the time is outside the real show window. Otherwise the
  scanner shows the shipped `test_ticket` refusal. The door result is marked `test: true` and
  drawn with a dashed border.

## Issuing

`POST /api/admin/checkin-testing/tickets`, owner only (`manage-checkin-testing`), same-site only.
Up to 30 recipients per request and 60 tickets per environment per SAST day (refused with 429 and
the shipped "Too many attempts. Please try again later."). Environment comes from the request host;
an unknown host is refused 403 before anything is read.

The cap is a counter document per environment per SAST day in `doorTestIssueCounters`
(id `<env>_<yyyy-mm-dd>`, fields env, day, count, updatedAt). The counter read, the cap check, the
counter write and the ticket creates happen in one Firestore transaction, so concurrent requests
cannot both pass and a request that would cross 60 issues nothing. A counter that is not a whole
number fails closed. The email carries the QR image from `lib/qr.ts` and no PDF (spec T3,
`offline-door-checkin/spec.md` lines 136-137). A sent mail is reported sent even if recording
`emailSentAt` fails; it is never resent.
The form is mounted in `/admin/settings` when the owner has the capability, testing is on and
ticket types exist.

## Purge

`pnpm exec tsx scripts/ops/purge-door-tests.mts --env beta` is a read-only dry run. It writes a
manifest and confirm token under `.tmp/sandbox/door-purge/`. Applying needs an explicit `--env`, `--apply --manifest`,
`PURGE_CONFIRM=<token>`, a manifest under 60 minutes old, the same env, and an unchanged selection. It prints every document id it will delete before the first delete.
Only `doorTestTickets` and `doorTestAttempts` documents with a `TEST-` reference for that
environment are deleted; `checkinTestingLog` is kept. `--env live --apply` is for Brad only.
Exit codes: 0 ok, 2 usage, 3 gate failed.

## Wording gaps (no invented text)

W5 mail reuses the existing order-confirmation subject and body. W6 the test mark is a wordless
dashed border and needs a designer check. W8 the form uses only shipped labels and issues one
recipient per submission. W9 the cap refusal reuses the shipped sentence.

## Tests

`lib/checkin-testing/test-tickets.test.ts`, `test-checkin.test.ts`, and
`scripts/ops/purge-door-tests.test.ts` (fixture mode, no Firestore, no mail).

# Day-Aware Door Admission

**Spec:** `contracts/golden/door-day-aware/README.md` (executable truth table:
`contracts/golden/door-day-aware/truth-table.json`).
**Contract:** `contracts/door-day-aware.yaml`.
**Check:** `contracts/checks/door-day-aware/admission.test.mjs`.

This document describes the check-in change in `lib/checkin.ts` and the door scanner. It
assumes familiarity with the admin check-in flow.

## The problem this solves

Before this change, a Weekend Pass was treated as a lifetime single-use ticket. Someone
admitted on day one was refused on days two and three, despite holding a multi-day pass.
Conversely, a day ticket could be admitted on any show day; its selected day was not enforced
at the door.

## The admission policy

The active show's dates define the allowed calendar days in South African Standard Time
(SAST, UTC+2). A scan on a date outside those days is refused with `not_show_day`. Show-day
membership is calendar based; opening hours do not further restrict admission.

For products requiring day selection, the stored `chosenDay` must be a valid Gregorian date
and match today. A mismatch is refused with `wrong_day`, whose message gives the ticket's valid
date. Missing or invalid selection gets a ticket-desk message. Required-day products include
`day-visitor`, `early-bird`, and catalogue products whose `requiresDaySelection` is exactly
`true`.

## Valid days per ticket type

Each Sanity ticket type carries `excludedDays` (a list of `YYYY-MM-DD` show days the type is
NOT valid on). There is no slug list in the door code any more. The rule, in
`lib/checkin-day-policy.ts`:

- A type whose `excludedDays` is an array is valid on every show day except those listed.
  With more than one valid day it is admitted once per day (the `checkIns` map records the
  SAST date); with exactly one valid day it is admitted once. A scan on any other day is
  refused with `wrong_day`.
- A day-selection type (`requiresDaySelection`, `day-visitor`, `early-bird`) must also match
  its `chosenDay`, and that day must not be excluded.
- A type whose `excludedDays` is unset keeps the old rule: once, on any show day. It works,
  but the readiness report lists it as blocking so the owner configures it before the show.

`getCheckinContext` reads `excludedDays` with the schedule-traits query and passes it to
`decideDayAdmission`; only array values count. Decision QV1: Speakers Partner is valid
Friday 24 and Saturday 25 September 2027 only, once per day. Whether VIP receives a
multi-day entitlement is not changed here: with the table below VIP is valid on the Thursday only.

### Readiness and rollout order

1. Dry run the patch: `pnpm exec tsx scripts/ops/patch-ticket-valid-days.mts` (read-only; prints
   before and after per ticket type).
2. Apply it BEFORE the F1 code deploys: `SANITY_API_TOKEN=... pnpm exec tsx
   scripts/ops/patch-ticket-valid-days.mts --apply`. It saves the before-state under
   `.agent/memory/scratch/` and patches published and draft documents with `ifRevisionID`.
   Deploying first would make `weekend-pass` and `weekend-pass-early-bird` single-use on any
   day until the patch lands.
   The `excludedDays` field in Sanity now rejects anything that is not a `YYYY-MM-DD` show day
   (placeholder messages, wording gap W3). The door still ignores a bad entry already stored
   (golden V26), so the readiness script reports each one as blocking, naming the type and value.
3. Check readiness: `pnpm exec tsx scripts/ops/door-day-readiness.mts` (or `--fixture <json>`
   offline). It exits 1 and names every active, non-demo type that is unconfigured or has no
   valid day, so it stays red until `field-trip` and any other unconfigured type is set.

The existing test-ticket guard runs before the day policy. After ticket lookup and show
ownership checks, a ticket rejected by the PR #69 guard is refused before any show-day or
chosen-day decision.

## Status and scanner count

`checkedInAt` remains the timestamp of a ticket's first admission and is preserved on later
Weekend Pass scans. `status` remains `checked-in` after the first admission; it is not reset
each day. The per-day `checkIns` map carries the additional Weekend Pass history. Successful
responses include `firstAdmission`: the scanner increments its unique-ticket counter only
when this value is true. Later admissions for the same Weekend Pass do not increase that
counter. Admin counts and CSV remain counts/rows of unique checked-in tickets, not daily scans.

## Files touched

- `lib/checkin-day-policy.ts` (new): pure SAST day, chosen-day, duplicate and payment policy.
- `lib/checkin-context.ts` (new): active show window and Sanity day-selection catalogue.
- `lib/checkin.ts`: ordered policy invocation and transactional per-day pass history.
- `lib/checkin-audit.ts`: audit outcomes for the day refusals.
- `app/api/admin/checkin/route.ts`: refusal response codes and audit outcome mapping.
- `types/index.ts`: optional ticket `checkIns` map.
- `components/admin/DoorResultBanner.tsx`: renders the new refusal responses.
- `components/admin/DoorScannerClient.tsx`: counts only first admissions.

## Known limits

- If the Sanity catalogue fetch fails on a show day, check-in returns an infrastructure error
  for every scan. This fails closed and does not widen access; door staff need a fallback plan.
- Each scan makes one uncached Sanity request.
- Sanity's CDN can take minutes to deliver a `requiresDaySelection` edit to the door.

## Running the tests

The contract is `contracts/door-day-aware.yaml`. Run the complete offline day-aware checks
from the repository root:

```bash
node --test contracts/checks/door-day-aware/*.test.mjs
```

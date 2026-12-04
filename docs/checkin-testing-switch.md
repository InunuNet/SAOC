# Check-in testing switch

The owner can put the door check-in into testing so committee members can scan test tickets
signed in as door staff. Door plan F2; spec `offline-door-checkin` T2 and T4.

## What it does

While the switch is on, the door-staff role passes the show-day window at every door gate. It
never admits a real ticket outside its valid days and never changes real totals. The owner,
manager and every other role are unaffected.

## Rules

- **Owner only.** The route needs capability `manage-checkin-testing`, checked strictly (no
  legacy no-roles fallback). Door-staff and manager get the same 403 as other owner-only routes.
- **Environment from the host.** The shared model in `lib/deploy-env.ts`
  (`docs/live-beta-split.md`): `Host` and `X-Forwarded-Host` must agree, else the host is
  `unknown`. An `unknown` host reads the switch as OFF and cannot be written (POST is refused
  with the invalid-body 400). A body field never sets the environment.
- **A stored document must name its environment.** A `checkinTesting/{env}` document whose `env`
  field differs from the requested one reads as OFF.
- **On means all of:** stored `on` is the literal `true`, `startedAt` is before `endsAt`, the
  period is at most 14 days, and now is inside `[startedAt, endsAt)`. Anything else is off.
- **Duration:** `durationHours` is an integer from 1 to 336, else 400 `bad-duration`; a missing
  or non-boolean `on` is 400 `bad-request`.
- **Fails closed.** A failed read, a missing document or a malformed one all mean off.
- **Logged.** `checkinTesting/{env}` and one `checkinTestingLog` record
  (`{env, action, at, endsAt, byUid, byEmail}`) are written in one transaction, so a failed log
  write also fails the switch write. The log is created, never updated or deleted.

## Code

| Piece | File |
|-------|------|
| Environment from host | `lib/checkin-testing/env.ts` |
| Pure on/off test and change plan | `lib/checkin-testing/switch.ts` |
| Cached resolver (60 s per instance, no cache on failure) | `lib/checkin-testing/resolve.ts` |
| One-transaction writer | `lib/checkin-testing/write.ts` |
| Request helper used by the gates | `lib/checkin-testing/request.ts` |
| Route (GET state, POST `{on, durationHours?}`) | `app/api/admin/checkin-testing/route.ts` |
| Admin control, in Settings, owners only | `components/admin/CheckinTestingPanel.tsx` |

The two door-staff gate funnels, `adminHasCapability` (`lib/admin-capability-gate.ts`) and
`strictCapabilityAllowed` (`lib/admin-page-guard.ts`), pass `checkinTestingOn` to
`hasCapability`. The switch is read only for capabilities door-staff holds, so other gates cost
no read. New door routes that use these two funnels are covered without further wiring.

## Cache

The resolver caches per instance for 60 seconds, so another instance can take up to a minute to
see a change. The instance that handled the write drops its entry at once.

## Wording gaps (spec T4/W4)

The panel prints only existing labels: "Door scanner", "On", "Off" and the save-failed line. There
is no caption for the hours choice, no confirmation prompt and no "testing is on until" sentence;
the end time is shown as a bare date. Each is marked in `CheckinTestingPanel.tsx`.

## Tests

`lib/checkin-testing/resolve.test.ts` and `write.test.ts` (cache, fail-closed, atomicity, no
undefined fields); the golden vectors `env`, `switch` and `plan` in
`.agent/memory/project/specs/offline-door-checkin/goldens/`.

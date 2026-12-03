# Launch E2E suite

Local-only end-to-end run of every launch workflow (tickets, hub order, vendor chain, forms,
admin, door). Specs live in `e2e/launch/`; config is `playwright.launch.config.ts`. The suite
starts no server: it uses the dev server already running on `:3002`.

## Safety rails

- `e2e/launch/global-setup.ts` aborts unless both origins are `localhost` or `*.localhost`.
- Admin notices: start the dev server with `ADMIN_NOTICE_TEST_REDIRECT=<inbox>`. Off the hosted
  runtime (`K_SERVICE` unset) every admin notice then goes only to that address, allowlist
  included. On the hosted runtime the variable is ignored. All admin notice senders resolve
  through `lib/admin-recipients.ts`, so there is no other admin-email path to redirect.
- The inbox is never in the repo: set `E2E_INBOX` at run time. Test mail uses plus-addresses
  `local+<site>-<kind>-<run>@domain`.
- Local dev writes to the real `saoc-webapp` Firestore. The suite writes tagged test data only
  (`E2E <run> ...`) and deletes nothing.

## Environment

| Variable | Meaning |
|---|---|
| `E2E_RUN_ID` | `e2e` plus 6-20 letters or digits, tags every record (e.g. `e2el1203a`) |
| `E2E_INBOX` | the inbox that receives all test mail |
| `E2E_ADMIN_REDIRECT` | same value as the server's `ADMIN_NOTICE_TEST_REDIRECT`; admin notices are read from this address |
| `ADMIN_NOTICE_TEST_REDIRECT` | set on the DEV SERVER, same inbox, and it must be a plus-address (`name+tag@domain`) that is not a normal admin recipient (Lee-Ann's addresses and every allowlist entry are refused, tagged or not), else it reads inactive; preflight probes `GET /api/dev/admin-notice-redirect` and fails unless `active` is true |
| `E2E_SAOC_ORIGIN` / `E2E_NOS_ORIGIN` | default `http://localhost:3002` / `http://nos.localhost:3002` |
| `E2E_SPEAKERS_PARTNER_PASSWORD` | optional, enables the Speakers Partner purchase |
| `E2E_DOOR_QR` | optional QR payload of a run ticket for the door-scan check |

## Safety gates

- `globalSetup` runs before every spec, including a single one: it requires both origins to be
  local and probes `GET /api/dev/admin-notice-redirect` on both (active must be true), so a spec
  run alone can never email a real admin. Start the dev server with `ADMIN_NOTICE_TEST_REDIRECT`
  first. Preflight repeats the probe as a reported check.
- Browser traffic is fail-closed (`e2e/launch/network-policy.ts`): local hosts, Ozow payment hosts
  (any method), and read-only asset hosts (GET image/font/stylesheet) only. Every other request is
  aborted and logged as `[e2e-guard] aborted ...`; add a host to the allowlist only after the first
  run shows it is needed.

## Running (the lead, in order, one spec at a time)

```bash
export E2E_RUN_ID=e2el1203a E2E_INBOX=<inbox>
pnpm exec playwright test --config playwright.launch.config.ts launch-00-preflight
pnpm exec playwright test --config playwright.launch.config.ts launch-01-ticket-single
# ... 02 hub order, 03 negative, 04 speakers, 05 vendor chain, 06 forms, 07 plant, 08 admin/door
pnpm exec playwright test --config playwright.launch.config.ts launch-99-purge
```

Specs run headed in Chrome: `pay.ozow.com` returns 403 to headless Chromium. Check the process
list for stray `next` processes afterwards; never touch the `:3002` server.

## Ozow relay

Ozow cannot reach localhost. `e2e/launch/ozow-relay.ts` captures the signed fields Ozow
appends to the return redirect and POSTs them unchanged to the LOCAL notify route
(`/api/tickets/ozow-itn`, `/api/vendors/stand-payment/ozow-itn`). The route still verifies the
hash and calls Ozow's status API. It refuses non-local targets. If the redirect carries no
`Hash`, the helper throws and the fallback (sign locally from the sandbox keys) is needed. If
Ozow shows a CAPTCHA or bank simulator, click through it in the headed window while the spec waits.

## Purge manifest (dry run only)

`E2E_RUN_ID=<id> pnpm exec tsx scripts/ops/purge-run-manifest.mts` lists, per run id, the matching
documents in orders, tickets, vendorStandOrders, vendorApplications, vendorSubmissions,
contactSubmissions, sponsorEnquiries, newsletterSubscribers and the Storage paths they reference,
into `.tmp/sandbox/e2e-launch/<run>/manifest.json`. It has no delete code path. Test mail ids are
logged to `messages.jsonl` beside it; trash them by hand (Trash, never delete).

## Brad's manual steps

1. Sign in at `http://localhost:3002/admin/login` in the headed profile and save the session to
   `.tmp/sandbox/e2e-launch/admin-state.json` (needed by specs 05 and 08).
2. Provide `E2E_INBOX` and optionally the Speakers Partner password at run time.
3. Click through any Ozow CAPTCHA or bank simulator when a spec pauses.
4. One sandbox checkout on beta (not local) to prove Ozow's real server notification settles.
5. Apply any Firestore purge himself, from the manifest.

The spec bodies were written against the code but have not been run yet; expect selector fixes
on the first live pass (the vendor registration form is filled by a generic filler).

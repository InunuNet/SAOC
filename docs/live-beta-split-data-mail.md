# Live and beta split: admin views, form records and mail (F5)

Environment comes only from the request headers (`lib/request-deploy-env.ts`). An unknown
environment shows no records, writes nothing and mails no one.

## Record classification

| Record | Rule | Legacy record without a stamp |
|--------|------|-------------------------------|
| tickets, orders, stand orders | `issuedInTestMode`: false is live, true is beta | counts as beta (no backfill) |
| form records (contact, events, sponsors, vendor applications and submissions, plant entries, newsletter subscribers) | `deployEnv`: `live` or `beta` | counts as live |
| malformed stamp (any other value) | visible nowhere | n/a |

Risk: a very old real order that lacks `issuedInTestMode` shows only in beta.

## Views

Tables, CSV exports, the dashboard counts, the pending badge and the door counter filter by the
request environment. Counts use equality filters only (no new index): live is `== false` or
`!= 'beta'` by subtraction, never a mix. A beta door treats a live ticket as not found (DR4,
`lib/checkin.ts`). Vendor detail and stand order status of the other environment read as not found
or not started (DR3).

## Mail

- `sendEmail` takes a required `env`; unknown never sends.
- Live is uncapped. Beta and local are capped at 30 a UTC day, counted in
  `mailBudget/{YYYY-MM-DD}` (fields `beta`, `local`). Fail closed: an unreadable counter refuses.
- Cost: a beta send is one transaction (1 read, 1 write); a refused send is 1 read. No index.
- Admin notices: live gets the full list, beta and local the owner only, unknown nobody.
- Reconcile alerts follow each order's own environment; a malformed marker goes to beta.

Test: `pnpm exec tsx --test lib/live-beta-split/data-mail-env.test.ts`.

## By-id routes and input-derived ids

Every admin route that reads or changes one record by id loads the record and classifies it with
`formRecordVisibleToRequest` (`lib/admin-record-env.ts`), the same `formRecordVisibleIn` the list
views use. A record the request's environment would not list answers the route's existing
not-found response, before any write or mail.

Guarded: `vendors/[id]/review`, `/payment`, `/resend-photo-link`, `/resend-payment-link`,
`/publish-listing`; `vendors/applications/[id]/review`, `/reissue-code`, `/undo-decline` (inside
the helper's transaction); `newsletter/unsubscribe` (`findSubscriberById` takes the environment).
Public routes that take an id or code from the client are scoped the same way:
`vendors/[id]/proof-of-payment`, `vendors/[id]/marketing-asset`, `vendors/stand-payment/initiate`,
`vendors/register` (before the token is claimed) and `vendors/register/verify-code` (only this
environment's applications are candidates, so no failed attempt is counted on the other's).

Out of scope, with reason: the list, export and `whoami`/`session`/`settings` routes take no id;
`tickets/comp` and `reconcile-orders` create or scan by their own rules (payment stamp, order
stamp); `checkin` classifies by the ticket stamp (DR4); `tickets/checkout` replays by a random
idempotency key bound to the original payload and is F4's payment path; the public newsletter
token routes are looked up by a secret token mailed only from the environment that issued it.

Rule for a document id derived from user input: a write from beta never changes or removes a
live record's stamp or data. `formWriteMayReplace` (`lib/form-env.ts`) decides; a live write may
replace a beta record (rehearsal data); an unknown stamp is left alone by both.

| Collection | Id derived from | Handling |
|------------|-----------------|----------|
| `newsletterSubscribers` | hash of the email; live id is the bare hash, beta id is `beta-{hash}` | a beta write never touches a live record, a live write is never blocked by a beta record: a live sign-up that finds a beta-stamped record at the live id replaces it with a live record (as a new sign-up); a beta record an older build left at the bare hash is still beta's and is updated in place; a record with an unknown stamp is left alone by both. Unsubscribe by email, link, preferences and the admin by-id route resolve only the request environment's record (the admin id shape accepts the `beta-` prefix) |
| `plantEntrySubmissions` | client submission token (a UUID); live id is the token, beta id is `beta-{token}` | each environment sees only its own token records, so a token from the other environment is simply new; a live write replaces a beta record an older build left at the live id; a beta replay still finds a beta record at the bare token id; an unknown stamp at the live id answers the route's content-mismatch failure and writes nothing |
| `plantEntries` | grower number from `plantEntryCounters/growerNumber` (live, id unchanged) or `plantEntryCounters/growerNumber-beta` | not input: beta numbers from its own counter and its entry doc id is `beta-{code}`, so beta never spends a live number and the two never collide; an unknown environment throws before any read |
| `vendorStandOrders` | vendor submission id from a signed token | the submission must be visible in the request environment |
| `vendorApplications` (claim) | application id from a signed session | refused unless visible, before the claim |

Test: `pnpm exec tsx --test lib/live-beta-split/by-id-env.test.ts`.

## Mail origins (F5 follow-up)

Every link and host in a mail comes from the environment that sends it, never from a build-time default.

- `lib/mail-origins.ts` `mailOriginsFor(env)` returns `{ saoc, nos }` for live or beta and throws for `unknown`. There is no default environment.
- `sendEmail({ env })` wraps the template in `EmailOriginsProvider` (`withMailOrigins`). The shared shell (logos) and any template read `useEmailOrigins()`, which throws when no provider is present, so a template cannot silently fall back to the live host.
- Payment mails (ticket confirmation, vendor payment confirmation, both admin sale notices) use the ORDER's stamped environment, not the notifying request's host. Form and admin-action mails use the request's environment.
- Link builders take the origins as a required argument: `buildVendorRegistrationLink`, `buildVendorStandPaymentUrl`. The `siteUrl` dependency was removed from `sendConfirmationEmail` and `sendVendorPaymentConfirmationEmail`.
- The ticket PDF prints the show host of the order's environment (`loadTicketPdfVisit(env)`).
- Out of scope: payment gateway return/cancel/notify URLs (F4) and the supporter-registration handler (F3).

Test: `node --import tsx --test lib/live-beta-split/mail-origins.test.ts`. It renders each builder for live and beta and asserts no host of the other environment appears, and greps the builders for `nosUrl(`, `saocUrl(`, `nosOrigin(` and `saocOrigin(`.

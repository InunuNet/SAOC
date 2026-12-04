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

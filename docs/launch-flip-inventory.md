# Launch flip inventory

Goal: launch changes environment only (`NEXT_PUBLIC_SAOC_SITE_URL`, `NEXT_PUBLIC_NOS_SITE_URL` in `apphosting.yaml`),
never source. Origins flow through `lib/site-hosts.ts` for canonicals, the sitemap, `metadataBase` and the shared
metadata builders. `saocOrigin()` and `nosOrigin()` throw in production when their variable is unset, at call time, so
they are evaluated inside functions and never hoisted to module scope.

## Literal origins found at baseline, now routed through site-hosts

Found by grepping `https?://(beta.|nos.)?saoc.co.za` in `app`, `lib` and `components`, comments excluded.

| file | literal | now |
|---|---|---|
| `components/seo/JsonLd.tsx` `organizationJsonLd` `url` | `https://saoc.co.za` | `saocOrigin()` |
| `components/seo/JsonLd.tsx` `organizationJsonLd` contactPoint `url` | `https://saoc.co.za/contact` | `saocUrl('/contact')` |
| `components/seo/JsonLd.tsx` event organizer `url` (two builders) | `https://saoc.co.za` | `saocOrigin()` |
| `app/(marketing)/page.tsx` `BASE_URL` (openGraph `url`) | `https://saoc.co.za` | `saocOrigin()` inside `generateMetadata()` |
| `app/(marketing)/societies/[slug]/page.tsx` openGraph `url` | `https://saoc.co.za/societies/${slug}` | `saocUrl(`/societies/${slug}`)` |

The organizer is the SAOC organisation on both hosts, so it is `saocOrigin()` even on National Orchid Show pages.
`contracts/checks/audit-fixes-2026-10-25/check-no-hardcoded-origins.mjs` fails on any new literal.

## Decided later, copy not URL

Display text that mentions `saoc.co.za` but is wording, not a link the launch must retarget:

- `app/og/route.tsx`: the footer text of the generated share image.
- `lib/ticket-pdf.ts`: `FOOTER_LINE`.
- `app/(marketing)/sponsors/page.tsx`: the benefit line "Logo placement on saoc.co.za and event signage".
- `lib/email.ts`: the sender and reply-to domains (`tickets.saoc.co.za`, `forms.saoc.co.za`, `info@`, `show@`), which are
  Resend-verified domains configured by `RESEND_FROM_*` environment variables, not site origins.

## Not touched, on purpose

Launch gating stays a separate decision: `app/robots.ts`, the `X-Robots-Tag` and noindex headers, `proxy.ts`,
`lib/beta-public-launch.ts` (`SITE_PUBLIC_LAUNCH`), `TICKETING_PAYMENTS_LIVE` and the testing-mode banner and title
prefix. `check-scope.mjs` fails the audit batch if any of them changes.

## Go-live runbook (ordered checklist)

Corrections from the 3 Dec 2026 launch security audit (finding F4), plus the index step the held-seat cap adds. Run
top to bottom. Steps marked Brad need console or Drive access. This section changes no configuration; it records the
order and the missing items.

1. **Deploy the Firestore indexes before the code that queries them (Brad).** The held-seat cap queries `tickets` by
   `status`, `holdIpHash` or `holdBuyerEmailHash`, and `expiresAt` (`firestore.indexes.json`). Run
   `firebase deploy --only firestore:indexes` and wait until both new indexes show Enabled. Required for the cap to take
   effect: until both indexes show Enabled the cap is skipped with a log warning and checkout works as before.
   Indexes cost no reads.
2. **Turn the R0.01 sandbox test-mode toggle OFF before the flip deploy.** If it is turned off after the deploy, live
   checkouts charge R0.01 and issue tickets the door refuses, until the toggle is off. The flip PR
   (`feat/payments-go-live-flip`, #271) removes that window, but only when #271 is the build that deploys.
3. **Rename and prove the Ozow credentials before the #271 rollout.** Write `OZOW_SITE_CODE`, `OZOW_PRIVATE_KEY` and
   `OZOW_API_KEY` (the live site-code values) into `SAOC_PAYMENT_SECRETS`. Prove they authenticate before the
   rollout; a written value is not a working one. `scripts/ops/ozow-credential-probe.mts` reads only the
   `OZOW_SANDBOX_*` names today, so it proves the sandbox bundle, not the live one: point it at the live names (a
   code change, not part of this PR) or prove the live keys another way before the flip. Confirm Ozow has enabled
   live mode on the site code.
4. **Decide the domain first.** `SITE_URL` and `NEXT_PUBLIC_SAOC_SITE_URL` are `https://beta.saoc.co.za`
   (`apphosting.yaml`). Decide whether 7 Dec launches on beta or on the apex before step 5, because step 5 makes
   whichever host is configured public. Resend DNS follows the nameserver switch, never before it. Ozow `NotifyUrl`
   uses `nosUrl()`, so it is unaffected.
5. **Public-launch environment changes are not part of the flip.** In `apphosting.yaml` add
   `SITE_PUBLIC_LAUNCH: "true"` and remove `SHOW_PLACEHOLDER_PREVIEW` (`BETA_PASSWORD_WALL_OFF` was already removed by live-beta-split F2). The noindex
   headers, `no-store` and the robots disallow-all lift only with `SITE_PUBLIC_LAUNCH` (`proxy.ts`, `app/robots.ts`).
6. **Reissue every complimentary ticket after the flip.** Comps issued before it carry the test stamp
   (`lib/orders.ts` derives `issuedInTestMode` from the constants), so the door refuses them once the site is live.
7. **Reconciliation.** Put `RECONCILIATION_CRON_SECRET` in the secret bundle and create the Cloud Scheduler job, after
   checking it stays inside the Firebase free quota. Reconciliation covers ticket `orders` only, not
   `vendorStandOrders` (`lib/reconciliation.ts`); stand orders rely on Ozow retrying a 503 from the stand-payment
   handler and on manual review of `pending` stand orders.
8. **Back up, then purge (Brad applies).** Back up Firestore first. Include the 11 legacy positions with no
   `expiresAt` and the 2 sandbox-paid stand orders. Beta test data stays until Brad says to purge.
9. **One real purchase, then verify.** Buy one ticket with real money. Confirm `issuedInTestMode: false`, that the
   door admits it, and that the admin Payments page reports `live`.

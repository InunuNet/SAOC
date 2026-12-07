# ADR: finish the paid vendor listing (vendor-listing-finish F1)

Date: 2026-12-07. Status: accepted (lead defaults, Brad chose "audit, then finish" on 7 Dec).
Audit: `.agent/memory/scratch/vendor-listing-audit-2026-12-07.md`. Cites are origin/main 45cc6c6c0.

## Context

F30 (launch-weekend) built a create-once publish of name, country, website and bio into a Sanity
`vendorNursery-<submissionId>` document, gated on `status === 'approved'` only
(`lib/vendor-listing.ts:26-28`). The logo never reached Sanity, the public query had no gate
(`sanity/queries.ts:551`), publishing was a manual admin click, and the admin saw no warnings.

## Decisions

### D1. "Paid" is `paymentReceived === true` on the submission

Both payment paths already write it: the stand-payment notification sets it in the same
transaction that flips the stand order to paid (`lib/vendor-stand-payment-notification.ts:408-413`),
and the office EFT path sets it through `decideVendorPaymentUpdate` (`lib/vendor-payment.ts:171-183`,
route `app/api/admin/vendors/[id]/payment/route.ts:92`). It lives on the submission the publish
step already reads, so no second Firestore read of `vendorStandOrders` is needed.
Rejected: `standOrderStatus === 'paid'` alone, because it misses office EFT payments and needs a second read.
Strict `=== true`: a string `"true"` or `1` is not paid.

### D2. Test records never reach Sanity

Live and beta share one Sanity dataset (`sanity/env.ts:2`) and the vendors page is host-independent
ISR (`app/(nos)/national-show/vendors/page.tsx:19`), so a beta vendor published to Sanity would
show on saoc.co.za. `listingRefusal` refuses any record whose `deployEnv` is not exactly `'live'`
(`lib/deploy-env.ts:276`), on both the admin button and the automatic path. The notification
hook additionally requires the stand order to be live (`envOfPaymentRecord(issuedInTestMode)`).
This is a new restriction: on beta the admin sees "Test record: never listed on the public site."
and the button is hidden. Rejected: publish beta docs with an env flag and filter them, because
it leaves test data in the production dataset for every beta run and needs a purge.

### D3. Automatic publish runs after the payment commits, isolated and bounded

Touched route: the shared handler `lib/vendor-stand-payment-notification.ts`, which serves
`/api/vendors/stand-payment/ozow-itn` and `/api/vendors/stand-payment/payfast-itn`; the two thin
route files are not edited. Inside the paid branch of the settlement transaction the handler
records the vendor id (reset at the start of every transaction attempt, set only for a live
order). After the transaction resolves it starts `runListingSyncAfterCommit` beside the two
payment emails and awaits all three. `runListingSyncAfterCommit` never rejects (sync throw, async
rejection) and resolves within `LISTING_SYNC_TIMEOUT_MS` (5000, the same bound as the emails), so the
gateway's 200 and the committed payment never depend on Sanity or Storage.
Idempotent: a replayed or concurrent duplicate notification finds the order already paid and sets
no vendor id; the publish itself is create-once on a deterministic `_id`, and Sanity keys image
assets by content hash. A refusal (no consent, not approved, test record) is logged with the
vendor id and a reason code, never a field value.
It is independent of the email `paidNotice` (a submission missing the contact name still lists).
Rejected: publishing inside the transaction (a Sanity call cannot roll back with Firestore and
would hold the transaction open); a Cloud Function or scheduled retry (Firebase must cost zero).
Office EFT payments are not auto-published: the admin is on the page and presses Publish.

### D4. The admin button stays and refuses with a message

`isVendorListingCandidate` (live and approved) decides visibility, so an unpaid vendor still sees
Publish to listing; the route returns 409 with `reason` and the admin message from
`LISTING_REFUSAL_MESSAGES`. The consent confirm flow is unchanged (it keys on `reason`).

### D5. The blurb is the existing bio

20-100 words (`lib/vendor-bio.ts:4-5`), optional, unchanged form. No ~200-word change.

### D6. The logo is copied at publish and served at 2x

On publish (and refresh) the Storage object at `logoPath` is read with the Admin SDK (path must
match `vendor-marketing/<id>/logo.(jpg|png|webp)`, type and size re-checked against the upload
rules) and uploaded with `client.assets.upload('image', ...)` under a generated filename, never
the vendor's. The document gets `logo: { _type: 'image', asset: { _type: 'reference', _ref } }`.
A copy failure publishes the listing without a logo and returns the `logo-not-copied` warning;
refresh keeps an existing logo when the copy fails.
Render: the card's box is unchanged (`h-16 w-auto object-contain`, 2:1 intrinsic ratio, so 128 x
64 CSS px). `components/vendors/vendor-logo.ts` sets width 128, height 64 and a source URL with
`w=256&h=128&fit=max`; next/image emits a 1x/2x density srcset through the custom loader
(`lib/image-loader.ts`, which rewrites `w`), so the 2x candidate is 256 px wide and `fit=max`
never upscales a small file. `sizes` is deliberately absent: it is for fluid images, and this box
is a fixed size, where density descriptors are correct. Alt is "<name> logo" (unchanged).
The audit stores the asset's pixel size; under 256 x 128 (both) the admin sees "may look soft".

### D7. Admin warnings before and after publishing

`lib/vendor-listing-status.ts` (pure, client-safe) turns the submission plus the `listing*` audit
fields into status lines: before publishing, what the listing will lack; after, what it does lack,
a logo uploaded after the sync, a payment withdrawn after listing. Shown in the review drawer and on
the full registration page, warnings in the existing `--status-warning` token.

### D8. The public query shows pipeline documents only while paid

`vendorNursery` gains `listingPaid` (boolean, read-only in the Studio). The three queries add
`(!string::startsWith(_id, "vendorNursery-") || listingPaid == true)`: a pipeline document shows
only while paid, a nursery an editor creates in the Studio always shows (editor control kept).
`_id in path("vendorNursery-*")` was rejected: groq-js does not match it (path globs are
dot-segment based), so its behaviour on the hosted API is not provable offline.
Effect on existing data: a `vendorNursery-<id>` document published under the old approved-only gate
has no `listingPaid` and disappears until a payment notification or Refresh listing sets it.

### D9 (ADR). Refresh after the vendor changes bio or logo: manual only

Decision: a manual "Refresh listing" (same route, `mode: 'refresh'`) and no automatic refresh.
Why: the bio is written only at registration (no route edits it), and logo uploads are locked once
a vendor is approved (`lib/vendor-upload-lock.ts:8-10`), which listing requires. So a post-listing
change is rare (an admin status round trip, a logo copy that failed or timed out, a payment
withdrawn, a legacy listing). An automatic refresh would put a Sanity write behind the public,
unauthenticated upload route and could overwrite an editor's Studio edits without a person
deciding. Refresh re-projects only the pipeline-owned fields (name, country, website, bio, logo,
listingPaid), never owner, history, specialisation, plantsBrought, socialMedia or availableAtShow,
and refuses while a Studio draft is open. The admin sees "Logo uploaded after the listing was made"
when `logoUploadedAt` is newer than `listingSyncedAt`.

### D10. A refresh that cannot copy the logo keeps the live logo AND its audit (PR #365 round 2)

Finding: refresh kept the existing Sanity logo when `readLogo` threw, but wrote
`listingHasLogo: false` and null dimensions to Firestore, so the admin was told the logo was missing
while it was live, and the small-logo warning disappeared.
Decision: keep the previous values. When the copy fails or the path is refused, the refresh patch
leaves the Sanity logo untouched and the audit patch OMITS `listingHasLogo`, `listingLogoWidthPx`,
`listingLogoHeightPx` and the new `listingLogoSyncedAt` (absent keys are left as stored by
`ref.update`). The response still carries the `logo-not-copied` (or `logo-not-owned`) warning, which
the drawer shows at once. The logo audit fields are written only when the logo state really changes:
a copied logo (new values, `listingLogoSyncedAt = now`), or a vendor with no logo (`false`, nulls,
`listingLogoSyncedAt = now`, logo unset). A new listing always writes them (its logo is exactly what
was copied, or none).
`logo-changed` now compares `logoUploadedAt` with `listingLogoSyncedAt` (falling back to
`listingPublishedAt`), never `listingSyncedAt`: a refresh whose copy failed moves `listingSyncedAt`
but the newer upload is still not live.
Rejected: an explicit "logo refresh failed" field. It adds a fourth logo state the status lines
would have to reconcile with the other three, and it can go stale; the one-shot warning plus an
audit that always describes the live document is simpler and cannot disagree with Sanity.

### D11. The logo path must be the vendor's own (PR #365 round 2)

Finding: submission `vendorA` with `logoPath: vendor-marketing/vendorB/logo.png` passed the reader's
regex and vendorB's file was copied into vendorA's listing.
Decision: `ownedLogoPath(submissionId, logoPath)` in `lib/vendor-listing.ts` returns the path only
when it equals, as a whole string, `vendor-marketing/<submissionId>/logo.<jpg|png|webp>` (the exact
shape `lib/vendor-marketing-upload.ts` plans) for a safe id (`^[A-Za-z0-9_-]+$`). Anything else
(another vendor's or a prefix-sharing directory, `..`, `%2F`, doubled or leading slashes, backslashes,
extra segments, whitespace, case changes, other extensions, a product photo, NUL) is refused.
`copyLogo` checks it before any read and returns `logo-not-owned`: no read, no upload, no logo on a
new listing, the existing logo and its audit left alone on refresh. The Storage reader now takes
`(logoPath, submissionId)` and re-checks the same rule before touching Storage (defence in depth).
The status lines show "The logo on record is not stored under this vendor, so it is not used." before
and after publishing. Exact equality, not a stricter regex, because the expected path is fully
determined by the id: there is nothing to parse.

## Superseded checks (must be amended in the same PR)

The F30 contract (`.agent/memory/project/specs/launch-weekend/contract-f30.yaml`) pins the
behaviour this mission reverses:
- `contracts/checks/launch-weekend/f30/check-a-eligibility.mts`: basis table `approved`.
- `contracts/checks/launch-weekend/f30/check-c-publish.mts`: deps `{ sanity, now: () => Date }`,
  reason `not-eligible`, approved-without-payment creates.
- `contracts/checks/launch-weekend/f30/check-d-static.mjs`: forbids `.patch(` in the lib, adapter and
  route; requires `listingPublishedBy ... ?? null` literally in the route (now in
  `buildListingAuditPatch`).
These are amended to the new rule, not deleted; the live-write registry entry for check-d keeps
matching. This is the lead's call to assign (contract files are not dev-written QA inputs).

## Costs

No scheduled job, no new Cloud Function, no new secret (SANITY_API_TOKEN already in
SAOC_APP_SECRETS). One Storage download (5 MB cap) and one Sanity asset upload per published
vendor; tens of vendors, inside the free tiers.

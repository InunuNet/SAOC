# Reference patch for EXISTING files (vendor-listing-finish F1)

New files are whole references under `goldens/reference/`. Below are the edits to files that already
exist on origin/main 45cc6c6c0. Every contract check passed against this patch. Match the behaviour;
wording of comments is free. Also add the README row (any "Vendor listing" row linking
`docs/vendor-listing.md`) and, in `sanity/queries.ts`, a comment above `vendorNurseriesQuery`
explaining the listingPaid filter.

Files replaced wholesale by a reference: `lib/vendor-listing.ts`, `lib/vendor-listing-sanity.ts`,
`app/api/admin/vendors/[id]/publish-listing/route.ts`.
New files: `lib/vendor-listing-status.ts`, `lib/vendor-listing-sync.ts`,
`lib/vendor-listing-logo-source.ts`, `components/vendors/vendor-logo.ts`, `docs/vendor-listing.md`.

Not to be done by the dev: amending `contracts/checks/launch-weekend/f30/check-{a,c,d}*` (see the ADR,
"Superseded checks"); the lead assigns that.

## lib/vendor-stand-payment-notification.ts (payment webhook, blast radius)

```diff
@@ imports
 import { mailOriginsFor } from '@/lib/mail-origins';
+import { runListingSyncAfterCommit, syncVendorListingAfterPayment } from '@/lib/vendor-listing-sync';
@@ export interface VendorStandPaymentNotificationDeps {
   providerDeps?: ProviderFactoryDeps;
+  /** vendor-listing-finish: the post-commit listing publish; injected by tests, default
+   *  lib/vendor-listing-sync.ts. Runs only for a live order this delivery flipped to paid. */
+  syncListingAfterPayment?: (vendorSubmissionId: string) => Promise<void>;
+  /** Bound on the listing sync; tests shorten it. Default LISTING_SYNC_TIMEOUT_MS. */
+  listingSyncTimeoutMs?: number;
 }
@@ beside `let paidNotice`
   let paidNotice: PaidNotice | null = null;
+  // set only inside the paid branch of the settlement transaction, for a live stand order,
+  // and acted on strictly AFTER that transaction commits. Reset per attempt.
+  let listingSubmissionId: string | null = null;
@@ the per-attempt reset at the top of the paid transaction callback
         paidNotice = null;
+        listingSubmissionId = null;
@@ after the two paid-path writes, still inside the transaction callback
         transaction.update(submissionRef, { paymentReceived: true });
+        // A sandbox (beta) order never publishes to the shared Sanity dataset.
+        if (envOfPaymentRecord(order?.issuedInTestMode) === 'live') listingSubmissionId = vendorSubmissionId;
       });
@@ after settle() has finished, before step 5 (the emails)
+  const listingTarget: string | null = listingSubmissionId;
+  const listingPromise = listingTarget
+    ? runListingSyncAfterCommit(
+        () => (deps.syncListingAfterPayment ?? syncVendorListingAfterPayment)(listingTarget),
+        deps.listingSyncTimeoutMs,
+      )
+    : Promise.resolve();
@@ end of POST
     await Promise.allSettled([adminNoticePromise, vendorReceiptPromise]);
   }
+  await listingPromise;

   return acknowledge();
```

Do not tie the listing to `paidNotice` (a submission missing the contact name still lists), do not
call the sync inside the transaction, and do not await it before the emails start.

## components/admin/VendorReviewTable.tsx

```diff
-import { isVendorListingEligible } from '@/lib/vendor-listing';
+import { isVendorListingCandidate } from '@/lib/vendor-listing';
+import { LISTING_STATUS_TEXT, listingStatusLines } from '@/lib/vendor-listing-status';
@@ handlePublishListing
-  async function handlePublishListing(id: string, acknowledgeNoConsent = false) {
+  async function handlePublishListing(id: string, acknowledgeNoConsent = false, mode: 'publish' | 'refresh' = 'publish') {
-        body: JSON.stringify({ acknowledgeNoConsent }),
+        body: JSON.stringify({ acknowledgeNoConsent, mode }),
-        outcome?: 'created' | 'already-listed';
+        outcome?: 'created' | 'already-listed' | 'refreshed';
         reason?: string;
         error?: string;
+        warnings?: string[];
-          await handlePublishListing(id, true);
+          await handlePublishListing(id, true, mode);
-      setListingStateById((current) => ({
-        ...current,
-        [id]: body.outcome === 'already-listed' ? 'Already listed' : 'Published',
-      }));
+      const outcome = body.outcome === 'refreshed' ? 'Refreshed' : body.outcome === 'already-listed' ? 'Already listed' : 'Published';
+      setListingStateById((current) => ({ ...current, [id]: outcome }));
+      if (body.warnings?.includes('logo-not-copied')) setError(LISTING_STATUS_TEXT['logo-not-copied']);
@@ renderFooter
-    const showPublishListing = isVendorListingEligible({
-      status: row.status,
-      paymentReceived: row.paymentReceived,
-      standOrderStatus: standPaymentStatusById[row.id] ?? null,
-    });
+    const showListingControls = isVendorListingCandidate(row);
+    const listingLines = listingStatusLines(row);
-          {showPublishListing &&
+          {showListingControls &&
             (listingState ? (
-              <span className="text-muted">{listingState}</span>
+              <>
+                <span className="text-muted">{listingState}</span>
+                <button type="button" disabled={busy}
+                  onClick={() => handlePublishListing(row.id, false, 'refresh')}
+                  className={BUTTON_SECONDARY}>
+                  {busy ? 'Saving…' : 'Refresh listing'}
+                </button>
+              </>
             ) : ( ...Publish to listing button unchanged... ))}
@@ after the actions row, inside the footer
+        <ul className="mt-3 space-y-1 font-sans text-[13px]" data-listing-status="">
+          {listingLines.map((line) => (
+            <li key={line.code} className={line.warning ? 'text-[var(--status-warning)]' : 'text-muted'}>
+              {line.text}
+            </li>
+          ))}
+        </ul>
```

## components/admin/VendorSubmissionDetail.tsx

```diff
+import { listingStatusLines } from '@/lib/vendor-listing-status';
@@ uploadRows, after the existing 'Public listing' row
+    row(
+      'Listing status',
+      <ul className="space-y-1">
+        {listingStatusLines(s).map((line) => (
+          <li key={line.code} className={line.warning ? 'text-[var(--status-warning)]' : undefined}>
+            {line.text}
+          </li>
+        ))}
+      </ul>,
+    ),
```

## components/vendors/VendorGrid.tsx

```diff
-import { urlFor } from '@/sanity/lib/image';
+import { vendorLogoImage } from './vendor-logo';
@@
-            <Image
-              src={urlFor(nursery.logo).width(200).url()}
-              alt={`${nursery.name} logo`}
-              width={200}
-              height={100}
-              className="h-16 w-auto object-contain"
-            />
+            <Image {...vendorLogoImage(nursery.logo, nursery.name)} className="h-16 w-auto object-contain" />
```

## sanity/queries.ts (three queries)

```diff
-  *[_type == "vendorNursery"] | order(name asc){
+  *[_type == "vendorNursery" && (!string::startsWith(_id, "vendorNursery-") || listingPaid == true)] | order(name asc){
-  *[_type == "vendorNursery" && country == "South Africa"] | order(name asc){
+  *[_type == "vendorNursery" && (!string::startsWith(_id, "vendorNursery-") || listingPaid == true) && country == "South Africa"] | order(name asc){
-  *[_type == "vendorNursery" && defined(country) && country != "South Africa"] | order(name asc){
+  *[_type == "vendorNursery" && (!string::startsWith(_id, "vendorNursery-") || listingPaid == true) && defined(country) && country != "South Africa"] | order(name asc){
```

## sanity/schemas/documents/vendorNursery.ts

```diff
+    defineField({
+      name: 'listingPaid',
+      title: 'Paid (set by vendor review)',
+      type: 'boolean',
+      readOnly: true,
+      description: 'Set by the admin vendor review when the vendor has paid. A listing made from a vendor registration shows on the site only while this is on.',
+    }),
```

## types/index.ts (VendorSubmission, after listingDocumentId)

```diff
+  listingSyncedAt?: Date | null;
+  listingPaid?: boolean | null;
+  listingHasBio?: boolean | null;
+  listingHasLogo?: boolean | null;
+  listingLogoWidthPx?: number | null;
+  listingLogoHeightPx?: number | null;
+  /** live-beta-split stamp; only 'live' is a live record (lib/deploy-env.ts envOfFormRecord). */
+  deployEnv?: string | null;
```

## contracts/checks/live-write-guard/writers-registry.json (required, CI job live-write-guard)

The contract's tsx check contains in-memory fakes whose method names (`createIfNotExists`, `patch`,
`POST`) read as writer signals. Without this entry under `scripts`, `verify_no_ungated_writers.py`
fails A1-A9 as "unclassified writer". Verified: with it, this contract reports no violation.

```json
".agent/memory/project/specs/vendor-listing-finish/checks/check-vendor-listing.mts": {
 "class": "FAKE",
 "match": "function fakeSanity\\(",
 "note": "in-memory Sanity client and logo reader; Firestore and firebase-admin are the payments-qa-harness FakeStore stubs; POST calls run the route handlers in-process",
 "target": "in-memory fakes only"
}
```

## Round 2 (PR #365 Codex FAIL): edits on top of round 1

Whole-file references updated: `goldens/reference/lib/vendor-listing.ts` (ownedLogoPath, LogoCopy
kinds, `logo-not-owned` warning, `'kept'` logo audit state, listingLogoSyncedAt),
`goldens/reference/lib/vendor-listing-status.ts` (`id` and `listingLogoSyncedAt` inputs,
`logo-not-owned` line, logo-changed against listingLogoSyncedAt),
`goldens/reference/lib/vendor-listing-logo-source.ts` (signature `(logoPath, submissionId)`,
ownedLogoPath before Storage). Plus:

```diff
# components/admin/VendorReviewTable.tsx (every returned warning reaches the banner)
-      if (body.warnings?.includes('logo-not-copied')) setError(LISTING_STATUS_TEXT['logo-not-copied']);
+      const warning = body.warnings?.find((code): code is keyof typeof LISTING_STATUS_TEXT => code in LISTING_STATUS_TEXT);
+      if (warning) setError(LISTING_STATUS_TEXT[warning]);

# types/index.ts (VendorSubmission, after listingSyncedAt)
+  /** When the listing's logo state was last written; a failed logo refresh leaves it as stored. */
+  listingLogoSyncedAt?: Date | null;
```

docs/vendor-listing.md: add that only the vendor's own `vendor-marketing/<id>/logo.<ext>` is copied,
and that a failed refresh keeps the live logo and its recorded state.

## .gitignore: track the files the checks read (required for a fresh worktree and CI)

`.agent/memory/project/specs/**` is ignored except `contract*.yaml`, so these are missing from any
checkout but the one they were written in. Add to the "BEGIN ci-read spec files" negation block
(precedent 0bb5af58d), and commit the files:

```gitignore
!.agent/memory/project/specs/vendor-listing-finish/checks/check-vendor-listing.mts
!.agent/memory/project/specs/vendor-listing-finish/checks/check_vendor_listing_static.py
!.agent/memory/project/specs/vendor-listing-finish/goldens/gate-vectors.json
!.agent/memory/project/specs/vendor-listing-finish/goldens/status-vectors.json
!.agent/memory/project/specs/vendor-listing-finish/goldens/refusal-messages.json
!.agent/memory/project/specs/vendor-listing-finish/goldens/sanity-fixtures.json
!.agent/memory/project/specs/vendor-listing-finish/goldens/vendor-grid-baseline.json
!.agent/memory/project/specs/vendor-listing-finish/goldens/logo-path-vectors.json
!.agent/memory/project/specs/launch-weekend/goldens/f30/projection-allowlist.json
!.agent/memory/project/specs/launch-weekend/goldens/f30/pii-fixture.json
!.agent/memory/project/specs/launch-weekend/goldens/f30/scope-allowlist.json
```

The three F30 files are what `contracts/checks/launch-weekend/f30/_lib.mts` `golden()` and
check-f read (check-c needs projection-allowlist.json and pii-fixture.json). Source them from the
root checkout's `.agent/memory/project/specs/launch-weekend/goldens/f30/`.

## Not verified on the reference

`pnpm type-check` was not run on the reference: host_guard refused it (swap 78.9%). The dev must run
it (under `execution/host_guard.py run --heavy`) before the gate.

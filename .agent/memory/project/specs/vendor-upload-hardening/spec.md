# vendor-upload-hardening: staged promote and photo-link rotation

Date: 2026-12-07. Base: origin/main bb446cc30 (after #366 `2298c0ad8`). Status: accepted for implementation.
Follow-up to `vendor-upload-token-gate` (ADR at `../vendor-upload-token-gate/goldens/adr-vendor-upload-token-gate.md`),
backlog P2 (line 227) and P3 (line 226).

Goldens were proven green against the reference in `goldens/reference/` (35/35 tests: S1-S11, L1-L8, R1-R10 x2 routes)
and red against main (staged-promote: module missing; lifetime: module missing; routes: 13 of 16 fail). Each golden
was also run against deliberate mutants and failed for the right reason (section 7).

## 1. What happened, and what main does now

**bef9927dc (4 Dec, Sonnet)**, `app/api/vendors/[id]/marketing-asset/route.ts` only: `uploadFile` saved the bytes to
`${plan.storagePath}.staging-${randomUUID()}`; `updateSubmission` ran `db.runTransaction` that re-read the submission,
returned false when missing or `isUploadLockedStatus`, else `tx.update(ref, patch)`; on false it deleted the staging
object, on true it moved staging over the real path. The handler's `updateSubmission` could return `false`, which it
turned into "decided". The proof-of-payment route never had it. A later merge resolution dropped all of it (ADR of
#366, section 1, last bullet); `git log` on the route shows only merges touching it after bef9927dc.

**main bb446cc30**, both routes (`marketing-asset/route.ts:128-162`, `proof-of-payment/route.ts:137-170`): after the
token gate, the handler calls `submissionExists = uploadable` (read 2), `stillUploadable = uploadable` (read 3), then
`bucket.file(plan.storagePath).save(...)` straight onto the real path, then a plain
`doc(id).update(patch)`. Handlers: `lib/vendor-marketing-upload-handler.ts:136-146`,
`lib/vendor-proof-of-payment-handler.ts:130-140`.

### The race, concretely

Every check is a separate read, and the two writes are not conditional on anything:

| Interleaving on main | Result |
|---|---|
| Admin approves between read 3 and `file.save` | The approved vendor's logo/photo/proof bytes are replaced after the decision; the committee approved bytes that no longer exist. The listing copy (`lib/vendor-listing-logo-source.ts`) later publishes the new bytes. |
| Admin approves between `file.save` and `update` | Bytes replaced, and `logoUploadedAt` etc. written onto an approved record. |
| Decision lands before read 2 or 3 | The handler answers `202 {accepted:true}` with nothing stored: a lie to the one caller (the link holder) who is owed the truth. |
| Two uploads to one slot, different mime (png then jpg) | Field points at one, the other object is an orphan. (Exists today too; not closed by this spec, see risks.) |

Since #366 only a holder of the vendor's photo link reaches this code, so the race needs the vendor (or a leaked link)
uploading while an admin decides. Low frequency, but the result is a decided asset that silently changed.

## ADR-1: restore the staged promote, for both routes, as a pure module

**Decision.** Restore bef9927dc's design for BOTH upload routes, with the ordering in a pure, injectable module so it
is proven offline:

1. `lib/vendor-upload-promote.ts` (reference `goldens/reference/vendor-upload-promote.ts`):
   `stagingPathFor(finalPath, nonce)` = `${finalPath}.staging-<32 lowercase hex>`, `isStagingPath`,
   `createStagedUploadSink(io, newNonce)` returning `{ uploadFile, updateSubmission }` with exactly the handler-deps
   names. Order: save to staging -> `io.commitIfUploadable` (the transaction) -> on true `moveObject(staging, final)`;
   on false `deleteObject(staging)` and return false. Any failure in save, commit or move discards the staging object
   (best effort) and rethrows. One sink per request; misuse throws.
2. `lib/vendor-upload-io.ts` (reference `goldens/reference/vendor-upload-io.ts`), server-only, shared by both routes:
   `vendorUploadSink(request, tokenGeneration)` wires the sink to Storage (`file.save`, `file.move`,
   `file.delete({ ignoreNotFound: true })`) and to ONE `db.runTransaction` whose predicate is: exists AND
   `formRecordVisibleToRequest` AND NOT `isUploadLockedStatus` AND `photoLinkIsCurrent(tokenGeneration, data)` (ADR-2).
   Nonce `randomBytes(16).toString('hex')`.
3. Handlers (both): drop `stillUploadable` from the deps interface and the call; `updateSubmission` returns
   `Promise<boolean | void>`; `false` returns `409 { error: VENDOR_UPLOAD_LOCKED_ERROR }` (imported from
   `lib/vendor-upload-gate.ts`, the #366 wording). `void`/`true` keeps 202. An unknown id is still answered 202 with no
   Storage call (existence-blind checks unchanged).
4. Routes (both): after the gate, `const sink = vendorUploadSink(request, access.generation)`;
   `submissionExists: async (id) => (await readVisibleSubmission(id)) !== null` (existence only; a decided submission is
   refused by the transaction with a truthful 409 instead of a blind 202); `uploadFile: sink.uploadFile`,
   `updateSubmission: sink.updateSubmission`. Remove the now-unused `getStorage`/`isUploadLockedStatus` imports and the
   `uploadable` helper. See `goldens/reference/routes-and-handlers.diff`.

**Why the transaction closes it.** Admin SDK (server) transactions take pessimistic locks on documents they read; the
review route's decision is itself a transaction (`commitReviewTransition`, `lib/admin-review-transaction.ts:31`, called
from `app/api/admin/vendors/[id]/review/route.ts:109`).
So the decision and the upload's field write serialise: either the upload commits first (the decision then sees the new
fields, and the bytes follow a moment later) or the decision commits first (the upload's transaction sees the locked
status, writes nothing, and its staging object is deleted). Decisions are terminal (`lib/vendor-review.ts` TRANSITIONS
has no edge out of approved/rejected), so a refused upload never needs to be retried.

**Alternatives weighed.**
- *A. bef9927dc verbatim (marketing only).* Rejected: leaves proof-of-payment on the racy path, keeps the ordering in
  untestable route closures (it was lost once already without any test noticing), and its handler answered the anonymous
  caller blind, which #366 replaced with the token gate.
- *B. Write-once revisioned objects* (`logo-<rev>.png`; the transaction flips the path field, the old object is deleted
  after commit). Correct by construction (bytes at a referenced path never change, concurrent same-slot uploads cannot
  mix), but it changes the path shape that `ownedLogoPath` (`lib/vendor-listing.ts:87`), `ownedProductPhotoPath`
  (`lib/vendor-product-photos.ts:33`), the listing logo copy, the F7 overwrite decision ("never versioned",
  `contracts/checks/vendor-f7-payment-path/check-overwrite-semantics.mjs`) and the purge all pin, two of them security
  checks merged today. Rejected for blast radius; recorded as the upgrade path if the residual below ever matters.
- *C. An upload lease on the submission that blocks decisions while an upload is in flight.* Rejected: makes an admin
  action wait on a public request, and needs lease expiry.

**Residual (accepted).** The promote (`move`) happens just after the commit, so for a few hundred ms after the commit the
real path can still hold the previous bytes; a decision cannot land in between and see stale *fields*, but an admin who
opens the logo in exactly that window sees the old picture. Two concurrent uploads to the same slot by the link holder
can end with one upload's bytes and the other's `uploadedAt` (S7 pins "one of the two, never a mix, nothing left
behind"). A process crash between save and commit, or a failed best-effort discard, leaves a `.staging-` object under the
vendor's own folder; ownership checks never accept it (S1), and the purge removes it by prefix.

## ADR-2: a leaked photo link dies when the admin resends; decisions already end every link

**What exists.** The photo-resume token is stateless HMAC, 30 days, not revocable (`lib/vendor-photo-resume-token.ts:23`).
It is issued by the registration email, the post-register success screen (#366) and every admin resend. A decision
already revokes every link permanently: the gate answers 409 and the photo page shows the dead-link state for
approved/rejected, and decisions are terminal. The gap is *before* a decision: a forwarded email works for 30 days,
and an admin resend does not kill the earlier links.

**Decision: generation rotation.**
- `vendorSubmissions.photoLinkGeneration` (number). Absent on every existing record and on new registrations, read as 0.
  `lib/vendor-photo-link-generation.ts` (reference in goldens): `storedPhotoLinkGeneration` (absent/null -> 0, a
  non-negative safe integer -> itself, anything else -> null = no token matches), `photoLinkIsCurrent(tokenGen, doc)`,
  `nextPhotoLinkGeneration(doc)` (stored + 1, unreadable -> 1). Pure, no imports.
- Token payload gains optional `g` (non-negative safe integer), signed like the rest. `mint` takes `generation?`
  (default 0) and OMITS `g` when 0, so a generation-0 token is shaped exactly as today (keys `e,n,u`, pinned by
  `contracts/checks/vendor-photo-resume/check-token-and-link.mjs:60`) and every link already emailed keeps working.
  `g` present but not a generation -> `malformed`. `verify` returns `generation` (absent -> 0). Mint throws `RangeError`
  on a bad generation. `mintVendorPhotoUploadUrl` passes `generation` through.
- `authoriseVendorUpload`: after the submission read, a generation mismatch returns the SAME 403 as every other dead link
  (checked before the locked 409, so a revoked link learns nothing about the decision); ok becomes
  `{ ok: true, generation }`, which the route passes to `vendorUploadSink` so a resend landing mid-upload also discards
  that upload (R6). `resolveVendorPhotoResumeState`: mismatch -> `{ kind: 'invalid' }`.
- `resend-photo-link`: secret check moves BEFORE any write (an unset secret must never revoke the old link without
  issuing a new one; 503 unchanged). Then ONE transaction: read, visibility, `decidePhotoLinkRotation(id, data)`
  (new, `lib/vendor-photo-link-eligibility.ts`: `decidePhotoLink` with `countOwnedProductPhotoPaths(id, ...)` exactly as
  today, then `{ ok: true, generation: next }`), and on ok `tx.update(ref, { photoLinkGeneration: next })`, nothing
  else. Mint the link for `next`. Refusal bodies and statuses unchanged (404, 409 rejected sentence, 409
  `{ code: 'submission-decided' }`, 409 full).
- Registration (`register/route.ts` via `withRegistrationUploadToken`, and the confirmation email) is unchanged:
  generation 0 for a new record.

**Vendor flow kept working.** A vendor holding the newest link uploads for its full 30 days (L8: 29 days ok, 30 days
refused); a vendor whose link expired asks SAOC, the admin resends, which also kills whatever leaked. The only behaviour
change a legitimate vendor can see: after an admin resend, the older email link and an open success screen stop
working, which is the point; the admin hands over the new link.

**Alternatives weighed.**
- *Shorter TTL once files are in / shorter TTL overall.* Rejected: logo and photos are optional (Brad, 4 Dec), so "the
  needed files are in" is undefined, and a shorter global TTL locks out legitimate late vendors (registrations run months
  ahead of the Sept 2027 show) while still doing nothing about a leak inside the window.
- *Single-use per file slot.* Rejected: breaks replacing a wrong photo on the success screen and replacing a logo or a
  bad proof scan, which the F7 overwrite decision protects; a leaked link could still fill every empty slot.
- *Revoke on decision.* Already true (terminal statuses, gate 409, page invalid); no change needed, pinned by L8 and
  the existing `--check gate` vectors.
- *Random stored secret per submission* (ADR of #366, alternative 2). Rejected again: breaks every link already emailed
  and needs a migration; the generation counter gives the same revocation with old links still valid at generation 0.

**Residual.** Rotation only helps once someone resends. A link leaked from a vendor with all three photos cannot be
rotated (resend refuses `full`) and stays usable for logo/photo replacement and proof of payment until it expires or
the submission is decided. If that matters, a separate admin "revoke photo link" action (same transaction, no new link)
is the follow-up; not built here (it is new admin UI).

## ADR-3: P3 (resend counts photo paths without ownership)

Already fixed on main by #366: `resend-photo-link/route.ts:58` uses `countOwnedProductPhotoPaths(id, ...)`, and the photo
page uses `ownedProductPhotoPath`. This spec keeps it: the count moves into `decidePhotoLinkRotation`, which calls the
same function with the path id (L7, R10). Tick the P3 off backlog line 226 when this merges.

## 4. Files the dev touches

New (port from `goldens/reference/`): `lib/vendor-upload-promote.ts`, `lib/vendor-upload-io.ts`,
`lib/vendor-photo-link-generation.ts`.
Changed: `lib/vendor-photo-resume-token.ts`, `lib/vendor-upload-gate.ts`, `lib/vendor-photo-resume-gate.ts`,
`lib/vendor-photo-link-eligibility.ts` (all four have full reference files), `lib/vendor-marketing-upload-handler.ts`,
`lib/vendor-proof-of-payment-handler.ts`, `lib/vendor-photo-resume-link.ts`,
`app/api/vendors/[id]/marketing-asset/route.ts`, `app/api/vendors/[id]/proof-of-payment/route.ts`,
`app/api/admin/vendors/[id]/resend-photo-link/route.ts` (see `goldens/reference/routes-and-handlers.diff`),
`types/index.ts` (add `photoLinkGeneration?: number` to `VendorSubmission`).
Tests: copy the three golden `*.test.mjs` byte for byte to `scripts/checks/regressions/` (A4-A6 `cmp` them).
Config: `.gitignore` (append `goldens/gitignore-unignore.txt`), `contracts/checks/live-write-guard/writers-registry.json`
(section 6). Docs: `docs/vendor-flow-fixes.md` (photo link: generation, resend revokes earlier links, decisions end
every link) and `docs/vendor-gated-registration-flow.md` (uploads staged, fields written in a transaction).

## 5. Existing checks that must change (cite this spec in the commit)

- `scripts/checks/regressions/vendor-upload-status-lock.test.mjs` (runs in CI's regression step): its fake Firestore needs
  `runTransaction` (tx.get/tx.update) and its fake Storage `move`/`delete`; "a decision made while the upload is in flight
  stops the save" now expects `409 { error: VENDOR_UPLOAD_LOCKED_ERROR }`, nothing at the real path, no staging object
  left, no field written (the old 202 was the lie ADR-1 removes). "still accepts the upload" counts the real object and one
  transactional update instead of `saved.length === 1` on the real path.
- `.agent/memory/project/specs/vendor-upload-token-gate/checks/check-upload-token-gate.mts:304` (W-resend): accept
  `decidePhotoLinkRotation(id,` as the owned count (it calls `countOwnedProductPhotoPaths(submissionId, ...)`); keep
  W-resend-old.
- `contracts/checks/vendor-photo-resume/check-static-wiring.mjs:93` ("route must not write to Firestore"): replace with
  "the route's only write is `tx.update` of `photoLinkGeneration` inside `runTransaction`". This check already has two
  unrelated FAILs on main (completion sentence, decidePhotoLink offer) and is run only by `vendor-flow-fixes/contract-f2.yaml`,
  so it is not in this contract.
- Not touched, already stale on main before this spec: `contracts/checks/vendor-photos-optional/check-upload-lock-agreement.test.mjs`
  (2 of 6 fail on main: anonymous 202 and a byte-freeze against origin/main from its own PR). No contract runs it.

## 6. Live-write guard (CI went red on #365 and #366 for this)

Both route-level tests build `new Request(..., { method: 'POST' })` and hand it to the imported handler in process.
`verify_no_ungated_writers.py` flags that as an unclassified writer the moment a contract runs the file. Add these two
entries to `contracts/checks/live-write-guard/writers-registry.json` (proven to bring the guard to `violations=0` on
main + this contract):

```json
"scripts/checks/regressions/vendor-upload-hardening-routes.test.mjs": {
 "class": "FAKE",
 "match": "'firebase-admin/firestore': \\{ getFirestore: \\(\\) => db, FieldValue: \\{\\} \\}",
 "note": "firebase-admin/firestore, firebase-admin/storage, lib/firebase-admin, next/server and the admin session are stubbed modules inside the test's own TS loader; the POST Request objects are handed straight to the imported route handlers in process (http://localhost is never fetched); Firestore and Storage are in-memory maps",
 "target": "in-memory fakes only"
},
"scripts/checks/regressions/vendor-upload-status-lock.test.mjs": {
 "class": "FAKE",
 "match": "'firebase-admin/firestore': \\{\\s*getFirestore: \\(\\) => \\(\\{",
 "note": "firebase-admin/firestore, firebase-admin/storage, lib/firebase-admin and next/server are stubbed modules inside the test's own TS loader; the POST Request objects are handed straight to the imported route handlers in process (http://localhost is never fetched); Firestore and Storage are in-memory objects",
 "target": "in-memory fakes only"
}
```

If the dev rewrites the status-lock fake, re-check that its `match` still hits. No test writes live data: every token
is minted in-test with a fixed test secret, every Firebase module is a stub.

## 7. Negative verification (goldens seen to fail)

- Refused commit that does not delete staging: S3, S4, S5 fail. Handler answering 202 after a refused commit: S3, S5
  fail. Promote before the commit: 7 of 11 fail.
- Gate without the generation check: L5, L8 fail. `g` always written into the payload: L1 fails.
- Commit transaction without the generation predicate: R6 x2 fail. Resend minting a generation-0 link: R7 fails.
  Route keeping the status-aware `submissionExists` (main's blind 202): R2 fails.
- Unignore check on main: FAIL listing all 14 paths.

## 8. Risks

- `pnpm exec tsc` will flag any other caller relying on `VendorUploadAccess` being exactly `{ ok: true }` or on
  `updateSubmission` returning `void`; there is none on main (only the two routes).
- Storage `move` is copy + delete inside GCS; a failure after commit leaves the field pointing at the previous object
  (or none, on a first upload) and the vendor sees an error and retries. S10 pins that the staging object is discarded.
- Precedence change on resend: with the secret unset, a missing or decided submission now gets 503 instead of 404/409.
  Admin-only, and with the secret unset no link could be redeemed anyway.
- Firestore cost: one extra transaction per upload and per resend; no new index, no scheduled job (free tier unaffected).

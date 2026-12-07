# ADR: every public vendor upload proves the vendor's photo link (vendor-upload-token-gate)

Date: 2026-12-07. Base: origin/main 45cc6c6c0. Status: accepted for implementation.

## 1. How it works today (main 45cc6c6c0)

- `POST /api/vendors/[id]/marketing-asset` (`app/api/vendors/[id]/marketing-asset/route.ts:63-162`) and
  `POST /api/vendors/[id]/proof-of-payment` (`app/api/vendors/[id]/proof-of-payment/route.ts:72-170`)
  take no credential at all. The only inputs are the URL id and the JSON body. Order: per-IP rate limit
  (`:79-96` / `:88-105`), streamed body cap (`:100-109`), bucket configured (`:111-117`), then
  `getFirestore(initAdmin())` (`:119` / `:128`) and `uploadable(id)` = auto-id shape, exists, visible to
  this host's environment, `!isUploadLockedStatus(status)` (`:125-133` / `:134-142`). An uploadable id
  gets its file stored and its path fields overwritten; every other id gets the identical blind 202
  (`lib/vendor-marketing-upload-handler.ts:137-149`, `lib/vendor-proof-of-payment-handler.ts:130-142`).
- The photo-resume token is checked by the page only: `app/(nos)/national-show/vendors/photos/page.tsx:46-60`
  reads `?token=`, `lib/vendor-photo-resume-gate.ts:37-52` verifies it, and the page renders
  `VendorPhotoResumeUploads` with the submission id only (`page.tsx:87-91`). The upload widget sends
  `{assetSlot, fileName, mimeType, sizeBytes, fileBase64}` and no token
  (`components/vendors/VendorMarketingUploadField.tsx:61-71`).
- The token: `lib/vendor-photo-resume-token.ts`. Stateless HMAC-SHA256, not stored and not hashed in
  Firestore. Shape `base64url({u: id, e: expiryMs, n: 128-bit nonce}).hex` (`:13-17`, `:56-68`),
  signed with `VENDOR_STAND_PAYMENT_TOKEN_SECRET` under the domain prefix `vendor-photo-resume:v1:`
  (`:26`, `:50-54`), so a stand-payment token (payload key `s`) never parses as one. Verify: exact
  64-hex shape, `constantTimeEqual` (`lib/recovery-token.ts`) of the signature, then expiry
  (`:116-141`). TTL 30 days (`:23`). Not single-use, not revocable.
- Issued at two places: the registration-received email (`lib/vendor-registration-confirmation.ts:47-56`,
  called from `app/api/vendors/register/route.ts:198`) and the admin "resend photo link"
  (`app/api/admin/vendors/[id]/resend-photo-link/route.ts:96-103`). Link: `?token=` on the photo page
  (`lib/vendor-photo-resume-link.ts:12-15`).
- Post-register success screen: `components/vendors/VendorRegisterSuccess.tsx:30-45` renders four upload
  fields with `descriptor.id` only. The registration session cookie is single-use and deleted on the
  201 (`app/api/vendors/register/route.ts:224-229`); the 201 body is exactly `{ success, id }`
  (`lib/vendor-registration-handler.ts:131`).
- Proof of payment has NO client caller on main (no component, page or email references the route;
  stand payment is online via `/api/vendors/stand-payment/initiate`). It is an orphan public write.
- Regression found: bef9927dc (4 Dec, "upload endpoint answers anonymous callers blind; truthful 409
  only with the photo link") is an ancestor of main, but its route, handler and component edits are
  absent on main: a later merge resolution dropped them (`git log --full-history` shows only merge
  commits touching the route after it). Its `resumeToken` body field, `holdsLink`, 409 and staged
  promote-in-transaction are all gone.

### Is the submission id public?

- `lib/vendor-listing.ts:40-41`: listing `_id` is `vendorNursery-<submissionId>`; `sanity/queries.ts:551-565`
  projects `_id` for the public showcase.
- `sanity/lib/client.ts:17-28`: the site's read client has no `token`, `useCdn: true`. Sanity serves a
  tokenless read only from a public dataset, and the public vendors page renders from that client, so
  the dataset is publicly readable (proven by the code path working without a token, not by reading
  the Sanity project ACL). projectId and dataset are `NEXT_PUBLIC_*`, so anyone can query
  `*[_type=="vendorNursery"]{_id}` directly.
- Only approved, paid, live vendors are published (`listingRefusal` on PR #365), and approved is
  upload-locked, so today the published ids cannot be written. The id is also shown as the
  "confirmation reference" to quote in correspondence (`VendorRegisterSuccess.tsx:19-21`), i.e. it was
  designed as a reference number, not a secret. Treat it as public.

### Exposure

Anyone holding a pending (or status-less) vendor's id can overwrite that vendor's logo, product photos
or proof-of-payment object and its path fields. Locked statuses refuse. The chain to a published logo
reopens the moment any status returns to pending.

## 2. Decision

Every public vendor upload route verifies the photo-resume token bound to the URL id, before any
Firestore or Storage access, through one pure gate `lib/vendor-upload-gate.ts` (`authoriseVendorUpload`,
reference in `goldens/reference/vendor-upload-gate.ts`).

| Request | Answer | Submission read |
|---|---|---|
| no token, empty, non-string, malformed, wrong secret, tampered, expired, another vendor's token, stand-payment token, secret unset | 403 `{ error: VENDOR_UPLOAD_REFUSED_ERROR }`, byte-identical for all, for every id | none |
| valid token for this id, submission missing or not visible to this host | same 403 | one |
| valid token, status approved or rejected | 409 `{ error: 'This submission is no longer accepting uploads.' }` | one |
| valid token, any other status | existing handler, unchanged (202, file stored; handler's own re-check before save stays) | one, plus the handler's |

Route order (both routes): rate limit (unchanged, first) -> body cap and parse (413/400 unchanged) ->
bucket configured (500 unchanged) -> `authoriseVendorUpload({ token: body.resumeToken, pathId: id,
secret: getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET'), now }, { loadSubmission })` -> handler.
`getFirestore(initAdmin())` moves INSIDE `loadSubmission` and the handler deps (lazy), never above the
gate. `loadSubmission` keeps the existing `isFirestoreAutoId` shortcut and the
`formRecordVisibleToRequest` environment filter. The handlers and their old checks are untouched.

Transport: JSON body field `resumeToken` (the bef9927dc shape). Secret: the existing
`VENDOR_STAND_PAYMENT_TOKEN_SECRET`; no new secret (two-bundle rule).

Flows kept working:
- Photo page: `page.tsx` passes `resumeToken={token}` to `VendorPhotoResumeUploads`, which passes it to
  each `VendorMarketingUploadField`; the field's `resumeToken: string` prop is REQUIRED so tsc refuses
  any caller that forgets it, and the fetch body carries it.
- Post-register success screen: the register route returns
  `withRegistrationUploadToken(result, getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET'), now)`: a 201 gains
  `resumeToken` (fresh 30-day photo-resume token for the new id); every other result and an unset secret
  are unchanged. `describeVendorRegistrationResponse` copies `resumeToken` into the success descriptor
  only when the body has a string one (no key otherwise). `VendorRegisterSuccess` passes
  `descriptor.resumeToken ?? ''` to all four fields. The handler stays exactly `{ success, id }`.
- Payment page: does not upload on main (stand payment is the Ozow/PayFast redirect). Proof of payment is
  gated the same way; a pending vendor's only credential is the photo link, which is what it would use.
- Admin: unaffected (admin routes are separate and session-gated).

Refusal reveals nothing: the 403 is decided from the token alone, before any read, so its status, body
and headers are the same for every id, existing or not, decided or not. The 409 goes only to a holder of
that submission's valid link, who already knows the id exists.

Wording (no invention): the 403 reuses the photo page's invalid-link sentence verbatim; the 409 reuses
bef9927dc's `MARKETING_ASSET_NOT_ACCEPTING_ERROR`. The client widget still shows its existing
"Upload failed. Please try again." for any non-2xx.

### P3: resend-photo-link counts only the vendor's own photos

`countOwnedProductPhotoPaths(submissionId, [p1, p2, p3])` in `lib/vendor-product-photos.ts` (reference
in `goldens/reference/vendor-product-photos.owned.ts`): slot N counts only when its path is exactly
`vendor-marketing/<id>/product-photo-N.<jpg|png|webp>`. `resend-photo-link/route.ts:58` calls it with the
path `id`; `lib/vendor-photo-resume-gate.ts:55-58` uses the same rule (via `ownedProductPhotoPath`) so a
slot holding a foreign path is offered for upload, not counted. `countProductPhotoPaths` stays for its
other callers (validators, admin table) and is out of scope.

## 3. Alternatives weighed

1. **Blind 202 for every token failure** (bef9927dc's literal anonymous answer). Rejected: with uploads now
   requiring a token, a 202 to a vendor whose 30-day link expired tells them "Uploaded." while nothing
   was stored, the exact lie bef9927dc's 409 was added to stop. A token-only 403 leaks nothing more,
   because it is computed before the id is ever read.
2. **New stored per-submission upload secret** (random value, sha256 hash in the submission, constant-time
   compare, revocable, rotated on decision). Rejected for this fix: needs a Firestore field and a write
   at registration, a migration for every pending vendor, and breaks every photo link already emailed.
   The HMAC token already gives constant-time verification, expiry and id binding; the status lock
   already ends its usefulness at decision. Revocation is the gap it would close (see risks).
3. **httpOnly cookie set on the register 201** (no token in JS). Rejected: the photo page's credential is a
   `?token=` link, so the route would need two transports; cookies are not id-scoped, and a cookie sent
   cross-site needs SameSite reasoning a body field does not.
4. **Delete the proof-of-payment route** (no caller). Not chosen here: deleting a public route is a product
   call (office EFT path); gating it costs one shared call. Recommend retiring it in a follow-up.

## 4. Risks

- A leaked photo link (forwarded email) lets its holder replace that vendor's files for up to 30 days,
  until the submission is decided. Same exposure as the link today, now bounded to the link holder
  instead of anyone with the id. Revocation needs alternative 2.
- `VENDOR_STAND_PAYMENT_TOKEN_SECRET` unset fails closed for all uploads (403) and the success screen
  fields fail; the email link is already omitted in that case. Logged once per request like the page.
- Two older contract checks assert the handler-level blind 202 without a token
  (`contracts/checks/vendor-gated-registration-flow-m2/check-marketing-upload-handler-existence-blind.mjs`,
  `contracts/checks/vendor-f7-payment-path/check-nonenumerable-existence.mjs`). They stay green because the
  gate is in the route, not the handler; they now describe post-gate behaviour only.
- `check-zero-authorization-meaning.mjs` pins the HANDLER's 201 keys `[id, success]`; the token is added by
  the route, so it stays green. The F5 "zero authorization meaning" rule is deliberately superseded at the
  route boundary: the 201 now carries an upload capability for the submission it just created.
- bef9927dc's staged promote-in-transaction is still lost; the handler's `stillUploadable` re-check
  narrows but does not close the decide-mid-upload race. Out of scope; flag to the lead.

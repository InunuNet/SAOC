# Vendor registration, round 1

## F1 -- tables and chairs on the order

Tables are R400 and chairs R80 (Lee-Ann's vendor form, 9 Dec 2026). One pure function,
`priceVendorOrder` in `lib/vendor-order-pricing.ts`, prices the order in integer cents. The
registration form's live total and the stand-payment charge both run it, so the total the vendor
sees is the total Ozow charges.

- Counts are whole numbers from 0 to 50 (`VENDOR_EXTRA_ITEM_MAX_COUNT`, an engineering ceiling).
- `resolveVendorOrderCharge` (`lib/vendor-order-charge.ts`) prices from the stored submission.
- Initiate refuses with 409 when the client's `expectedAmountCents` is not the current total.
- Details: `docs/vendor-stand-payment-settlement.md`, "Vendor round 1 F1".

## F4 -- the stepped registration form (restructured 10 Dec)

The form is "Before you start" plus 11 numbered steps, or 12 when a food category is ticked, in
this order: Your business, Address, What you will sell, Contact people, Your stand, Power water
and gas, Staff set-up and pack-up, Your show listing, On the day, Food (food vendors only), Check
your answers, Agree and send (`lib/vendor-register-steps.ts`). The progress line reads "Step n of
11" (or 12) with the step name; the welcome page reads "Before you start". Each step has one
"Save and continue" button ("Start" on the welcome page, "Submit registration" on the last), and
Back is a text link at the top. Focus moves to the step heading. A failed submit jumps to the
earliest step with an error. Lee-Ann's headings, notes, declaration and terms are verbatim and
only moved to the step where their questions live (`copy-blocks.golden.json`, `page` per section;
"Business address" is our own heading). Vendor-facing text says "stand".

| Step | Sections |
|------|----------|
| Before you start | Her agreement intro, shown in full, plus three plain helper lines |
| Your business | Vendor & business details (identity, VAT) |
| Address | Business address (country, physical, postal) |
| What you will sell | Vendor category & products (with the permit fields) |
| Contact people | Contacts |
| Your stand | Stand requirements, Tables, chairs & display equipment |
| Power, water and gas | Electricity & water, Gas and oil cooking & heat-producing equipment |
| Staff, set-up and pack-up | Staff & exhibitor passes, Vehicles, delivery & loading, Storage & security |
| Your show listing | Marketing & programme listing, Online presence |
| On the day | Waste, cleaning and environmental impacts, Payment methods you offer at your stand, Insurance |
| Food | Food vendors (skipped unless a food category is ticked) |
| Check your answers | Every answered field by step, each with Change |
| Agree and send | Confirmation of booking, Vendor declaration, Terms and conditions (scroll box), terms checkbox, Vendor / Authorised Representative, payment reference, order summary, Submit |

Behaviour worth knowing:

- **Drafts.** `DRAFT_VERSION` is 4. A v3 (seven-page) or older draft keeps every field and
  reopens on "Before you start"; any other version is dropped. The terms acceptance is never
  restored.
- **Error routing.** Electrical and gas cell errors route to Power, water and gas; vehicle cell
  errors to Staff, set-up and pack-up.
- **Scroll boxes.** The terms box is a focusable region (role, tabindex, aria-labelledby). It
  tracks no scroll position, so the terms checkbox is never disabled.
- **Preselected size.** `VendorRegisterForm` takes `initialBoothSize`. The register page maps the
  application's `indicativeBoothCount` (1, 2, 3) to single, double, triple; a restored draft wins.
- **Code layout.** `VendorBoothFieldset.tsx` exports the stand-size radio and `VendorVehicleFields`
  (legacy checks A31 and A32 grep this file). Position, tables and chairs, insurance and the payment
  reference are exports of their existing fieldsets. `VendorDeclarationFieldset.tsx` now exports
  `VendorDeclarationList` and `VendorSignatureBlock`.

Legacy checks: `check-table-chair-charge-disclosure`, `check-declaration-and-cancellation-copy`,
`check-bio-word-count-boundaries` and `check-vendor-table-present-in-doc` pass unchanged.
`check-fieldset-maxlength-values`, `check-aria-required-backed`, `check-keyboard-focus-structural`,
`check-fieldset-render-completeness` and `check-booth-fieldset-no-invented-rand-figure` were already
failing before F4 (stale field keys, an imported options constant, a renamed export); F4 does not
change their result and they are left for a separate cleanup.

## F5 -- vehicles and set-up slots (Logistics page)

The Logistics page replaces the seven fixed registration inputs, the "other vehicle" text field and
the load-in text field with a set-up choice and a repeating vehicle table.

- **Set-up day and slot.** `setupDay` is one of Tuesday 21, Wednesday 22 or Thursday 23 September
  2027. `setupSlot` is a one-hour slot: 09:00 to 15:00 on Tuesday and Wednesday (7 slots), 09:00 to
  11:00 on Thursday (3 slots). Both are optional. The slot list follows the day, is disabled until a
  day is chosen, and a slot the new day does not offer is cleared. The list lives in
  `lib/vendor-setup-slots.ts`; `setupChoiceErrors` is shared by the client and the server.
- **Vehicles.** Up to 10 rows of registration number (max 30), vehicle type (car, SUV / bakkie,
  panel van, delivery van, truck, trailer, other) and, for "other", a description (max 100). The
  form starts with one empty row; blank rows are dropped from the payload. Rules live in
  `lib/vendor-vehicles.ts`. Validator messages start with a bare cell key (`registrationNumber`,
  `vehicleType`, `vehicleTypeOther`) that error placement routes to the `vehicles` table.
- **Stored shape.** `vehicles: [{ registrationNumber, vehicleType, vehicleTypeOther | null }]`,
  plus `setupDay` and `setupSlot`. Pack-up (`loadOutSlot`) stays a text field until round 2.
- **Legacy fields.** The seven `*RegistrationNumber` fields, `otherVehicleDescription` and
  `loadInSlot` are deprecated in place: the server still accepts and length-checks them, but the form
  no longer sends them. `vehiclesForDisplay()` reads `vehicles` and falls back to the legacy fields,
  so old submissions show in the admin detail (and the CSV in F7) as rows.
- **Draft.** Still version 2. A stored `vehicles` value must be rows of three strings, otherwise it
  is dropped.

Legacy checks touched: `check-fieldset-maxlength-values` (loadInSlot no longer a field; it was
already failing before F4) and `check-booth-fieldset-no-invented-rand-figure` (A31, already failing
since F4) are unchanged in result. `vendor-f4-submissions-model/check-full-round-trip` passes.
`vendor-f8-approval-email/check-full-logistics-render` does not load in this tree
(`lib/secrets` import) and is unchanged by F5.

## F2: automatic stand payment link on submit

A full vendor registration submit now approves itself and sends the vendor their stand payment link. Only the initial application (the short form) still needs admin approval (Brad, 9 Dec 2026).

### What POST /api/vendors/register does

1. The single-use registration token is claimed (unchanged). This is the idempotency guard: a replayed request is refused before the handler runs, so a vendor never gets two links from one registration.
2. The handler validates, then allocates the submission id (`allocateSubmissionId`).
3. It mints the stand payment link for that id (`issuePaymentLink`, SEC-22 record plus URL). An unset `VENDOR_STAND_PAYMENT_TOKEN_SECRET`, or a throwing mint, gives no link; the submission is still saved.
4. One `create()` writes the submission with `status: 'approved'`, `approvalSource: 'automatic-on-submit'`, `approvedAt: now` and the link record. The link is recorded before it is emailed.
5. After the commit, in order: confirmation email, payment-link email, admin notice. Each is wrapped in `deliverConfirmationEmailAfterCommit`, so none can change the 201 response.
6. If no link email went out (no link, or the send failed), `standPaymentLinkEmailFailedAt` is set on the submission and the admin table shows "Payment link email not sent".

No retries happen inside the request. Recovery is the admin "Get new payment link" action (resend route), which mints a new link, emails it and clears `standPaymentLinkEmailFailedAt`. Status, resend and revoke remain available in admin.

### Fields added to `vendorSubmissions`

| Field | Meaning |
|-------|---------|
| `approvalSource` | `'automatic-on-submit'` for this flow; absent on admin-approved rows |
| `approvedAt` | When the automatic approval was written |
| `standPaymentLinkEmailFailedAt` | Set when the payment link email was not sent; cleared by "Get new payment link" |

### Checks changed or updated

- `lib/vendor-registration-handler.test.ts` (new, L1 to L8 plus ordering cases), in the CI step "Vendor registration steps".
- Updated for the new handler deps and `status: 'approved'`: `vendor-f4-submissions-model/check-full-round-trip.mjs`, `check-status-cannot-be-forged.mjs`; `vendor-f5-register-route/check-commit-before-email.mjs`, `check-no-pii-in-logs.mjs`, `check-rate-limit-shields-write.mjs`, `check-zero-authorization-meaning.mjs`; `vendor-gated-registration-flow-m2/check-vendor-category-other-not-persisted.mjs` (also repaired its stale phone fixtures); `vendor-photo-resume/check-static-wiring.mjs`.
- Not run (needs a dev server or browser): `vendor-form-client-validation-gate-f1/check-valid-submit-posts.mjs` and `vendor-f5-register-route/check-env-scrub-effective.mjs`.
- Known failing before this change and out of F2's scope: `vendor-photos-optional/check-photo-count-rule.mjs` (its fixture paths are not owned-path shaped).

## F6 -- logo and photos uploaded on the Marketing page

The optional logo and up to three product photos are now chosen on the Marketing page, before
the form is submitted, instead of on the thank-you page afterwards.

- **Staging.** `POST /api/vendors/register/marketing-asset` stores one file under
  `vendor-marketing-staging/<applicationId>/<slot>.<32 hex>.<ext>` and returns `{ ref }`, the
  last path segment only. The vendor must hold the HttpOnly `vendor_registration_session` cookie
  for an approved, unconsumed application of the same code generation and environment; every
  failure is the same generic 403. Guard order: environment, durable rate limit (30 an hour),
  bounded body, session, application, type/size/content sniff, 24-object cap per application,
  create-only write (`ifGenerationMatch: 0`). The extension comes from the sniffed MIME type,
  never from the file name.
- **Promotion (ADR-4).** The form posts `marketingAssets: { slot: ref }`. Refs are validated
  against `^(logo|product-photo-[123])\.[0-9a-f]{32}\.(jpg|png|webp)$` and their slot prefix
  before anything is read. The register handler allocates the submission id, copies each staged
  object to `vendor-marketing/<submissionId>/<ref>` (create-only), merges the path and
  `uploadedAt` fields into the single submission document, and writes once. If the write fails,
  the promoted copies are deleted. The staging prefix is cleared after a 201.
- **Draft.** The local draft keeps `{ ref, fileName }` per slot and re-checks both on restore.
- **Removed from the post-submit flow.** The thank-you page has no uploads, the 201 carries no
  `resumeToken`, and the confirmation email has no "Upload your product photos" button. The
  legacy `/national-show/vendors/photos` resume page and its routes were removed in F8 (below).
- **Component.** `VendorStagedMarketingAssetField` is a new component; `VendorMarketingUploadField`
  was deleted in F8 with the resume page that used it.

### Checks changed or retired

- `vendor-register-p2-f1/check-completion-state.mjs`: slot assertions now read the Marketing
  fieldset (the slots moved there); still asserts no completion gate.
- `vendor-photo-resume/check-static-wiring.mjs` section 4: inverted, the email and sender must
  no longer mint or carry a photo link.
- `live-beta-split/review-fixes.test.ts`: the two photo-link host tests are replaced by one
  asserting the confirmation email carries no photo link.
- `email-shell/fixtures.mts`: dropped the removed `photoUploadUrl` prop.

## F7 -- admin vendor registrations CSV export

`GET /api/admin/vendors/export-csv` downloads every vendor registration of the current
environment as `vendor-registrations.csv`. The admin Vendors page shows a "Download CSV" link to
it, only to a session that holds both capabilities.

- **Access.** The session must pass `getAdminSession()` (401 for no or an invalid session, 403 for
  any other refusal) and hold both `review-vendor-applications` and `export-buyer-data`, else 403.
  An unknown environment is refused with 403 before any Firestore read. The export is personal
  data (POPIA), the same posture as the buyer export.
- **Rows.** `vendorSubmissions` visible in this environment (`formRecordVisibleIn`), oldest first,
  each joined with its `vendorStandOrders/{id}` when that order is visible in the same
  environment (`paymentRecordVisibleIn`). Read server-side with the Admin SDK only.
- **Columns.** 83, in the order of `goldens/csv-columns.golden.json`. Vehicles come from
  `vehiclesForDisplay` (the `vehicles` array, or the seven legacy fields), so old and new
  registrations read the same. The stand, tables, chairs and total amounts come from
  `priceVendorOrder` at the current stand prices; `paymentStatus`, `amountPaid` and `paidAt` come
  from the stand order (`not started` when there is none). Slug labels are shared with the admin
  detail through `lib/vendor-submission-labels.ts`.
- **Safety.** Every cell goes through `csvField()`: a leading `=`, `+`, `-`, `@`, tab or carriage
  return gets a single quote, then RFC 4180 quoting. The body starts with a byte order mark.
  Every response, refusals included, carries `Cache-Control: no-store`; success is
  `text/csv; charset=utf-8` with `Content-Disposition: attachment`. A failed read answers a generic
  500 and logs the exception type only. No row content, name or email is ever logged.
- **Code.** `lib/vendor-submissions-csv.ts` (pure builder and `handleVendorSubmissionsExport`),
  its test `lib/vendor-submissions-csv.test.ts`, and the thin route.

## F8 -- the post-submit photo page and its link email are retired

Photos are chosen on the Marketing page (F6), so nothing is uploaded after submit any more.
F8 removes the page, the routes, the link and the admin control built for that flow.

### Deleted

- Page and routes: `/national-show/vendors/photos`, `POST /api/vendors/[id]/marketing-asset`,
  `POST /api/vendors/[id]/proof-of-payment`, `POST /api/admin/vendors/[id]/resend-photo-link`.
  The staged route `POST /api/vendors/register/marketing-asset` (F6) is the only upload route left.
- Libraries: `vendor-photo-resume-{token,link,gate,progress}`, `vendor-photo-link-{generation,eligibility}`,
  `vendor-upload-{gate,io,lock}`, `vendor-marketing-upload-{handler,rate-limit}`,
  `vendor-proof-of-payment-handler`, `vendor-payment-rate-limit`.
- Components: `VendorPhotoResumeUploads`, `VendorPhotoLinkControl` (the admin "photo link" button),
  `VendorMarketingUploadField`. The admin review table no longer fetches or shows a photo link.
- Route manifests and the `vendors-photos` hero entry no longer list the page.

### Kept on purpose (follow-up)

`lib/vendor-upload-promote.ts` (F6 uses `REVISION_PATTERN`), `planMarketingAssetUpload`,
`planProofOfPaymentUpload` and `lib/vendor-payment.ts` have no runtime caller now but are still
pinned by legacy checks. Removing them needs those checks retired first. Stored
`photoLinkGeneration`, `proofOfPayment*` and path fields are untouched, so old records still read.

### Checks retired (subject deleted)

- `vendor-photo-resume/*` (5 scripts; `vendor-flow-fixes` F2 A1-A4 and A6).
- `vendor-f7-payment-path`: `check-no-pii-in-logs`, `check-nonenumerable-existence`,
  `check-overwrite-semantics`, `check-public-proof-of-payment-route-wiring`,
  `check-rate-limit-decision-wrapper`, `check-rate-limit-shields-handler-calls` and the typecheck
  fixture (contract A2, A10, A11, A13-A16).
- `vendor-gated-registration-flow-m2/check-marketing-upload-handler-existence-blind.mjs` (A34),
  `vendor-photos-optional/*`, `vendor-register-p2-f1/check-completion-state.mjs`,
  `public-endpoint-hardening/check-vendor-upload-id-shape.test.mjs`, and the four
  `scripts/checks/regressions/vendor-{upload-promote,photo-link-lifetime,upload-hardening-routes,upload-status-lock}`
  tests with the `vendor-upload-hardening` and `vendor-upload-token-gate` assertions that pinned them.
- `security-hardening` A10 (`uploadwiring`) and `nos-site-split` A14 (the confirmation email carries
  no link, so there is nothing to check).
- Edited, not retired: `check-streamed-body-cap*.test.mjs` and `security-hardening xffwiring` now list the
  staged route; `token-canonicality` drops the resume token; `by-id-env.test.ts` asserts the staged route's
  environment scoping.
- `nos-naming-theme` allowlist gains two entries for Lee-Ann's verbatim agreement and insurance text (F4).

## 10 Dec usability redesign (Brad mandate)

Source: `scratch/vendor-usability-decisions-2026-12-10.md` and the designer report of the same date.

### Old to new field map

| Old | New |
|-----|-----|
| `paymentReference` box on the review page | Removed from the form. The server still accepts and validates it; an error on it shows in the summary only. |
| Draft in `sessionStorage`, version 2 | Draft in `localStorage`, version 3 with `savedAt`; expires after 30 days; v2 and v1 drafts still load. |
| Review page started at "Confirmation of booking" | Starts with "Check your answers": every answered field by page, each page with a Change button. |
| A 403 on submit showed an error banner | Shows the re-entry panel; answers are kept and the submit is resent after the code is re-verified. |
| Photo over 5 MB failed after upload | Refused in the browser first with a plain message. |
| Optional questions unmarked | Every non-review step says "Questions marked (optional) can be left blank." |
| Stand payment: price change silent | Plain notice when the price changed; Pay Now explains the Ozow redirect. |
| Apply thank-you box | Takes focus, 16px text, and mentions the confirmation email and spam folder. |

Wording of the declaration and the terms is unchanged.

### Batch 2 and 3 changes, with the old to new field map

Every state key keeps its name, type and server validation. Only where a question is asked changed.

| Old | New |
|---|---|
| `country` (free combobox) | `country` with a "Based in South Africa?" Yes/No; No reveals the combobox. Aliases (RSA, SA) resolve. |
| `gasEquipmentEntries` shown only for some vendors | Asked of every vendor (`isGasEquipmentApplicable()` is always true). |
| Contact name, email, cell, categories, trading name typed again | Prefilled from the application (`initialAnswers`); stand size already opened on the application's choice. |
| Approval link filled the form, then asked for the code | The link auto-verifies once ("Checking your code..."), through the same rate-limited verify endpoint. |
| `paymentReference` asked on the form | Not asked; set from the gateway reference when the payment settles and the field is empty. |
| Sticky total bar | Removed; the total shows on the stand step and on Check your answers. |
| Error banner listed errors | Each error that names a field is a link that moves focus to that field. |

### paymentUrl in the 201 body (reverses the old L1 rule)

The old rule said the register response never contains the payment link. It now carries
`paymentUrl` when a link was minted. The submitter has already proved they own the inbox with the
emailed code, and it is the same single link that was stored and emailed (one mint, one email), so
showing it gives no one new access. It is never logged and never sent to analytics: the route logs
only error names, and the client analytics event for this form carries the form name alone.

### Not in this change

The restructure into steps with a "Before you start" page, slot hour chips and selects instead of
number boxes are the next pieces (see the PR body).

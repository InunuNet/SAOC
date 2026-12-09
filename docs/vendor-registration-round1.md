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

## F4 -- the seven-page registration form

The registration form is seven pages, in this order: Business details, Contacts, Stand, Logistics,
Marketing, Compliance, Review and submit (`lib/vendor-register-steps.ts`). The progress list shows
"Step n of 7". Each page holds headed sections (`components/vendors/VendorSection.tsx`): an h3,
then Lee-Ann's note for the section as the first element, one paragraph per paragraph of her text,
then the fields. All copy comes from `copy-blocks.golden.json`; vendor-facing text says "stand".

| Page | Sections |
|------|----------|
| Business details | Agreement intro (scroll box), Vendor & business details, Vendor category & products (with the permit fields) |
| Contacts | Contacts |
| Stand | Stand requirements (size with price, position), Tables, chairs & display equipment, Electricity & water |
| Logistics | Staff & exhibitor passes, Vehicles, delivery & loading, Storage & security |
| Marketing | Marketing & programme listing, Online presence (website and social handles) |
| Compliance | Waste, cleaning and environmental impacts, Customer payment methods, Insurance, Food vendors (food retailers only), Gas and oil cooking & heat-producing equipment (gas gate) |
| Review and submit | Confirmation of booking, Vendor declaration, Terms and conditions (scroll box), terms checkbox, Vendor / Authorised Representative, payment reference, order summary, Submit |

Behaviour worth knowing:

- **Drafts.** `DRAFT_VERSION` is 2. A v1 draft (four pages) reopens on page 1 with its fields kept;
  any other version is dropped. The terms acceptance is never restored.
- **Error routing.** Electrical-equipment cell errors route to Stand; gas-equipment cell errors
  route to Compliance.
- **Scroll boxes.** The agreement intro and the terms box are focusable regions (role, tabindex,
  aria-labelledby). They track no scroll position, so the terms checkbox is never disabled.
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

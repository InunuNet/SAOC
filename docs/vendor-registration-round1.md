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

# Vendor registration round 1, F3: application stand size

The first vendor application page (`components/vendors/VendorApplyForm.tsx`) no longer asks for
"Indicative number of stands" in a number box. It asks for **Stand size required** as a radio
group: Single, Double or Triple, each showing its size and its price.

- **Stored field unchanged.** `indicativeBoothCount` is still the number 1, 2 or 3 (ADR-8). The
  form posts `Number('2')`. No migration; old applications render as before.
- **Prices come from the server.** `app/(nos)/national-show/vendors/apply/page.tsx` calls
  `resolveVendorStandPriceQuotes(new Date())` (null on any failure, logged without PII) and passes
  the quotes to the form as `standPrices`. The client never holds a price. With no quotes the
  sizes show without prices.
- **One list of options.** `lib/vendor-stand-size-options.ts` holds the three labels. The
  registration form (`single`/`double`/`triple`) and the application form (`1`/`2`/`3`) both map
  from it, so the labels cannot drift.
- **Validation.** The server rule is unchanged and authoritative (`validateVendorApplicationInput`
  accepts exactly 1..3). The client message for an empty choice is "Choose a stand size." and the
  field label is "Stand size". `VendorRadioGroupField` takes an optional `error` prop so the apply
  form can show its own field errors (the registration form still uses the error context).
- **Admin.** The application drawer, card and detail row show the size label (for example
  "2 Stands (Double) – 5m x 3m") under "Stand size". The narrow table column shows "Single",
  "Double" or "Triple". A stored value outside 1..3 is shown as its number.
- **Registration prefill** (`initialBoothSize` from the application) is F4.

Tests: `components/vendors/VendorApplyForm.standSize.test.ts`,
`lib/vendor-apply-form-validation.test.ts`, `lib/vendor-input-validation.test.ts`.

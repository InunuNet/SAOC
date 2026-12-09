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

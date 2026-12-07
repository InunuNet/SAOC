# Vendor listing (National Show vendors page)

A vendor appears on `/national-show/vendors` once the committee has approved them and they have paid. The listing carries the name, country, website, the bio from the registration form and the uploaded logo.

## When a vendor is listed

`lib/vendor-listing.ts` `listingRefusal()` is the only place the rule lives. A vendor is listed when all three hold:

- the registration is a live record (`deployEnv === 'live'`). Beta and unstamped records are test records and never reach Sanity, because live and beta share one Sanity dataset;
- the status is `approved`;
- the vendor is paid: `paymentReceived === true` on the submission. The stand-payment notification sets it in the same transaction that marks the stand order paid, and the office EFT path sets it from the admin payment form.

Listing consent (`marketingPermission` is `full` or `listing-only`) is checked after that. Without it the admin must confirm.

## How a listing is published

- **Automatically on payment.** `lib/vendor-stand-payment-notification.ts` (shared by `/api/vendors/stand-payment/ozow-itn` and `/payfast-itn`) records the vendor id inside its settlement transaction, only for a live order that this delivery flips to paid. After the transaction commits it calls `runListingSyncAfterCommit()` (`lib/vendor-listing-sync.ts`) beside the payment emails. That wrapper never rejects and gives up after 5 seconds, so the listing never fails, blocks or rolls back a payment. A replayed notification finds the order already paid and publishes nothing. A vendor without listing consent is not published automatically.
- **Publish to listing** in the vendor drawer does the same for one vendor. It refuses an unpaid vendor with "Not listed: payment has not been received. The listing publishes when the vendor pays." Use it after recording an office EFT payment, or when the automatic publish timed out.
- **Refresh listing** re-copies the name, country, website, bio and logo from the registration into the existing listing and sets `listingPaid` from the current payment state. It never touches the fields editors fill in the Studio (owner, history, specialisation, plants brought, social links, available at the show). It refuses while an editor has an unpublished Studio draft of that listing.

Publishing is create-once: if the listing (or its Studio draft) already exists, publish only sets `listingPaid` and leaves the content alone.

## The logo

On publish the logo is read from Firebase Storage (`vendor-marketing/<id>/logo.<ext>`) and uploaded to Sanity as an image asset. Sanity stores assets by content hash, so a repeat upload of the same file reuses the asset. If the copy fails the listing is still published without a logo, and the admin sees a warning.

Only the vendor's own file is copied: the path must be exactly `vendor-marketing/<submission id>/logo.<jpg|png|webp>`. Any other path (another vendor's folder, `..`, encoded slashes, extra segments) is never read; the listing gets no logo and the admin sees "The logo on record is not stored under this vendor, so it is not used."

When Refresh listing cannot copy the logo, the listing keeps the logo it already shows and the registration keeps the logo details it recorded (`listingHasLogo`, its pixel size and `listingLogoSyncedAt`), so the warnings always describe the logo that is live. A newer upload stays flagged until a refresh copies it.

The card's logo box is unchanged: 64 px tall, 128 px wide, `object-contain`. `components/vendors/vendor-logo.ts` requests the image at 2x (256 x 128, `fit=max`, so a small file is never upscaled) and next/image serves a 1x/2x srcset through `lib/image-loader.ts`. The alt text is "<vendor name> logo".

## Admin warnings

`lib/vendor-listing-status.ts` gives the status lines shown in the vendor drawer and on the full registration page. Before publishing they say what is missing (no bio, no logo, no consent, waiting for payment). After publishing they say what the listing shows (listed without a bio or logo, the logo did not reach the listing, a logo uploaded after the listing was made, a logo too small to look sharp, payment withdrawn).

After Publish to listing or Refresh listing, the route returns the audit it just stored (`listing` in its response) and the drawer applies it to the row (`withListingAudit`), so the status lines change at once without a reload. The row takes it only when it is a complete audit for that vendor: its `listingDocumentId` is `vendorNursery-<that submission id>`, `listingSyncedAt` and `listingPaid` are present, and the logo and first-publish groups are each whole or absent. Anything else, including a response with no `listing` because the audit write failed, leaves the row as stored.

## What the public page shows

`vendorNurseriesQuery` and the two country queries in `sanity/queries.ts` show a listing made by this pipeline (`_id` starts with `vendorNursery-`) only while `listingPaid == true`, using `string::startsWith(_id, "vendorNursery-")`. A nursery an editor creates directly in the Studio always shows. `listingPaid` is read-only in the Studio.

To hide a listing after a payment is withdrawn, clear the office payment and press Refresh listing.

No scheduled job is involved: publishing happens on the payment notification or an admin click.

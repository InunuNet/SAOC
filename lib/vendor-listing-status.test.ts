import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { VendorSubmission } from '@/types/index';
import { buildListingAuditPatch } from './vendor-listing';
import { listingStatusLines, withListingAudit } from './vendor-listing-status';

const NOW = new Date('2026-12-07T14:00:00.000Z');

function source(relative: string): string {
  return readFileSync(path.join(process.cwd(), relative), 'utf8');
}

/** The PR #365 r2 repro row (status-vectors "payment withdrawn, listing still shows", with
 *  listing consent so the unlisted variant below reads cleanly). */
function withdrawnRow(): VendorSubmission {
  // Only the fields the listing status reads; the rest of VendorSubmission is irrelevant here.
  return {
    id: 'a',
    status: 'approved',
    paymentReceived: false,
    deployEnv: 'live',
    marketingPermission: 'full',
    bio: 'b',
    logoPath: 'vendor-marketing/a/logo.png',
    listingDocumentId: 'vendorNursery-a',
    listingPaid: true,
    listingHasBio: true,
    listingHasLogo: true,
    listingLogoWidthPx: 600,
    listingLogoHeightPx: 300,
  } as unknown as VendorSubmission;
}

/** What the browser receives: the route's `listing` after a JSON round trip. */
function overTheWire(audit: unknown): unknown {
  return JSON.parse(JSON.stringify(audit));
}

function codes(row: VendorSubmission): string[] {
  return listingStatusLines(row).map((line) => line.code);
}

test('after a refresh that hides an unpaid listing, the drawer stops saying it still shows', () => {
  const row = withdrawnRow();
  assert.deepEqual(codes(row), ['payment-withdrawn']);

  // Refresh: unpaid, logo copy failed so the live logo is kept (ADR D10: logo keys omitted).
  const audit = buildListingAuditPatch({
    documentId: 'vendorNursery-a', now: NOW, paid: false, hasBio: true, logo: 'kept', firstPublish: null,
  });
  const next = withListingAudit(row, overTheWire(audit));

  assert.deepEqual(codes(next), ['listed-hidden-unpaid']);
  assert.equal(next.listingPaid, false);
  assert.ok(next.listingSyncedAt instanceof Date);
  assert.equal(next.listingSyncedAt?.getTime(), NOW.getTime());
  // Omitted logo keys keep the row's recorded logo.
  assert.equal(next.listingHasLogo, true);
  assert.equal(next.listingLogoWidthPx, 600);
  assert.equal(next.listingLogoHeightPx, 300);
  assert.equal(next.listingLogoSyncedAt, undefined);
});

test('a refresh that copies a small logo shows the new size and its warning', () => {
  const row = { ...withdrawnRow(), paymentReceived: true };
  assert.deepEqual(codes(row), ['listed']);

  const audit = buildListingAuditPatch({
    documentId: 'vendorNursery-a', now: NOW, paid: true, hasBio: true,
    logo: { field: { _type: 'image', asset: { _type: 'reference', _ref: 'image-x' } }, width: 100, height: 50 },
    firstPublish: null,
  });
  const next = withListingAudit(row, overTheWire(audit));

  assert.deepEqual(codes(next), ['listed', 'logo-low-resolution']);
  assert.equal(next.listingLogoWidthPx, 100);
  assert.equal(next.listingLogoSyncedAt?.getTime(), NOW.getTime());
});

test('a first publish fills in the listing fields', () => {
  const row = { ...withdrawnRow(), paymentReceived: true, listingDocumentId: null, listingPaid: null };
  assert.deepEqual(codes(row), ['paid-not-listed']);

  const audit = buildListingAuditPatch({
    documentId: 'vendorNursery-a', now: NOW, paid: true, hasBio: true, logo: null,
    firstPublish: { by: 'admin@example.invalid' },
  });
  const next = withListingAudit(row, overTheWire(audit));

  assert.equal(next.listingDocumentId, 'vendorNursery-a');
  assert.equal(next.listingPublishedBy, 'admin@example.invalid');
  assert.equal(next.listingPublishedAt?.getTime(), NOW.getTime());
  assert.equal(next.listingHasLogo, false);
  // The vendor has a logo on record but the publish copied none: the drawer says so at once.
  assert.deepEqual(codes(next), ['listed', 'logo-not-copied']);
});

test('no listing in the response, or wrongly typed fields, leave the row as it was', () => {
  const row = withdrawnRow();
  assert.equal(withListingAudit(row, undefined), row);
  assert.equal(withListingAudit(row, null), row);
  assert.equal(withListingAudit(row, 'listingPaid'), row);

  const next = withListingAudit(row, {
    listingPaid: 'false', listingLogoWidthPx: 'big', listingSyncedAt: 'not a date', listingDocumentId: 7,
  });
  assert.deepEqual(next, row);
});

test('the route returns the stored audit and the admin table applies it to the row', () => {
  const route = source('app/api/admin/vendors/[id]/publish-listing/route.ts');
  assert.match(route, /auditWritten \? \{ listing: result\.auditPatch \} : \{\}/);

  const table = source('components/admin/VendorReviewTable.tsx');
  const handler = table.slice(
    table.indexOf('async function handlePublishListing'),
    table.indexOf('async function handleAction'),
  );
  assert.match(handler, /setRows\(/, 'handlePublishListing must update the row');
  assert.match(handler, /withListingAudit\(row, listing\)/, 'the row must take the response listing');
  assert.match(handler, /const listing = body\.listing;/);
});

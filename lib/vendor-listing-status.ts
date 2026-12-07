import {
  LOGO_SHARP_MIN_HEIGHT_PX,
  LOGO_SHARP_MIN_WIDTH_PX,
  isLiveVendorRecord,
  isVendorListingPaid,
  ownedLogoPath,
  resolveListingConsent,
} from '@/lib/vendor-listing';

/**
 * Admin status lines for the public listing, shown in the vendor drawer (VendorReviewTable) and on
 * the full registration page (VendorSubmissionDetail). Pure and client-safe. Before publishing the
 * lines describe what the listing WILL show; after publishing they describe what it DOES show
 * (from the listing* audit fields the publish and refresh steps write).
 *
 * REFERENCE GOLDEN: codes and texts are pinned by goldens/status-vectors.json.
 */

export type ListingStatusCode =
  | 'test-record'
  | 'not-approved'
  | 'waiting-for-payment'
  | 'paid-not-listed'
  | 'listed'
  | 'listed-hidden-unpaid'
  | 'payment-withdrawn'
  | 'consent-missing'
  | 'bio-missing'
  | 'logo-missing'
  | 'listed-without-bio'
  | 'listed-without-logo'
  | 'logo-not-copied'
  | 'logo-not-owned'
  | 'logo-changed'
  | 'logo-low-resolution';

export interface ListingStatusLine {
  code: ListingStatusCode;
  text: string;
  /** A warning renders with the existing alert styling; the rest are plain status text. */
  warning: boolean;
}

export const LISTING_STATUS_TEXT: Record<ListingStatusCode, string> = {
  'test-record': 'Test record: never listed on the public site.',
  'not-approved': 'Not listed: the vendor is not approved yet.',
  'waiting-for-payment': 'Not listed yet: waiting for payment.',
  'paid-not-listed': 'Paid, not listed yet: use Publish to listing.',
  listed: 'Listed on the vendors page.',
  'listed-hidden-unpaid': 'Listing hidden: the vendor is not paid.',
  'payment-withdrawn': 'Payment is no longer recorded but the listing still shows: use Refresh listing to hide it.',
  'consent-missing': 'No listing consent on the form.',
  'bio-missing': 'No bio: the listing will show the name only.',
  'logo-missing': 'No logo uploaded: the listing will show no logo.',
  'listed-without-bio': 'Listed without a bio.',
  'listed-without-logo': 'Listed without a logo.',
  'logo-not-copied': 'The logo did not reach the listing: use Refresh listing.',
  'logo-not-owned': 'The logo on record is not stored under this vendor, so it is not used.',
  'logo-changed': 'Logo uploaded after the listing was made: use Refresh listing.',
  'logo-low-resolution': 'Logo is small and may look soft on the vendors page.',
};

const WARNING_CODES: ReadonlySet<ListingStatusCode> = new Set<ListingStatusCode>([
  'paid-not-listed',
  'listed-hidden-unpaid',
  'payment-withdrawn',
  'consent-missing',
  'bio-missing',
  'logo-missing',
  'listed-without-bio',
  'listed-without-logo',
  'logo-not-copied',
  'logo-not-owned',
  'logo-changed',
  'logo-low-resolution',
]);

/** Firestore Timestamp, Date, ISO string or epoch millis; anything else is null. */
type TimeLike = Date | string | number | { toMillis(): number } | null | undefined;

function millis(value: TimeLike): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return typeof value.toMillis === 'function' ? value.toMillis() : null;
}

function present(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

export interface ListingStatusInput {
  /** The submission id: the logo is only this vendor's own vendor-marketing/<id>/logo.<ext>. */
  id?: string | null;
  status: string;
  paymentReceived?: boolean | null;
  deployEnv?: unknown;
  marketingPermission?: string | null;
  bio?: string | null;
  logoPath?: string | null;
  logoUploadedAt?: TimeLike;
  listingDocumentId?: string | null;
  listingSyncedAt?: TimeLike;
  /** When the listing's logo state was last written; a failed refresh leaves it as stored. */
  listingLogoSyncedAt?: TimeLike;
  listingPublishedAt?: TimeLike;
  listingPaid?: boolean | null;
  listingHasBio?: boolean | null;
  listingHasLogo?: boolean | null;
  listingLogoWidthPx?: number | null;
  listingLogoHeightPx?: number | null;
}

function line(code: ListingStatusCode): ListingStatusLine {
  return { code, text: LISTING_STATUS_TEXT[code], warning: WARNING_CODES.has(code) };
}

export function listingStatusLines(input: ListingStatusInput): ListingStatusLine[] {
  if (!isLiveVendorRecord(input)) return [line('test-record')];
  if (input.status !== 'approved') return [line('not-approved')];

  const listed = present(input.listingDocumentId);
  const paid = isVendorListingPaid(input);
  const lines: ListingStatusLine[] = [];

  if (!listed) {
    lines.push(line(paid ? 'paid-not-listed' : 'waiting-for-payment'));
    if (resolveListingConsent(input.marketingPermission) === 'missing') lines.push(line('consent-missing'));
    if (!present(input.bio)) lines.push(line('bio-missing'));
    if (!present(input.logoPath)) lines.push(line('logo-missing'));
    else if (!ownedLogoPath(input.id, input.logoPath)) lines.push(line('logo-not-owned'));
    return lines;
  }

  if (input.listingPaid === false) lines.push(line('listed-hidden-unpaid'));
  else lines.push(line(paid ? 'listed' : 'payment-withdrawn'));
  if (input.listingHasBio === false) lines.push(line('listed-without-bio'));
  if (present(input.logoPath) && ownedLogoPath(input.id, input.logoPath)) {
    if (input.listingHasLogo === false) lines.push(line('logo-not-copied'));
    const uploaded = millis(input.logoUploadedAt);
    // The logo's own sync time, never listingSyncedAt: a refresh whose logo copy failed moves
    // listingSyncedAt but leaves the old logo live, so the change is still pending.
    const synced = millis(input.listingLogoSyncedAt) ?? millis(input.listingPublishedAt);
    if (uploaded !== null && synced !== null && uploaded > synced) lines.push(line('logo-changed'));
  } else {
    if (present(input.logoPath)) lines.push(line('logo-not-owned'));
    if (input.listingHasLogo !== true) lines.push(line('listed-without-logo'));
  }
  const width = input.listingLogoWidthPx;
  const height = input.listingLogoHeightPx;
  if (
    input.listingHasLogo === true &&
    typeof width === 'number' &&
    typeof height === 'number' &&
    width < LOGO_SHARP_MIN_WIDTH_PX &&
    height < LOGO_SHARP_MIN_HEIGHT_PX
  ) {
    lines.push(line('logo-low-resolution'));
  }
  return lines;
}

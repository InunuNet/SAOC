import {
  LOGO_SHARP_MIN_HEIGHT_PX,
  LOGO_SHARP_MIN_WIDTH_PX,
  isLiveVendorRecord,
  isVendorListingPaid,
  listingDocumentId,
  ownedLogoPath,
  resolveListingConsent,
} from '@/lib/vendor-listing';
import type { VendorSubmission } from '@/types/index';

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

type ListingAuditFields = Pick<
  VendorSubmission,
  | 'listingDocumentId'
  | 'listingSyncedAt'
  | 'listingPaid'
  | 'listingHasBio'
  | 'listingHasLogo'
  | 'listingLogoWidthPx'
  | 'listingLogoHeightPx'
  | 'listingLogoSyncedAt'
  | 'listingPublishedAt'
  | 'listingPublishedBy'
>;

/** The logo keys the publish step writes together, or (ADR D10, a kept logo) not at all. */
const LOGO_AUDIT_KEYS = [
  'listingHasLogo',
  'listingLogoWidthPx',
  'listingLogoHeightPx',
  'listingLogoSyncedAt',
];
/** The first-publish keys, written together on outcome 'created' only. */
const PUBLISH_AUDIT_KEYS = ['listingPublishedAt', 'listingPublishedBy'];

function isoDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

function isPixelSize(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

/** The logo group: absent (kept logo), or all four keys well-typed; anything else is refused. */
function parseLogoAudit(source: Record<string, unknown>): Partial<ListingAuditFields> | null {
  const present = LOGO_AUDIT_KEYS.filter((key) => key in source).length;
  if (present === 0) return {};
  const syncedAt = isoDate(source.listingLogoSyncedAt);
  const { listingHasLogo, listingLogoWidthPx, listingLogoHeightPx } = source;
  if (present !== LOGO_AUDIT_KEYS.length || !syncedAt) return null;
  if (typeof listingHasLogo !== 'boolean') return null;
  if (!isPixelSize(listingLogoWidthPx) || !isPixelSize(listingLogoHeightPx)) return null;
  return { listingHasLogo, listingLogoWidthPx, listingLogoHeightPx, listingLogoSyncedAt: syncedAt };
}

/** The first-publish group: absent, or both keys well-typed; anything else is refused. */
function parsePublishAudit(source: Record<string, unknown>): Partial<ListingAuditFields> | null {
  const present = PUBLISH_AUDIT_KEYS.filter((key) => key in source).length;
  if (present === 0) return {};
  const publishedAt = isoDate(source.listingPublishedAt);
  const publishedBy = source.listingPublishedBy;
  if (present !== PUBLISH_AUDIT_KEYS.length || !publishedAt) return null;
  if (typeof publishedBy !== 'string' && publishedBy !== null) return null;
  return { listingPublishedAt: publishedAt, listingPublishedBy: publishedBy };
}

/**
 * The route's `listing` as row fields, or null unless it is a complete audit for this vendor: its
 * listingDocumentId is exactly this submission's listing id, the always-written fields
 * (listingSyncedAt, listingPaid) are present and well-typed, and every optional group is either
 * absent or whole. A mismatched, partial or malformed audit is refused as a whole.
 */
function parseListingAudit(
  submissionId: string,
  audit: unknown,
): Partial<ListingAuditFields> | null {
  if (typeof audit !== 'object' || audit === null || Array.isArray(audit)) return null;
  // Untrusted JSON object: every field is type-checked below before it is used.
  const source = audit as Record<string, unknown>;
  if (source.listingDocumentId !== listingDocumentId(submissionId)) return null;
  const syncedAt = isoDate(source.listingSyncedAt);
  if (!syncedAt || typeof source.listingPaid !== 'boolean') return null;
  const hasBio = source.listingHasBio;
  if ('listingHasBio' in source && typeof hasBio !== 'boolean') return null;
  const logo = parseLogoAudit(source);
  const publish = parsePublishAudit(source);
  if (!logo || !publish) return null;
  return {
    listingDocumentId: source.listingDocumentId,
    listingSyncedAt: syncedAt,
    listingPaid: source.listingPaid,
    ...(typeof hasBio === 'boolean' ? { listingHasBio: hasBio } : {}),
    ...logo,
    ...publish,
  };
}

/**
 * The admin row after a publish or refresh: the listing* audit the route just stored (`listing` in
 * its JSON response, dates as ISO strings) merged over the row, so the drawer's status lines
 * describe the listing as it now is. Applied only when it is a complete audit for THIS vendor (see
 * parseListingAudit); otherwise the row is returned unchanged. A key the audit legitimately leaves
 * out (a refresh that kept the live logo omits the logo group, ADR D10) keeps the row's value.
 */
export function withListingAudit(row: VendorSubmission, audit: unknown): VendorSubmission {
  const fields = parseListingAudit(row.id, audit);
  return fields ? { ...row, ...fields } : row;
}

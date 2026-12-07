import { envOfFormRecord } from '@/lib/deploy-env';
import { MARKETING_ASSET_ALLOWED_MIME_TYPES } from '@/lib/vendor-marketing-upload';
import type { VendorSubmission, VendorSubmissionStatus } from '@/types/index';

/**
 * Public Exhibitors and Vendors listing (F30, finished by vendor-listing-finish). Pure module: the
 * paid gate, the allowlisted projection, the logo copy and the publish and refresh steps. The
 * Sanity write client and the Storage logo reader are injected (lib/vendor-listing-sanity.ts,
 * lib/vendor-listing-logo-source.ts) so this file imports no SDK.
 *
 * REFERENCE GOLDEN: the dev may restructure internals, but every exported name, type and the
 * behaviour pinned by goldens/*.json and checks/check-vendor-listing.mts must hold.
 */

/** Documentation constant; the basis itself lives only in listingRefusal. */
export const LISTING_ELIGIBILITY_BASIS = 'approved-and-paid';

const LISTING_DOCUMENT_TYPE = 'vendorNursery';
const DRAFT_ID_PREFIX = 'drafts.';
const ALLOWED_WEBSITE_PROTOCOLS: readonly string[] = ['http:', 'https:'];

/** The logo box on the public card is 128 x 64 CSS px (components/vendors/vendor-logo.ts). A
 *  source is sharp at 2x when either dimension reaches twice the box. */
export const LOGO_SHARP_MIN_WIDTH_PX = 256;
export const LOGO_SHARP_MIN_HEIGHT_PX = 128;

/** Fields the pipeline owns in a vendorNursery document. Everything else is editor-owned. */
export const PIPELINE_OWNED_FIELDS = ['name', 'country', 'website', 'bio', 'logo', 'listingPaid'] as const;

export type ListingRefusal = 'not-approved' | 'not-paid' | 'test-record';

export interface VendorListingGateInput {
  status: VendorSubmissionStatus | string;
  paymentReceived?: boolean | null;
  deployEnv?: unknown;
}

/** "Paid" is the submission's paymentReceived flag, exactly true. The stand-payment notification
 *  sets it in the same transaction that flips the stand order to paid
 *  (lib/vendor-stand-payment-notification.ts), and the office EFT path sets it through
 *  decideVendorPaymentUpdate (lib/vendor-payment.ts). */
export function isVendorListingPaid(input: { paymentReceived?: boolean | null }): boolean {
  return input.paymentReceived === true;
}

/** A test (beta or unstamped) record never reaches the shared Sanity dataset. */
export function isLiveVendorRecord(input: { deployEnv?: unknown }): boolean {
  return envOfFormRecord(input.deployEnv) === 'live';
}

/** The ONLY place the listing basis is decided. Order: test record, then approval, then payment. */
export function listingRefusal(input: VendorListingGateInput): ListingRefusal | null {
  if (!isLiveVendorRecord(input)) return 'test-record';
  if (input.status !== 'approved') return 'not-approved';
  if (!isVendorListingPaid(input)) return 'not-paid';
  return null;
}

export function isVendorListingEligible(input: VendorListingGateInput): boolean {
  return listingRefusal(input) === null;
}

/** Whether the admin sees the Publish / Refresh controls at all (unpaid still sees Publish, and
 *  the route refuses it with a message). */
export function isVendorListingCandidate(input: VendorListingGateInput): boolean {
  return isLiveVendorRecord(input) && input.status === 'approved';
}

export type ListingConsent = 'granted' | 'missing';

/** Both marketingPermission answers ('full', 'listing-only') accept being listed. */
export function resolveListingConsent(marketingPermission?: string | null): ListingConsent {
  return marketingPermission === 'full' || marketingPermission === 'listing-only'
    ? 'granted'
    : 'missing';
}

const SAFE_SUBMISSION_ID = /^[A-Za-z0-9_-]+$/;
const LOGO_FILE_EXTENSIONS: readonly string[] = ['jpg', 'png', 'webp'];

/**
 * The vendor's OWN logo path, or null. The only accepted shape is exactly
 * `vendor-marketing/<submissionId>/logo.<jpg|png|webp>` (what lib/vendor-marketing-upload.ts
 * plans), compared as whole strings: another vendor's directory, traversal, encoded or doubled
 * slashes, extra segments, case changes, surrounding whitespace or an unsafe id are all refused.
 */
export function ownedLogoPath(submissionId: unknown, logoPath: unknown): string | null {
  if (typeof submissionId !== 'string' || !SAFE_SUBMISSION_ID.test(submissionId)) return null;
  if (typeof logoPath !== 'string') return null;
  const prefix = `vendor-marketing/${submissionId}/logo.`;
  if (!logoPath.startsWith(prefix)) return null;
  // The legacy name, or a write-once upload revision (vendor-upload-hardening ADR-1 v2).
  const rest = logoPath.slice(prefix.length);
  const extension = OWN_REVISION.test(rest) ? rest.slice(33) : rest;
  return LOGO_FILE_EXTENSIONS.includes(extension) ? logoPath : null;
}

/** `<32 lowercase hex>.` at the start of what follows `logo.`; the extension follows it. */
const OWN_REVISION = /^[0-9a-f]{32}\./;

/** Hyphen, never a dot: a dot in a Sanity _id makes the document non-public. */
export function listingDocumentId(submissionId: string): string {
  return `${LISTING_DOCUMENT_TYPE}-${submissionId}`;
}

export interface VendorListingProjection {
  name: string;
  country?: string;
  website?: string;
  bio?: string;
}

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function httpUrlOrUndefined(value: unknown): string | undefined {
  const candidate = nonBlank(value);
  if (!candidate) return undefined;
  try {
    return ALLOWED_WEBSITE_PROTOCOLS.includes(new URL(candidate).protocol) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

type ProjectionSource = Pick<
  VendorSubmission,
  'businessName' | 'tradingName' | 'countryOfBusinessRegistration' | 'website' | 'bio'
>;

/** Strict allowlist: name, country, website, bio. Blank fields are omitted, never undefined. */
export function projectVendorListing(submission: ProjectionSource): VendorListingProjection {
  const projection: VendorListingProjection = {
    name: nonBlank(submission.tradingName) ?? nonBlank(submission.businessName) ?? '',
  };
  const country = nonBlank(submission.countryOfBusinessRegistration);
  if (country) projection.country = country;
  const website = httpUrlOrUndefined(submission.website);
  if (website) projection.website = website;
  const bio = nonBlank(submission.bio);
  if (bio) projection.bio = bio;
  return projection;
}

export interface UploadedImageAsset {
  _id: string;
  metadata?: { dimensions?: { width?: number; height?: number } | null } | null;
}

export interface ListingSanityClient {
  getDocument(id: string): Promise<{ _id: string } | null | undefined>;
  createIfNotExists(doc: Record<string, unknown>): Promise<unknown>;
  /** One patch: set these keys, unset those. */
  patch(id: string, set: Record<string, unknown>, unset: readonly string[]): Promise<unknown>;
  uploadImage(data: Buffer, options: { filename: string; contentType: string }): Promise<UploadedImageAsset>;
}

export interface LogoFile {
  data: Buffer;
  contentType: string;
}

/** Reads the vendor's uploaded logo from Firebase Storage; null when the object is missing or the
 *  path is not that vendor's own (the reader re-checks ownedLogoPath before touching Storage). */
export type ReadVendorLogo = (logoPath: string, submissionId: string) => Promise<LogoFile | null>;

export interface ListingDeps {
  sanity: ListingSanityClient;
  readLogo: ReadVendorLogo;
  now: Date;
}

type ListingSubmission = ProjectionSource &
  Pick<VendorSubmission, 'id' | 'status' | 'paymentReceived' | 'marketingPermission' | 'logoPath'> & {
    deployEnv?: unknown;
  };

export type ListingWarning = 'logo-not-copied' | 'logo-not-owned';

/** Absent keys are left as stored; a present key is never undefined. */
export interface ListingAuditPatch {
  listingDocumentId: string;
  listingSyncedAt: Date;
  listingPaid: boolean;
  listingHasBio?: boolean;
  listingHasLogo?: boolean;
  listingLogoWidthPx?: number | null;
  listingLogoHeightPx?: number | null;
  /** When the listing's logo state was last written (copied, or removed). A failed or refused
   *  copy that keeps the existing logo leaves this and the three logo fields as stored. */
  listingLogoSyncedAt?: Date;
  listingPublishedAt?: Date;
  listingPublishedBy?: string | null;
}

export type PublishVendorListingResult =
  | {
      ok: true;
      outcome: 'created' | 'already-listed';
      documentId: string;
      auditPatch: ListingAuditPatch;
      warnings: ListingWarning[];
    }
  | { ok: false; reason: ListingRefusal | 'consent-missing' };

export type RefreshVendorListingResult =
  | { ok: true; outcome: 'refreshed'; documentId: string; auditPatch: ListingAuditPatch; warnings: ListingWarning[] }
  | { ok: false; reason: 'test-record' | 'not-listed' | 'draft-open' };

interface CopiedLogo {
  field: { _type: 'image'; asset: { _type: 'reference'; _ref: string } };
  width: number | null;
  height: number | null;
}

const LOGO_EXTENSIONS: Record<(typeof MARKETING_ASSET_ALLOWED_MIME_TYPES)[number], string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** What happened to the logo: copied, no logo on the submission, a path that is not this
 *  vendor's (never read), or a read/upload that failed. */
type LogoCopy =
  | { kind: 'copied'; logo: CopiedLogo }
  | { kind: 'none' }
  | { kind: 'not-owned' }
  | { kind: 'failed' };

/** Copies the vendor's own Storage logo into a Sanity image asset. Never throws. Sanity keys
 *  assets by content hash, so a repeat upload of the same bytes returns the same asset. */
async function copyLogo(deps: ListingDeps, submission: ListingSubmission): Promise<LogoCopy> {
  if (nonBlank(submission.logoPath) === undefined) return { kind: 'none' };
  const logoPath = ownedLogoPath(submission.id, submission.logoPath);
  if (!logoPath) {
    console.error('[vendor-listing] Logo path does not belong to the vendor; not copied:', submission.id);
    return { kind: 'not-owned' };
  }
  try {
    const file = await deps.readLogo(logoPath, submission.id);
    if (!file) return { kind: 'failed' };
    const extension = LOGO_EXTENSIONS[file.contentType as keyof typeof LOGO_EXTENSIONS];
    if (!extension) return { kind: 'failed' };
    const asset = await deps.sanity.uploadImage(file.data, {
      filename: `vendor-${submission.id}-logo.${extension}`,
      contentType: file.contentType,
    });
    if (!asset || typeof asset._id !== 'string' || asset._id.length === 0) return { kind: 'failed' };
    return {
      kind: 'copied',
      logo: {
        field: { _type: 'image', asset: { _type: 'reference', _ref: asset._id } },
        width: finiteOrNull(asset.metadata?.dimensions?.width),
        height: finiteOrNull(asset.metadata?.dimensions?.height),
      },
    };
  } catch (error) {
    console.error(
      '[vendor-listing] Logo copy failed:',
      submission.id,
      error instanceof Error ? error.name : 'unknown error',
    );
    return { kind: 'failed' };
  }
}

function logoWarnings(copy: LogoCopy): ListingWarning[] {
  if (copy.kind === 'not-owned') return ['logo-not-owned'];
  if (copy.kind === 'failed') return ['logo-not-copied'];
  return [];
}

/** Firestore audit builder: every optional is coalesced, no undefined own-property. */
/**
 * `logo` is the logo state the Sanity document now has: a copied logo, `null` when the document
 * has no logo, or `'kept'` when a refresh left the existing logo untouched (copy failed or path
 * refused). For `'kept'` the logo audit fields are omitted, so Firestore keeps describing the logo
 * that is actually live (ADR D10).
 */
export function buildListingAuditPatch(input: {
  documentId: string;
  now: Date;
  paid: boolean;
  hasBio: boolean;
  logo: CopiedLogo | null | 'kept';
  firstPublish: { by: string | null } | null;
}): ListingAuditPatch {
  const patch: ListingAuditPatch = {
    listingDocumentId: input.documentId,
    listingSyncedAt: input.now,
    listingPaid: input.paid,
    listingHasBio: input.hasBio,
  };
  if (input.logo !== 'kept') {
    patch.listingHasLogo = input.logo !== null;
    patch.listingLogoWidthPx = input.logo?.width ?? null;
    patch.listingLogoHeightPx = input.logo?.height ?? null;
    patch.listingLogoSyncedAt = input.now;
  }
  if (input.firstPublish) {
    patch.listingPublishedAt = input.now;
    patch.listingPublishedBy = input.firstPublish.by ?? null;
  }
  return patch;
}

export interface PublishVendorListingInput {
  submission: ListingSubmission;
  acknowledgeNoConsent: boolean;
  /** Admin email, or 'payment-notification' for the automatic path. */
  actor: string | null;
}

/**
 * Create-once publish. Refuses a test record, an unapproved or an unpaid vendor, and a vendor
 * without listing consent unless acknowledged. When the document (or its Studio draft) already
 * exists it only sets listingPaid: editor-owned content is never overwritten here.
 */
export async function publishVendorListing(
  deps: ListingDeps,
  input: PublishVendorListingInput,
): Promise<PublishVendorListingResult> {
  const { submission } = input;
  const refusal = listingRefusal(submission);
  if (refusal) return { ok: false, reason: refusal };
  if (resolveListingConsent(submission.marketingPermission) === 'missing' && !input.acknowledgeNoConsent) {
    return { ok: false, reason: 'consent-missing' };
  }

  const documentId = listingDocumentId(submission.id);
  const [published, draft] = await Promise.all([
    deps.sanity.getDocument(documentId),
    deps.sanity.getDocument(`${DRAFT_ID_PREFIX}${documentId}`),
  ]);
  const projection = projectVendorListing(submission);

  if (published || draft) {
    // The flag goes on both copies so an editor publishing the draft later keeps it.
    if (published) await deps.sanity.patch(documentId, { listingPaid: true }, []);
    if (draft) await deps.sanity.patch(`${DRAFT_ID_PREFIX}${documentId}`, { listingPaid: true }, []);
    return {
      ok: true,
      outcome: 'already-listed',
      documentId,
      // Logo and bio state of an existing document is not re-derived here; Refresh does that.
      auditPatch: { listingDocumentId: documentId, listingSyncedAt: deps.now, listingPaid: true },
      warnings: [],
    };
  }

  const copy = await copyLogo(deps, submission);
  const logo = copy.kind === 'copied' ? copy.logo : null;
  await deps.sanity.createIfNotExists({
    _id: documentId,
    _type: LISTING_DOCUMENT_TYPE,
    ...projection,
    ...(logo ? { logo: logo.field } : {}),
    listingPaid: true,
  });
  return {
    ok: true,
    outcome: 'created',
    documentId,
    // A new document has exactly the logo just copied, or none.
    auditPatch: buildListingAuditPatch({
      documentId,
      now: deps.now,
      paid: true,
      hasBio: projection.bio !== undefined,
      logo,
      firstPublish: { by: input.actor },
    }),
    warnings: logoWarnings(copy),
  };
}

/**
 * Manual "Refresh listing": re-projects the pipeline-owned fields of an existing published
 * document from the submission, and sets listingPaid from the current payment state (an unpaid
 * vendor is hidden, not deleted). Editor-owned fields (owner, history, specialisation,
 * plantsBrought, socialMedia, availableAtShow) are never touched. Refused while a Studio draft
 * is open, so an editor's unpublished work is never orphaned.
 */
export async function refreshVendorListing(
  deps: ListingDeps,
  input: { submission: ListingSubmission },
): Promise<RefreshVendorListingResult> {
  const { submission } = input;
  if (!isLiveVendorRecord(submission)) return { ok: false, reason: 'test-record' };
  const documentId = listingDocumentId(submission.id);
  const [published, draft] = await Promise.all([
    deps.sanity.getDocument(documentId),
    deps.sanity.getDocument(`${DRAFT_ID_PREFIX}${documentId}`),
  ]);
  if (draft) return { ok: false, reason: 'draft-open' };
  if (!published) return { ok: false, reason: 'not-listed' };

  const projection = projectVendorListing(submission);
  const paid = isVendorListingEligible(submission);
  const copy = await copyLogo(deps, submission);

  const set: Record<string, unknown> = { ...projection, listingPaid: paid };
  if (copy.kind === 'copied') set.logo = copy.logo.field;
  const unset = (['country', 'website', 'bio'] as const).filter((key) => projection[key] === undefined) as string[];
  // A failed or refused copy keeps whatever logo the document has; only a vendor with no logo
  // loses it.
  if (copy.kind === 'none') unset.push('logo');

  await deps.sanity.patch(documentId, set, unset);
  return {
    ok: true,
    outcome: 'refreshed',
    documentId,
    auditPatch: buildListingAuditPatch({
      documentId,
      now: deps.now,
      paid,
      hasBio: projection.bio !== undefined,
      logo: copy.kind === 'copied' ? copy.logo : copy.kind === 'none' ? null : 'kept',
      firstPublish: null,
    }),
    warnings: logoWarnings(copy),
  };
}

/** Admin message for every refusal the route returns with 409. Admin status lines, not site copy. */
export const LISTING_REFUSAL_MESSAGES: Record<ListingRefusal | 'consent-missing' | 'not-listed' | 'draft-open', string> = {
  'test-record': 'Test record: test vendors are never listed on the public site.',
  'not-approved': 'Not listed: the vendor is not approved.',
  'not-paid': 'Not listed: payment has not been received. The listing publishes when the vendor pays.',
  'consent-missing': 'No consent signal',
  'not-listed': 'There is no listing to refresh yet. Use Publish to listing.',
  'draft-open': 'An editor has unpublished changes to this listing in the Studio. Publish or discard them first.',
};

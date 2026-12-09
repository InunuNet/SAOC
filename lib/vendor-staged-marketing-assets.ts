/**
 * Round 1 F6 (ADR-4): logo and product photos are uploaded on the Marketing page, before the
 * submission exists. Each file is staged under the verified application's id and promoted to the
 * submission's own folder inside the register create. Pure: no Firebase, no Storage import.
 *
 * Staging path:  vendor-marketing-staging/<applicationId>/<slot>.<revision>.<ext>
 * Promoted path: vendor-marketing/<submissionId>/<slot>.<revision>.<ext>
 * The ref the browser holds is the last segment, `<slot>.<revision>.<ext>`; it never carries a path.
 */
import {
  MARKETING_ASSET_ALLOWED_MIME_TYPES,
  MARKETING_ASSET_MAX_BYTES,
  MARKETING_ASSET_SLOTS,
  type MarketingAssetSlot,
} from '@/lib/vendor-marketing-upload';
import { REVISION_PATTERN } from '@/lib/vendor-upload-promote';

export const STAGING_PREFIX = 'vendor-marketing-staging';
export const PROMOTED_PREFIX = 'vendor-marketing';

/** Staged objects one application may hold: 4 slots, replaced a few times each. */
export const MAX_STAGED_OBJECTS_PER_APPLICATION = 24;

/** `<slot>.<32 hex revision>.<ext>`, nothing else. */
export const STAGED_ASSET_REF_PATTERN = /^(logo|product-photo-[123])\.[0-9a-f]{32}\.(jpg|png|webp)$/;

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const EXTENSION_BY_MIME: Record<(typeof MARKETING_ASSET_ALLOWED_MIME_TYPES)[number], string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export interface StagedMarketingAssetInput {
  applicationId: string;
  assetSlot: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  revision: string;
}

export type StagedMarketingAssetPlan =
  | { ok: true; ref: string; stagingPath: string }
  | { ok: false; error: string };

export function stagingPathFor(applicationId: string, ref: string): string {
  return `${STAGING_PREFIX}/${applicationId}/${ref}`;
}

export function promotedPathFor(submissionId: string, ref: string): string {
  return `${PROMOTED_PREFIX}/${submissionId}/${ref}`;
}

/** Validates one staging upload's metadata. The extension comes from the mime type, never the name. */
export function planStagedMarketingAsset(input: StagedMarketingAssetInput): StagedMarketingAssetPlan {
  if (typeof input.applicationId !== 'string' || !SAFE_ID_PATTERN.test(input.applicationId)) {
    return { ok: false, error: 'applicationId is invalid or path-traversal-shaped.' };
  }
  if (!(MARKETING_ASSET_SLOTS as readonly string[]).includes(input.assetSlot)) {
    return { ok: false, error: 'assetSlot is not one of the allowed slots.' };
  }
  if (typeof input.fileName !== 'string' || input.fileName.trim().length === 0) {
    return { ok: false, error: 'fileName is required.' };
  }
  if (!(MARKETING_ASSET_ALLOWED_MIME_TYPES as readonly string[]).includes(input.mimeType)) {
    return { ok: false, error: 'mimeType is not one of the allowed image types.' };
  }
  if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    return { ok: false, error: 'sizeBytes must be a positive integer.' };
  }
  if (input.sizeBytes > MARKETING_ASSET_MAX_BYTES) {
    return { ok: false, error: `sizeBytes exceeds the ${MARKETING_ASSET_MAX_BYTES}-byte limit.` };
  }
  if (typeof input.revision !== 'string' || !REVISION_PATTERN.test(input.revision)) {
    return { ok: false, error: 'revision must be 32 lowercase hex.' };
  }
  const extension = EXTENSION_BY_MIME[input.mimeType as (typeof MARKETING_ASSET_ALLOWED_MIME_TYPES)[number]];
  const ref = `${input.assetSlot}.${input.revision}.${extension}`;
  return { ok: true, ref, stagingPath: stagingPathFor(input.applicationId, ref) };
}

export type MarketingAssetRefs = Partial<Record<MarketingAssetSlot, string>>;

export type ParsedMarketingAssetRefs =
  | { ok: true; refs: MarketingAssetRefs }
  | { ok: false; error: string };

/** Parses the `marketingAssets` payload value: absent or empty is fine; every ref must match its slot. */
export function parseMarketingAssetRefs(value: unknown): ParsedMarketingAssetRefs {
  if (value === undefined || value === null) return { ok: true, refs: {} };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'marketingAssets must be an object.' };
  }
  const refs: MarketingAssetRefs = {};
  for (const [slot, ref] of Object.entries(value as Record<string, unknown>)) {
    if (!(MARKETING_ASSET_SLOTS as readonly string[]).includes(slot)) {
      return { ok: false, error: 'marketingAssets has an unknown slot.' };
    }
    if (typeof ref !== 'string' || !STAGED_ASSET_REF_PATTERN.test(ref) || !ref.startsWith(`${slot}.`)) {
      return { ok: false, error: 'marketingAssets has an invalid reference.' };
    }
    refs[slot as MarketingAssetSlot] = ref;
  }
  return { ok: true, refs };
}

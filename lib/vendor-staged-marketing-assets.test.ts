import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseMarketingAssetRefs,
  planStagedMarketingAsset,
  promotedPathFor,
  STAGED_ASSET_REF_PATTERN,
  stagingPathFor,
} from './vendor-staged-marketing-assets.ts';

const REV = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const APP = 'AppId0000000000000001';

function input(overrides: Record<string, unknown> = {}) {
  return {
    applicationId: APP,
    assetSlot: 'logo',
    fileName: 'logo.png',
    mimeType: 'image/png',
    sizeBytes: 1024,
    revision: REV,
    ...overrides,
  };
}

describe('planStagedMarketingAsset', () => {
  it('plans a staging path and ref from the mime type, never the file name', () => {
    const plan = planStagedMarketingAsset(input({ fileName: 'evil.php' }));
    assert.deepEqual(plan, {
      ok: true,
      ref: `logo.${REV}.png`,
      stagingPath: `vendor-marketing-staging/${APP}/logo.${REV}.png`,
    });
  });

  it('rejects a bad slot, mime, size, revision or path-shaped id', () => {
    for (const bad of [
      { assetSlot: 'banner' },
      { mimeType: 'application/pdf' },
      { mimeType: 'image/gif' },
      { sizeBytes: 0 },
      { sizeBytes: 5 * 1024 * 1024 + 1 },
      { sizeBytes: 1.5 },
      { revision: 'short' },
      { revision: REV.toUpperCase() },
      { applicationId: '../other' },
      { applicationId: 'a/b' },
      { applicationId: '' },
      { fileName: '   ' },
    ]) {
      assert.equal(planStagedMarketingAsset(input(bad)).ok, false, JSON.stringify(bad));
    }
  });

  it('accepts exactly 5 MB', () => {
    assert.equal(planStagedMarketingAsset(input({ sizeBytes: 5 * 1024 * 1024 })).ok, true);
  });
});

describe('parseMarketingAssetRefs', () => {
  it('treats absent, null and empty as no refs', () => {
    for (const empty of [undefined, null, {}]) {
      assert.deepEqual(parseMarketingAssetRefs(empty), { ok: true, refs: {} });
    }
  });

  it('accepts a ref whose slot matches its key', () => {
    const refs = { logo: `logo.${REV}.png`, 'product-photo-2': `product-photo-2.${REV}.webp` };
    assert.deepEqual(parseMarketingAssetRefs(refs), { ok: true, refs });
  });

  it('rejects non-objects, unknown slots, mismatched slots and path-shaped refs', () => {
    for (const bad of [
      'logo',
      7,
      [`logo.${REV}.png`],
      { banner: `banner.${REV}.png` },
      { logo: `product-photo-1.${REV}.png` },
      { logo: `../logo.${REV}.png` },
      { logo: `vendor-marketing-staging/${APP}/logo.${REV}.png` },
      { logo: `logo.${REV}.gif` },
      { logo: `logo.${REV}.png/../x` },
      { logo: 42 },
    ]) {
      assert.equal(parseMarketingAssetRefs(bad).ok, false, JSON.stringify(bad));
    }
  });
});

describe('paths', () => {
  it('builds staging and promoted paths from a ref', () => {
    const ref = `logo.${REV}.jpg`;
    assert.equal(STAGED_ASSET_REF_PATTERN.test(ref), true);
    assert.equal(stagingPathFor(APP, ref), `vendor-marketing-staging/${APP}/${ref}`);
    assert.equal(promotedPathFor('Sub1', ref), `vendor-marketing/Sub1/${ref}`);
  });
});

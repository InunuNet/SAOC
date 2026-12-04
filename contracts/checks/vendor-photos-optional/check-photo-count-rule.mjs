#!/usr/bin/env node
// Product photos are optional, like the logo (Brad, 4 Dec 2026). One shared rule
// (lib/vendor-product-photos.ts) and every consumer must agree with it for every count:
// 0, 1, 2, 3 accepted; 4 (and negative / fractional / NaN) refused; the per-file safety checks
// on a photo that IS uploaded unchanged. No dev server, no I/O beyond reading source.
//
// Run as: node contracts/checks/vendor-photos-optional/check-photo-count-rule.mjs

import { readFileSync } from 'node:fs';

const rule = await import('../../../lib/vendor-product-photos.ts');
const { computeResumeProgress } = await import('../../../lib/vendor-photo-resume-progress.ts');
const { resolveVendorPhotoResumeState, PRODUCT_PHOTO_SLOTS } = await import('../../../lib/vendor-photo-resume-gate.ts');
const { mintVendorPhotoResumeToken } = await import('../../../lib/vendor-photo-resume-token.ts');
const { planMarketingAssetUpload, MARKETING_ASSET_MAX_BYTES } = await import('../../../lib/vendor-marketing-upload.ts');

const failures = [];
const expect = (ok, msg) => {
  if (!ok) failures.push(msg);
};

const SECRET = 'test-secret-not-real';
const NOW = new Date('2026-12-04T10:00:00Z');
const SUBMISSION_ID = 'sub_photo_rule';

expect(rule.MIN_PRODUCT_PHOTO_COUNT === 0, `minimum must be 0 (optional), got ${rule.MIN_PRODUCT_PHOTO_COUNT}`);
expect(rule.MAX_PRODUCT_PHOTO_COUNT === 3, `maximum must stay 3, got ${rule.MAX_PRODUCT_PHOTO_COUNT}`);

const COUNT_CASES = [
  { count: 0, accepted: true },
  { count: 1, accepted: true },
  { count: 2, accepted: true },
  { count: 3, accepted: true },
  { count: 4, accepted: false },
  { count: -1, accepted: false },
  { count: 1.5, accepted: false },
  { count: Number.NaN, accepted: false },
];

for (const { count, accepted } of COUNT_CASES) {
  expect(rule.isAcceptableProductPhotoCount(count) === accepted, `shared rule: count ${count} should be ${accepted ? 'accepted' : 'refused'}`);
}

// Client and server agree for every acceptable count.
for (const { count, accepted } of COUNT_CASES.filter((c) => c.accepted)) {
  const slots = PRODUCT_PHOTO_SLOTS.map((s) => s.slot);
  const uploaded = slots.slice(0, count);
  const missing = slots.slice(count);

  // Client: live progress after `count` successful uploads in this session.
  const client = computeResumeProgress({ serverUploadedCount: 0, missingSlots: slots, uploadedNowSlots: new Set(uploaded) });
  expect(client.uploadedCount === count, `client: ${count} uploads must count ${count}, got ${client.uploadedCount}`);
  expect(client.complete === (count === 3), `client: complete only when every slot is filled; count ${count} gave ${client.complete}`);

  // Server: the photo-resume gate reading a stored submission holding `count` photos.
  const submission = { status: 'submitted' };
  PRODUCT_PHOTO_SLOTS.forEach(({ pathField }, i) => {
    if (i < count) submission[pathField] = `p${i + 1}.jpg`;
  });
  const { token } = mintVendorPhotoResumeToken({ vendorSubmissionId: SUBMISSION_ID, secret: SECRET, now: NOW });
  const state = await resolveVendorPhotoResumeState({ token, secret: SECRET, now: NOW, loadSubmission: async () => submission });
  if (count === 3) {
    expect(state.kind === 'complete', `server: 3 photos must be complete, got ${state.kind}`);
  } else {
    expect(state.kind === 'upload', `server: ${count} photos must still be a valid upload state, got ${state.kind}`);
    expect(state.uploadedCount === count, `server: ${count} photos must report ${count}, got ${state.uploadedCount}`);
    expect(JSON.stringify(state.missingSlots) === JSON.stringify(missing), `server: ${count} photos must list the remaining slots`);
  }
  expect(accepted && rule.isAcceptableProductPhotoCount(client.uploadedCount), `client count ${count} must satisfy the shared rule`);
}

// Counting rule: only non-empty strings count, same as the logo.
expect(rule.countProductPhotoPaths(['a.jpg', '', undefined, null, 5]) === 1, 'only non-empty string paths count');

// 4 refused at the upload boundary; the 3 photo slots accepted; the optional logo slot accepted.
const GOOD = { submissionId: SUBMISSION_ID, fileName: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 1024 };
for (const slot of ['logo', 'product-photo-1', 'product-photo-2', 'product-photo-3']) {
  expect(planMarketingAssetUpload({ ...GOOD, assetSlot: slot }).ok === true, `slot ${slot} must be accepted`);
}
expect(planMarketingAssetUpload({ ...GOOD, assetSlot: 'product-photo-4' }).ok === false, 'a 4th product photo slot must be refused');

// File type / size / safety checks on an uploaded photo are unchanged.
expect(planMarketingAssetUpload({ ...GOOD, assetSlot: 'product-photo-1', mimeType: 'application/pdf' }).ok === false, 'non-image mime must still be refused');
expect(planMarketingAssetUpload({ ...GOOD, assetSlot: 'product-photo-1', mimeType: 'image/svg+xml' }).ok === false, 'svg must still be refused');
expect(planMarketingAssetUpload({ ...GOOD, assetSlot: 'product-photo-1', sizeBytes: MARKETING_ASSET_MAX_BYTES + 1 }).ok === false, 'oversize must still be refused');
expect(planMarketingAssetUpload({ ...GOOD, assetSlot: 'product-photo-1', sizeBytes: 0 }).ok === false, 'empty file must still be refused');
expect(planMarketingAssetUpload({ ...GOOD, assetSlot: 'product-photo-1', submissionId: '../x' }).ok === false, 'path-traversal submission id must still be refused');

// Wording and gating: no surface says or implies the photos are required or gates on them.
const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');
const collapse = (s) => s.replace(/\s+/g, ' ');
const SURFACES = [
  'components/vendors/VendorRegisterSuccess.tsx',
  'components/vendors/VendorPhotoResumeUploads.tsx',
  'app/(nos)/national-show/vendors/photos/page.tsx',
  'emails/VendorRegistrationConfirmation.tsx',
  'components/admin/VendorReviewTable.tsx',
];
for (const file of SURFACES) {
  const text = collapse(read(file).replace(/\{\/\*[\s\S]*?\*\/\}|\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ''));
  expect(!/required product photos|3 required|not complete until|Incomplete — not yet/i.test(text), `${file} still says product photos are required`);
}
expect(!/REQUIRED_PRODUCT_PHOTO_COUNT/.test(read('lib/vendor-photo-resume-progress.ts') + read('components/admin/VendorReviewTable.tsx') + read('components/admin/VendorSubmissionDetail.tsx')), 'no consumer may keep its own REQUIRED_PRODUCT_PHOTO_COUNT');

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  process.exit(1);
}
console.log(`PASS: shared photo rule accepted 0-3, refused 4; client and server agree for ${COUNT_CASES.filter((c) => c.accepted).length} counts; upload safety unchanged; no surface says photos are required.`);

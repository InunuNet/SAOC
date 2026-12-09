// Static source check -- no dev server. Product photos are optional, like the logo (Brad,
// 4 Dec 2026). Round 1 F6 moved the four slots from the success page onto the Marketing page
// (VendorMarketingFieldset), so the slot check reads that file; the success page must offer the
// logo and all 3 photo slots there, and must NOT
// gate "registration complete" on photos: no completion state derived from uploaded slots, no
// "required" or "not complete" wording, no per-photo onUploaded wiring on that page.
//
// Run as: node contracts/checks/vendor-register-p2-f1/check-completion-state.mjs
// Optional args: <successSourcePath> <fieldSourcePath> (used to mutation-prove against old source).

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const successPath = process.argv[2] ?? resolve(repoRoot, 'components/vendors/VendorRegisterSuccess.tsx');
const fieldPath = process.argv[3] ?? resolve(repoRoot, 'components/vendors/VendorMarketingUploadField.tsx');
const success = readFileSync(successPath, 'utf8');
const fieldsetPath = resolve(repoRoot, 'components/vendors/VendorMarketingFieldset.tsx');
const fieldset = readFileSync(fieldsetPath, 'utf8');
const field = readFileSync(fieldPath, 'utf8');
const successCode = success.replace(/\/\*[\s\S]*?\*\/|\{\/\*[\s\S]*?\*\/\}|\/\/.*$/gm, '');

const failures = [];
const expect = (ok, msg) => {
  if (!ok) failures.push(msg);
};

// The upload field keeps its optional onUploaded hook (the photo-resume page uses it).
expect(/onUploaded\?:\s*\(\)\s*=>\s*void/.test(field), 'field does not declare optional onUploaded prop');

// The slots are rendered from a table in the fieldset, one <VendorStagedMarketingAssetField>.
const slots = [...fieldset.matchAll(/assetSlot:\s*'([^']+)'/g)].map((m) => m[1]);
expect(/<VendorStagedMarketingAssetField\b/.test(fieldset), 'fieldset does not render VendorStagedMarketingAssetField');
const legacyOnSuccess = [...success.matchAll(/<VendorMarketingUploadField\b([\s\S]*?)\/>/g)].map((m) => m[1]);
expect(legacyOnSuccess.length === 0, 'success page must no longer render upload fields (round 1 F6)');
for (const slot of ['logo', 'product-photo-1', 'product-photo-2', 'product-photo-3']) {
  expect(slots.includes(slot), `no ${slot} slot in the Marketing fieldset`);
}
expect(slots.length === 4, `expected exactly 4 upload fields (logo + 3 photos), got ${slots.length}`);

// No completion gate: nothing on the page derives "complete" from uploaded photos.
expect(!/allPhotosUploaded|uploadedSlots|markUploaded|PRODUCT_PHOTO_SLOTS|onUploaded/.test(successCode),
  'success page must not track or gate on uploaded photos (photos are optional)');
const visible = success.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\s+/g, ' ');
expect(!/required/i.test(visible), 'success page text must not call any upload "required"');
expect(!/not complete/i.test(visible), 'success page text must not say registration is not complete');

if (failures.length > 0) {
  console.error('FAIL check-completion-state:\n - ' + failures.join('\n - '));
  process.exit(1);
}
console.log('PASS check-completion-state');

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { INITIAL_STATE } from './vendor-register-form-initial-state';
import {
  applyVendorRegisterFieldChange,
  buildVendorRegistrationPayload,
  type VendorMarketingAssetsFormState,
  type VendorRegisterFormState,
} from './vendor-register-form-payload';

const REV = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const SLOTS = ['logo', 'product-photo-1', 'product-photo-2'] as const;

// Mirrors React's setState(updater): each queued update receives the state the previous one made.
function settle(
  start: VendorRegisterFormState,
  updates: Array<(prev: VendorRegisterFormState) => VendorRegisterFormState>,
): VendorRegisterFormState {
  return updates.reduce((prev, update) => update(prev), start);
}

test('three slot uploads that finish together all reach the state and the payload (D1)', () => {
  // Every slot's onChange was created from the SAME render snapshot, as when three files are
  // chosen within milliseconds of each other. The updater form must still keep all three.
  const snapshot: VendorMarketingAssetsFormState = INITIAL_STATE.marketingAssets;
  const updates = SLOTS.map(
    (slot) => (prev: VendorRegisterFormState) =>
      applyVendorRegisterFieldChange(prev, 'marketingAssets', (latest) => ({
        ...latest,
        [slot]: { ref: `${slot}.${REV}.png`, fileName: `${slot}.png` },
      })),
  );
  assert.equal(snapshot.logo, null);
  const finished = settle(INITIAL_STATE, updates);
  for (const slot of SLOTS) {
    assert.equal(finished.marketingAssets[slot]?.ref, `${slot}.${REV}.png`, slot);
  }
  // buildVendorRegistrationPayload returns `unknown`; the payload is a plain JSON object.
  const payload = buildVendorRegistrationPayload(finished) as Record<string, unknown>;
  assert.deepEqual(payload.marketingAssets, {
    logo: `logo.${REV}.png`,
    'product-photo-1': `product-photo-1.${REV}.png`,
    'product-photo-2': `product-photo-2.${REV}.png`,
  });
});

test('the old snapshot-spread form loses all but the last upload, the case this fixes', () => {
  const snapshot = INITIAL_STATE.marketingAssets;
  const stale = SLOTS.map(
    (slot) => (prev: VendorRegisterFormState) =>
      applyVendorRegisterFieldChange(prev, 'marketingAssets', {
        ...snapshot,
        [slot]: { ref: `${slot}.${REV}.png`, fileName: `${slot}.png` },
      }),
  );
  const finished = settle(INITIAL_STATE, stale);
  assert.equal(finished.marketingAssets.logo, null);
  assert.equal(finished.marketingAssets['product-photo-1'], null);
});

test('an updater function is refused for any key but marketingAssets', () => {
  assert.throws(
    () => applyVendorRegisterFieldChange(INITIAL_STATE, 'bio', (() => INITIAL_STATE.marketingAssets) as never),
    /only valid for marketingAssets/,
  );
});

test('the Marketing fieldset hands the form an updater, never a render-time snapshot', () => {
  const source = readFileSync(new URL('../components/vendors/VendorMarketingFieldset.tsx', import.meta.url), 'utf8');
  assert.match(source, /onFieldChange\('marketingAssets', \(latest\) =>/);
  assert.doesNotMatch(source, /\.\.\.state\.marketingAssets/);
});

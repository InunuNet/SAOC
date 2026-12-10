import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearVendorRegisterDraft,
  loadVendorRegisterDraft,
  saveVendorRegisterDraft,
  VENDOR_REGISTER_DRAFT_PREFIX,
} from './vendor-register-draft';
import { INITIAL_STATE } from './vendor-register-form-initial-state';
import { LAST_VENDOR_REGISTER_STEP_INDEX } from './vendor-register-steps';

const KEY = 'abcdef0123456789';

function memoryStorage(): Storage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

test('a saved draft comes back with its step and fields', () => {
  const storage = memoryStorage();
  saveVendorRegisterDraft(storage, KEY, {
    step: 2,
    state: { ...INITIAL_STATE, businessName: 'Cape Orchids' },
  });
  const draft = loadVendorRegisterDraft(storage, KEY);
  assert.equal(draft?.step, 2);
  assert.equal(draft?.state.businessName, 'Cape Orchids');
});

test('the terms acceptance is never stored or restored', () => {
  const storage = memoryStorage();
  saveVendorRegisterDraft(storage, KEY, { step: 6, state: { ...INITIAL_STATE, termsAccepted: true } });
  const stored = storage.map.get(`${VENDOR_REGISTER_DRAFT_PREFIX}${KEY}`) ?? '';
  assert.ok(!/"termsAccepted":true/.test(stored));
  assert.equal(loadVendorRegisterDraft(storage, KEY)?.state.termsAccepted, false);
});

test('another key or an empty key restores nothing', () => {
  const storage = memoryStorage();
  saveVendorRegisterDraft(storage, KEY, { step: 1, state: INITIAL_STATE });
  assert.equal(loadVendorRegisterDraft(storage, 'ffffffffffffffff'), null);
  assert.equal(loadVendorRegisterDraft(storage, ''), null);
  saveVendorRegisterDraft(storage, '', { step: 1, state: INITIAL_STATE });
  assert.equal(storage.map.size, 1);
});

test('a corrupt, foreign-version or mistyped draft is ignored or repaired', () => {
  const storage = memoryStorage();
  const key = `${VENDOR_REGISTER_DRAFT_PREFIX}${KEY}`;
  storage.setItem(key, '{not json');
  assert.equal(loadVendorRegisterDraft(storage, KEY), null);
  storage.setItem(key, JSON.stringify({ v: 99, step: 1, state: {} }));
  assert.equal(loadVendorRegisterDraft(storage, KEY), null);
  storage.setItem(
    key,
    JSON.stringify({ v: 4, savedAt: Date.now(), step: 42, state: { businessName: 7, bio: 'ok' } }),
  );
  const draft = loadVendorRegisterDraft(storage, KEY);
  assert.equal(draft?.step, LAST_VENDOR_REGISTER_STEP_INDEX, 'step is clamped');
  assert.equal(draft?.state.businessName, INITIAL_STATE.businessName, 'mistyped value dropped');
  assert.equal(draft?.state.bio, 'ok');
});

test('a version 1 draft keeps its fields but reopens on page 1', () => {
  const storage = memoryStorage();
  const key = `${VENDOR_REGISTER_DRAFT_PREFIX}${KEY}`;
  storage.setItem(key, JSON.stringify({ v: 1, step: 3, state: { businessName: 'Kept Name' } }));
  const draft = loadVendorRegisterDraft(storage, KEY);
  assert.equal(draft?.step, 0);
  assert.equal(draft?.state.businessName, 'Kept Name');
  assert.equal(draft?.state.termsAccepted, false);
});

test('clear removes the draft', () => {
  const storage = memoryStorage();
  saveVendorRegisterDraft(storage, KEY, { step: 1, state: INITIAL_STATE });
  clearVendorRegisterDraft(storage, KEY);
  assert.equal(loadVendorRegisterDraft(storage, KEY), null);
});

test('missing or throwing storage never throws', () => {
  assert.equal(loadVendorRegisterDraft(null, KEY), null);
  saveVendorRegisterDraft(null, KEY, { step: 0, state: INITIAL_STATE });
  clearVendorRegisterDraft(undefined, KEY);
  const broken = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('full');
    },
    removeItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(loadVendorRegisterDraft(broken, KEY), null);
  saveVendorRegisterDraft(broken, KEY, { step: 0, state: INITIAL_STATE });
  clearVendorRegisterDraft(broken, KEY);
});

const REV = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

test('staged logo and photo references survive a reload', () => {
  const storage = memoryStorage();
  const marketingAssets = {
    ...INITIAL_STATE.marketingAssets,
    logo: { ref: `logo.${REV}.png`, fileName: 'logo.png' },
  };
  saveVendorRegisterDraft(storage, KEY, { step: 3, state: { ...INITIAL_STATE, marketingAssets } });
  const draft = loadVendorRegisterDraft(storage, KEY);
  assert.deepEqual(draft?.state.marketingAssets.logo, marketingAssets.logo);
  assert.equal(draft?.state.marketingAssets['product-photo-1'], null);
});

test('a tampered stored reference is dropped on restore', () => {
  const storage = memoryStorage();
  const bad = {
    logo: { ref: `product-photo-1.${REV}.png`, fileName: 'a.png' },
    'product-photo-1': { ref: '../../etc/passwd', fileName: 'b.png' },
    'product-photo-2': { ref: `product-photo-2.${REV}.png`, fileName: 'x'.repeat(5000) },
    'product-photo-3': 'nope',
  };
  saveVendorRegisterDraft(storage, KEY, {
    step: 3,
    state: { ...INITIAL_STATE, marketingAssets: bad as unknown as typeof INITIAL_STATE.marketingAssets },
  });
  const draft = loadVendorRegisterDraft(storage, KEY);
  assert.deepEqual(draft?.state.marketingAssets, INITIAL_STATE.marketingAssets);
});

const DAY_MS = 24 * 60 * 60 * 1000;

test('a draft saved in one visit is restored by a new visit that reads the same storage', () => {
  const first = memoryStorage();
  saveVendorRegisterDraft(first, KEY, { step: 4, state: { ...INITIAL_STATE, bio: 'Hello' } }, 1000);
  // A new tab or a later visit sees the same stored entries through a fresh Storage object.
  const second = memoryStorage();
  for (const [k, v] of first.map) second.setItem(k, v);
  const draft = loadVendorRegisterDraft(second, KEY, 1000 + DAY_MS);
  assert.equal(draft?.step, 4);
  assert.equal(draft?.state.bio, 'Hello');
});

test('a draft is kept for 30 days and dropped after that', () => {
  const storage = memoryStorage();
  const key = `${VENDOR_REGISTER_DRAFT_PREFIX}${KEY}`;
  saveVendorRegisterDraft(storage, KEY, { step: 1, state: INITIAL_STATE }, 0);
  assert.ok(loadVendorRegisterDraft(storage, KEY, 30 * DAY_MS), 'day 30 is still kept');
  assert.equal(loadVendorRegisterDraft(storage, KEY, 30 * DAY_MS + 1), null);
  assert.equal(storage.map.has(key), false, 'an expired draft is removed from storage');
});

test('a draft without a valid save time is treated as expired', () => {
  const storage = memoryStorage();
  const key = `${VENDOR_REGISTER_DRAFT_PREFIX}${KEY}`;
  storage.setItem(key, JSON.stringify({ v: 4, step: 1, state: {} }));
  assert.equal(loadVendorRegisterDraft(storage, KEY, 0), null);
});

test('a version 3 (seven-page) draft keeps every field and reopens on the first step', () => {
  const storage = memoryStorage();
  const key = `${VENDOR_REGISTER_DRAFT_PREFIX}${KEY}`;
  const stored = { v: 3, savedAt: 1000, step: 4, state: { businessName: 'Kept', bio: 'Hello' } };
  storage.setItem(key, JSON.stringify(stored));
  const draft = loadVendorRegisterDraft(storage, KEY, 2000);
  assert.equal(draft?.step, 0);
  assert.equal(draft?.state.businessName, 'Kept');
  assert.equal(draft?.state.bio, 'Hello');
  assert.equal(loadVendorRegisterDraft(storage, KEY, 1000 + 31 * DAY_MS), null, 'v3 still expires');
});

test('a successful submit clears the draft so the next visit starts empty', () => {
  const storage = memoryStorage();
  saveVendorRegisterDraft(storage, KEY, { step: 6, state: { ...INITIAL_STATE, bio: 'x' } });
  clearVendorRegisterDraft(storage, KEY);
  assert.equal(storage.map.size, 0);
  assert.equal(loadVendorRegisterDraft(storage, KEY), null);
});

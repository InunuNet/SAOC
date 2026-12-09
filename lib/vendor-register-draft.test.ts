import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearVendorRegisterDraft,
  loadVendorRegisterDraft,
  saveVendorRegisterDraft,
  VENDOR_REGISTER_DRAFT_PREFIX,
} from './vendor-register-draft';
import { INITIAL_STATE } from './vendor-register-form-initial-state';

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
  storage.setItem(key, JSON.stringify({ v: 2, step: 42, state: { businessName: 7, bio: 'ok' } }));
  const draft = loadVendorRegisterDraft(storage, KEY);
  assert.equal(draft?.step, 6, 'step is clamped');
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

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { PHOTO_CREDITS, creditSourceLabel } from './photo-credits';
import {
  STUB_PHOTO_POOL,
  drawStubPhoto,
  drawStubPhotos,
  seededRandom,
  type StubPhoto,
} from './stub-photo-pool';
import { TICKET_FAN_ORDER, TICKET_PRODUCTS, TICKET_PRODUCT_ORDER } from './ticket-presentation';

const POOL_MIN = 12;
const POOL_MAX = 15;
const SEEDS = [1, 2, 3, 42, 2027, 99999];

function assertDistinctAndNonNull(photos: readonly StubPhoto[]) {
  for (const photo of photos) {
    assert.ok(photo && photo.src && photo.focus, 'every stub has a photograph and a focus');
  }
  assert.equal(new Set(photos.map((p) => p.src)).size, photos.length, 'no photograph is shared');
}

test('the pool holds 12 to 15 distinct photographs that exist and are credited', () => {
  assert.ok(STUB_PHOTO_POOL.length >= POOL_MIN && STUB_PHOTO_POOL.length <= POOL_MAX);
  assert.equal(new Set(STUB_PHOTO_POOL.map((p) => p.src)).size, STUB_PHOTO_POOL.length);
  for (const photo of STUB_PHOTO_POOL) {
    assert.ok(existsSync(join(process.cwd(), 'public', photo.src)), `${photo.src} exists`);
    const credit = PHOTO_CREDITS.find((c) => c.image === photo.src);
    assert.ok(credit, `${photo.src} has a credit`);
    assert.equal(credit.licence, 'Unsplash License');
    assert.ok(credit.sourceUrl?.startsWith('https://unsplash.com/photos/'));
  }
});

test('every product keeps a non-null fallback photograph', () => {
  for (const id of TICKET_PRODUCT_ORDER) assert.notEqual(TICKET_PRODUCTS[id].photo, null);
});

test('the hub draw (seven cards plus four fan tickets) is distinct for any seed', () => {
  const keys = [
    ...TICKET_PRODUCT_ORDER.map((id) => `card:${id}`),
    ...TICKET_FAN_ORDER.map((id) => `fan:${id}`),
  ];
  for (const seed of SEEDS) {
    const drawn = drawStubPhotos(keys, seededRandom(seed));
    assert.equal(Object.keys(drawn).length, keys.length);
    assertDistinctAndNonNull(Object.values(drawn));
  }
});

test('a draw of any size up to the pool is distinct; beyond it, still non-null', () => {
  for (let size = 1; size <= STUB_PHOTO_POOL.length; size += 1) {
    const keys = Array.from({ length: size }, (_, i) => `k${i}`);
    assertDistinctAndNonNull(Object.values(drawStubPhotos(keys, seededRandom(size))));
  }
  const many = Array.from({ length: STUB_PHOTO_POOL.length + 5 }, (_, i) => `k${i}`);
  const drawn = Object.values(drawStubPhotos(many, seededRandom(7)));
  assert.equal(drawn.length, many.length);
  assert.ok(drawn.every((p) => p.src));
});

test('the draw is deterministic for a seed and varies across seeds', () => {
  const keys = TICKET_PRODUCT_ORDER;
  const first = drawStubPhotos(keys, seededRandom(5));
  assert.deepEqual(drawStubPhotos(keys, seededRandom(5)), first);
  const orders = new Set(
    SEEDS.map((seed) => keys.map((k) => drawStubPhotos(keys, seededRandom(seed))[k].src).join())
  );
  assert.ok(orders.size > 1, 'different seeds give different draws');
});

test('a single-stub draw returns a pool photograph', () => {
  const photo = drawStubPhoto(seededRandom(3));
  assert.ok(STUB_PHOTO_POOL.some((p) => p.src === photo.src));
});

test('every credit source label matches its host, never Wikimedia for Unsplash', () => {
  for (const credit of PHOTO_CREDITS) {
    if (credit.sourceUrl === null) continue;
    const label = creditSourceLabel(credit.sourceUrl);
    assert.notEqual(label, null, `unknown source host: ${credit.sourceUrl}`);
    const host = new URL(credit.sourceUrl).hostname;
    if (host === 'unsplash.com') {
      assert.equal(label, 'Unsplash');
      assert.ok(!/wikimedia/i.test(label ?? ''), credit.image);
    } else {
      assert.equal(host, 'commons.wikimedia.org', credit.image);
      assert.equal(label, 'Wikimedia Commons');
    }
  }
});

test('an empty pool fails loudly', () => {
  assert.throws(() => drawStubPhotos(['a'], seededRandom(1), []), /pool is empty/);
});

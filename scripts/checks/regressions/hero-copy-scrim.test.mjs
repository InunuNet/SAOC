// Regression test: the scrim under hero copy is at least 0.70 alpha (round-2 G3, F8 spec
// .agent/memory/scratch/f8-ticket-forms-spec.md). Below 0.70 the lede and title fall under 4.5:1
// against pure-white petals. No network, no server, no build.
//   node --test scripts/checks/regressions/hero-copy-scrim.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { HERO_SETTINGS } from '../../../lib/data/hero-settings.ts';

const MIN_COPY_ALPHA = 0.7;

// Right edge of the hero copy, plus 24px, as percent of the hero width at the tablet band
// (spec table, "P"). The scrim must hold MIN_COPY_ALPHA from the left edge out to this point.
const TABLET_COPY_REACH_PCT = {
  contact: 86,
  'tickets-type': 100,
  sponsors: 86,
  'saoc-contact': 93,
  'newsletter-prefs': 66,
};

// Routes whose phone pick is the bottom plateau (copy sits on the plateau by construction).
const PHONE_BOTTOM_KEYS = ['plant-entry', 'tickets-order', 'sponsors', 'contact', 'saoc-contact'];

function alphaAt(stops, pct) {
  if (pct <= stops[0][1]) return stops[0][0];
  for (let i = 1; i < stops.length; i += 1) {
    const [a0, x0] = stops[i - 1];
    const [a1, x1] = stops[i];
    if (pct <= x1) return x1 === x0 ? a1 : a0 + ((a1 - a0) * (pct - x0)) / (x1 - x0);
  }
  return stops[stops.length - 1][0];
}

test('side scrim holds 0.70 under the copy on every tablet pair', () => {
  for (const [key, reach] of Object.entries(TABLET_COPY_REACH_PCT)) {
    const scrim = HERO_SETTINGS[key].tablet.scrim;
    assert.equal(scrim.kind, 'side', `${key} tablet is a side scrim`);
    for (let pct = 0; pct <= reach; pct += 0.5) {
      const alpha = alphaAt(scrim.stops, pct);
      assert.ok(alpha >= MIN_COPY_ALPHA, `${key} tablet alpha ${alpha} at ${pct}% is under 0.70`);
    }
  }
});

test('bottom scrim plateau starts at or above the copy and is at least 0.70', () => {
  for (const key of PHONE_BOTTOM_KEYS) {
    const scrim = HERO_SETTINGS[key].phone.scrim;
    assert.equal(scrim.kind, 'bottom', `${key} phone is a bottom scrim`);
    assert.ok(scrim.plateauFromTextTopPx <= 0, `${key} plateau starts below the copy top`);
    const plateau = scrim.stops.find(([, offset]) => offset === 0);
    assert.ok(plateau && plateau[0] >= MIN_COPY_ALPHA, `${key} plateau alpha under 0.70`);
  }
});

test('no hero scrim stop is NaN or non-finite', () => {
  for (const [key, page] of Object.entries(HERO_SETTINGS)) {
    for (const size of ['desktop', 'tablet', 'phone']) {
      const scrim = page[size].scrim;
      const values = scrim.kind === 'even' ? [scrim.alpha] : scrim.stops.flat();
      for (const value of values) {
        assert.ok(Number.isFinite(value), `${key} ${size} has a non-finite scrim value`);
      }
    }
  }
});

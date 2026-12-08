// Run: pnpm exec tsx --test components/seo/JsonLd.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';

import { eventJsonLd } from './JsonLd';

const BASE = {
  name: 'Cape Orchid Show',
  startDate: '2027-05-01',
  url: 'https://example.test/events/cape-orchid-show',
};

test('eventJsonLd: complete event has name, startDate and a Place with an address', () => {
  const node = eventJsonLd({ ...BASE, location: 'Cape Town', venue: 'Hall' });
  assert.ok(node);
  assert.equal(node['@type'], 'Event');
  assert.deepEqual(node.location, { '@type': 'Place', name: 'Hall', address: 'Cape Town' });
});

test('eventJsonLd: no address means no node, never a placeholder place', () => {
  assert.equal(eventJsonLd({ ...BASE }), null);
  assert.equal(eventJsonLd({ ...BASE, location: '  ', venue: 'Hall' }), null);
});

test('eventJsonLd: missing name or start date means no node', () => {
  assert.equal(eventJsonLd({ ...BASE, name: '', location: 'Cape Town' }), null);
  assert.equal(eventJsonLd({ ...BASE, startDate: '', location: 'Cape Town' }), null);
});

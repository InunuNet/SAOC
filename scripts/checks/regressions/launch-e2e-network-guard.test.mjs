// Regression test: the launch suite's network policy is fail-closed with two allowlist tiers, and
// globalSetup's redirect probe throws when the redirect is inactive or the route is unreachable.
//   pnpm exec tsx --test scripts/checks/regressions/launch-e2e-network-guard.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { decideRequest } from '../../../e2e/launch/network-policy.ts';
import { assertRedirectActive } from '../../../e2e/launch/redirect-probe.ts';

test('local hosts are allowed', () => {
  assert.equal(decideRequest('http://nos.localhost:3002/x', 'POST', 'fetch'), 'allow');
  assert.equal(decideRequest('http://localhost:3002/', 'GET', 'document'), 'allow');
});

test('tier a: Ozow hosts allow every method and type', () => {
  assert.equal(decideRequest('https://pay.ozow.com/x', 'POST', 'document'), 'allow');
  assert.equal(decideRequest('https://api.ozow.com/x', 'GET', 'fetch'), 'allow');
});

test('tier b: asset hosts allow GET image/font/stylesheet only', () => {
  assert.equal(decideRequest('https://cdn.sanity.io/a.jpg', 'GET', 'image'), 'allow');
  assert.equal(decideRequest('https://fonts.gstatic.com/f.woff2', 'GET', 'font'), 'allow');
  assert.equal(decideRequest('https://fonts.googleapis.com/css', 'GET', 'stylesheet'), 'allow');
  assert.equal(decideRequest('https://cdn.sanity.io/a.jpg', 'POST', 'image'), 'abort');
  assert.equal(decideRequest('https://cdn.sanity.io/q', 'GET', 'fetch'), 'abort');
  assert.equal(decideRequest('https://cdn.sanity.io/', 'GET', 'document'), 'abort');
  assert.equal(decideRequest('https://cdn.sanity.io/s.js', 'GET', 'script'), 'abort');
});

test('default is abort, including non-local images, scripts and look-alike hosts', () => {
  assert.equal(decideRequest('https://example.com/a.png', 'GET', 'image'), 'abort');
  assert.equal(decideRequest('https://example.com/a.js', 'GET', 'script'), 'abort');
  assert.equal(decideRequest('https://evil-localhost/', 'GET', 'document'), 'abort');
  assert.equal(decideRequest('https://pay.ozow.com.evil.test/', 'GET', 'document'), 'abort');
  assert.equal(decideRequest('not a url', 'GET', 'image'), 'abort');
});

const ORIGINS = ['http://localhost:3002', 'http://nos.localhost:3002'];
const reply = (status, body) => async () => ({ status, json: async () => body });

test('probe passes only when both origins report active', async () => {
  await assertRedirectActive(ORIGINS, reply(200, { active: true }));
});

test('probe throws when inactive, non-200 or unreachable', async () => {
  await assert.rejects(assertRedirectActive(ORIGINS, reply(200, { active: false })), /not active/);
  await assert.rejects(assertRedirectActive(ORIGINS, reply(404, {})), /answered 404/);
  await assert.rejects(
    assertRedirectActive(ORIGINS, async () => { throw new Error('ECONNREFUSED'); }),
    /unreachable/,
  );
  let calls = 0;
  await assert.rejects(
    assertRedirectActive(ORIGINS, async () => ({ status: 200, json: async () => ({ active: ++calls === 1 }) })),
    /not active/,
  );
});

test('probe refuses a non-local origin before any request', async () => {
  let called = false;
  await assert.rejects(
    assertRedirectActive(['https://nos.saoc.co.za'], async () => { called = true; return reply(200, {})(); }),
    /non-local/,
  );
  assert.equal(called, false);
});

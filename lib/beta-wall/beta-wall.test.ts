import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ENV_ORIGINS } from '../deploy-env';
import {
  BETA_PASS_COOKIE,
  BETA_PASS_TTL_MS,
  betaPassSetCookie,
  signBetaPass,
  verifyBetaPass,
} from './pass-cookie';
import {
  BETA_SESSION_PATH,
  betaPassHost,
  isBetaWallOpenPath,
  isBetaWallPageAllowed,
  isDocumentNavigation,
} from './policy';

const SECRET = 'a'.repeat(40);
const HOST = 'beta.saoc.co.za';
const NOW = 1_800_000_000_000;

function claims(overrides: Partial<{ u: string; h: string; iat: number; exp: number }> = {}) {
  return { u: 'uid-1', h: HOST, iat: NOW, exp: NOW + BETA_PASS_TTL_MS, ...overrides };
}

function headers(values: Record<string, string>) {
  return { get: (name: string) => values[name.toLowerCase()] ?? null };
}

test('a signed pass verifies for its own host and returns the uid', async () => {
  const pass = await signBetaPass(claims(), SECRET);
  assert.deepEqual(await verifyBetaPass(pass, { host: HOST, nowMs: NOW + 1000, secret: SECRET }), {
    ok: true,
    uid: 'uid-1',
  });
});

test('a pass is refused on another host, after expiry, with a wrong or missing secret', async () => {
  const pass = await signBetaPass(claims(), SECRET);
  const ctx = { host: HOST, nowMs: NOW + 1000, secret: SECRET };
  assert.equal((await verifyBetaPass(pass, { ...ctx, host: 'beta.nos.saoc.co.za' })).ok, false);
  assert.equal((await verifyBetaPass(pass, { ...ctx, nowMs: NOW + BETA_PASS_TTL_MS })).ok, false);
  assert.equal((await verifyBetaPass(pass, { ...ctx, secret: 'b'.repeat(40) })).ok, false);
  assert.equal((await verifyBetaPass(pass, { ...ctx, secret: undefined })).ok, false);
  assert.equal((await verifyBetaPass(pass, { ...ctx, secret: 'short' })).ok, false);
});

test('a tampered, truncated, empty or oversized pass is refused', async () => {
  const pass = await signBetaPass(claims(), SECRET);
  const ctx = { host: HOST, nowMs: NOW + 1000, secret: SECRET };
  const [version, payload, signature] = pass.split('.');
  const flipped = `${version}.${payload}x.${signature}`;
  for (const bad of [flipped, pass.slice(0, -2), '', undefined, `${pass}${'a'.repeat(2000)}`]) {
    assert.equal((await verifyBetaPass(bad, ctx)).ok, false);
  }
});

test('a pass that lives longer than the limit or starts in the future is refused', async () => {
  const ctx = { host: HOST, nowMs: NOW + 1000, secret: SECRET };
  const long = await signBetaPass(claims({ exp: NOW + BETA_PASS_TTL_MS + 1 }), SECRET);
  const future = await signBetaPass(claims({ iat: NOW + 3_600_000, exp: NOW + 3_700_000 }), SECRET);
  assert.equal((await verifyBetaPass(long, ctx)).ok, false);
  assert.equal((await verifyBetaPass(future, ctx)).ok, false);
});

test('the Set-Cookie value is host-only, secure and lasts five days', () => {
  const header = betaPassSetCookie('v1.x.y');
  assert.ok(header.startsWith(`${BETA_PASS_COOKIE}=v1.x.y;`));
  assert.ok(header.includes('Path=/'));
  assert.ok(header.includes('Max-Age=432000'));
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(header.includes(part));
  assert.ok(!header.includes('Domain'));
});

test('only static build files and the session POST are open without a pass', () => {
  assert.equal(isBetaWallOpenPath('/_next/static/chunks/a.js', 'GET'), true);
  assert.equal(isBetaWallOpenPath('/_next/static/chunks/a.js', 'HEAD'), true);
  assert.equal(isBetaWallOpenPath(BETA_SESSION_PATH, 'POST'), true);
  assert.equal(isBetaWallOpenPath(BETA_SESSION_PATH, 'GET'), false);
  assert.equal(isBetaWallOpenPath('/_next/static/../../x', 'GET'), false);
  assert.equal(isBetaWallOpenPath('/_next/static/%2e%2e/x', 'GET'), false);
  assert.equal(isBetaWallOpenPath('/_next/static//x', 'GET'), false);
  assert.equal(isBetaWallOpenPath('/_next/image', 'GET'), false);
  assert.equal(isBetaWallOpenPath('/_next/static/a.js', 'POST'), false);
  assert.equal(isBetaWallOpenPath('/', 'GET'), false);
});

test('only a browser asking for a page counts as a navigation', () => {
  const nav = headers({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
  assert.equal(isDocumentNavigation('GET', nav), true);
  assert.equal(isDocumentNavigation('POST', nav), false);
  assert.equal(isDocumentNavigation('GET', headers({ 'sec-fetch-mode': 'cors' })), false);
  assert.equal(
    isDocumentNavigation('GET', headers({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'image' })),
    false,
  );
  assert.equal(isDocumentNavigation('GET', headers({ accept: 'text/html,*/*' })), true);
  assert.equal(isDocumentNavigation('GET', headers({ accept: 'application/json' })), false);
  assert.equal(isDocumentNavigation('GET', headers({})), false);
});

test('the pass host comes from the fixed beta origin table', () => {
  assert.equal(betaPassHost('saoc'), new URL(ENV_ORIGINS.beta.saoc).hostname);
  assert.equal(betaPassHost('nos'), new URL(ENV_ORIGINS.beta.nos).hostname);
});

test('the sign-in page is allowed on beta hosts only', () => {
  assert.equal(isBetaWallPageAllowed({ env: 'beta', site: 'saoc' }), true);
  assert.equal(isBetaWallPageAllowed({ env: 'beta', site: 'nos' }), true);
  assert.equal(isBetaWallPageAllowed({ env: 'live', site: 'saoc' }), false);
  assert.equal(isBetaWallPageAllowed({ env: 'beta', site: null }), false);
});

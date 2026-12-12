// Static guard: Playwright `httpCredentials` does nothing for a browser page on a beta host.
// The beta hosts send no WWW-Authenticate challenge, and `send: 'always'` applies to
// APIRequestContext only. Browser-driven checks must use contracts/checks/_lib/beta-basic-auth.mjs.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { BETA_SIGN_IN_INTRO } from '../../contracts/checks/_lib/beta-basic-auth.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['contracts/checks', 'scripts/checks'];
const BETA_HOST_LITERAL = /beta\.(nos\.)?saoc\.co\.za/;
const BROWSER_CONTEXT = /\b(newContext|launchPersistentContext)\s*\(/;
const HELPER_IMPORT = 'beta-basic-auth.mjs';
const HELPER_FILE = 'contracts/checks/_lib/beta-basic-auth.mjs';
const SIGN_IN_CARD_GUARD = /\bassertNotBetaSignInCard\s*\(/;
const SIGN_IN_COMPONENT = 'app/beta-wall/sign-in/BetaWallSignIn.tsx';
const MUST_USE_HELPER = [
  'contracts/checks/conference-workshop-tickets-f3/generate-a27-browser-manifest.mjs',
  'contracts/checks/conference-workshop-tickets-f4/generate-a22-browser-manifest.mjs',
  'contracts/checks/admin-settings-deploy-and-chrome-fix-f1/check-live-chrome.mjs',
  'contracts/checks/door-checkin-one-handed-f1/check-live-viewport.mjs',
];

function listScripts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : listScripts(full);
    return /\.(mjs|js|ts|mts)$/.test(entry.name) ? [full] : [];
  });
}

const scripts = SCAN_DIRS.flatMap((dir) => listScripts(path.join(ROOT, dir))).map((file) => ({
  rel: path.relative(ROOT, file),
  text: readFileSync(file, 'utf8'),
}));

test('no browser-context script pairs httpCredentials with a beta host', () => {
  const offenders = scripts
    .filter(({ text }) => BROWSER_CONTEXT.test(text) && /httpCredentials/.test(text))
    .filter(({ text }) => BETA_HOST_LITERAL.test(text))
    .map(({ rel }) => rel);
  assert.deepEqual(offenders, []);
});

test("no browser-context script uses httpCredentials send: 'always' (APIRequestContext only)", () => {
  const offenders = scripts
    .filter(({ text }) => BROWSER_CONTEXT.test(text) && /send:\s*['"]always['"]/.test(text))
    .map(({ rel }) => rel);
  assert.deepEqual(offenders, []);
});

test('the scripts that open a beta host in a browser use the Basic-auth helper', () => {
  const missing = MUST_USE_HELPER.filter((rel) => {
    const script = scripts.find((s) => s.rel === rel);
    return !script || !script.text.includes(HELPER_IMPORT);
  });
  assert.deepEqual(missing, []);
});

test('every script that uses the Basic-auth helper also refuses the sign-in card', () => {
  const unguarded = scripts
    .filter(({ rel, text }) => rel !== HELPER_FILE && text.includes(HELPER_IMPORT))
    .filter(({ text }) => !SIGN_IN_CARD_GUARD.test(text))
    .map(({ rel }) => rel);
  assert.deepEqual(unguarded, []);
});

test('the sign-in card still renders the intro line the guard looks for', () => {
  const component = readFileSync(path.join(ROOT, SIGN_IN_COMPONENT), 'utf8');
  assert.equal(component.includes(`'${BETA_SIGN_IN_INTRO}'`), true);
});

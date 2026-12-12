// Static guard: Playwright `httpCredentials` does nothing for a browser page on a beta host.
// The beta hosts send no WWW-Authenticate challenge, and `send: 'always'` applies to
// APIRequestContext only. Browser-driven checks must use contracts/checks/_lib/beta-basic-auth.mjs.
// Context-wide extra headers are banned too: they go to every host the page contacts.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
// Everything that can open a browser: check scripts, e2e specs, tools and the Playwright configs.
const BROWSER_CODE_ROOTS = ['contracts', 'scripts', 'e2e', 'tools', 'playwright.config.ts', 'playwright.launch.config.ts'];
const CONTEXT_WIDE_HEADERS = /\b(extraHTTPHeaders|setExtraHTTPHeaders)\b/;
const ENV_CREDENTIAL_READ = /process\.env\.BETA_BASIC_AUTH/;
const THROWAWAY_PASSWORD = "const PASS = 'local-render-check';";
const LOCAL_SERVER_LIB = '_server.mjs';
// The only scripts allowed to keep context-wide headers. They are hash-locked QA inputs
// (goldens/checks.sha256) that start their own `next start` on 127.0.0.1 with a fixed throwaway
// credential and send only that; they never read the real beta credentials.
const THROWAWAY_CREDENTIAL_SCRIPTS = [
  'contracts/checks/nos-critique-r1/check-rendered.mjs',
  'contracts/checks/nos-critique-r2/check-rendered.mjs',
  'contracts/checks/nos-critique-r3/check-rendered.mjs',
  'contracts/checks/nos-critique-r3/check-rendered-f2.mjs',
  'contracts/checks/nos-critique-r3/check-rendered-f3.mjs',
  'contracts/checks/nos-critique-r3/check-rendered-f4.mjs',
  'contracts/checks/nos-critique-r4/check-rendered.mjs',
  'contracts/checks/nos-critique-r5/check-rendered-f1.mjs',
  'contracts/checks/nos-critique-r5/check-rendered-f2.mjs',
];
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

function readScript(file: string): { rel: string; text: string } {
  return { rel: path.relative(ROOT, file).split(path.sep).join('/'), text: readFileSync(file, 'utf8') };
}

const scripts = SCAN_DIRS.flatMap((dir) => listScripts(path.join(ROOT, dir))).map(readScript);
const browserCode = BROWSER_CODE_ROOTS.map((entry) => path.join(ROOT, entry))
  .filter((entry) => existsSync(entry))
  .flatMap((entry) => (statSync(entry).isDirectory() ? listScripts(entry) : [entry]))
  .map(readScript);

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

test('no browser code sends context-wide extra headers, which reach every host a page contacts', () => {
  const offenders = browserCode
    .filter(({ text }) => CONTEXT_WIDE_HEADERS.test(text))
    .map(({ rel }) => rel)
    .filter((rel) => !THROWAWAY_CREDENTIAL_SCRIPTS.includes(rel));
  assert.deepEqual(offenders, [], 'send credentials with applyBetaBasicAuth (host-scoped) instead');
});

test('the scripts excepted from that rule only ever send their fixed throwaway credential', () => {
  for (const rel of THROWAWAY_CREDENTIAL_SCRIPTS) {
    const script = browserCode.find((s) => s.rel === rel);
    assert.ok(script, `${rel} is gone: remove it from the exceptions`);
    assert.equal(ENV_CREDENTIAL_READ.test(script.text), false, `${rel} reads the real credentials`);
    const serverLib = path.join(ROOT, path.dirname(rel), LOCAL_SERVER_LIB);
    const credentialSource = script.text.includes(THROWAWAY_PASSWORD)
      ? script.text
      : readFileSync(serverLib, 'utf8');
    assert.equal(credentialSource.includes(THROWAWAY_PASSWORD), true, `${rel} has no throwaway credential`);
  }
});

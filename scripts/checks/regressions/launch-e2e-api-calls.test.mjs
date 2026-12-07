// Regression test: every APIRequestContext call in e2e/launch goes through apiCall() in
// helpers.ts (local-only URL, redirects never followed). Fails on a direct request.get/post/fetch,
// and on a hostname check that uses endsWith('localhost') instead of isLocalHostname.
//   node scripts/checks/regressions/launch-e2e-api-calls.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../e2e/launch');
const DIRECT_CALL = /\brequest\.(get|post|put|patch|delete|head|fetch)\s*\(/;
const files = readdirSync(DIR).filter((name) => name.endsWith('.ts'));

test('no direct APIRequestContext call outside apiCall in helpers.ts', () => {
  for (const name of files) {
    const lines = readFileSync(path.join(DIR, name), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (name === 'helpers.ts' && /return request\.fetch\(url, \{ \.\.\.options, method, maxRedirects: 0 \}\)/.test(line)) return;
      assert.ok(!DIRECT_CALL.test(line), `${name}:${index + 1} calls request directly: ${line.trim()}`);
    });
  }
});

test('apiCall refuses non-local URLs and never follows redirects', () => {
  const source = readFileSync(path.join(DIR, 'helpers.ts'), 'utf8');
  assert.match(source, /isLocalHostname\(hostname\)\) throw/);
  assert.match(source, /maxRedirects: 0/);
});

test('no endsWith(localhost) hostname check', () => {
  for (const name of files) {
    assert.ok(!/endsWith\(['"]localhost['"]\)/.test(readFileSync(path.join(DIR, name), 'utf8')), name);
  }
});

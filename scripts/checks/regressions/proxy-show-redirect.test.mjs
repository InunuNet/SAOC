// Regression test: proxy.ts hands /faq, /plant-entry and /tickets from the SAOC host to the NOS
// origin of the same environment (308, query kept) and leaves an SAOC page alone. This was
// contract mobile-qa-2026-11-25 A3, which drives the real proxy function through tsx. The static
// gate job installs no dependencies, so the check lives here, in the job that does.
//   node --test scripts/checks/regressions/proxy-show-redirect.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');

test('proxy.ts redirects the show paths to the NOS origin and leaves SAOC pages alone', () => {
  const result = spawnSync(TSX, ['contracts/checks/mobile-qa-2026-11-25/check-redirect.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /^PASS: /m);
});

// Regression test: scripts/admin-grant.ts refuses a grant without --role (audit F2). A role-less
// admin token has no `roles` claim and passes every capability gate through the legacy fallback.
// Runs the real script with no Firebase credentials: the refusal happens before any SDK call.
//   node --test scripts/checks/regressions/admin-grant-requires-role.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const TIMEOUT_MS = 60_000;

function grant(args) {
  assert.ok(existsSync(TSX), 'run pnpm install first');
  const result = spawnSync(TSX, ['scripts/admin-grant.ts', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    // No Firebase credentials: anything that reached the Admin SDK would fail differently.
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test('no --role: refused, non-zero exit, clear message', () => {
  const result = grant(['someone@example.com']);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /REFUSED/);
  assert.match(result.output, /--role/);
});

test('--existing without --role is still refused', () => {
  const result = grant(['someone@example.com', '--existing']);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /REFUSED/);
});

test('--role with an unknown name is refused', () => {
  const result = grant(['someone@example.com', '--role', 'superuser', '--show', 'nos-2027']);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /Unrecognised role/);
});

test('a valid role passes validation and reaches credential loading (no refusal)', () => {
  const result = grant(['someone@example.com', '--role', 'door-staff', '--show', 'nos-2027']);
  assert.doesNotMatch(result.output, /REFUSED/);
  assert.match(result.output, /Missing required env var/);
});

// scripts/ops/backfill-door-keys.mts names the door its keys are for: --env live|beta is required, with no default.
// The refusal happens before any environment file or Firestore is touched, so these rows run the real script
// and need no credentials. A script that guessed an environment would key a live door's list from beta tickets.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

const root = path.resolve(__dirname, '../..');
const SCRIPT = 'scripts/ops/backfill-door-keys.mts';

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('pnpm', ['exec', 'tsx', SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    // No credentials in the child: a refusal that reached Firestore would fail differently, and loudly.
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', NODE_ENV: 'test' },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('backfill-door-keys requires --env', () => {
  const cases: Array<[string, string[]]> = [
    ['no arguments', []],
    ['--apply without --env (a live write must never guess its environment)', ['--apply']],
    ['an unknown environment', ['--env', 'prod']],
    ['a wrong-case environment', ['--env', 'LIVE']],
    ['an empty environment', ['--env', '']],
  ];
  for (const [name, args] of cases) {
    test(`${name}: exit 2, the usage message, nothing printed to stdout`, () => {
      const { status, stdout, stderr } = run(args);
      assert.equal(status, 2, stderr);
      assert.match(stderr, /--env live\|beta is required \(no default\)/);
      assert.equal(stdout, '');
    });
  }

  test('the script no longer imports the deleted global switch and derives the door mode from the named environment', () => {
    const source = readFileSync(path.join(root, SCRIPT), 'utf8');
    assert.doesNotMatch(source, /ticketing-test-mode/);
    assert.match(source, /doorIsLiveMode\(env\)/);
  });
});

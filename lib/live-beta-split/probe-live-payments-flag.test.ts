// The live-site probe never guesses the payments mode: `--live` without `--payments testing|live` is a setup error
// (exit 2, stderr names the flag, the run never reaches the credentials check or any request); with the flag and no
// credentials it gets past argument parsing and SKIPs (exit 77). Credentials are never supplied here: the child
// environment has the beta basic-auth variables removed, so no request can be made. Contract go-live-probe-pack A5b is
// not in the static-gate allowlist; its command is parsed with a real YAML parser and run, which is its enforcement.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { parse } from 'yaml';

const root = path.resolve(__dirname, '../..');
const PROBE = path.join(root, 'scripts/checks/cache-headers-probe.mjs');
const CONTRACT = path.join(root, '.agent/memory/project/specs/go-live-probe-pack/contract.yaml');

function credentialFreeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['BETA_BASIC_AUTH_USER'];
  delete env['BETA_BASIC_AUTH_PASSWORD'];
  return env;
}

function runProbe(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('node', [PROBE, ...args], { cwd: root, encoding: 'utf8', timeout: 30_000, env: credentialFreeEnv() });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function parsedCommand(id: string): string {
  const doc: unknown = parse(readFileSync(CONTRACT, 'utf8'), { logLevel: 'silent' });
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>; // generic YAML mapping from the parser
    if (record['id'] === id && typeof record['command'] === 'string') found.push(record['command']);
    Object.values(record).forEach(walk);
  };
  walk(doc);
  assert.equal(found.length, 1, `${id}: exactly one parsed command string`);
  return found[0];
}

describe('cache-headers-probe --live payments flag', () => {
  test('--live --mode launched without --payments exits 2, names --payments and never reaches the credentials check', () => {
    const run = runProbe(['--live', '--mode', 'launched']);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--payments/);
    assert.doesNotMatch(run.stdout, /SKIP/);
  });

  test('--payments with an unknown value is the same setup error', () => {
    const run = runProbe(['--live', '--mode', 'launched', '--payments', 'maybe']);
    assert.equal(run.status, 2);
    assert.doesNotMatch(run.stdout, /SKIP/);
  });

  for (const payments of ['testing', 'live']) {
    test(`--payments ${payments} without credentials gets past argument parsing and SKIPs with exit 77`, () => {
      const run = runProbe(['--live', '--mode', 'launched', '--payments', payments]);
      assert.equal(run.status, 77);
      assert.match(run.stdout, /^SKIP BETA_BASIC_AUTH_USER\/PASSWORD not set/m);
      assert.doesNotMatch(run.stdout, /^(PASS|FAIL) /m);
    });
  }

  test('go-live-probe-pack A5b, parsed by a YAML parser and run, exits 0', () => {
    const command = parsedCommand('A5b');
    const result = spawnSync('bash', ['-c', command], { cwd: root, encoding: 'utf8', timeout: 30_000, env: credentialFreeEnv() });
    assert.equal(result.status, 0, `A5b command must pass: ${command}`);
  });
});

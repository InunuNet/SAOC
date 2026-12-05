// The payments-flag assertions in two door contracts must mean what they say once a real YAML parser has read them.
// A leading `!` in an unquoted YAML scalar is a tag, not a shell negation, so the command the runner receives can differ
// from the one written. These rows parse the contract, take the parsed command string, and run it: it must pass on the
// repo's apphosting.yaml (no launch flag) and fail on a scratch copy that contains the flag. Nothing in the repo is edited.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { parse } from 'yaml';

const root = path.resolve(__dirname, '../..');
const CASES: Array<[string, string]> = [
  ['contracts/door-day-aware.yaml', 'A8'],
  ['contracts/door-reject-test-tickets.yaml', 'A5'],
];

function findCommand(file: string, id: string): string {
  const doc: unknown = parse(readFileSync(path.join(root, file), 'utf8'), { logLevel: 'silent' });
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>; // generic YAML mapping from the parser
    if (record['id'] === id && typeof record['command'] === 'string') found.push(record['command']);
    Object.values(record).forEach(walk);
  };
  walk(doc);
  assert.equal(found.length, 1, `${file} ${id}: exactly one parsed command string`);
  return found[0];
}

function runIn(dir: string, command: string): number | null {
  return spawnSync('bash', ['-c', command], { cwd: dir, encoding: 'utf8', timeout: 30_000 }).status;
}

describe('payments-flag contract commands, as a YAML parser reads them', () => {
  for (const [file, id] of CASES) {
    test(`${file} ${id}: exits 0 on the repo's apphosting.yaml and non-zero when the flag is present`, () => {
      const command = findCommand(file, id);
      const scratch = mkdtempSync(path.join(tmpdir(), 'flag-cmd-'));
      try {
        copyFileSync(path.join(root, 'apphosting.yaml'), path.join(scratch, 'apphosting.yaml'));
        assert.equal(runIn(scratch, command), 0, `the unmodified copy must pass: ${command}`);
        writeFileSync(path.join(scratch, 'apphosting.yaml'), `${readFileSync(path.join(scratch, 'apphosting.yaml'), 'utf8')}\n  - variable: LIVE_PAYMENTS_ENABLED\n    value: 'true'\n`);
        assert.notEqual(runIn(scratch, command), 0, `a copy that carries the flag must fail: ${command}`);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  }
});

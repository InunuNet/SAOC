// The launch-flag assertions in two door contracts must mean what they say once a real YAML parser has read them.
// A leading `!` in an unquoted YAML scalar is a tag, not a shell negation, so the command the runner receives can differ
// from the one written. These rows parse the contract, take the parsed command string, and run it in a scratch copy:
// it must pass on the repo's apphosting.yaml (launched: go-live PR #334, Brad merges; before it, the flags had to be
// absent) and fail on every deviation below. Nothing in the repo is edited.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const SCRIPT = 'scripts/checks/go-live-flags.mjs';
// Each mutation of the launched apphosting.yaml must make the command fail (go-live PR #334, Brad merges;
// before it, these flags had to be absent, so the pre-launch file must fail too).
const MUTATIONS: Array<[string, (yaml: string) => string]> = [
  ['value "false"', (yaml) => yaml.replace(/(variable: LIVE_PAYMENTS_ENABLED\n\s+value: )"true"/, '$1"false"')],
  ['SITE_PUBLIC_LAUNCH value "false"', (yaml) => yaml.replace(/(variable: SITE_PUBLIC_LAUNCH\n\s+value: )"true"/, '$1"false"')],
  ['BUILD added', (yaml) => yaml.replace(/(variable: LIVE_PAYMENTS_ENABLED\n\s+value: "true"\n\s+availability:\n)/, '$1      - BUILD\n')],
  ['flag removed', (yaml) => yaml.replace(/\n  - variable: LIVE_PAYMENTS_ENABLED\n\s+value: "true"\n\s+availability:\n\s+- RUNTIME\n/, '\n')],
  ['declared twice', (yaml) => `${yaml}\n  - variable: SITE_PUBLIC_LAUNCH\n    value: "true"\n    availability:\n      - RUNTIME\n`],
  ['NEXT_PUBLIC_ variant', (yaml) => `${yaml}\n  - variable: NEXT_PUBLIC_LIVE_PAYMENTS_ENABLED\n    value: "true"\n    availability:\n      - RUNTIME\n`],
  ['TICKETING_PAYMENTS_LIVE', (yaml) => `${yaml}\n  - variable: TICKETING_PAYMENTS_LIVE\n    value: "true"\n    availability:\n      - RUNTIME\n`],
];

function scratchWith(yaml: string): string {
  const scratch = mkdtempSync(path.join(tmpdir(), 'flag-cmd-'));
  mkdirSync(path.join(scratch, 'scripts/checks'), { recursive: true });
  copyFileSync(path.join(root, SCRIPT), path.join(scratch, SCRIPT));
  writeFileSync(path.join(scratch, 'apphosting.yaml'), yaml);
  return scratch;
}

describe('launch-flag contract commands, as a YAML parser reads them', () => {
  const launched = readFileSync(path.join(root, 'apphosting.yaml'), 'utf8');
  for (const [file, id] of CASES) {
    test(`${file} ${id}: passes on the launched apphosting.yaml and fails on every deviation`, () => {
      const command = findCommand(file, id);
      const attempts: Array<[string, string, boolean]> = [
        ['launched file', launched, true],
        ...MUTATIONS.map(([label, mutate]): [string, string, boolean] => [label, mutate(launched), false]),
      ];
      for (const [label, yaml, shouldPass] of attempts) {
        if (!shouldPass) assert.notEqual(yaml, launched, `mutation "${label}" must change the file`);
        const scratch = scratchWith(yaml);
        try {
          const status = runIn(scratch, command);
          if (shouldPass) assert.equal(status, 0, `${label} must pass: ${command}`);
          else assert.notEqual(status, 0, `${label} must fail: ${command}`);
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      }
    });
  }
});

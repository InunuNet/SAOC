// Purge step: writes the dry-run manifest for this run. It deletes nothing. Gmail trashing and
// any Firestore apply are manual, from the manifest and messages.jsonl (see docs/launch-e2e.md).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { expect, test } from '@playwright/test';

import { runDir } from './helpers';

const run = promisify(execFile);

test('write the run-scoped dry-run manifest', async () => {
  await run('pnpm', ['exec', 'tsx', 'scripts/ops/purge-run-manifest.mts'], { env: process.env });
  const manifest = path.join(runDir(), 'manifest.json');
  expect(fs.existsSync(manifest)).toBe(true);
  const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { mode: string };
  expect(parsed.mode).toBe('dry-run');
});

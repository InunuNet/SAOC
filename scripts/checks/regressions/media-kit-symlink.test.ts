// Regression test: a symlink inside the media kit that points outside it must not be served.
//   pnpm exec tsx --test scripts/checks/regressions/media-kit-symlink.test.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { resolveMediaKitFileOnDisk } from '../../../lib/media-kit-file';

const SANDBOX = path.join(process.cwd(), '.tmp', 'sandbox');

async function makeKit() {
  await mkdir(SANDBOX, { recursive: true });
  const base = await mkdtemp(path.join(SANDBOX, 'media-kit-symlink-'));
  const root = path.join(base, 'kit');
  const outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'sub'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(root, 'inside.png'), 'inside');
  await writeFile(path.join(root, 'sub', 'real.zip'), 'zip');
  await writeFile(path.join(outside, 'secret.png'), 'secret');
  await symlink(path.join(outside, 'secret.png'), path.join(root, 'leak.png'));
  await symlink(outside, path.join(root, 'leakdir'));
  await symlink(path.join(root, 'inside.png'), path.join(root, 'alias.png'));
  return { base, root };
}

test('serves a real file inside the kit', async () => {
  const { base, root } = await makeKit();
  try {
    const resolved = await resolveMediaKitFileOnDisk(['inside.png'], root);
    assert.equal(resolved, path.join(await realpath(root), 'inside.png'));
    assert.ok(await resolveMediaKitFileOnDisk(['sub', 'real.zip'], root));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('refuses a file symlink that points outside the kit', async () => {
  const { base, root } = await makeKit();
  try {
    assert.equal(await resolveMediaKitFileOnDisk(['leak.png'], root), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('refuses a file reached through a symlinked directory that points outside', async () => {
  const { base, root } = await makeKit();
  try {
    assert.equal(await resolveMediaKitFileOnDisk(['leakdir', 'secret.png'], root), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('allows a symlink that stays inside the kit', async () => {
  const { base, root } = await makeKit();
  try {
    assert.ok(await resolveMediaKitFileOnDisk(['alias.png'], root));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('missing file resolves to null, not an error', async () => {
  const { base, root } = await makeKit();
  try {
    assert.equal(await resolveMediaKitFileOnDisk(['nope.png'], root), null);
    assert.equal(await resolveMediaKitFileOnDisk(['inside.png', 'x.png'], root), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

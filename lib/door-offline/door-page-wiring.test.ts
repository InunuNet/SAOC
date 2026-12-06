import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function source(relative: string): string {
  return readFileSync(join(ROOT, relative), 'utf8');
}

test('the live door page holds no staff identity: no uid, no e-mail (the worker stores it)', () => {
  const page = source('app/admin/(shell)/door/page.tsx');
  assert.match(page, /<DoorScannerClient[^>]*hydrateSessionUid/);
  assert.doesNotMatch(page, /decodedToken|\.uid|\.email/);
});

test('the shell layout leaves the staff e-mail out of the door document only', () => {
  const layout = source('app/admin/(shell)/layout.tsx');
  assert.match(layout, /requestedPath === DOOR_PAGE_PATH \? ''/);
  assert.match(layout, /email=\{shellEmail\}/);
  assert.doesNotMatch(layout, /email=\{session\.decodedToken\.email/);
});

test('the scanner renders the status strip with a session uid, and the not-ready strip while hydrating without one', () => {
  const client = source('components/admin/DoorScannerClient.tsx');
  assert.match(client, /useSessionUid\(givenUid, hydrateSessionUid\)/);
  assert.match(client, /\(sessionUid !== undefined \|\| hydrateSessionUid\) && \(?\s*<DoorStatusStrip\s+state=\{offline\.state\}[^>]*\/>/);
  assert.match(client, /uidUnconfirmed=\{sessionUid === undefined\}/);
  assert.match(client, /useDoorOffline\(sessionUid \?\? null\)/);
});

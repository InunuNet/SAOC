import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function source(relative: string): string {
  return readFileSync(join(ROOT, relative), 'utf8');
}

test('the live door page passes the signed-in uid so the offline strip and controller run', () => {
  const page = source('app/admin/(shell)/door/page.tsx');
  assert.match(page, /<DoorScannerClient[\s\S]*sessionUid=\{session\.decodedToken\.uid\}/);
});

test('the scanner renders the status strip whenever a session uid is present', () => {
  const client = source('components/admin/DoorScannerClient.tsx');
  assert.match(client, /sessionUid !== undefined && \(?\s*<DoorStatusStrip state=\{offline\.state\}[^>]*\/>/);
  assert.match(client, /useDoorOffline\(sessionUid \?\? null\)/);
});

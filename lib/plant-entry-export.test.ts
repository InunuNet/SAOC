import assert from 'node:assert/strict';
import test from 'node:test';

import { handlePlantEntryExport, type ExportSession } from './plant-entry-export.ts';
import type { RegisterRow } from './plant-entry-register.ts';

const ROW: RegisterRow = {
  rowId: 'AS1SS-1',
  surname: 'Smith',
  name: 'Anna',
  societyName: 'Some Society',
  contactCell: '0821234567',
  email: 'anna@example.org',
  growerCode: 'AS1SS',
  plantName: 'Plant',
  classNumber: '12',
  nationalShowJudging: 'Yes',
  saocJudging: 'No',
  plantId: 'AS1SS-1',
  acceptedTerms: 'Yes',
  dateSubmitted: '04 Dec 2026, 01:30',
};

interface Calls {
  capability: number;
  load: number;
}

function run(session: ExportSession<string>, allowed: boolean) {
  const calls: Calls = { capability: 0, load: 0 };
  const response = handlePlantEntryExport<string>({
    getSession: async () => session,
    hasCapability: async () => {
      calls.capability += 1;
      return allowed;
    },
    loadRows: async () => {
      calls.load += 1;
      return [ROW];
    },
  });
  return { response, calls };
}

test('no session and an invalid session are 401, uncached, and read nothing', async () => {
  for (const reason of ['no-session', 'invalid-session']) {
    const { response, calls } = run({ ok: false, reason }, true);
    const result = await response;
    assert.equal(result.status, 401);
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    assert.equal(await result.text(), 'Unauthorized');
    assert.deepEqual(calls, { capability: 0, load: 0 });
  }
});

test('any other session refusal is 403 and reads nothing', async () => {
  const { response, calls } = run({ ok: false, reason: 'not-admin' }, true);
  const result = await response;
  assert.equal(result.status, 403);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(calls, { capability: 0, load: 0 });
});

test('a signed-in admin without the capability is 403 and no entry is read', async () => {
  const { response, calls } = run({ ok: true, decodedToken: 'token' }, false);
  const result = await response;
  assert.equal(result.status, 403);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.equal(await result.text(), 'Forbidden');
  assert.deepEqual(calls, { capability: 1, load: 0 });
});

test('an allowed admin gets the CSV attachment, uncached, with the byte order mark', async () => {
  const { response, calls } = run({ ok: true, decodedToken: 'token' }, true);
  const result = await response;
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Content-Type'), 'text/csv; charset=utf-8');
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.match(result.headers.get('Content-Disposition') ?? '', /^attachment; filename="/);
  // Response.text() strips a leading BOM, so check the raw bytes (EF BB BF).
  const bytes = new Uint8Array(await result.arrayBuffer());
  assert.deepEqual(Array.from(bytes.slice(0, 3)), [0xef, 0xbb, 0xbf]);
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  assert.ok(text.includes('AS1SS-1'));
  assert.ok(text.includes(',Accepted terms,Date submitted\n'));
  assert.ok(text.endsWith(',Yes,"04 Dec 2026, 01:30"'));
  assert.deepEqual(calls, { capability: 1, load: 1 });
});

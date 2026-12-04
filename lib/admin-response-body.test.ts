import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { readAdminResponseBody } from './admin-response-body';

test('a JSON object body is returned as is', async () => {
  const body = await readAdminResponseBody<{ success?: boolean }>(
    new Response(JSON.stringify({ success: true })),
  );
  assert.deepEqual(body, { success: true });
});

test('a plain-text body (a gateway or wall error page) yields an empty object', async () => {
  const body = await readAdminResponseBody(new Response('Unauthorized', { status: 401 }));
  assert.deepEqual(body, {});
});

test('a JSON null or array body yields an empty object', async () => {
  assert.deepEqual(await readAdminResponseBody(new Response('null')), {});
  assert.deepEqual(await readAdminResponseBody(new Response('[1]')), {});
});

test('no admin table calls res.json() without a guard', () => {
  for (const table of [
    'components/admin/VendorReviewTable.tsx',
    'components/admin/VendorApplicationReviewTable.tsx',
  ]) {
    const source = readFileSync(path.join(process.cwd(), table), 'utf8');
    assert.ok(!/\(await res\.json\(\)\)/.test(source), `${table} has an unguarded res.json()`);
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { invalidAdminBodyResponse, readAdminJsonObject } from './admin-json-body';

function bodyOf(text: string): Request {
  return new Request('https://saoc.example/api/admin/x', { method: 'POST', body: text });
}

test('a JSON object is returned as is', async () => {
  const result = await readAdminJsonObject(bodyOf('{"bookingRef":"A"}'));
  assert.deepEqual(result, { ok: true, body: { bookingRef: 'A' } });
});

test('null, arrays, scalars and unparseable text are refused', async () => {
  for (const text of ['null', '[]', '[1]', '5', '"x"', 'true', 'not json', '']) {
    const result = await readAdminJsonObject(bodyOf(text));
    assert.equal(result.ok, false, `body ${JSON.stringify(text)} must be refused`);
  }
});

test('the refusal response is a 400 with the route error shape', async () => {
  const response = invalidAdminBodyResponse();
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Invalid request body.' });
});

test('the four admin routes read their body through the shared helper', () => {
  const routes = [
    'app/api/admin/vendors/[id]/payment/route.ts',
    'app/api/admin/checkin/route.ts',
    'app/api/admin/tickets/comp/route.ts',
    'app/api/admin/vendors/[id]/review/route.ts',
  ];
  for (const route of routes) {
    const source = readFileSync(path.join(process.cwd(), route), 'utf8');
    assert.ok(source.includes('readAdminJsonObject('), `${route} must use readAdminJsonObject`);
    assert.ok(!source.includes('request.json()'), `${route} must not call request.json() itself`);
  }
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NextRequest } from 'next/server';

import { POST } from '@/app/api/admin/session/route';

import { MAX_SESSION_BODY_BYTES } from './admin-session-body';

// No Sec-Fetch-Site or Origin header: a non-browser client, which the cross-site guard lets through.
function post(body: string): NextRequest {
  return new NextRequest('https://example.test/api/admin/session', { method: 'POST', body });
}

async function errorOf(response: Response): Promise<string> {
  const parsed: unknown = await response.json();
  assert.ok(typeof parsed === 'object' && parsed !== null && 'error' in parsed);
  return String((parsed as { error: unknown }).error);
}

describe('POST /api/admin/session body handling', () => {
  it('answers 413 to an oversized body', async () => {
    const response = await POST(post('a'.repeat(MAX_SESSION_BODY_BYTES + 1)));
    assert.equal(response.status, 413);
    assert.equal(await errorOf(response), 'Request body too large');
  });

  it('answers 400 to a body that is not valid JSON', async () => {
    const response = await POST(post('{not json'));
    assert.equal(response.status, 400);
    assert.equal(await errorOf(response), 'Invalid request body');
  });

  it('answers 400 to JSON that is not an object', async () => {
    for (const text of ['[]', 'null', '"x"', '5']) {
      const response = await POST(post(text));
      assert.equal(response.status, 400, text);
    }
  });

  it('answers 400 when idToken is missing', async () => {
    const response = await POST(post('{}'));
    assert.equal(response.status, 400);
    assert.equal(await errorOf(response), 'idToken is required');
  });
});

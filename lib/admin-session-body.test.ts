import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_SESSION_BODY_BYTES, readBodyCapped } from './admin-session-body';

function postWith(body: string | Uint8Array | null): Request {
  return new Request('https://example.test/api/admin/session', { method: 'POST', body });
}

describe('readBodyCapped', () => {
  it('returns the text of a small body', async () => {
    const result = await readBodyCapped(postWith('{"idToken":"abc"}'));
    assert.deepEqual(result, { ok: true, text: '{"idToken":"abc"}' });
  });

  it('treats a missing body as empty', async () => {
    const result = await readBodyCapped(postWith(null));
    assert.deepEqual(result, { ok: true, text: '' });
  });

  it('accepts a body of exactly the cap', async () => {
    const result = await readBodyCapped(postWith('a'.repeat(MAX_SESSION_BODY_BYTES)));
    assert.equal(result.ok, true);
  });

  it('refuses a body over the cap as too-large (the route answers 413)', async () => {
    const result = await readBodyCapped(postWith('a'.repeat(MAX_SESSION_BODY_BYTES + 1)));
    assert.deepEqual(result, { ok: false, reason: 'too-large' });
  });

  it('counts bytes actually read, not a Content-Length header', async () => {
    const request = new Request('https://example.test/api/admin/session', {
      method: 'POST',
      headers: { 'content-length': '10' },
      body: 'a'.repeat(MAX_SESSION_BODY_BYTES * 2),
    });
    assert.deepEqual(await readBodyCapped(request), { ok: false, reason: 'too-large' });
  });

  it('reports read-failed when the stream errors (the route answers 400)', async () => {
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('socket reset'));
      },
    });
    // Request-like stand-in: readBodyCapped only touches .body.getReader().
    const request = { body: failing } as unknown as Request; // only .body is read by the helper
    assert.deepEqual(await readBodyCapped(request), { ok: false, reason: 'read-failed' });
  });
});

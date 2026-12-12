import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  draftRedirectTarget,
  isDraftAuthorised,
  isRevalidateAuthorised,
} from './sanity-secret-auth';

const SECRET = 'test-secret-value-0123456789abcdef';

describe('isRevalidateAuthorised', () => {
  it('accepts the correct x-sanity-secret header', () => {
    const headers = new Headers({ 'x-sanity-secret': SECRET });
    assert.equal(isRevalidateAuthorised(headers, SECRET), true);
  });

  it('refuses a wrong header value', () => {
    const headers = new Headers({ 'x-sanity-secret': 'wrong' });
    assert.equal(isRevalidateAuthorised(headers, SECRET), false);
  });

  it('refuses a missing header', () => {
    assert.equal(isRevalidateAuthorised(new Headers(), SECRET), false);
  });

  it('refuses when no secret is configured, even with an empty header', () => {
    const headers = new Headers({ 'x-sanity-secret': '' });
    assert.equal(isRevalidateAuthorised(headers, undefined), false);
    assert.equal(isRevalidateAuthorised(headers, ''), false);
  });

  it('never reads a query-string secret (only headers are passed in)', () => {
    // The function takes headers only; a ?secret= value has no way in.
    assert.equal(isRevalidateAuthorised(new Headers({ authorization: SECRET }), SECRET), false);
  });
});

describe('isDraftAuthorised', () => {
  it('accepts the exact secret and refuses everything else', () => {
    assert.equal(isDraftAuthorised(SECRET, SECRET), true);
    assert.equal(isDraftAuthorised(`${SECRET}x`, SECRET), false);
    assert.equal(isDraftAuthorised(null, SECRET), false);
    assert.equal(isDraftAuthorised(SECRET, undefined), false);
  });
});

describe('draftRedirectTarget', () => {
  it('keeps a same-origin relative path', () => {
    assert.equal(draftRedirectTarget('/events/spring-show'), '/events/spring-show');
  });

  it('falls back to / for attacker-chosen targets', () => {
    for (const bad of [
      'https://evil.example/x',
      '//evil.example',
      '/\\evil.example',
      'javascript:alert(1)',
      '/ok\nSet-Cookie: a=b',
      'events',
      null,
    ]) {
      assert.equal(draftRedirectTarget(bad), '/', String(bad));
    }
  });
});

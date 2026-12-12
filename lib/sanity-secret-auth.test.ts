// Run as: tsx --test --experimental-test-module-mocks lib/sanity-secret-auth.test.ts
//
// The constant-time property is guarded by behaviour, not by reading source: the module that
// provides constantTimeStringEqual is replaced with a recording stand-in, and both authorisers
// must call it (for a correct and for a wrong same-length secret) and return what it returned.
// An authoriser that compares inline (`headers.get(...) === expected`, `Object.is`, an alias,
// whatever the variable names) never reaches the stand-in and fails these tests.

import assert from 'node:assert/strict';
import { before, beforeEach, describe, it, mock } from 'node:test';

const SECRET = 'test-secret-value-0123456789abcdef';
const SAME_LENGTH_WRONG = 'x'.repeat(SECRET.length);

const compareCalls: Array<[string, string]> = [];
let forcedResult: boolean | null = null;

type Auth = typeof import('./sanity-secret-auth');
let draftRedirectTarget: Auth['draftRedirectTarget'];
let isDraftAuthorised: Auth['isDraftAuthorised'];
let isRevalidateAuthorised: Auth['isRevalidateAuthorised'];

before(async () => {
  const realRecoveryToken = await import('./recovery-token');
  mock.module(new URL('./recovery-token.ts', import.meta.url).href, {
    namedExports: {
      ...realRecoveryToken,
      constantTimeStringEqual: (a: string, b: string): boolean => {
        compareCalls.push([a, b]);
        return forcedResult ?? realRecoveryToken.constantTimeStringEqual(a, b);
      },
    },
  });
  ({ draftRedirectTarget, isDraftAuthorised, isRevalidateAuthorised } = await import(
    './sanity-secret-auth'
  ));
});

beforeEach(() => {
  compareCalls.length = 0;
  forcedResult = null;
});

describe('both authorisers compare through constantTimeStringEqual', () => {
  const authorisers: Array<[string, (provided: string) => boolean]> = [
    ['isRevalidateAuthorised', (p) => isRevalidateAuthorised(new Headers({ 'x-sanity-secret': p }), SECRET)],
    ['isDraftAuthorised', (p) => isDraftAuthorised(p, SECRET)],
  ];

  for (const [name, authorise] of authorisers) {
    it(`${name}: a correct secret reaches the compare and passes`, () => {
      assert.equal(authorise(SECRET), true);
      assert.deepEqual(compareCalls, [[SECRET, SECRET]]);
    });

    it(`${name}: a wrong secret of the same length reaches the compare and fails`, () => {
      assert.equal(authorise(SAME_LENGTH_WRONG), false);
      assert.deepEqual(compareCalls, [[SAME_LENGTH_WRONG, SECRET]]);
    });

    it(`${name}: returns exactly what the compare returned (a forced false beats a correct secret)`, () => {
      forcedResult = false;
      assert.equal(authorise(SECRET), false);
      assert.equal(compareCalls.length, 1);
    });

    it(`${name}: returns exactly what the compare returned (a forced true is passed through)`, () => {
      forcedResult = true;
      assert.equal(authorise(SAME_LENGTH_WRONG), true);
      assert.equal(compareCalls.length, 1);
    });
  }
});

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
    assert.equal(draftRedirectTarget('/preview/x'), '/preview/x');
  });

  it('turns a protocol-relative or absolute URL into /', () => {
    assert.equal(draftRedirectTarget('//evil.example'), '/');
    assert.equal(draftRedirectTarget('https://evil.example'), '/');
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

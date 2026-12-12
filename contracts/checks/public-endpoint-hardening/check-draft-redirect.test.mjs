// GET /api/draft: with the correct secret it enables draft mode and redirects, and the redirect
// target is always a same-site path, whatever `slug` the link carries. This observes the real
// route and the real next/navigation redirect(), so a hand-built or unvalidated redirect fails here
// whatever its source looks like. A wrong or missing secret is 401 and does not enable draft mode.
//
// Run as: npx tsx --test --experimental-test-module-mocks \
//   contracts/checks/public-endpoint-hardening/check-draft-redirect.test.mjs

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { NextRequest } from 'next/server';

const SECRET = 'test-draft-secret-0123456789abcdef';
process.env.SANITY_REVALIDATE_SECRET = SECRET;
delete process.env.SAOC_APP_SECRETS;

let enabled = 0;
mock.module('next/headers', {
  namedExports: { draftMode: async () => ({ enable: () => { enabled += 1; } }) },
});

const { GET } = await import('../../../app/api/draft/route.ts');

/** Calls the route and returns { status, location } where location comes from redirect()'s digest
 *  (NEXT_REDIRECT;<type>;<url>;<status>;) or a Location header, whichever the route produced. */
async function call(query) {
  try {
    const res = await GET(new NextRequest(`http://localhost/api/draft?${query}`));
    return { status: res.status, location: res.headers.get('location') };
  } catch (error) {
    const digest = String(error?.digest ?? '');
    const [tag, , url, status] = digest.split(';');
    assert.equal(tag, 'NEXT_REDIRECT', `unexpected throw: ${digest || error}`);
    return { status: Number(status), location: url };
  }
}

const SAME_SITE_PATH = /^\/(?![/\\])[^\\\u0000-\u001f\u007f]*$/;

test('correct secret: every slug ends in a same-site path', async () => {
  const cases = [
    ['//evil.example', '/'],
    ['https://evil.example', '/'],
    ['/\\evil.example', '/'],
    ['/%2F%2Fevil.example', '/%2F%2Fevil.example'],
    ['/\t/evil.example', '/'],
    ['/\r/evil.example', '/'],
    ['/\u0000/evil.example', '/'],
    ['/\n/evil.example', '/'],
    ['/preview/x', '/preview/x'],
  ];
  for (const [slug, expected] of cases) {
    enabled = 0;
    const { status, location } = await call(`secret=${SECRET}&slug=${encodeURIComponent(slug)}`);
    assert.ok(status >= 300 && status < 400, `${slug}: status ${status}`);
    assert.match(location, SAME_SITE_PATH, `${slug}: location ${location}`);
    assert.equal(location, expected, slug);
    assert.equal(new URL(location, 'https://site.example').host, 'site.example', `${slug}: host`);
    assert.equal(enabled, 1, `${slug}: draft mode enabled once`);
  }
});

test('correct secret and no slug: redirects to /', async () => {
  const { location } = await call(`secret=${SECRET}`);
  assert.equal(location, '/');
});

test('wrong, wrong-length and missing secrets are 401 and do not enable draft mode', async () => {
  enabled = 0;
  for (const query of [`secret=wrong&slug=/preview/x`, `secret=${SECRET}x&slug=/preview/x`, 'slug=/preview/x', 'secret=&slug=/preview/x']) {
    const res = await GET(new NextRequest(`http://localhost/api/draft?${query}`));
    assert.equal(res.status, 401, query);
    assert.equal(res.headers.get('location'), null, query);
  }
  assert.equal(enabled, 0);
});

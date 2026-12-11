import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NextRequest } from 'next/server';

import { isFirebaseAuthProxyPath, proxy } from '../proxy';

const HOSTS = ['saoc.co.za', 'beta.saoc.co.za', 'nos.saoc.co.za', 'beta.nos.saoc.co.za'];
const PATHS = ['/__/auth/handler', '/__/auth/iframe', '/__/firebase/init.json'];

test('the Firebase handler paths pass straight through on every host', async () => {
  for (const host of HOSTS) {
    for (const path of PATHS) {
      // No Authorization header: the beta wall must not stop these, and nothing rewrites them.
      const request = new NextRequest(`https://${host}${path}?apiKey=k`, { headers: { host } });
      const response = await proxy(request);
      const label = `${host}${path}`;
      assert.equal(response.status, 200, label);
      assert.equal(response.headers.get('x-middleware-next'), '1', label);
      assert.equal(response.headers.get('x-middleware-rewrite'), null, label);
      assert.equal(response.headers.get('location'), null, label);
      assert.equal(response.headers.get('www-authenticate'), null, label);
    }
  }
});

test('encoded or traversal paths under the Firebase prefixes are refused with 400', async () => {
  const bad = [
    '/__/auth/%252e%252e/robots.txt',
    '/__/firebase/%2e%2e%2fx',
    '/__/AUTH/%252e%252e/x',
    '/__/auth/..%2fadmin',
    '/__/auth//x',
    '/__/auth/a%5cb',
  ];
  for (const host of HOSTS) {
    for (const path of bad) {
      const request = new NextRequest(`https://${host}${path}`, { headers: { host } });
      const response = await proxy(request);
      const label = `${host}${path}`;
      assert.equal(response.status, 400, label);
      assert.equal(response.headers.get('x-middleware-next'), null, label);
      assert.equal(response.headers.get('x-middleware-rewrite'), null, label);
    }
  }
});

test('real Firebase handler paths with a query still pass through on every host', async () => {
  const good = ['/__/auth/handler?apiKey=x&authType=signInViaPopup', '/__/auth/iframe.js'];
  for (const host of HOSTS) {
    for (const path of good) {
      const request = new NextRequest(`https://${host}${path}`, { headers: { host } });
      const response = await proxy(request);
      const label = `${host}${path}`;
      assert.equal(response.status, 200, label);
      assert.equal(response.headers.get('x-middleware-next'), '1', label);
    }
  }
});

test('only the two Firebase prefixes qualify', () => {
  assert.equal(isFirebaseAuthProxyPath('/__/auth/handler'), true);
  assert.equal(isFirebaseAuthProxyPath('/__/firebase/init.json'), true);
  for (const path of ['/__/auth', '/__/authx/handler', '/__/other/x', '/admin', '/__/auth/../admin']) {
    assert.equal(isFirebaseAuthProxyPath(path), false, path);
  }
});

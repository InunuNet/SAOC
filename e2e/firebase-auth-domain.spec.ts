// Plain-Node unit tests (no browser, no server): which authDomain the client Firebase app uses,
// and that proxy.ts leaves Firebase Auth's /__/ handler paths alone on every host so the
// next.config.ts rewrite (not a NOS prefix or a redirect) is what answers them.
import { expect, test } from '@playwright/test';
import { NextRequest } from 'next/server';

import { OWN_AUTH_DOMAIN_HOSTS, resolveAuthDomain } from '../lib/firebase-auth-domain';
import { isHostNeutralPath, proxy } from '../proxy';

const DEFAULT_DOMAIN = 'saoc-webapp.firebaseapp.com';
const AUTH_PATHS = ['/__/auth/handler', '/__/auth/iframe', '/__/auth/iframe.js', '/__/firebase/init.json'];
const PROXY_HOSTS = [
  'saoc.co.za',
  'nos.saoc.co.za',
  'beta.saoc.co.za',
  'beta.nos.saoc.co.za',
  'dev.saoc.co.za',
  'localhost:3000',
  'nos.localhost:3000',
];

test.describe('resolveAuthDomain', () => {
  for (const host of OWN_AUTH_DOMAIN_HOSTS) {
    test(`own host ${host} serves its own handler`, () => {
      expect(resolveAuthDomain(host, DEFAULT_DOMAIN)).toBe(host);
    });
  }

  test('hostname match ignores case and surrounding space', () => {
    expect(resolveAuthDomain(' SAOC.co.za ', DEFAULT_DOMAIN)).toBe('saoc.co.za');
  });

  test('unknown, local, www and platform hosts keep the default', () => {
    for (const host of [
      'localhost',
      'nos.localhost',
      'www.saoc.co.za',
      'saoc-webapp--x.hosted.app',
      'evil-saoc.co.za',
      'saoc.co.za.evil.com',
      '',
    ]) {
      expect(resolveAuthDomain(host, DEFAULT_DOMAIN)).toBe(DEFAULT_DOMAIN);
    }
  });

  test('server render (no hostname) keeps the default, even when undefined', () => {
    expect(resolveAuthDomain(undefined, DEFAULT_DOMAIN)).toBe(DEFAULT_DOMAIN);
    expect(resolveAuthDomain(undefined, undefined)).toBeUndefined();
  });
});

test.describe('proxy leaves /__/ paths alone', () => {
  test('they are host-neutral paths', () => {
    for (const path of AUTH_PATHS) expect(isHostNeutralPath(path)).toBe(true);
  });

  for (const host of PROXY_HOSTS) {
    test(`no rewrite or redirect on ${host}`, async () => {
      for (const path of AUTH_PATHS) {
        const url = `https://${host}${path}?apiKey=x&providerId=google.com`;
        const request = new NextRequest(url, { headers: { host } });
        const response = await proxy(request);
        expect(response.status, `${host}${path}`).not.toBe(308);
        expect(response.headers.get('location')).toBeNull();
        expect(response.headers.get('x-middleware-rewrite')).toBeNull();
      }
    });
  }
});

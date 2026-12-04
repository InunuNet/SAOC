// proxy.ts must 308 /faq and /plant-entry (and /tickets) from the SAOC host to the NOS origin of the
// SAME environment, with the query string kept, and must leave an SAOC page alone.
//
// This DRIVES the real `proxy` function with constructed requests and reads the answer (status and
// Location), instead of pinning a line of source: the redirect logic is environment-aware now
// (origins come from originsFor(env)), so its source text is free to change while the behaviour
// stays. Run through tsx so proxy.ts and its '@/' imports load. No server, no network.
// Fake wall credentials are set through process.env for this process only.
import { NextRequest } from 'next/server';

import { proxy } from '../../../proxy.ts';

const USER = 'fake-wall-user-not-a-secret';
const PASSWORD = 'fake-wall-password-not-a-secret';
process.env.NODE_ENV = 'production';
process.env.K_SERVICE = 'check-redirect';
process.env.BETA_BASIC_AUTH_USER = USER;
process.env.BETA_BASIC_AUTH_PASSWORD = PASSWORD;
delete process.env.SITE_PUBLIC_LAUNCH;
const AUTH = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

const SAOC_HOST = 'beta.saoc.co.za';
const NOS_ORIGIN = 'https://beta-nos.saoc.co.za';
const QUERY = '?ref=check&b=two';
const SHOW_PATHS = ['/faq', '/plant-entry', '/tickets'];

const failures = [];

async function ask(path, headers = {}) {
  const request = new NextRequest(`https://${SAOC_HOST}${path}`, {
    headers: { host: SAOC_HOST, authorization: AUTH, ...headers },
  });
  return proxy(request);
}

for (const path of SHOW_PATHS) {
  const response = await ask(`${path}${QUERY}`);
  const location = response.headers.get('location');
  if (response.status !== 308) failures.push(`${path}: status ${response.status}, expected 308`);
  if (location !== `${NOS_ORIGIN}${path}${QUERY}`) {
    failures.push(`${path}: Location ${String(location)}, expected ${NOS_ORIGIN}${path}${QUERY}`);
  }
}

// The target never follows a client-controlled header.
const spoofed = await ask(`/faq${QUERY}`, { 'x-forwarded-host': 'evil.example' });
const spoofedLocation = spoofed.headers.get('location') ?? '';
if (spoofedLocation.includes('evil.example')) failures.push(`/faq: Location followed X-Forwarded-Host (${spoofedLocation})`);

// An SAOC page is not handed to the show.
const own = await ask('/about');
if (own.status >= 300 && own.status < 400) failures.push(`/about: redirected (${own.status}) to ${String(own.headers.get('location'))}`);

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log('PASS: /faq, /plant-entry and /tickets 308 to the NOS origin of the same environment with the query kept');

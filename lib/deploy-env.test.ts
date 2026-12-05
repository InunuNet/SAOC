import assert from 'node:assert/strict';
import test from 'node:test';

import {
  adminNoticeAudience,
  BETA_DAILY_MAIL_CAP,
  canonicalRedirectOrigin,
  checkinEnvFor,
  envOfFormRecord,
  envOfPaymentRecord,
  formRecordVisibleIn,
  hostContext,
  isPlatformHostname,
  mailAllowed,
  normaliseHostname,
  orderModeMatches,
  ozowKeyNames,
  ozowNoticeIsTestMatches,
  paymentModeFor,
  paymentRecordHoldsSeatIn,
  paymentRecordVisibleIn,
  originsFor,
  resolveCrossSiteHop,
  wallPolicy,
} from './deploy-env';

const PLATFORM_HOST = 'saoc-prod--saoc-webapp.europe-west4.hosted.app';
const HTTPS = 'https://';
const UNKNOWN = { env: 'unknown', site: null };

function hosted(host: string | null, forwardedHost: string | null = null) {
  return hostContext({ host, forwardedHost, hostedRuntime: true });
}

test('the four public hostnames resolve to their environment and site', () => {
  assert.deepEqual(hosted('saoc.co.za'), { env: 'live', site: 'saoc' });
  assert.deepEqual(hosted('nos.saoc.co.za'), { env: 'live', site: 'nos' });
  assert.deepEqual(hosted('beta.saoc.co.za'), { env: 'beta', site: 'saoc' });
  assert.deepEqual(hosted('beta.nos.saoc.co.za'), { env: 'beta', site: 'nos' });
});

test('case, port and a trailing dot are normalised', () => {
  assert.deepEqual(hosted('BETA.SAOC.CO.ZA:443'), { env: 'beta', site: 'saoc' });
  assert.deepEqual(hosted('beta.saoc.co.za.'), { env: 'beta', site: 'saoc' });
});

test('the show hosts match exactly: no suffix, subdomain, lookalike or hyphen form is accepted', () => {
  assert.deepEqual(hosted('BETA.NOS.SAOC.CO.ZA'), { env: 'beta', site: 'nos' });
  assert.deepEqual(hosted('beta.nos.saoc.co.za.'), { env: 'beta', site: 'nos' });
  assert.deepEqual(hosted('beta.nos.saoc.co.za:443'), { env: 'beta', site: 'nos' });
  assert.deepEqual(hosted('NOS.SAOC.CO.ZA.:443'), { env: 'live', site: 'nos' });
  for (const hostile of [
    'x.nos.saoc.co.za',
    'x.beta.nos.saoc.co.za',
    'beta.beta.nos.saoc.co.za',
    'beta.nos.saoc.co.za.evil.com',
    'nos.saoc.co.za.evil.com',
    'evilbeta.nos.saoc.co.za',
    'evilnos.saoc.co.za',
    `beta${'-'}nos.saoc.co.za`,
    'nos.beta.saoc.co.za',
    'beta.nos.saoc.co.za@evil.com',
    'beta.nos.saoc.co.za:443@evil.com',
    'beta.nos.saoc.co.za..',
    'beta.nos.saoc.co.za:',
  ]) {
    assert.deepEqual(hosted(hostile), UNKNOWN, hostile);
    assert.deepEqual(hosted(PLATFORM_HOST, hostile), UNKNOWN, `xfh ${hostile}`);
  }
  assert.equal(normaliseHostname('Beta.Nos.Saoc.Co.Za.:443'), 'beta.nos.saoc.co.za');
});

test('the platform host is dropped and the forwarded custom domain decides', () => {
  assert.deepEqual(hosted(PLATFORM_HOST, 'beta.nos.saoc.co.za'), { env: 'beta', site: 'nos' });
  assert.deepEqual(hosted(PLATFORM_HOST), UNKNOWN);
});

test('disagreeing Host and X-Forwarded-Host fail closed', () => {
  assert.deepEqual(hosted('beta.saoc.co.za', 'saoc.co.za'), UNKNOWN);
  assert.deepEqual(hosted(PLATFORM_HOST, 'saoc.co.za, beta.saoc.co.za'), UNKNOWN);
  assert.deepEqual(hosted('beta.saoc.co.za', 'beta.nos.saoc.co.za'), UNKNOWN);
  assert.deepEqual(hosted('nos.saoc.co.za', 'evil.example'), UNKNOWN);
  assert.deepEqual(hosted('beta.saoc.co.za', 'localhost'), UNKNOWN);
});

test('malformed, empty-entry and comma Host values are unknown', () => {
  assert.deepEqual(hosted('saoc.co.za', ''), UNKNOWN);
  assert.deepEqual(hosted('beta.saoc.co.za', ' , '), UNKNOWN);
  assert.deepEqual(hosted(null, 'saoc.co.za,'), UNKNOWN);
  assert.deepEqual(hosted('saoc.co.za, saoc.co.za'), UNKNOWN);
  assert.deepEqual(hosted('saoc.co.za:443@evil.com'), UNKNOWN);
  assert.deepEqual(hosted('saoc.co.za..'), UNKNOWN);
});

test('platform names abstain from the vote', () => {
  const runApp = 'saoc-prod-1003063203247.europe-west4.run.app';
  assert.deepEqual(hosted(runApp, 'nos.saoc.co.za'), { env: 'live', site: 'nos' });
  assert.deepEqual(hosted('saoc.co.za', 'evil.hosted.app'), { env: 'live', site: 'saoc' });
  assert.deepEqual(hosted(runApp, PLATFORM_HOST), UNKNOWN);
  assert.equal(isPlatformHostname('run.app.evil.example'), false);
  assert.equal(isPlatformHostname('x.run.app:443@evil.com'), false);
});

test('normaliseHostname applies the strict grammar', () => {
  assert.equal(normaliseHostname(' Beta.SAOC.co.za.:8080 '), 'beta.saoc.co.za');
  assert.equal(normaliseHostname('[::1]:3002'), null);
  assert.equal(normaliseHostname('a..b'), null);
  assert.equal(normaliseHostname('saoc.co.za:123456'), null);
  assert.equal(normaliseHostname(''), null);
});

test('look-alike and missing hosts are unknown', () => {
  for (const host of ['evilbeta.saoc.co.za', 'beta.saoc.co.za.evil.example', 'nos.attacker.example', '', null]) {
    assert.deepEqual(hosted(host), UNKNOWN, String(host));
  }
});

test('local hosts count only off App Hosting', () => {
  assert.deepEqual(hostContext({ host: 'localhost:3002', hostedRuntime: false }), {
    env: 'local',
    site: 'saoc',
  });
  assert.deepEqual(hosted('localhost:3002'), UNKNOWN);
  assert.deepEqual(hosted('dev.saoc.co.za'), UNKNOWN);
});

test('wall policy: launch lifts only the live wall; unknown refuses credentials', () => {
  assert.deepEqual(wallPolicy('live', 'true'), { prompt: false, acceptCredentials: true, noindex: false });
  assert.equal(wallPolicy('live', 'TRUE').prompt, true);
  assert.equal(wallPolicy('beta', 'true').prompt, true);
  assert.equal(wallPolicy('unknown', 'true').acceptCredentials, false);
});

test('payment mode: live needs the exact flag, beta is always sandbox, unknown is off', () => {
  assert.equal(paymentModeFor('live', 'true'), 'live');
  assert.equal(paymentModeFor('live', ' true'), 'off');
  assert.equal(paymentModeFor('live', undefined), 'off');
  assert.equal(paymentModeFor('beta', 'true'), 'sandbox');
  assert.equal(paymentModeFor('unknown', 'true'), 'off');
});

test('the live key names never name a sandbox key and the reverse', () => {
  assert.ok(Object.values(ozowKeyNames('live')).every((name) => !name.includes('SANDBOX')));
  assert.ok(Object.values(ozowKeyNames('sandbox')).every((name) => name.includes('SANDBOX')));
});

test('notice IsTest and order stamp must match the verified mode', () => {
  assert.equal(ozowNoticeIsTestMatches('live', 'true'), false);
  assert.equal(ozowNoticeIsTestMatches('sandbox', null), false);
  assert.equal(orderModeMatches(false, 'live'), true);
  assert.equal(orderModeMatches('false', 'live'), false);
  assert.equal(orderModeMatches(undefined, 'sandbox'), true);
});

test('record views: unstamped payments and forms are beta; only an exact live stamp is live', () => {
  assert.equal(paymentRecordVisibleIn('live', undefined), false);
  assert.equal(paymentRecordVisibleIn('local', true), true);
  assert.equal(formRecordVisibleIn('live', undefined), false);
  assert.equal(formRecordVisibleIn('beta', undefined), true);
  assert.equal(formRecordVisibleIn('live', 'BETA'), false);
  assert.equal(formRecordVisibleIn('beta', 'LIVE'), true);
  assert.equal(formRecordVisibleIn('unknown', 'live'), false);
  assert.equal(envOfPaymentRecord('false'), 'unknown');
  assert.equal(envOfFormRecord(null), 'beta');
  assert.equal(envOfFormRecord('live'), 'live');
  assert.equal(orderModeMatches(null, 'sandbox'), false);
});

test('a malformed payment record holds its seat everywhere', () => {
  for (const env of ['live', 'beta', 'local', 'unknown'] as const) {
    assert.equal(paymentRecordHoldsSeatIn(env, null), true, env);
  }
  assert.equal(paymentRecordHoldsSeatIn('live', true), false);
  assert.equal(paymentRecordHoldsSeatIn('beta', true), true);
  assert.equal(paymentRecordHoldsSeatIn('unknown', false), true);
});

test('door environment, notice audience and mail cap', () => {
  assert.equal(checkinEnvFor('unknown'), 'unknown');
  assert.equal(adminNoticeAudience('beta'), 'owner');
  assert.equal(adminNoticeAudience('unknown'), 'none');
  assert.equal(mailAllowed('beta', BETA_DAILY_MAIL_CAP - 1), true);
  assert.equal(mailAllowed('beta', BETA_DAILY_MAIL_CAP), false);
  assert.equal(mailAllowed('beta', Number.NaN), false);
  assert.equal(mailAllowed('unknown', 0), false);
});

test('www redirects to the apex and cross-site hops stay on the table origins', () => {
  assert.equal(canonicalRedirectOrigin('WWW.SAOC.CO.ZA:443'), `${HTTPS}saoc.co.za`);
  assert.equal(canonicalRedirectOrigin('beta.saoc.co.za'), null);
  assert.equal(
    resolveCrossSiteHop('/go/nos/tickets', '?a=1', 'beta'),
    `${HTTPS}beta.nos.saoc.co.za/tickets?a=1`,
  );
  assert.equal(
    resolveCrossSiteHop('/go/nos//evil.example/x', '', 'live'),
    `${HTTPS}nos.saoc.co.za/evil.example/x`,
  );
  assert.equal(resolveCrossSiteHop('/go/nosx', '', 'live'), null);
  assert.equal(resolveCrossSiteHop('/go/nos/tickets', '', 'unknown'), null);
});

test('no hop path or query can change the origin of the target (open redirect vectors)', () => {
  // Paths are given as the route handler sees them: the pathname of `new URL(request.url)`, where
  // a backslash is already a slash and dot segments and %-escapes are as the URL parser leaves them.
  const hostile = [
    '/go/nos//evil.example',
    '/go/nos///evil.example/x',
    '/go/nos/%2F%2Fevil.example',
    '/go/nos/%5Cevil.example',
    new URL('http://h/go/nos/\\evil.example').pathname,
    '/go/nos/@evil.example',
    '/go/nos/https:/evil.example',
    '/go/nos/https://evil.example',
    '/go/nos/..%2F..%2F',
    '/go/nos/a%0d%0aSet-Cookie:x=1',
    '/go/nos/:@evil.example/',
  ];
  for (const env of ['live', 'beta'] as const) {
    const expected = originsFor(env).nos;
    for (const pathname of hostile) {
      for (const search of ['', '?next=https://evil.example', '?a=%0d%0a']) {
        const hop = resolveCrossSiteHop(pathname, search, env);
        assert.ok(hop !== null && hop.startsWith(`${expected}/`), `${env} ${pathname}${search}`);
        assert.equal(new URL(hop).origin, expected, `${env} ${pathname}${search}`);
        assert.ok(!/[\r\n]/.test(hop), `${env} ${pathname}${search} carries a line break`);
      }
    }
  }
  // Dot segments are resolved by the URL parser before the pattern: the result no longer starts
  // with /go/, so it is not a hop at all.
  assert.equal(
    resolveCrossSiteHop(new URL('http://h/go/nos/../../evil.example').pathname, '', 'live'),
    null,
  );
});

test('every hop target is an absolute origin from the table, root and path, with query', () => {
  const cases: Array<[string, string, 'live' | 'beta', string]> = [
    ['/go/saoc', '', 'live', `${HTTPS}saoc.co.za/`],
    ['/go/saoc/about', '?q=1', 'live', `${HTTPS}saoc.co.za/about?q=1`],
    ['/go/nos', '', 'live', `${HTTPS}nos.saoc.co.za/`],
    ['/go/nos/tickets', '?q=1', 'live', `${HTTPS}nos.saoc.co.za/tickets?q=1`],
    ['/go/saoc', '', 'beta', `${HTTPS}beta.saoc.co.za/`],
    ['/go/saoc/about', '?q=1', 'beta', `${HTTPS}beta.saoc.co.za/about?q=1`],
    ['/go/nos', '', 'beta', `${HTTPS}beta.nos.saoc.co.za/`],
  ];
  for (const [pathname, search, env, expected] of cases) {
    assert.equal(resolveCrossSiteHop(pathname, search, env), expected, `${env} ${pathname}`);
  }
  const local = originsFor('local');
  assert.equal(resolveCrossSiteHop('/go/saoc', '', 'local'), `${local.saoc}/`);
  assert.equal(
    resolveCrossSiteHop('/go/saoc/about', '?q=1', 'local'),
    `${local.saoc}/about?q=1`,
  );
  assert.equal(resolveCrossSiteHop('/go/nos', '', 'local'), `${local.nos}/`);
  assert.equal(
    resolveCrossSiteHop('/go/nos/tickets', '?q=1', 'local'),
    `${local.nos}/tickets?q=1`,
  );
});

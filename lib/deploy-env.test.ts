import assert from 'node:assert/strict';
import test from 'node:test';

import {
  adminNoticeAudience,
  BETA_DAILY_MAIL_CAP,
  canonicalRedirectOrigin,
  checkinEnvFor,
  formRecordVisibleIn,
  hostContext,
  mailAllowed,
  orderModeMatches,
  ozowKeyNames,
  ozowNoticeIsTestMatches,
  paymentModeFor,
  paymentRecordVisibleIn,
  resolveCrossSiteHop,
  wallPolicy,
} from './deploy-env';

const PLATFORM_HOST = 'saoc-prod--saoc-webapp.europe-west4.hosted.app';
const UNKNOWN = { env: 'unknown', site: null };

function hosted(host: string | null, forwardedHost: string | null = null) {
  return hostContext({ host, forwardedHost, hostedRuntime: true });
}

test('the four public hostnames resolve to their environment and site', () => {
  assert.deepEqual(hosted('saoc.co.za'), { env: 'live', site: 'saoc' });
  assert.deepEqual(hosted('nos.saoc.co.za'), { env: 'live', site: 'nos' });
  assert.deepEqual(hosted('beta.saoc.co.za'), { env: 'beta', site: 'saoc' });
  assert.deepEqual(hosted('beta-nos.saoc.co.za'), { env: 'beta', site: 'nos' });
});

test('case, port and a trailing dot are normalised', () => {
  assert.deepEqual(hosted('BETA.SAOC.CO.ZA:443'), { env: 'beta', site: 'saoc' });
  assert.deepEqual(hosted('beta.saoc.co.za.'), { env: 'beta', site: 'saoc' });
});

test('the platform host is dropped and the forwarded custom domain decides', () => {
  assert.deepEqual(hosted(PLATFORM_HOST, 'beta-nos.saoc.co.za'), { env: 'beta', site: 'nos' });
  assert.deepEqual(hosted(PLATFORM_HOST), UNKNOWN);
});

test('disagreeing Host and X-Forwarded-Host fail closed', () => {
  assert.deepEqual(hosted('beta.saoc.co.za', 'saoc.co.za'), UNKNOWN);
  assert.deepEqual(hosted(PLATFORM_HOST, 'saoc.co.za, beta.saoc.co.za'), UNKNOWN);
  assert.deepEqual(hosted('beta.saoc.co.za', 'beta-nos.saoc.co.za'), UNKNOWN);
  assert.deepEqual(hosted('nos.saoc.co.za', 'evil.example'), { env: 'live', site: 'nos' });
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

test('record views: unstamped payments are beta, unstamped forms are live', () => {
  assert.equal(paymentRecordVisibleIn('live', undefined), false);
  assert.equal(paymentRecordVisibleIn('local', true), true);
  assert.equal(formRecordVisibleIn('live', undefined), true);
  assert.equal(formRecordVisibleIn('live', 'BETA'), true);
  assert.equal(formRecordVisibleIn('unknown', 'live'), false);
});

test('door environment, notice audience and mail cap', () => {
  assert.equal(checkinEnvFor('unknown'), 'live');
  assert.equal(adminNoticeAudience('beta'), 'owner');
  assert.equal(mailAllowed('beta', BETA_DAILY_MAIL_CAP - 1), true);
  assert.equal(mailAllowed('beta', BETA_DAILY_MAIL_CAP), false);
  assert.equal(mailAllowed('beta', Number.NaN), false);
  assert.equal(mailAllowed('unknown', 0), false);
});

test('www redirects to the apex and cross-site hops stay on the table origins', () => {
  assert.equal(canonicalRedirectOrigin('WWW.SAOC.CO.ZA:443'), 'https://saoc.co.za');
  assert.equal(canonicalRedirectOrigin('beta.saoc.co.za'), null);
  assert.equal(
    resolveCrossSiteHop('/go/nos/tickets', '?a=1', 'beta'),
    'https://beta-nos.saoc.co.za/tickets?a=1',
  );
  assert.equal(
    resolveCrossSiteHop('/go/nos//evil.example/x', '', 'live'),
    'https://nos.saoc.co.za/evil.example/x',
  );
  assert.equal(resolveCrossSiteHop('/go/nosx', '', 'live'), null);
  assert.equal(resolveCrossSiteHop('/go/nos/tickets', '', 'unknown'), null);
});

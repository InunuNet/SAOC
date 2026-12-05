// Review-fix rows for the door-test switch: the environment comes from the shared host model, an
// unknown environment never reads a stored switch, and the scan router normalises before deciding.
// Real modules throughout; nothing here reaches Firestore.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { testScanReference } from '@/lib/booking-ref-normalize';
import { isStoredEnv } from '@/lib/checkin-testing/env';
import { currentDeployEnv, deployEnvForHeaders } from '@/lib/checkin-testing/request';
import { clearCheckinTestingCache, getCheckinTestingState } from '@/lib/checkin-testing/resolve';

// Hosted classification (production): local hosts are excluded, as on App Hosting.
process.env.K_SERVICE = 'hosted-harness';

function headersOf(entries: Record<string, string>) {
  const bag = new Headers(entries);
  return { get: (name: string) => bag.get(name) };
}

test('ENV1: the environment comes from the shared host model, and Host and X-Forwarded-Host must agree', () => {
  assert.equal(deployEnvForHeaders(headersOf({ host: 'saoc.co.za', 'x-forwarded-host': 'saoc.co.za' })), 'live');
  assert.equal(deployEnvForHeaders(headersOf({ host: 'beta.saoc.co.za', 'x-forwarded-host': 'beta.saoc.co.za' })), 'beta');
  // A beta forwarded host sent to the live host is a disagreement: unknown, never beta and never live.
  assert.equal(deployEnvForHeaders(headersOf({ host: 'saoc.co.za', 'x-forwarded-host': 'beta.saoc.co.za' })), 'unknown');
  assert.equal(deployEnvForHeaders(headersOf({ host: 'beta.saoc.co.za', 'x-forwarded-host': 'saoc.co.za' })), 'unknown');
});

test('ENV1b: an unlisted host is unknown, not live', () => {
  assert.equal(deployEnvForHeaders(headersOf({ host: 'evil.example', 'x-forwarded-host': 'evil.example' })), 'unknown');
  assert.equal(deployEnvForHeaders(headersOf({ host: 'saoc.co.za.evil.example' })), 'unknown');
  assert.equal(deployEnvForHeaders(headersOf({})), 'unknown');
});

test('ENV2: an unknown environment is not a stored environment, and a request outside scope resolves unknown', async () => {
  assert.equal(isStoredEnv('unknown'), false);
  assert.equal(isStoredEnv('live'), true);
  assert.equal(isStoredEnv('beta'), true);
  // No request scope here: headers() throws, which must read as unknown (was: live) so the switch reads OFF.
  assert.equal(await currentDeployEnv(), 'unknown');
});

test('ENV3: a stored switch document naming another environment, or none, is never this environment', async () => {
  const period = {
    on: true,
    startedAt: new Date('2027-09-23T08:00:00Z'),
    endsAt: new Date('2027-09-24T08:00:00Z'),
  };
  const now = new Date('2027-09-23T09:00:00Z');
  clearCheckinTestingCache('live');
  assert.equal(await getCheckinTestingState('live', now, async () => ({ ...period, env: 'beta' })), null);
  clearCheckinTestingCache('live');
  assert.equal(await getCheckinTestingState('live', now, async () => ({ ...period })), null);
  clearCheckinTestingCache('live');
  assert.notEqual(await getCheckinTestingState('live', now, async () => ({ ...period, env: 'live' })), null);
});

test('SCAN1: the scan router normalises the scanned reference before deciding test or real', () => {
  const canonical = 'TEST-2027-ABCDEFGHJKMN';
  assert.equal(testScanReference(canonical), canonical);
  assert.equal(testScanReference(`  ${canonical.toLowerCase()}  `), canonical, 'case and padding');
  assert.equal(testScanReference('TEST-2027-ABCDEFGHJKM0'), 'TEST-2027-ABCDEFGHJKM0');
  assert.equal(testScanReference('test-2027-abcdefghjkmo'), 'TEST-2027-ABCDEFGHJKM0', 'O is read as 0');
  assert.equal(testScanReference('TEST-2027-ABCDEFGHJKMI'), 'TEST-2027-ABCDEFGHJKM1', 'I is read as 1');
  // Real references and wrong-length test references are never routed to the test path.
  assert.equal(testScanReference('SAOC-2027-ABCDEFGHJKMN'), null);
  assert.equal(testScanReference('ABCDEFGHJKMN'), null);
  assert.equal(testScanReference('TEST-2027-SHORT'), null);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { DoorStatusStrip } from '@/components/admin/DoorStatusStrip';
import type { DoorState } from '@/lib/door-offline/controller';
import { NOT_READY, type DoorReadiness } from '@/lib/door-offline/readiness';

const HEALTHY: DoorState = {
  mode: 'online',
  queued: 0,
  lastSyncAt: '2027-09-24T08:00:00.000Z',
  grantExpiresAt: '2027-09-25T08:00:00.000Z',
  listReady: true,
  storageFailure: null,
  notPersistent: false,
  signInNeeded: false,
  clockWarning: false,
  offlineOff: false,
};
const READY: DoorReadiness = {
  ...NOT_READY,
  ready: true,
  workerActive: true,
  shellComplete: true,
  listComplete: true,
  listCurrent: true,
  persisted: true,
  queueEmpty: true,
};

function strip(readiness: DoorReadiness): string {
  return renderToStaticMarkup(createElement(DoorStatusStrip, { state: HEALTHY, readiness }));
}

test('A4: a missing worker, page, list or a list that is not current takes attention', () => {
  const missingPieces = ['workerActive', 'shellComplete', 'listComplete', 'listCurrent'] as const;
  for (const missing of missingPieces) {
    const html = strip({ ...READY, [missing]: false, ready: false });
    assert.match(html, /bg-accent/, missing);
    assert.match(html, /⚠/, missing);
  }
});

test('A4: offline with queued scans is not an attention state', () => {
  const html = renderToStaticMarkup(
    createElement(DoorStatusStrip, {
      state: { ...HEALTHY, mode: 'offline', queued: 7 },
      readiness: { ...READY, ready: false, queueEmpty: false },
    })
  );
  assert.doesNotMatch(html, /bg-accent/);
  assert.doesNotMatch(html, /⚠/);
});

test('A4: a ready door with a healthy list stays quiet', () => {
  const html = strip(READY);
  assert.doesNotMatch(html, /bg-accent/);
  assert.doesNotMatch(html, /⚠/);
});

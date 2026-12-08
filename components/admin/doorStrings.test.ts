import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { DoorResultBanner } from '@/components/admin/DoorResultBanner';
import { DoorStatusStrip } from '@/components/admin/DoorStatusStrip';
import { DoorTestTicketsPanel } from '@/components/admin/DoorTestTicketsPanel';
import { bannerResultFor } from '@/components/admin/doorOfflineResult';
import { DOOR_COPY, doorProblemLine } from '@/components/admin/doorStrings';
import { REFUSALS } from '@/lib/checkin';
import type { DoorState } from '@/lib/door-offline/controller';
import type { OfflineScanResult } from '@/lib/door-offline/offline-scan';
import { NOT_READY, evaluateDoorReadiness, type DoorReadiness } from '@/lib/door-offline/readiness';
import {
  FakeTimers,
  HOUR,
  T0,
  UID,
  controllerFor,
  fakeFetch,
  json,
  manifest,
  seeded,
  settle,
} from '@/lib/door-offline/scanner-test-kit';
import type { StoredListMeta } from '@/lib/door-offline/store';

const HEALTHY: DoorState = {
  mode: 'online',
  queued: 0,
  lastSyncAt: '2027-09-24T07:55:00.000Z', // 09:55 in Africa/Johannesburg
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

const html = (state: DoorState, readiness = READY, uidUnconfirmed = false): string =>
  renderToStaticMarkup(createElement(DoorStatusStrip, { state, readiness, uidUnconfirmed }));
const text = (markup: string): string => markup.replace(/<[^>]*>/g, '|').replace(/\|+/g, '|');
// renderToStaticMarkup escapes the apostrophe
const esc = (value: string): string => value.replace(/'/g, '&#x27;');

test('B1: the mode line, online and offline', () => {
  assert.match(html(HEALTHY), />Online</);
  assert.match(html({ ...HEALTHY, mode: 'offline' }), new RegExp(esc("Offline: checking from this phone's list")));
});

test('B2: the queue and last-sync labels carry the values', () => {
  const markup = html({ ...HEALTHY, queued: 7 });
  assert.match(markup, />7 scans waiting to send</);
  assert.match(markup, />Last synced 09:55</);
  assert.doesNotMatch(html({ ...HEALTHY, lastSyncAt: null }), /Last synced/);
});

test('B3 to B8 and B15: each problem prints its approved line', () => {
  const rows: Array<[string, DoorState, boolean, string]> = [
    ['B3', { ...HEALTHY, signInNeeded: true, queued: 4 }, false, 'Sign in again: 4 scans not sent yet'],
    ['B4', { ...HEALTHY, storageFailure: 'failed' }, false, "This phone can't save scans. Use another phone."],
    ['B5', { ...HEALTHY, listReady: false }, false, 'Ticket list not ready. Stay online until it downloads.'],
    ['B6', { ...HEALTHY, clockWarning: true }, false, 'Phone clock is wrong. Set date and time to automatic.'],
    ['B7', { ...HEALTHY, offlineOff: true }, false, 'Offline checking is off. Sign in online to switch it back on.'],
    ['B8', { ...HEALTHY, notPersistent: true }, false, "This browser won't keep scans. Use the home-screen app, not a private tab."],
    ['B15', HEALTHY, true, 'Ticket list not ready. Stay online until it downloads.'],
  ];
  for (const [id, state, unconfirmed, line] of rows) {
    assert.match(html(state, READY, unconfirmed), new RegExp(`>${esc(line)}<`), id);
  }
});

test('precedence: one problem at a time, most severe first', () => {
  const all: DoorState = {
    ...HEALTHY,
    signInNeeded: true,
    queued: 2,
    storageFailure: 'failed',
    offlineOff: true,
    listReady: false,
    clockWarning: true,
    notPersistent: true,
  };
  const notReady = { ...READY, listComplete: false, ready: false };
  const order: Array<[DoorState, string]> = [
    [all, 'Sign in again: 2 scans not sent yet'],
    [{ ...all, signInNeeded: false }, DOOR_COPY.storageFailure],
    [{ ...all, signInNeeded: false, storageFailure: null }, DOOR_COPY.offlineOff],
    [{ ...all, signInNeeded: false, storageFailure: null, offlineOff: false }, DOOR_COPY.listNotReady],
    [{ ...all, signInNeeded: false, storageFailure: null, offlineOff: false, listReady: true }, DOOR_COPY.clockWrong],
    [{ ...HEALTHY, notPersistent: true, queued: 2 }, DOOR_COPY.notPersistent],
    [HEALTHY, DOOR_COPY.listNotReady], // F8 not ready, last
  ];
  order.forEach(([state, line], index) => {
    const readiness = index === order.length - 1 ? notReady : READY;
    assert.equal(doorProblemLine(state, readiness, false), line, String(index));
  });
  assert.equal(doorProblemLine(HEALTHY, READY, false), null);
  assert.equal(doorProblemLine({ ...HEALTHY, signInNeeded: true }, READY, false), DOOR_COPY.offlineOff);
});

test('the strip is a polite live region with real text, not data attributes alone', () => {
  const markup = html({ ...HEALTHY, clockWarning: true });
  assert.match(markup, /role="status"/);
  assert.match(markup, /aria-live="polite"/);
  assert.match(text(markup), /Phone clock is wrong/);
});

const refused = (code: string): string => {
  const banner = bannerResultFor({ via: 'offline', result: { kind: 'refused', code } as OfflineScanResult });
  return renderToStaticMarkup(createElement(DoorResultBanner, { result: banner }));
};

test('B9 to B12: the result cards print the approved lines', () => {
  assert.match(refused('offline-expired'), />Offline time is up\. Get signal and sign in again\.</);
  const failed = bannerResultFor({ via: 'offline', result: { kind: 'storage-failed' } as unknown as OfflineScanResult });
  assert.ok(!failed.success && failed.error === DOOR_COPY.scanNotSaved);
  assert.equal(DOOR_COPY.scanNotSaved, 'Not saved. This visitor is not checked in. Use another phone.');
  assert.match(refused('not-on-device'), new RegExp(esc("Not on this phone's list. It may be a new ticket: send them to the ticket desk.")));
  assert.match(refused('void'), />This ticket was refunded and is no longer valid\.</);
  assert.match(refused('unpaid'), />This ticket has not been paid for\.</);
});

test('B12: the online refusal for a void ticket says refunded, unpaid keeps its line', () => {
  assert.equal(REFUSALS.void.error, 'This ticket was refunded and is no longer valid.');
  assert.equal(REFUSALS.unpaid.error, 'This ticket has not been paid for.');
});

test('B13: a practice admission carries the practice line, a real one does not', () => {
  const admit = (test: boolean) =>
    renderToStaticMarkup(
      createElement(DoorResultBanner, {
        result: {
          success: true,
          ...(test ? { test: true as const } : {}),
          firstAdmission: true,
          ticket: { attendeeName: 'A', ticketType: 'day-pass', bookingRef: 'R' },
        },
      }),
    );
  assert.match(admit(true), />PRACTICE TICKET: not a real entry</);
  assert.doesNotMatch(admit(false), /PRACTICE TICKET/);
});

test('B14: the practice form heading and button', () => {
  const markup = renderToStaticMarkup(createElement(DoorTestTicketsPanel, { ticketTypes: [] }));
  assert.match(markup, />Practice tickets</);
  assert.match(markup, />Issue practice ticket</);
  assert.doesNotMatch(markup, /Send message|Door scanner/);
});

test('one scan reads in the singular, queue and sign-in lines', () => {
  assert.match(html({ ...HEALTHY, queued: 1 }), />1 scan waiting to send</);
  assert.match(html({ ...HEALTHY, queued: 0 }), />0 scans waiting to send</);
  assert.equal(
    doorProblemLine({ ...HEALTHY, signInNeeded: true, queued: 1 }, READY, false),
    'Sign in again: 1 scan not sent yet',
  );
});

const DAYS_OFF_MS = 72 * HOUR;

/**
 * The state and readiness the door page really holds: a stored list, the real controller and
 * readiness.ts. `server` is 'down' (every request fails, so the phone is offline) or 'clock-off'
 * (the server answers with a time days away from the phone clock).
 */
async function realDoor(
  listOver: Partial<StoredListMeta>,
  server: 'down' | 'clock-off',
): Promise<{ state: DoorState; readiness: DoorReadiness }> {
  const store = await seeded([], T0, listOver);
  const timers = new FakeTimers();
  const { fetchImpl } = fakeFetch((url) => {
    if (server === 'down') throw new TypeError('network');
    return url.includes('manifest') ? json(manifest(T0 + DAYS_OFF_MS)) : json({ success: true });
  });
  const controller = controllerFor(store, timers, fetchImpl);
  await controller.start();
  await settle();
  controller.stop();
  const state = controller.getState();
  const { meta } = await store.readState();
  const readiness = evaluateDoorReadiness({
    shell: { workerActive: true, shellComplete: true, missing: [] },
    meta,
    sessionUid: UID,
    state,
    queued: state.queued,
    nowMs: timers.now,
  });
  return { state, readiness };
}

const stripText = ({ state, readiness }: { state: DoorState; readiness: DoorReadiness }): string =>
  text(html(state, readiness));

test('a complete list on a wrong clock shows the clock line, not "out of date"', async () => {
  const door = await realDoor({}, 'clock-off');
  assert.equal(door.state.clockWarning, true);
  assert.equal(door.readiness.listComplete, true);
  assert.equal(door.readiness.listCurrent, false);
  assert.match(stripText(door), new RegExp(esc(DOOR_COPY.clockWrong)));
  assert.doesNotMatch(stripText(door), /out of date/);
});

test('offline, an incomplete download shows list-not-ready, not "out of date"', async () => {
  const door = await realDoor({ complete: false, pending: 1 }, 'down');
  assert.equal(door.state.mode, 'offline');
  assert.equal(door.state.listReady, true);
  assert.equal(door.readiness.listComplete, false);
  assert.match(stripText(door), new RegExp(esc(DOOR_COPY.listNotReady)));
  assert.doesNotMatch(stripText(door), /out of date/);
});

test('offline, a complete list from another day shows the out-of-date line', async () => {
  const door = await realDoor({ listDay: '2027-09-22' }, 'down');
  assert.equal(door.state.mode, 'offline');
  assert.equal(door.readiness.listComplete, true);
  assert.equal(door.readiness.listCurrent, false);
  assert.equal(DOOR_COPY.listStale, 'Ticket list is out of date. Get signal soon.');
  assert.match(stripText(door), new RegExp(esc(DOOR_COPY.listStale)));
});

test('online, a list that is not current shows list-not-ready, never "get signal soon"', () => {
  const stale = { ...READY, listCurrent: false };
  assert.equal(doorProblemLine(HEALTHY, stale, false), DOOR_COPY.listNotReady);
});

test('only the problem line is the live region; the queue count is not announced', () => {
  const markup = html({ ...HEALTHY, queued: 3, clockWarning: true });
  assert.equal(markup.match(/aria-live=/g)?.length, 1);
  assert.match(markup, /<span role="status" aria-live="polite"[^>]*>Phone clock is wrong/);
});

test('the practice banner keeps its casing, no uppercase transform', () => {
  const banner = renderToStaticMarkup(
    createElement(DoorResultBanner, {
      result: {
        success: true,
        test: true,
        ticket: { attendeeName: 'A', ticketType: 'day', reference: 'TEST-1' },
      } as unknown as Parameters<typeof DoorResultBanner>[0]['result'],
    }),
  );
  assert.match(banner, />PRACTICE TICKET: not a real entry</);
  assert.doesNotMatch(banner, /uppercase[^>]*>PRACTICE/);
});

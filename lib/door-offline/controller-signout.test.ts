// Every signed-out path purges the stored door shell (golden behaviour G5, G6, G7): a 401 or an
// auth 403 in a pull, an upload or a scan runs the signed-out effects before the list is wiped;
// explicit sign-out leaves no marker; the same account still scans offline.
//   pnpm exec tsx --test lib/door-offline/controller-signout.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeConfirmedUid, readConfirmedUid, CONFIRMED_UID_KEY } from './confirmed-uid';
import { DoorController, type ControllerDeps } from './controller';
import {
  ACCOUNT_MARKER_CACHE,
  ACCOUNT_MARKER_KEY,
  PURGE_MARKER_CACHE,
  SHELL_CACHE_PREFIX,
  purgeDoorShell,
} from './door-shell';
import { MemoryDoorStore } from './memory-store.test-helper';
import {
  FakeTimers,
  REF,
  T0,
  UID,
  fakeFetch,
  intercept,
  json,
  manifest,
  queued,
  seeded,
  settle,
  v1,
} from './scanner-test-kit';
import {
  DOOR_SESSION_CHANNEL,
  DOOR_SESSION_SIGNAL_KEY,
  SIGNED_OUT_MESSAGE,
  announceSignedOut,
  type SessionBroadcastEnv,
} from './session-broadcast';
import { runSignedOutEffects } from './signed-out-effects';
import { wipeDoorPhoneOnSignOut } from './sign-out';
import { BATCH_PATH, MANIFEST_PATH } from './sync';

const KA = 'a'.repeat(32);
const SHELL = `${SHELL_CACHE_PREFIX}v2-aaaa`;

class FakeEntries {
  readonly entries = new Map<string, string>();
  async put(key: string, response: Response): Promise<void> {
    this.entries.set(key, await response.text());
  }
  async match(key: string): Promise<Response | undefined> {
    const hit = this.entries.get(key);
    return hit === undefined ? undefined : new Response(hit);
  }
}

/** A cache storage holding the shell of account A with its marker, as after a good online load. */
function storageWithShell(): { storage: CacheStorage; caches: Map<string, FakeEntries> } {
  const caches = new Map<string, FakeEntries>();
  const storage = {
    keys: async (): Promise<string[]> => [...caches.keys()],
    has: async (name: string): Promise<boolean> => caches.has(name),
    delete: async (name: string): Promise<boolean> => caches.delete(name),
    open: async (name: string): Promise<FakeEntries> => {
      const existing = caches.get(name) ?? new FakeEntries();
      caches.set(name, existing);
      return existing;
    },
  } as unknown as CacheStorage; // test double: only keys, has, delete and open are used
  caches.set(SHELL, new FakeEntries());
  const marker = new FakeEntries();
  marker.entries.set(ACCOUNT_MARKER_KEY, KA);
  caches.set(ACCOUNT_MARKER_CACHE, marker);
  return { storage, caches };
}

interface Phone {
  caches: Map<string, FakeEntries>;
  local: Map<string, string>;
  channelMessages: unknown[];
  events: string[];
  onSignedOut: () => Promise<void>;
}

/** The real runSignedOutEffects over in-memory browser services, logging each step in order. */
function phone(): Phone {
  const { storage, caches } = storageWithShell();
  const local = new Map<string, string>();
  const channelMessages: unknown[] = [];
  const events: string[] = [];
  const memoryStorage = {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => void local.set(key, value),
    removeItem: (key: string) => void local.delete(key),
  };
  local.set(CONFIRMED_UID_KEY, UID);
  const broadcast: SessionBroadcastEnv = {
    createChannel: (name) => {
      assert.equal(name, DOOR_SESSION_CHANNEL);
      return { postMessage: (m) => void channelMessages.push(m), close: () => {}, onmessage: null };
    },
    storage: { setItem: (key, value) => void local.set(key, value) },
    addStorageListener: () => () => {},
    nonce: () => 'n1',
  };
  const onSignedOut = (): Promise<void> =>
    runSignedOutEffects({
      clearConfirmedUid: () => {
        writeConfirmedUid(null, memoryStorage);
        events.push('confirmed-uid-cleared');
      },
      purgeShell: async () => {
        await purgeDoorShell(storage, 7, undefined);
        events.push('shell-purged');
      },
      announce: () => {
        announceSignedOut(broadcast);
        events.push('announced');
      },
    });
  return { caches, local, channelMessages, events, onSignedOut };
}

function assertSignedOutEverywhere(p: Phone): void {
  assert.equal(p.local.has(CONFIRMED_UID_KEY), false, 'confirmed uid cleared');
  assert.equal(p.local.get('door-confirmed-epoch'), '1', 'its epoch bumped');
  assert.equal(p.caches.has(SHELL), false, 'shell deleted');
  assert.equal(p.caches.has(ACCOUNT_MARKER_CACHE), false, 'account marker deleted');
  assert.equal(p.caches.has(PURGE_MARKER_CACHE), true, 'purge epoch written');
  assert.deepEqual(p.channelMessages, [SIGNED_OUT_MESSAGE], 'channel signal sent');
  assert.match(p.local.get(DOOR_SESSION_SIGNAL_KEY) ?? '', /^signed-out:/, 'storage signal sent');
  assert.deepEqual(p.events, ['confirmed-uid-cleared', 'shell-purged', 'announced']);
}

type Route = 'pull' | 'upload' | 'scan';

function serverFor(route: Route, status: number, body: unknown) {
  return fakeFetch((url) => {
    if (route === 'pull' && url.startsWith(MANIFEST_PATH)) return json(body, status);
    if (route === 'upload' && url === BATCH_PATH) return json(body, status);
    if (route === 'scan' && url.includes('/api/admin/checkin')) return json(body, status);
    if (url.startsWith(MANIFEST_PATH)) return json(manifest(T0, { full: false, entries: [] }));
    if (url === BATCH_PATH) return json({ results: [] });
    return json({ success: true });
  });
}

async function runCase(route: Route, status: number, body: unknown, wipeFailsOnce = false) {
  const store = await seeded([]);
  const p = phone();
  const log = p.events;
  let wipes = 0;
  let armed = false;
  const watched = intercept(store, {
    setSignedOut: () => void log.push('marker-set'),
    wipeList: () => {
      if (armed) wipes += 1;
      log.push('list-wipe');
      if (wipeFailsOnce && armed && wipes === 1) throw new Error('wipe failed once');
    },
  });
  if (route === 'upload') watched.enqueue(queued(0));
  const timers = new FakeTimers();
  timers.now = T0;
  const { fetchImpl } = serverFor(route, status, body);
  let id = 0;
  const deps: ControllerDeps = {
    store: watched,
    fetchImpl,
    now: () => timers.now,
    sessionUid: UID,
    newId: () => `id-${(id += 1)}`,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    requestPersistence: async () => true,
    onSignedOut: p.onSignedOut,
  };
  const controller = new DoorController(deps);
  await controller.start();
  await settle();
  armed = true;
  p.events.length = 0; // only what the sign-out itself did
  p.channelMessages.length = 0;
  p.local.delete(DOOR_SESSION_SIGNAL_KEY);
  p.local.set(CONFIRMED_UID_KEY, UID);
  p.local.delete('door-confirmed-epoch');
  const queueBefore = await store.queueSize();
  if (route === 'scan') {
    const outcome = await controller.scan(REF);
    assert.deepEqual(outcome, { via: 'none', reason: 'sign-in' });
  } else {
    await controller.tick();
    await settle();
  }
  return { controller, store, p, wipes, queueBefore };
}

const AUTH_BODY = { success: false, code: 'not-authorized', error: 'Forbidden' };

const CASES: Array<[string, Route, number, unknown]> = [
  ['pull answered 401', 'pull', 401, { error: 'Unauthorized' }],
  ['upload answered 401', 'upload', 401, { error: 'Unauthorized' }],
  ['upload answered 403', 'upload', 403, AUTH_BODY],
  ['scan answered 401', 'scan', 401, { error: 'Unauthorized' }],
  ['scan answered an auth-coded 403', 'scan', 403, AUTH_BODY],
];

for (const [title, route, status, body] of CASES) {
  test(`[G5] ${title}: the shell, marker and confirmed uid go, the other tabs are told, the list is wiped`, async () => {
    const { controller, store, p, queueBefore } = await runCase(route, status, body);
    assertSignedOutEverywhere({ ...p, events: p.events.filter((e) => !e.includes('-wipe') && e !== 'marker-set') });
    const order = p.events.filter((e) => ['announced', 'marker-set', 'list-wipe'].includes(e));
    assert.deepEqual(order, ['announced', 'marker-set', 'list-wipe'], 'effects, marker, then wipe');
    const state = await v1(store).readState();
    assert.equal(state.signedOut, true);
    assert.equal(state.meta, null);
    assert.equal(controller.getState().signInNeeded, true);
    assert.equal(await store.queueSize(), queueBefore, 'the queue is untouched');
    controller.stop();
  });
}

test('[G5] a list wipe that fails once is retried once and then succeeds', async () => {
  const { controller, p } = await runCase('pull', 401, { error: 'Unauthorized' }, true);
  assert.equal(p.events.filter((e) => e === 'list-wipe').length, 2);
  assert.equal(controller.getState().storageFailure, null);
  controller.stop();
});

test('[G5] a wipe that fails twice is reported as a storage failure, never thrown', async () => {
  const store = await seeded([]);
  const p = phone();
  const failing = intercept(store, {
    wipeList: () => {
      throw new Error('wipe failed');
    },
  });
  const timers = new FakeTimers();
  timers.now = T0;
  const { fetchImpl } = serverFor('pull', 401, { error: 'Unauthorized' });
  const controller = new DoorController({
    store: failing,
    fetchImpl,
    now: () => timers.now,
    sessionUid: UID,
    newId: () => 'id',
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    requestPersistence: async () => true,
    onSignedOut: p.onSignedOut,
  });
  await controller.start();
  await settle();
  assert.equal(controller.getState().storageFailure, 'failed');
  assert.equal(p.caches.has(SHELL), false, 'the shell is gone even though the wipe failed');
  controller.stop();
});

test('[G5] a failing onSignedOut still marks, wipes and asks the user to sign in', async () => {
  const store = await seeded([]);
  const timers = new FakeTimers();
  timers.now = T0;
  const { fetchImpl } = serverFor('pull', 401, { error: 'Unauthorized' });
  const controller = new DoorController({
    store,
    fetchImpl,
    now: () => timers.now,
    sessionUid: UID,
    newId: () => 'id',
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    requestPersistence: async () => true,
    onSignedOut: async () => {
      throw new Error('purge failed');
    },
  });
  await controller.start();
  await settle();
  const state = await v1(store).readState();
  assert.equal(state.signedOut, true);
  assert.equal(state.meta, null);
  assert.equal(controller.getState().signInNeeded, true);
  controller.stop();
});

test('[G5] a 403 carrying its own ticket code does not run the signed-out effects', async () => {
  const store = await seeded([]);
  const p = phone();
  const timers = new FakeTimers();
  timers.now = T0;
  const { fetchImpl } = serverFor('scan', 403, { success: false, code: 'wrong_day', error: 'Wrong day' });
  const controller = new DoorController({
    store,
    fetchImpl,
    now: () => timers.now,
    sessionUid: UID,
    newId: () => 'id',
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    requestPersistence: async () => true,
    onSignedOut: p.onSignedOut,
  });
  await controller.start();
  await settle();
  const outcome = await controller.scan(REF);
  assert.equal(outcome.via, 'online');
  assert.equal(p.caches.has(SHELL), true);
  assert.equal(p.caches.has(ACCOUNT_MARKER_CACHE), true);
  assert.equal(readConfirmedUid({ getItem: (k) => p.local.get(k) ?? null, setItem: () => {}, removeItem: () => {} }), UID);
  controller.stop();
});

test('[G6] explicit sign-out leaves no marker, no shell, no confirmed uid, no list, and keeps the queue', async () => {
  const store: MemoryDoorStore = await seeded([]);
  store.enqueue(queued(0));
  const { storage, caches } = storageWithShell();
  await wipeDoorPhoneOnSignOut({ store });
  await purgeDoorShell(storage, 9, undefined);
  assert.equal(caches.has(SHELL), false);
  assert.equal(caches.has(ACCOUNT_MARKER_CACHE), false);
  const state = await v1(store).readState();
  assert.equal(state.meta, null);
  assert.equal(state.signedOut, true);
  assert.equal(await store.queueSize(), 1);
});

test('[G7] the same account still decides a scan offline from the stored list', async () => {
  const store = await seeded([]);
  const controllerTimers = new FakeTimers();
  controllerTimers.now = T0;
  const { fetchImpl } = fakeFetch(() => {
    throw new TypeError('Failed to fetch');
  });
  let calledSignedOut = 0;
  const controller = new DoorController({
    store,
    fetchImpl,
    now: () => controllerTimers.now,
    sessionUid: UID,
    newId: () => 'id',
    setTimer: controllerTimers.setTimer,
    clearTimer: controllerTimers.clearTimer,
    requestPersistence: async () => true,
    onSignedOut: async () => {
      calledSignedOut += 1;
    },
  });
  await controller.start();
  await settle();
  const state = controller.getState();
  assert.equal(state.mode, 'offline');
  assert.equal(state.listReady, true);
  const outcome = await controller.scan(REF);
  assert.equal(outcome.via, 'offline');
  assert.equal(calledSignedOut, 0, 'going offline is not signing out');
  controller.stop();
});

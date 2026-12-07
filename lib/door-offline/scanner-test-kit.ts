// Shared fixtures for the independent door scanner suites: independent crypto (node:crypto, not the
// code under test), an in-memory store, a fake clock, a fake timer queue and a fake fetch.
import { createHmac, pbkdf2Sync } from 'node:crypto';

import { normalizeManualBookingRef } from '../booking-ref-normalize';
import { DoorController, type ControllerDeps } from './controller';
import type { OfflineEntry } from './decide';
import { MemoryDoorStore } from './memory-store.test-helper';
import { scanOffline } from './offline-scan';
import type { QueuedScan, StoredListMeta } from './store';
import { BATCH_PATH, MANIFEST_PATH } from './sync';

export const REF = 'SAOC-2027-ABCDEFGHJKMN';
export const REF_TAIL = 'ABCDEFGHJKMN';
export const SALT = '00ff00ff11ee11ee';
export const ITER = 1;
export const UID = 'uid-a';
export const STAMP = `v1.1.${'a'.repeat(64)}`;
export const T0 = Date.parse('2027-09-23T08:00:00.000Z');
export const HOUR = 3_600_000;
export const WINDOW = { startDate: '2027-09-22T22:00:00.000Z', endDate: '2027-09-26T21:00:00.000Z' };
const SETTLE_UNTIL_TIMEOUT_MS = 20_000;
// Captured at load, before any test fakes a clock, so the bound below is always real time.
const realNow = performance.now.bind(performance);
const realImmediate = setImmediate;
export const QUEUE_FIELDS = ['clockOffsetMs', 'day', 'deviceScannedAt', 'eventId', 'k', 'listStamp', 'outcome', 'scanProof', 'scannedByUid'];

// ---- independent crypto (node:crypto, not the code under test) ----
export function independent(ref: string, eventId: string) {
  const normalised = normalizeManualBookingRef(ref);
  const bytes = pbkdf2Sync(normalised, Buffer.from(SALT, 'hex'), ITER, 64, 'sha256');
  const k = bytes.subarray(0, 32).toString('hex');
  const scanKey = bytes.subarray(32);
  const proof = createHmac('sha256', scanKey).update(`door-scan/v1|${eventId}|${k}`).digest('hex');
  return { k, proof };
}

export const KEY = independent(REF, 'x').k;

export function entry(over: Partial<OfflineEntry> = {}): OfflineEntry {
  return { k: KEY, t: 'weekend', s: 'paid', d: null, c: [], x: false, ...over };
}

export function meta(syncAtMs: number, over: Partial<StoredListMeta> = {}): StoredListMeta {
  return {
    showId: 'show-1',
    salt: SALT,
    iterations: ITER,
    window: WINDOW,
    daySelectionTypes: ['day-visitor'],
    excludedDaysByType: { weekend: [] },
    testing: null,
    liveMode: true,
    grantExpiresAt: new Date(syncAtMs + 6 * HOUR).toISOString(),
    uid: UID,
    cursor: 'c1',
    listStamp: STAMP,
    complete: true,
    pending: 0,
    listDay: '2027-09-23',
    lastSyncServerAt: new Date(syncAtMs).toISOString(),
    clockOffsetMs: 0,
    lastSeenMs: syncAtMs,
    ...over,
  };
}

export async function seeded(entries: OfflineEntry[], syncAtMs = T0, over: Partial<StoredListMeta> = {}) {
  const store = new MemoryDoorStore();
  await v1(store).applyList({ meta: meta(syncAtMs, over), entries, full: true, signedOutAtStart: false });
  return store;
}

let eventCounter = 0;
export function scan(store: MemoryDoorStore, nowMs: number, ref = REF, eventId = `ev-${(eventCounter += 1)}`) {
  return scanOffline({ store, rawScan: ref, eventId, phoneNowMs: nowMs, sessionUid: UID });
}

export function queued(i: number, over: Partial<QueuedScan> = {}): QueuedScan {
  return {
    eventId: `q-${String(i).padStart(4, '0')}`,
    k: KEY,
    outcome: 'admit',
    day: '2027-09-23',
    deviceScannedAt: new Date(T0 + i * 1000).toISOString(),
    clockOffsetMs: 0,
    scannedByUid: UID,
    listStamp: STAMP,
    scanProof: 'b'.repeat(64),
    ...over,
  };
}

// ---- fake network ----
export interface Seen {
  url: string;
  method: string;
  body: string;
}
export type Handler = (url: string, init: RequestInit, seen: Seen[]) => Promise<Response> | Response;

export function fakeFetch(handler: Handler): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    seen.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : '' });
    return handler(url, init, seen);
  };
  return { fetchImpl, seen };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function manifest(nowMs: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'door-manifest/v1',
    full: true,
    showId: 'show-1',
    serverNow: new Date(nowMs).toISOString(),
    cursor: 'c2',
    salt: SALT,
    iterations: ITER,
    window: WINDOW,
    daySelectionTypes: ['day-visitor'],
    excludedDaysByType: { weekend: [] },
    testing: null,
    liveMode: true,
    grantExpiresAt: new Date(nowMs + 6 * HOUR).toISOString(),
    uid: UID,
    complete: true,
    pending: 0,
    listStamp: STAMP,
    entries: [entry()],
    ...over,
  };
}

export function abortable(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });
}

export const settle = async (turns = 12) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Yields to the event loop until `ready()` is true, then throws if it never is. `settle` runs a
 * fixed number of turns, which is not enough when the code under test awaits real async work (a
 * WebCrypto PBKDF2 runs on the thread pool, so its completion depends on machine speed).
 * `ready()` is the success criterion; the deadline only stops a hang. A condition that is true
 * when checked counts as success even if the deadline has already passed (for example when the
 * loop was blocked), so the throw means "never became true while we were looking".
 */
export async function settleUntil(
  ready: () => boolean,
  description: string,
  timeoutMs = SETTLE_UNTIL_TIMEOUT_MS
): Promise<void> {
  const startedAt = realNow();
  while (!ready()) {
    const elapsedMs = realNow() - startedAt;
    if (elapsedMs >= timeoutMs) {
      throw new Error(`settleUntil: "${description}" still false after ${Math.round(elapsedMs)} ms of real time`);
    }
    await new Promise((resolve) => realImmediate(resolve));
  }
}

// ---- fake timers + controller ----
export class FakeTimers {
  now = T0;
  private nextId = 1;
  readonly live = new Map<number, { at: number; ms: number; fn: () => void }>();
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId;
    this.nextId += 1;
    this.live.set(id, { at: this.now + ms, ms, fn });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.live.delete(handle as number); // handle came from setTimer above
  };
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      for (const [id, t] of this.live) if (t.at <= target && (nextId === null || t.at < (this.live.get(nextId)?.at ?? Infinity))) nextId = id;
      if (nextId === null) break;
      const timer = this.live.get(nextId);
      this.live.delete(nextId);
      if (timer === undefined) break;
      this.now = Math.max(this.now, timer.at);
      timer.fn();
      await settle(6);
    }
    this.now = target;
  }
}

export function controllerFor(store: MemoryDoorStore, timers: FakeTimers, fetchImpl: typeof fetch, uid = UID) {
  let id = 0;
  const deps: ControllerDeps = {
    store,
    fetchImpl,
    now: () => timers.now,
    sessionUid: uid,
    newId: () => `id-${(id += 1)}`,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    requestPersistence: async () => true,
  };
  return new DoorController(deps);
}

/** A server that answers full (no `since`) or delta manifests, acks every batch, refuses nothing. */
export function healthyServer(timers: FakeTimers): Handler {
  return (url, init) => {
    if (url.startsWith(MANIFEST_PATH)) return json(manifest(timers.now, { full: !url.includes('since='), entries: url.includes('since=') ? [] : [entry()] }));
    if (url === BATCH_PATH) {
      const events = (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events;
      return json({ results: events.map((e) => ({ eventId: e.eventId, recorded: true, conflict: null })) });
    }
    return json({ success: true });
  };
}

// ---- Scanner v1 adapter (binding names from interfaces.md "Store interface (binding names)") ----
// The v1 store interface differs from the stand-in's pre-v1 type, so the rows reach it through this
// one local type. Every name below is taken from the golden table, never from the dev's code.
export interface V1State {
  meta: StoredListMeta | null;
  signedOut: boolean;
  offlineOffDay: string | null;
}
export interface V1Store {
  readState(): Promise<V1State>;
  applyList(input: { meta: StoredListMeta; entries: OfflineEntry[]; full: boolean; signedOutAtStart: boolean }): Promise<'applied' | 'signed-out'>;
  markAdmitted(k: string, day: string): Promise<void>;
  setOfflineOffDay(day: string): Promise<void>;
  setSignedOut(): Promise<void>;
  wipeList(): Promise<void>;
  queuedScans(limit: number): Promise<QueuedScan[]>;
  queueSize(): Promise<number>;
  removeScans(eventIds: string[]): Promise<void>;
}

/** The stand-in seen through the v1 interface. */
export const v1 = (store: MemoryDoorStore): V1Store => store as unknown as V1Store; // v1 names, pre-v1 class type

/** SAST wall time (UTC+2) to epoch ms. */
export const sast = (day: string, hms: string): number => Date.parse(`${day}T${hms}+02:00`);
export const sastDayOf = (ms: number): string => new Date(ms + 2 * HOUR).toISOString().slice(0, 10);

/** G(t) from the vectors fixtures: min(t + 12 h, first 02:00 SAST strictly after t, 00:00 SAST ending listDay). */
export function grantG(tMs: number): number {
  const dayStart = Date.parse(`${sastDayOf(tMs)}T00:00:00+02:00`);
  let twoAm = dayStart + 2 * HOUR;
  if (twoAm <= tMs) twoAm += 24 * HOUR;
  return Math.min(tMs + 12 * HOUR, twoAm, dayStart + 24 * HOUR);
}

/** Stored meta after applying a list served at tMs (offset 0), per the fixtures. */
export function metaAt(tMs: number, over: Partial<StoredListMeta> = {}): StoredListMeta {
  const base = meta(tMs, { listDay: sastDayOf(tMs), grantExpiresAt: new Date(grantG(tMs)).toISOString(), ...over });
  return { ...base, lastSeenMs: over.lastSeenMs ?? tMs };
}

export async function applyAt(store: MemoryDoorStore, tMs: number, entries: OfflineEntry[], over: Partial<StoredListMeta> = {}, full = true) {
  return v1(store).applyList({ meta: metaAt(tMs, over), entries, full, signedOutAtStart: false });
}

/** Wrap the stand-in: each named method runs its hook first (throw to reject, or do a side effect), then delegates. */
export function intercept(store: MemoryDoorStore, hooks: Record<string, (...args: unknown[]) => Promise<void> | void>): MemoryDoorStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const original: unknown = Reflect.get(target, prop, target);
      const hook = typeof prop === 'string' ? hooks[prop] : undefined;
      if (hook === undefined || typeof original !== 'function') return typeof original === 'function' ? original.bind(target) : Reflect.get(target, prop, receiver);
      return async (...args: unknown[]) => {
        await hook(...args);
        return (original as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

export const SALT2 = '11ee11ee00ff00ff';

/** The ticket key for a reference under a given salt (independent of the code under test). */
export function keyUnder(ref: string, salt: string): string {
  return pbkdf2Sync(normalizeManualBookingRef(ref), Buffer.from(salt, 'hex'), ITER, 64, 'sha256').subarray(0, 32).toString('hex');
}

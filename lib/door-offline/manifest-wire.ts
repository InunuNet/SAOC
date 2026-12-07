// Boundary validation of GET /api/admin/door/manifest on the phone. Anything that is not exactly
// the documented shape (a captive-portal page, a proxy error body, a half-written response) parses
// to null and counts as "offline": the phone never builds a list from a body it cannot vouch for.
import type { OfflineEntry } from './decide';

export const MANIFEST_SCHEMA = 'door-manifest/v1';

const DOOR_KEY_PATTERN = /^[0-9a-f]{64}$/;
const SALT_PATTERN = /^(?:[0-9a-f]{2})+$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface ParsedManifest {
  full: boolean;
  showId: string;
  serverNowMs: number;
  cursor: string;
  salt: string;
  iterations: number;
  window: { startDate: string; endDate: string } | null;
  daySelectionTypes: string[];
  excludedDaysByType: Record<string, string[]>;
  typeTitles: Record<string, string>;
  testing: { on: boolean; startedAt: string; endsAt: string } | null;
  liveMode: boolean;
  grantExpiresAtMs: number;
  uid: string;
  complete: boolean;
  pending: number;
  listStamp: string;
  entries: OfflineEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function instantMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function parseEntry(raw: unknown): OfflineEntry | null {
  if (!isRecord(raw)) return null;
  const { k, t, s, d, c, x, z } = raw;
  if (typeof k !== 'string' || !DOOR_KEY_PATTERN.test(k) || typeof t !== 'string') return null;
  if (s !== 'paid' && s !== 'checked-in' && s !== 'void') return null;
  if (d !== null && !(typeof d === 'string' && DAY_PATTERN.test(d))) return null;
  if (!isStringArray(c) || !c.every((day) => DAY_PATTERN.test(day)) || typeof x !== 'boolean') return null;
  if (z !== undefined && z !== true) return null;
  // Field by field: whatever else the server added is never kept on the phone.
  return z === true ? { k, t, s, d, c: [...c], x, z: true } : { k, t, s, d, c: [...c], x };
}

function parseEntries(raw: unknown): OfflineEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const entries: OfflineEntry[] = [];
  for (const item of raw) {
    const entry = parseEntry(item);
    if (entry === null) return null;
    entries.push(entry);
  }
  return entries;
}

function parseWindow(raw: unknown): ParsedManifest['window'] | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || instantMs(raw['startDate']) === null || instantMs(raw['endDate']) === null) return undefined;
  return { startDate: String(raw['startDate']), endDate: String(raw['endDate']) };
}

function parseTesting(raw: unknown): ParsedManifest['testing'] | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || typeof raw['on'] !== 'boolean') return undefined;
  if (instantMs(raw['startedAt']) === null || instantMs(raw['endsAt']) === null) return undefined;
  return { on: raw['on'], startedAt: String(raw['startedAt']), endsAt: String(raw['endsAt']) };
}

function parseExcluded(raw: unknown): Record<string, string[]> | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, string[]> = {};
  for (const [type, days] of Object.entries(raw)) {
    if (!isStringArray(days)) return null;
    out[type] = [...days];
  }
  return out;
}

/** A list from before titles existed has none: the card then shows the slug. Never fails the list. */
function parseTitles(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) return out;
  for (const [type, title] of Object.entries(raw)) {
    if (typeof title === 'string' && title !== '') out[type] = title;
  }
  return out;
}

/** The typed manifest, or null when the body is not a complete, well-formed door-manifest/v1. */
export function parseManifest(body: unknown): ParsedManifest | null {
  if (!isRecord(body) || body['schema'] !== MANIFEST_SCHEMA) return null;
  const serverNowMs = instantMs(body['serverNow']);
  const grantExpiresAtMs = instantMs(body['grantExpiresAt']);
  const window = parseWindow(body['window']);
  const testing = parseTesting(body['testing']);
  const excluded = parseExcluded(body['excludedDaysByType']);
  const entries = parseEntries(body['entries']);
  const { full, showId, cursor, salt, iterations, liveMode, uid, complete, pending, listStamp } = body;
  if (serverNowMs === null || grantExpiresAtMs === null || window === undefined || testing === undefined) return null;
  if (excluded === null || entries === null || !isStringArray(body['daySelectionTypes'])) return null;
  if (typeof full !== 'boolean' || typeof liveMode !== 'boolean' || typeof complete !== 'boolean') return null;
  if (typeof showId !== 'string' || showId === '' || typeof cursor !== 'string' || cursor === '') return null;
  if (typeof salt !== 'string' || !SALT_PATTERN.test(salt)) return null;
  if (typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < 1) return null;
  if (typeof uid !== 'string' || uid === '') return null;
  if (typeof pending !== 'number' || !Number.isInteger(pending) || pending < 0) return null;
  // Ruling C: no stamp, no proof of which list a scan was decided on, so the list is not usable.
  if (typeof listStamp !== 'string' || listStamp === '') return null;
  return {
    full,
    showId,
    serverNowMs,
    cursor,
    salt,
    iterations,
    window,
    daySelectionTypes: [...body['daySelectionTypes']],
    excludedDaysByType: excluded,
    typeTitles: parseTitles(body['typeTitles']),
    testing,
    liveMode,
    grantExpiresAtMs,
    uid,
    complete,
    pending,
    listStamp,
    entries,
  };
}

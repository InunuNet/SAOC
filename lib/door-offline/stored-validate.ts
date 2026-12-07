// Boundary checks for what comes back out of IndexedDB. Stored bytes are untrusted after eviction,
// a version change or a half-finished write: a record that fails any check is treated as absent
// (no list, so the phone refuses to decide offline), never repaired with a default.
import type { OfflineEntry } from './decide';
import type { DoorMark, LastParams, StoredListMeta } from './store';

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isInstant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isWindow(value: unknown): boolean {
  return value === null || (isRecord(value) && isInstant(value['startDate']) && isInstant(value['endDate']));
}

function isTesting(value: unknown): boolean {
  return (
    value === null ||
    (isRecord(value) && typeof value['on'] === 'boolean' && isInstant(value['startedAt']) && isInstant(value['endsAt']))
  );
}

function isExcludedDays(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(isStringArray);
}

function isTitles(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every((title) => typeof title === 'string');
}

export function isStoredMeta(value: unknown): value is StoredListMeta {
  if (!isRecord(value)) return false;
  const iterations = value['iterations'];
  return (
    typeof value['showId'] === 'string' &&
    typeof value['salt'] === 'string' &&
    typeof iterations === 'number' && Number.isInteger(iterations) && iterations > 0 &&
    isWindow(value['window']) &&
    isStringArray(value['daySelectionTypes']) &&
    isExcludedDays(value['excludedDaysByType']) &&
    (value['typeTitles'] === undefined || isTitles(value['typeTitles'])) &&
    isTesting(value['testing']) &&
    typeof value['liveMode'] === 'boolean' &&
    isInstant(value['grantExpiresAt']) &&
    typeof value['uid'] === 'string' &&
    typeof value['cursor'] === 'string' &&
    typeof value['listStamp'] === 'string' &&
    typeof value['complete'] === 'boolean' &&
    isFiniteNumber(value['pending']) &&
    typeof value['listDay'] === 'string' && DAY_PATTERN.test(value['listDay']) &&
    isInstant(value['lastSyncServerAt']) &&
    isFiniteNumber(value['clockOffsetMs']) &&
    isFiniteNumber(value['lastSeenMs'])
  );
}

export function isLastParams(value: unknown): value is LastParams {
  return isRecord(value) && typeof value['params'] === 'string' && typeof value['day'] === 'string' && DAY_PATTERN.test(value['day']);
}

export function isDay(value: unknown): value is string {
  return typeof value === 'string' && DAY_PATTERN.test(value);
}

export function isMark(value: unknown): value is DoorMark {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['k'] === 'string' &&
    typeof value['day'] === 'string' &&
    DAY_PATTERN.test(value['day'])
  );
}

export function isEntry(value: unknown): value is OfflineEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value['k'] === 'string' &&
    typeof value['t'] === 'string' &&
    (value['s'] === 'paid' || value['s'] === 'checked-in' || value['s'] === 'void') &&
    (value['d'] === null || (typeof value['d'] === 'string' && DAY_PATTERN.test(value['d']))) &&
    isStringArray(value['c']) && value['c'].every((day) => DAY_PATTERN.test(day)) &&
    typeof value['x'] === 'boolean' &&
    (value['z'] === undefined || value['z'] === true)
  );
}

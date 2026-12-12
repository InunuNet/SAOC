import { createHash } from 'node:crypto';

/**
 * CSP violation report collection (report-only phase, security PR 5 step 1).
 *
 * Browsers post a violation report for every blocked-in-theory resource. We keep only aggregated
 * counts: one document per UTC day and per (effective directive, blocked origin, document path).
 * No query strings, no fragments, no IP addresses, no user agent and no user data are stored.
 * firebase-admin is imported lazily so the pure parts run in tests without it.
 */

export const CSP_REPORT_COLLECTION = 'cspReportCounts';

/** Largest body accepted; a real report is well under 2 KB. */
export const CSP_REPORT_MAX_BODY_BYTES = 8192;
/** A Reporting API batch can hold several reports; more than this are ignored. */
export const CSP_REPORT_MAX_PER_REQUEST = 10;
/** Per-IP durable limit. */
export const CSP_REPORT_IP_MAX_ATTEMPTS = 60;
export const CSP_REPORT_IP_WINDOW_MS = 60 * 60 * 1000;
/** Global cap across all visitors, per day, so a flood can never run up Firestore writes. */
export const CSP_REPORT_GLOBAL_DAILY_MAX = 3000;
export const CSP_REPORT_GLOBAL_WINDOW_MS = 24 * 60 * 60 * 1000;

const MAX_PATH_LENGTH = 120;
const MAX_SEGMENT_LENGTH = 24;
const MAX_DIRECTIVE_LENGTH = 40;
const KEY_HASH_LENGTH = 32;
const RETENTION_DAYS = 45;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DIRECTIVE_PATTERN = /^[a-z][a-z-]*$/;
const KEYWORD_PATTERN = /^[a-z-]{1,20}$/;

export interface CspViolation {
  /** Effective directive, e.g. `script-src-elem`, or `unknown`. */
  effectiveDirective: string;
  /** Origin of the blocked resource, or a keyword (`inline`, `eval`, `data`), or `unknown`. */
  blockedOrigin: string;
  /** Path of the page (no query, no fragment), long opaque segments replaced by `:x`. */
  documentPath: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>) // narrowed above: a non-null, non-array object
    : null;
}

function firstString(record: Record<string, unknown>, ...names: string[]): string {
  for (const name of names) {
    const value = record[name];
    if (typeof value === 'string') return value;
  }
  return '';
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function normaliseDirective(raw: string): string {
  const name = raw.trim().toLowerCase().split(/\s+/)[0] ?? '';
  return DIRECTIVE_PATTERN.test(name) && name.length <= MAX_DIRECTIVE_LENGTH ? name : 'unknown';
}

/** Origin only (scheme + host + port). Keywords such as `inline` or `eval` pass through. */
export function normaliseBlockedOrigin(raw: string): string {
  const value = raw.trim();
  if (value === '') return 'inline';
  const url = parseUrl(value);
  if (url !== null && (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'ws:' || url.protocol === 'wss:')) {
    return url.origin;
  }
  if (url !== null && url.protocol === 'data:') return 'data';
  if (url !== null && url.protocol === 'blob:') return 'blob';
  if (url !== null && url.protocol === 'about:') return 'about';
  const keyword = value.toLowerCase();
  return KEYWORD_PATTERN.test(keyword) ? keyword : 'unknown';
}

/** Path only; a segment too long to be a page name (a token or id) collapses to `:x`. */
export function normaliseDocumentPath(raw: string): string {
  const url = parseUrl(raw.trim());
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return 'unknown';
  const segments = url.pathname.split('/').map((segment) => {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return ':x';
    }
    return decoded.length > MAX_SEGMENT_LENGTH ? ':x' : segment;
  });
  return segments.join('/').slice(0, MAX_PATH_LENGTH) || '/';
}

function toViolation(directive: string, blocked: string, documentUri: string): CspViolation {
  return {
    effectiveDirective: normaliseDirective(directive),
    blockedOrigin: normaliseBlockedOrigin(blocked),
    documentPath: normaliseDocumentPath(documentUri),
  };
}

function fromLegacy(body: Record<string, unknown>): CspViolation {
  return toViolation(
    firstString(body, 'effective-directive', 'violated-directive'),
    firstString(body, 'blocked-uri'),
    firstString(body, 'document-uri'),
  );
}

function fromReportingApi(body: Record<string, unknown>): CspViolation {
  return toViolation(
    firstString(body, 'effectiveDirective', 'violatedDirective'),
    firstString(body, 'blockedURL', 'blockedURI'),
    firstString(body, 'documentURL', 'documentURI'),
  );
}

/**
 * Violations from a parsed body in either format: the legacy `application/csp-report` object
 * `{ "csp-report": {...} }` or the Reporting API `application/reports+json` array of
 * `{ type: 'csp-violation', body: {...} }`. Anything else yields an empty list.
 */
export function parseCspReports(value: unknown): CspViolation[] {
  if (Array.isArray(value)) {
    const found: CspViolation[] = [];
    for (const entry of value.slice(0, CSP_REPORT_MAX_PER_REQUEST * 2)) {
      const record = asRecord(entry);
      const body = record === null ? null : asRecord(record.body);
      if (record?.type === 'csp-violation' && body !== null) found.push(fromReportingApi(body));
      if (found.length >= CSP_REPORT_MAX_PER_REQUEST) break;
    }
    return found;
  }
  const legacy = asRecord(asRecord(value)?.['csp-report']);
  return legacy === null ? [] : [fromLegacy(legacy)];
}

/** UTC day, `YYYY-MM-DD`. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Document id: a hash of the day and the three normalised fields. Nothing else goes in. */
export function cspReportKey(day: string, violation: CspViolation): string {
  const material = [day, violation.effectiveDirective, violation.blockedOrigin, violation.documentPath].join('\0');
  return createHash('sha256').update(material).digest('hex').slice(0, KEY_HASH_LENGTH);
}

export interface CspCountDoc {
  day: string;
  effectiveDirective: string;
  blockedOrigin: string;
  documentPath: string;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
  expiresAt: Date;
}

export interface CspCountStore {
  /** Adds one to the document, creating it with firstSeen on the first report of the day. */
  increment(docId: string, fields: Omit<CspCountDoc, 'count' | 'firstSeen'>, now: Date): Promise<void>;
}

/** The document written by a first report. No undefined own-properties. */
export function buildFirstCountDoc(
  fields: Omit<CspCountDoc, 'count' | 'firstSeen'>,
  now: Date,
): CspCountDoc {
  return { ...fields, count: 1, firstSeen: now };
}

export function buildCountFields(
  day: string,
  violation: CspViolation,
  now: Date,
): Omit<CspCountDoc, 'count' | 'firstSeen'> {
  return {
    day,
    effectiveDirective: violation.effectiveDirective,
    blockedOrigin: violation.blockedOrigin,
    documentPath: violation.documentPath,
    lastSeen: now,
    expiresAt: new Date(now.getTime() + RETENTION_DAYS * MS_PER_DAY),
  };
}

interface CountTransaction {
  get(ref: object): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
  set(ref: object, data: Record<string, unknown>): unknown;
}

interface CountDb {
  collection(name: string): { doc(id: string): object };
  runTransaction<T>(fn: (tx: CountTransaction) => Promise<T>): Promise<T>;
}

export function createFirestoreCountStore(getDb: () => Promise<CountDb>): CspCountStore {
  return {
    increment: async (docId, fields, now) => {
      const db = await getDb();
      const ref = db.collection(CSP_REPORT_COLLECTION).doc(docId);
      await db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref);
        if (!snapshot.exists) {
          tx.set(ref, { ...buildFirstCountDoc(fields, now) });
          return;
        }
        const data = snapshot.data() ?? {};
        const stored = data.count;
        // Firestore hands a stored Date back as a Timestamp; writing it back unchanged keeps it.
        const firstSeen = data.firstSeen ?? now;
        tx.set(ref, {
          ...fields,
          count: (typeof stored === 'number' ? stored : 0) + 1,
          firstSeen,
        });
      });
    },
  };
}

export async function defaultCountStore(): Promise<CspCountStore> {
  const { getFirestore } = await import('firebase-admin/firestore');
  const { initAdmin } = await import('./firebase-admin');
  // Cast, with reason: the Admin SDK Firestore satisfies this structural subset, but its
  // overloaded generics do not unify with the narrower interface under strict checking.
  return createFirestoreCountStore(async () => getFirestore(initAdmin()) as unknown as CountDb);
}

/** Records each violation. Never throws; a store failure is logged by exception type only. */
export async function recordCspViolations(
  violations: CspViolation[],
  now: Date,
  store?: CspCountStore,
): Promise<void> {
  if (violations.length === 0) return;
  try {
    const target = store ?? (await defaultCountStore());
    const day = utcDay(now);
    for (const violation of violations) {
      await target.increment(cspReportKey(day, violation), buildCountFields(day, violation, now), now);
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'csp-report-store-failed',
        exceptionType: error instanceof Error ? error.name : typeof error,
      }),
    );
  }
}

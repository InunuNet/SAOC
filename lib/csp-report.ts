import { createHash } from 'node:crypto';

import { isPublicSlug } from '@/lib/analytics/sanitise';

/**
 * CSP violation report collection (report-only phase, security PR 5 step 1).
 *
 * Browsers post a violation report for every blocked-in-theory resource. We keep only aggregated
 * counts: one document per (effective directive, blocked origin, document path), with no date in
 * the key, so storage is bounded by the number of distinct triples and needs no TTL policy (TTL
 * deletes are outside the Firestore free quota). No query strings, no fragments, no IP addresses,
 * no user agent and no user data are stored.
 * firebase-admin is imported lazily so the pure parts run in tests without it.
 */

export const CSP_REPORT_COLLECTION = 'cspReportCounts';

/**
 * Largest body accepted. A Chrome report carries `originalPolicy` (about 1.6 KB), so a batch of
 * 10 realistic reports is around 20 KB; 32 KB fits it with headroom.
 */
export const CSP_REPORT_MAX_BODY_BYTES = 32 * 1024;
/** A Reporting API batch can hold several reports; more than this are ignored. */
export const CSP_REPORT_MAX_PER_REQUEST = 10;
/** Per-instance, in-memory budget per client, counted in REPORTS per hour. Costs no Firestore. */
export const CSP_REPORT_CLIENT_MAX_REPORTS = 60;
export const CSP_REPORT_CLIENT_WINDOW_MS = 60 * 60 * 1000;
/** Clients tracked per instance; the least recently active is evicted past this. */
export const CSP_REPORT_CLIENT_MAX_KEYS = 5000;
/**
 * Durable global cap, counted per REPORT, per fixed 24 h window. Each stored report is one write
 * plus its share of one counter write per request, so at most 2 writes per report. A fixed window
 * can be spent twice in one Pacific day, so the worst case is 750 x 2 x 2 = 3000 writes a day,
 * well under the free 20,000.
 */
export const CSP_REPORT_GLOBAL_DAILY_MAX = 750;
export const CSP_REPORT_GLOBAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Durable-call ceiling for ONE instance across ALL clients, per hour. Every request that reaches
 * the durable counter costs one read, whoever sent it, so this bounds the reads however many
 * addresses an attacker uses. See docs/csp-report-collection.md for the read maths.
 */
export const CSP_REPORT_INSTANCE_DURABLE_CALLS_PER_HOUR = 20;
export const CSP_REPORT_INSTANCE_CALL_WINDOW_MS = 60 * 60 * 1000;
/** After the durable counter is unavailable, this instance makes no durable call for this long. */
export const CSP_REPORT_UNAVAILABLE_BACKOFF_MS = 60 * 1000;

const MAX_PATH_LENGTH = 120;
/** Longest slug kept as a path segment; real page slugs are well under this. */
const MAX_SEGMENT_LENGTH_KEPT = 48;
const MAX_DIRECTIVE_LENGTH = 40;
const KEY_HASH_LENGTH = 32;
/** A run of this many digits in one segment looks like an id, a reference or a number. */
const MAX_DIGITS_IN_SEGMENT = 4;
/** An unbroken alphanumeric token this long is an id, not a page name (real slugs have hyphens). */
const MIN_OPAQUE_TOKEN_LENGTH = 16;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_]+$/;
/** A booking reference such as SAOC-2027-ABCDEFGHJKMN, in any letter case. */
const REFERENCE_PATTERN = /^[a-z]{3,5}-\d{4}-[a-z0-9]{4,}$/i;
const GROUPED_CODE_PATTERN = /^[A-Za-z0-9]{4}(?:-[A-Za-z0-9]{4}){2,}$/;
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

/** A leading ordinal such as `19th-` is a normal slug start that isPublicSlug (letter first) rejects. */
const ORDINAL_PREFIX = /^\d{1,2}(?:st|nd|rd|th)-/;

/**
 * Allowlist: a segment is kept only when it is a public slug (lowercase words, hyphens, a plain
 * year) AND does not look like an id: no long unbroken token, no grouped code, not over the length
 * cap, not digit-heavy. Everything else collapses to `:x`.
 */
function isKeptSegment(decoded: string): boolean {
  if (decoded === '') return true;
  if (decoded.length > MAX_SEGMENT_LENGTH_KEPT) return false;
  if (REFERENCE_PATTERN.test(decoded)) return false;
  if ((decoded.match(/\d/g) ?? []).length > MAX_DIGITS_IN_SEGMENT) return false;
  if (GROUPED_CODE_PATTERN.test(decoded)) return false;
  if (decoded.length >= MIN_OPAQUE_TOKEN_LENGTH && OPAQUE_TOKEN_PATTERN.test(decoded)) return false;
  return isPublicSlug(decoded.replace(ORDINAL_PREFIX, ''));
}

/**
 * Path only. A segment is kept only when it is a public slug (see isKeptSegment); anything else,
 * such as an email, a ticket code, a base64 token or an id, collapses to `:x`. Ordinary slugs such
 * as `national-show-2027` are kept.
 */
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
    return isKeptSegment(decoded) ? segment : ':x';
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

/** Document id: a hash of the three normalised fields. Nothing else goes in. */
export function cspReportKey(violation: CspViolation): string {
  const material = [violation.effectiveDirective, violation.blockedOrigin, violation.documentPath].join('\0');
  return createHash('sha256').update(material).digest('hex').slice(0, KEY_HASH_LENGTH);
}

export interface CspCountDoc {
  effectiveDirective: string;
  blockedOrigin: string;
  documentPath: string;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
}

export interface CspCountStore {
  /** Adds one to the document, creating it with firstSeen on the first report. */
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
  violation: CspViolation,
  now: Date,
): Omit<CspCountDoc, 'count' | 'firstSeen'> {
  return {
    effectiveDirective: violation.effectiveDirective,
    blockedOrigin: violation.blockedOrigin,
    documentPath: violation.documentPath,
    lastSeen: now,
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
    for (const violation of violations) {
      await target.increment(cspReportKey(violation), buildCountFields(violation, now), now);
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

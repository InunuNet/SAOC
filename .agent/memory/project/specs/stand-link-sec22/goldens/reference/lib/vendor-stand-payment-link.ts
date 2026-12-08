/**
 * REFERENCE (spec stand-link-sec22, D1 and D4). New pure module: the stand-payment link record
 * that lives on vendorSubmissions/{id}.standPaymentLink, and the decisions read from it.
 *
 * One record per submission. Every mint (approval, admin "Get new payment link") writes a new
 * record, which supersedes every earlier link because only the newest nonce matches. Revoke sets
 * revokedAt, which refuses every link for the submission until the next mint. No Firestore, no
 * clock: time is always passed in. The nonce never leaves the server (see adminView).
 */

/** A Firestore Timestamp as read back, or a Date as written. Structural, no firebase import. */
export type StoredTime = Date | { toMillis(): number };

export interface StandPaymentLinkRecord {
  nonce: string;
  issuedAt: StoredTime;
  expiresAt: StoredTime | null;
  issuedBy: string | null;
  revokedAt: StoredTime | null;
  revokedBy: string | null;
}

export interface BuildStandPaymentLinkRecordInput {
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
  issuedBy?: string | null;
}

/** Every key present, none undefined (docs/firestore-undefined-write-safety.md). */
export function buildStandPaymentLinkRecord(input: BuildStandPaymentLinkRecordInput): StandPaymentLinkRecord {
  if (typeof input.nonce !== 'string' || input.nonce === '') {
    throw new TypeError('buildStandPaymentLinkRecord: nonce must be a non-empty string');
  }
  return {
    nonce: input.nonce,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    issuedBy: input.issuedBy ?? null,
    revokedAt: null,
    revokedBy: null,
  };
}

export type StandLinkUse =
  | { ok: true; legacy: boolean }
  | { ok: false; reason: 'malformed' | 'revoked' | 'superseded' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * May a verified token with this nonce be used now?
 *   record undefined or null      -> ok, legacy (a link emailed before this feature; N5)
 *   not a plain object, nonce not a non-empty string, or no own revokedAt key -> malformed
 *   revokedAt not null            -> revoked (checked before the nonce)
 *   nonce differs from the token  -> superseded
 *   otherwise                     -> ok
 * The token's own expiry is enforced by verifyVendorStandPaymentToken before this runs.
 */
export function decideStandLinkUse(input: { tokenNonce: string; record: unknown }): StandLinkUse {
  const record = input.record;
  if (record === undefined || record === null) return { ok: true, legacy: true };
  if (!isPlainObject(record)) return { ok: false, reason: 'malformed' };
  if (typeof record.nonce !== 'string' || record.nonce === '') return { ok: false, reason: 'malformed' };
  if (!Object.hasOwn(record, 'revokedAt')) return { ok: false, reason: 'malformed' };
  if (record.revokedAt !== null) return { ok: false, reason: 'revoked' };
  if (typeof input.tokenNonce !== 'string' || input.tokenNonce === '' || record.nonce !== input.tokenNonce) {
    return { ok: false, reason: 'superseded' };
  }
  return { ok: true, legacy: false };
}

export interface BuildRevocationInput {
  existing: unknown;
  /** Used only when there is no well-formed record to revoke (legacy or malformed). */
  freshNonce: string;
  now: Date;
  revokedBy: string | null;
}

export type StandLinkRevocation =
  | { changed: false; record: StandPaymentLinkRecord }
  | { changed: true; record: StandPaymentLinkRecord };

/**
 * Revoke is idempotent: an already revoked record is returned unchanged (first revoke wins). A
 * well-formed active record keeps its nonce and gains revokedAt/revokedBy, so the admin view can
 * still say which link was stopped. No record, or a malformed one, becomes a fresh revoked record
 * with a random nonce no token carries, which also kills every legacy link (N5's control).
 */
export function buildStandPaymentLinkRevocation(input: BuildRevocationInput): StandLinkRevocation {
  const existing = input.existing;
  const wellFormed =
    isPlainObject(existing) &&
    typeof existing.nonce === 'string' &&
    existing.nonce !== '' &&
    Object.hasOwn(existing, 'revokedAt');
  if (wellFormed) {
    const current: StandPaymentLinkRecord = {
      nonce: existing.nonce as string,
      issuedAt: (existing.issuedAt as StoredTime | undefined) ?? input.now,
      expiresAt: (existing.expiresAt as StoredTime | null | undefined) ?? null,
      issuedBy: typeof existing.issuedBy === 'string' ? existing.issuedBy : null,
      revokedAt: (existing.revokedAt as StoredTime | null | undefined) ?? null,
      revokedBy: typeof existing.revokedBy === 'string' ? existing.revokedBy : null,
    };
    if (current.revokedAt !== null) return { changed: false, record: current };
    return { changed: true, record: { ...current, revokedAt: input.now, revokedBy: input.revokedBy ?? null } };
  }
  if (typeof input.freshNonce !== 'string' || input.freshNonce === '') {
    throw new TypeError('buildStandPaymentLinkRevocation: freshNonce must be a non-empty string');
  }
  return {
    changed: true,
    record: {
      nonce: input.freshNonce,
      issuedAt: input.now,
      expiresAt: null,
      issuedBy: null,
      revokedAt: input.now,
      revokedBy: input.revokedBy ?? null,
    },
  };
}

export type StandLinkAdminState = 'none' | 'active' | 'expired' | 'revoked' | 'malformed';

export interface StandLinkAdminView {
  state: StandLinkAdminState;
  issuedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

function dateOf(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== 'object' || value === null) return null;
  const toMillis = (value as { toMillis?: unknown }).toMillis;
  if (typeof toMillis !== 'function') return null;
  const millis: unknown = toMillis.call(value);
  return typeof millis === 'number' && Number.isFinite(millis) ? new Date(millis) : null;
}

/** What the admin detail page may show. Never carries the nonce. */
export function standPaymentLinkAdminView(record: unknown, now: Date): StandLinkAdminView {
  const empty: StandLinkAdminView = { state: 'none', issuedAt: null, expiresAt: null, revokedAt: null };
  if (record === undefined || record === null) return empty;
  const use = decideStandLinkUse({ tokenNonce: '', record });
  if (!use.ok && use.reason === 'malformed') return { ...empty, state: 'malformed' };
  const rec = record as Record<string, unknown>;
  const view: StandLinkAdminView = {
    state: 'active',
    issuedAt: dateOf(rec.issuedAt),
    expiresAt: dateOf(rec.expiresAt),
    revokedAt: dateOf(rec.revokedAt),
  };
  if (rec.revokedAt !== null) return { ...view, state: 'revoked' };
  if (view.expiresAt !== null && now.getTime() >= view.expiresAt.getTime()) return { ...view, state: 'expired' };
  return view;
}

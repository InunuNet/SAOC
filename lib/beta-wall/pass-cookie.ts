// The beta pass: a signed, host-only cookie a tester carries after signing in on the styled page
// (docs/beta-password-wall.md, "Styled sign-in"). Web Crypto only and no imports, so proxy.ts can
// verify it on every request with no Admin SDK, no network and no database read.

export const BETA_PASS_COOKIE = '__Host-saoc_beta_pass';
// Five days, the same as the admin sign-in. The one place to change how long a sign-in lasts.
export const BETA_PASS_TTL_MS = 432_000_000;

const VERSION = 'v1';
const MIN_SECRET_LENGTH = 32;
const MAX_VALUE_LENGTH = 1024;
const MAX_UID_LENGTH = 128;
const CLOCK_SKEW_MS = 60_000;
const MS_PER_SECOND = 1000;
const PASS_PATTERN = /^v1\.([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/;

export interface BetaPassClaims {
  u: string;
  h: string;
  iat: number;
  exp: number;
}

export type BetaPassVerdict = { ok: true; uid: string } | { ok: false };

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function importKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage],
  );
}

export async function signBetaPass(claims: BetaPassClaims, secret: string): Promise<string> {
  // Key order is part of the format: u, h, iat, exp.
  const payload = toBase64Url(
    encoder.encode(
      JSON.stringify({ u: claims.u, h: claims.h, iat: claims.iat, exp: claims.exp }),
    ),
  );
  const signed = `${VERSION}.${payload}`;
  const key = await importKey(secret, 'sign');
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(signed));
  return `${signed}.${toBase64Url(new Uint8Array(signature))}`;
}

function readClaims(payload: string): BetaPassClaims | null {
  const bytes = fromBase64Url(payload);
  if (bytes === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { u, h, iat, exp } = parsed as Record<string, unknown>; // object-checked above; each field is type-checked next
  if (typeof u !== 'string' || u.length < 1 || u.length > MAX_UID_LENGTH) return null;
  if (typeof h !== 'string' || typeof iat !== 'number' || typeof exp !== 'number') return null;
  if (!Number.isFinite(iat) || !Number.isFinite(exp)) return null;
  return { u, h, iat, exp };
}

export async function verifyBetaPass(
  value: string | undefined,
  context: { host: string; nowMs: number; secret: string | undefined },
): Promise<BetaPassVerdict> {
  const refused: BetaPassVerdict = { ok: false };
  const { secret } = context;
  if (secret === undefined || secret.length < MIN_SECRET_LENGTH) return refused;
  if (value === undefined || value.length > MAX_VALUE_LENGTH) return refused;
  const match = PASS_PATTERN.exec(value);
  if (match === null) return refused;
  const [, payload, signature] = match;

  const signatureBytes = fromBase64Url(signature);
  if (signatureBytes === null) return refused;
  const key = await importKey(secret, 'verify');
  const genuine = await crypto.subtle.verify(
    'HMAC',
    key,
    signatureBytes as BufferSource, // a Uint8Array is a valid BufferSource; the DOM lib types it narrowly
    encoder.encode(`${VERSION}.${payload}`),
  );
  if (!genuine) return refused;

  const claims = readClaims(payload);
  if (claims === null) return refused;
  if (claims.h !== context.host) return refused;
  if (claims.iat > context.nowMs + CLOCK_SKEW_MS) return refused;
  if (claims.exp <= context.nowMs) return refused;
  if (claims.exp - claims.iat > BETA_PASS_TTL_MS) return refused;
  return { ok: true, uid: claims.u };
}

// `__Host-` forces Secure, Path=/ and no Domain, so the cookie belongs to exactly one beta host.
// SameSite=Lax so a tester who taps a beta link in an email arrives signed in.
export function betaPassSetCookie(value: string): string {
  return `${BETA_PASS_COOKIE}=${value}; Path=/; Max-Age=${BETA_PASS_TTL_MS / MS_PER_SECOND}; HttpOnly; Secure; SameSite=Lax`;
}

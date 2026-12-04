import { getSecret } from './secrets';
import { cookies } from 'next/headers';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';

import { initAdmin } from './firebase-admin';
import { resolve, type Capability } from './admin-roles';

/**
 * Single home for the admin authorisation decision. See
 * contracts/golden/admin-auth-hardening/admin-auth-gate.golden.md for the policy spec.
 *
 * A token is admin if, and only if, ALL of:
 *   1. decoded.admin === true (strict boolean — no 'role' claim fallback; nothing in
 *      this repo ever sets a 'role' claim, so that branch was dead attack surface).
 *   2. decoded.email_verified === true.
 *   3. isEmailAllowlisted(decoded.email), re-checked live on every call.
 *
 * Fails closed on every unenumerated state — missing/malformed claim, unverified
 * email, verified email not on the allowlist, missing/invalid session cookie.
 */

export type AdminAuthResult =
  | { ok: true; decodedToken: DecodedIdToken }
  | {
      ok: false;
      reason: 'no-session' | 'invalid-session' | 'no-claim' | 'email-unverified' | 'not-allowlisted';
    };

let loggedAllowlistLength = false;

function parseAllowlist(): string[] {
  const raw = getSecret('ADMIN_EMAIL_ALLOWLIST') ?? '';
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);

  // Logged once per process, length only — never the values (see project rule against
  // logging secrets). A visible `0` here is the unambiguous signal this project's
  // secret-corruption incidents were missing: a mis-copied env var yields an empty
  // allowlist that fails closed for everyone and looks identical to a working gate
  // from outside.
  if (!loggedAllowlistLength) {
    loggedAllowlistLength = true;
    console.info(`[admin-auth] ADMIN_EMAIL_ALLOWLIST parsed length: ${parsed.length}`);
  }

  return parsed;
}

export function isEmailAllowlisted(email: string | null | undefined): boolean {
  if (!email) return false;
  const allowlist = parseAllowlist();
  return allowlist.includes(email.trim().toLowerCase());
}

export function isAdminToken(decoded: DecodedIdToken | null | undefined): boolean {
  if (!decoded) return false;
  if (decoded.admin !== true) return false;
  if (decoded.email_verified !== true) return false;
  if (!isEmailAllowlisted(decoded.email)) return false;
  return true;
}

/**
 * Classifies why a decoded token failed `isAdminToken()`, and logs that refusal
 * server-side — WARNING level, `reason` and the attempted `email` only, never the ID
 * token or any other claim. This is the log the "Reading the reason field" and
 * `docs/admin-access.md` "Apple sign-in" (privaterelay.appleid.com capture fallback)
 * sections both depend on; it must never travel to the browser (see `mintSession()` in
 * `app/admin/login/page.tsx`, which reads only `response.status`, never the body).
 */
export function classifyRefusal(decoded: DecodedIdToken): Extract<AdminAuthResult, { ok: false }> {
  const result: Extract<AdminAuthResult, { ok: false }> =
    decoded.admin !== true
      ? { ok: false, reason: 'no-claim' }
      : decoded.email_verified !== true
        ? { ok: false, reason: 'email-unverified' }
        : { ok: false, reason: 'not-allowlisted' };

  console.warn('[admin-auth] refused', {
    operation: 'admin authorisation check',
    reason: result.reason,
    email: decoded.email,
  });

  return result;
}

export async function getAdminSession(): Promise<AdminAuthResult> {
  try {
    const cookieStore = await cookies();
    const sessionCookie = cookieStore.get('session')?.value;
    if (!sessionCookie) {
      return { ok: false, reason: 'no-session' };
    }

    let decodedToken: DecodedIdToken;
    try {
      decodedToken = await getAuth(initAdmin()).verifySessionCookie(sessionCookie, true);
    } catch {
      return { ok: false, reason: 'invalid-session' };
    }

    if (!isAdminToken(decodedToken)) {
      return classifyRefusal(decodedToken);
    }

    return { ok: true, decodedToken };
  } catch {
    // Never throw — a caller that forgets a try/catch must still fail closed.
    return { ok: false, reason: 'invalid-session' };
  }
}

// ---------------------------------------------------------------------------------------------
// F4 — the `roles` custom claim, AND-only composition with `admin:true`. See
// contracts/golden/ticketing-f4-roles-claim/README.md for the full decision record (spec
// §5.4-§5.6). Builds on F3's lib/admin-roles.ts (CAPABILITIES, ROLE_NAMES,
// ROLE_TO_CAPABILITIES, resolve()), unmodified.
// ---------------------------------------------------------------------------------------------

/**
 * A show ID maps to the list of role names held for that scope. `'*'` is the org-wide scope —
 * never date-limited. Untrusted, mutable-by-a-future-editor data at runtime (a Firebase custom
 * claim), not a compile-time-checked literal — role-name resolution within each array delegates
 * to lib/admin-roles.ts's `resolve()`, which already fails closed on unrecognised names.
 */
export type RolesClaim = Record<string, string[]>;

/** The live date window a specific show's role grants are honoured within. */
export interface ShowWindow {
  startDate: Date;
  endDate: Date;
}

/**
 * A pure function from `showId` to that show's date window, or `null` if the show can't be
 * found. Injected, not read live from Sanity inside `resolveRoleCapabilitiesForShow` — see the
 * golden README's "Why the date-window lookup is injected" for the hot-path reasoning (spec
 * §5.4, §5.6). A `null` result means the per-show grant is refused, not defaulted open.
 */
export type ShowWindowLookup = (showId: string) => ShowWindow | null;

/**
 * How long a show-scoped manager (or show-scoped owner) keeps working after the show's end
 * instant: exactly 7 x 24 hours, measured from `ShowWindow.endDate` (a UTC instant, not a
 * calendar day). Brad's ruling, 4 Dec 2026; see .agent/memory/project/specs/admin-role-tiers/.
 */
export const SHOW_ROLE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** The only show-scoped role that is closed outside the show days (see `doorStaffOpen`). */
const DOOR_STAFF_ROLE = 'door-staff';

function isValidInstant(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

/** A window is usable only when `now` and both dates are real instants and start <= end. */
function isUsableWindow(now: Date, window: ShowWindow | null): window is ShowWindow {
  if (!window || !isValidInstant(now)) return false;
  if (!isValidInstant(window.startDate) || !isValidInstant(window.endDate)) return false;
  return window.startDate.getTime() <= window.endDate.getTime();
}

/**
 * Manager (and show-scoped owner): honoured from the moment of the grant (no opening bound)
 * until `endDate + SHOW_ROLE_GRACE_MS`, inclusive of that exact instant.
 */
function withinGrace(now: Date, window: ShowWindow | null): boolean {
  if (!isUsableWindow(now, window)) return false;
  return now.getTime() <= window.endDate.getTime() + SHOW_ROLE_GRACE_MS;
}

/**
 * Door staff: only while `now` is inside the show window (both ends inclusive), or while an admin
 * has check-in testing switched on. Only the literal `true` counts as on; the caller resolves it
 * on the server per request and it is never read from the token or the request.
 */
function doorStaffOpen(now: Date, window: ShowWindow | null, checkinTestingOn: unknown): boolean {
  if (checkinTestingOn === true) return true;
  return (
    isUsableWindow(now, window) &&
    now.getTime() >= window.startDate.getTime() &&
    now.getTime() <= window.endDate.getTime()
  );
}

/**
 * Unions `roles['*']` (never date-limited) with `roles[showId]`, each show-scoped role name judged
 * by its own rule: `door-staff` by `doorStaffOpen`, every other name (manager, owner; unknown
 * names contribute nothing in `resolve()`) by `withinGrace`. A `null` lookup result closes both
 * rules except door staff with testing on. `checkinTestingOn` defaults to off.
 */
export function resolveRoleCapabilitiesForShow(
  roles: RolesClaim | null | undefined,
  showId: string,
  opts: { now: Date; lookupShowWindow: ShowWindowLookup; checkinTestingOn?: boolean },
): Set<Capability> {
  const result = new Set<Capability>();
  if (!roles) return result;

  const orgWideRoleNames = roles['*'];
  if (Array.isArray(orgWideRoleNames)) {
    for (const capability of resolve(orgWideRoleNames)) result.add(capability);
  }

  // The clock is validated once, before any per-role rule: an invalid `now` yields no
  // show-scoped capability for any role and any flag. Check-in testing may waive only the show
  // window for door staff, never this check.
  if (!isValidInstant(opts.now)) return result;

  const perShowRoleNames = roles[showId];
  if (Array.isArray(perShowRoleNames)) {
    const window = opts.lookupShowWindow(showId);
    const doorOpen = doorStaffOpen(opts.now, window, opts.checkinTestingOn);
    const graceOpen = withinGrace(opts.now, window);
    for (const name of perShowRoleNames) {
      const open = name === DOOR_STAFF_ROLE ? doorOpen : graceOpen;
      if (!open) continue;
      for (const capability of resolve([name])) result.add(capability);
    }
  }

  return result;
}

/**
 * The single entry point route code calls. Gates on `isAdminToken(decoded)` FIRST — a role
 * never substitutes for `admin:true` — and only then checks whether the role-derived capability
 * set contains `capability`. `admin:true` alone never satisfies a capability requirement. This
 * one `if`-then-check is the entire AND-only composition; there is no third code path. See the
 * golden README's "Why hasCapability reuses isAdminToken" for why this delegates rather than
 * re-implements the admin/verified/allowlisted gate.
 */
export function hasCapability(
  decoded: DecodedIdToken | null | undefined,
  showId: string,
  capability: Capability,
  opts?: { now?: Date; lookupShowWindow?: ShowWindowLookup; checkinTestingOn?: boolean },
): boolean {
  // The explicit `!decoded` check (redundant with isAdminToken's own null check) is what lets
  // TypeScript narrow `decoded` to non-null below — isAdminToken() returns a plain boolean, not
  // a type predicate, so calling it alone doesn't narrow across the function-call boundary.
  if (!decoded || !isAdminToken(decoded)) return false;

  const now = opts?.now ?? new Date();
  const lookupShowWindow = opts?.lookupShowWindow ?? (() => null);

  // DecodedIdToken carries an index signature (`[key: string]: any`) for custom claims, so
  // `.roles` is accessible without a cast beyond narrowing its type to RolesClaim.
  const roles = decoded.roles as RolesClaim | undefined;

  return resolveRoleCapabilitiesForShow(roles, showId, {
    now,
    lookupShowWindow,
    checkinTestingOn: opts?.checkinTestingOn,
  }).has(capability);
}

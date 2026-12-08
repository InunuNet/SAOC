// Shared by the admin capability regression tests. Transpiles a module in memory and runs it in a
// vm, with the REAL capability chain loaded from source: lib/admin-capability-gate.ts ->
// lib/admin-auth.ts (isAdminToken, hasCapability) -> lib/admin-roles.ts. Only I/O at the edge is
// stubbed: the secrets store (allowlist), next/headers, firebase-admin, the show-window lookup and
// the check-in testing read. A test therefore passes or fails on what the real gate decides.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const ALLOWED_EMAIL = 'staff@example.org';

const nodeRequire = createRequire(import.meta.url);
const REAL_LIB = new Set(['admin-auth', 'admin-roles', 'admin-capability-gate', 'media-kit-file']);

// A verified, allowlisted admin token; `roles` is the only thing each case varies. Pass
// `undefined` for no roles claim at all.
export function adminToken(roles) {
  return {
    uid: 'staff',
    email: ALLOWED_EMAIL,
    email_verified: true,
    admin: true,
    ...(roles === undefined ? {} : { roles }),
  };
}

export const ROLE_CASES = {
  noRolesClaim: adminToken(undefined),
  emptyRoles: adminToken({}),
  doorStaff: adminToken({ '*': ['door-staff'] }),
  manager: adminToken({ '*': ['manager'] }),
  owner: adminToken({ '*': ['owner'] }),
};

const edgeStubs = () => ({
  './secrets': { getSecret: (name) => (name === 'ADMIN_EMAIL_ALLOWLIST' ? ALLOWED_EMAIL : undefined) },
  'next/headers': { cookies: async () => ({ get: () => undefined }) },
  'firebase-admin/auth': { getAuth: () => ({}) },
  './firebase-admin': { initAdmin: () => ({}) },
  '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => () => null },
  '@/lib/checkin-testing/request': { checkinTestingOnForCapability: async () => false },
  '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'nationalShow' },
});

function realRelative(name) {
  const match = /^(?:@\/lib\/|\.\/)([a-z-]+)$/.exec(name);
  return match && REAL_LIB.has(match[1]) ? `lib/${match[1]}.ts` : null;
}

export function loadModule(relative, stubs, globals = {}) {
  const merged = { ...edgeStubs(), ...stubs };
  const cache = new Map();
  const load = (rel) => {
    if (cache.has(rel)) return cache.get(rel).exports;
    const source = readFileSync(path.join(ROOT, rel), 'utf8');
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const loaded = { exports: {} };
    cache.set(rel, loaded);
    const resolve = (name) => {
      if (Object.hasOwn(merged, name)) return merged[name];
      const real = realRelative(name);
      if (real) return load(real);
      if (name.startsWith('node:')) return nodeRequire(name);
      assert.fail(`Unapproved module: ${name}`);
    };
    vm.runInNewContext(
      code,
      {
        module: loaded,
        exports: loaded.exports,
        require: resolve,
        Response, String, Object, process, Buffer, Promise, Date, Array, Set, Map, Error, Headers,
        encodeURIComponent, console, ...globals,
      },
      { filename: rel, timeout: 5000 },
    );
    return loaded.exports;
  };
  return load(relative);
}

// Edge stubs that make the REAL getAdminSession() see `token` as the verified session cookie
// (null means no cookie) and the REAL events-submit bearer check see it as the verified ID token.
export function sessionStubs(token) {
  return {
    'next/headers': { cookies: async () => ({ get: () => (token ? { value: 'cookie' } : undefined) }) },
    'firebase-admin/auth': {
      getAuth: () => ({ verifySessionCookie: async () => { if (token instanceof Error) throw token; return token; }, verifyIdToken: async () => token }),
    },
  };
}

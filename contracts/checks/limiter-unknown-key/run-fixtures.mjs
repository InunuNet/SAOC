// Proves check-no-bare-unknown.mjs rejects every known way round it. Builds one small project per
// case in a temp directory, runs the check on it, and compares the exit code. Serial; never starts
// a build or a server. Exit 0 when every case behaves as expected, 1 otherwise.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK = join(dirname(fileURLToPath(import.meta.url)), 'check-no-bare-unknown.mjs');
const TIMEOUT_MS = 120_000;

const helper = (warn) => `export interface HeaderReader { get(name: string): string | null }
export const FAH_CLIENT_IP_HEADER = 'x-fah-client-ip';
export function rateLimitKeyFromHeaders(h: HeaderReader): string | null {
  return h.get(FAH_CLIENT_IP_HEADER);
}
export function rateLimitKeyOrUnknown(h: HeaderReader, scope: string): string {
  const key = rateLimitKeyFromHeaders(h);
  if (key !== null) return key;
  ${warn}
  return 'unknown';
}
`;
const WARN_IN_TRY = `try {
    console.warn(JSON.stringify({ event: 'rate_limit_key_unknown', scope }));
  } catch {
    // observability only
  }`;
const LIMITER = `export function consumeRateLimit(deps: { now: Date }, key: string, max: number, windowMs: number) {
  return { allowed: key.length + max + windowMs > 0 && deps.now !== null };
}
export async function consumeDurableRateLimit(input: { scope: string; key: string; maxAttempts: number; windowMs: number }) {
  return { state: input.key };
}
export function handle(input: { rateLimitKey: string }) {
  return input.rateLimitKey;
}
export const store = {
  getPriorAttempts: (key: string) => [key],
  recordAttempt: (key: string, at: Date) => [key, at],
};
`;
const WRAP = `import { consumeRateLimit } from '@/lib/limiter';
export function limitFor(key: string) {
  return consumeRateLimit({ now: new Date() }, key, 1, 1);
}
`;
const route = (body) => `import { rateLimitKeyFromHeaders, rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { consumeDurableRateLimit, consumeRateLimit, handle, store } from '@/lib/limiter';
import { limitFor } from '@/lib/wrap';
export async function POST(request: Request) {
  const h = request.headers;
  const now = new Date();
  ${body}
  return [rateLimitKeyFromHeaders, rateLimitKeyOrUnknown, consumeDurableRateLimit,
    consumeRateLimit, handle, store, limitFor, now];
}
`;

const GOOD = `const ip = rateLimitKeyOrUnknown(h, 'a');
  consumeRateLimit({ now }, \`a:\${ip}\`, 1, 1);
  await consumeDurableRateLimit({ scope: 'a', key: ip, maxAttempts: 1, windowMs: 1 });
  handle({ rateLimitKey: \`a:\${ip}\` });
  const rateLimitKey = ip;
  handle({ rateLimitKey });
  store.recordAttempt(ip, now);
  limitFor(ip);`;
const DERIVE = `function derive(headers: Headers): string {
    const ip = rateLimitKeyOrUnknown(headers, 'a');
    return \`k:\${ip}\`;
  }
  consumeRateLimit({ now }, derive(h), 1, 1);`;
const NEEDS_FALLBACK = `const raw = rateLimitKeyFromHeaders(h);`;

const FIREBASE_AUTH = `export function getAuth() {
  return { verifyIdToken: async (token: string, check?: boolean) => ({ uid: token + String(check) }) };
}
`;
const UID_FILE = ['lib/firebase-admin/auth.ts', FIREBASE_AUTH];
const KEYS_FILE = ['lib/keys.ts', `import { rateLimitKeyFromHeaders } from '@/lib/client-ip';
export function make(h: Headers) {
  return { rateLimitKey: rateLimitKeyFromHeaders(h) ?? 'unknown' };
}
`];

const LIMIT_WITH_FILE = ['lib/limitwith.ts', `import { consumeRateLimit } from '@/lib/limiter';
export function limitWith(x: { key: string }) {
  return consumeRateLimit({ now: new Date() }, x.key, 1, 1);
}
`];
const orphan = (property) => `import { consumeRateLimit } from '@/lib/limiter';
export interface Deps { ${property}: string }
export function run(deps: Deps) {
  return consumeRateLimit({ now: new Date() }, deps.${property}, 1, 1);
}
`;
const SUPPORTER_PATH = 'lib/supporter-registration-handler.ts';

// [name, expected exit, route body, helper override, extra [path, content] files]
const CASES = [
  ['ok-direct-const-template-property-wrapper', 0, GOOD],
  ['ok-key-function-returning-helper-key', 0, DERIVE],
  ['bad-or-unknown-fallback', 1, `const ip = rateLimitKeyFromHeaders(h) || 'unknown';
  consumeRateLimit({ now }, ip, 1, 1);`],
  ['bad-nullish-unknown-fallback', 1, `const ip = rateLimitKeyFromHeaders(h) ?? 'unknown';
  consumeRateLimit({ now }, ip, 1, 1);`],
  ['bad-ternary-fallback', 1, `${NEEDS_FALLBACK}
  const ip = raw ? raw : 'unknown';
  consumeRateLimit({ now }, ip, 1, 1);`],
  ['bad-other-literal', 1, `const ip = rateLimitKeyFromHeaders(h) ?? 'anon';
  consumeRateLimit({ now }, \`a:\${ip}\`, 1, 1);`],
  ['bad-helper-key-with-extra-fallback', 1, `const ip = rateLimitKeyOrUnknown(h, 'a') || 'anon';
  consumeRateLimit({ now }, ip, 1, 1);`],
  ['bad-direct-x-forwarded-for', 1, `consumeRateLimit({ now }, h.get('x-forwarded-for') ?? 'x', 1, 1);`],
  ['bad-direct-x-fah-client-ip', 1, `consumeRateLimit({ now }, h.get('x-fah-client-ip') ?? 'x', 1, 1);`],
  ['bad-direct-header-via-constant', 1, `const { FAH_CLIENT_IP_HEADER } = await import('@/lib/client-ip');
  consumeRateLimit({ now }, h.get(FAH_CLIENT_IP_HEADER) ?? 'x', 1, 1);`],
  ['bad-durable-key-from-headers', 1, `await consumeDurableRateLimit({ scope: 'a', key: rateLimitKeyFromHeaders(h) ?? 'unknown', maxAttempts: 1, windowMs: 1 });`],
  ['bad-handler-rateLimitKey-property', 1, `handle({ rateLimitKey: rateLimitKeyFromHeaders(h) ?? 'unknown' });`],
  ['bad-handler-rateLimitKey-shorthand', 1, `const rateLimitKey = 'unknown';
  handle({ rateLimitKey });`],
  ['bad-wrapper-called-with-fallback', 1, `limitFor(rateLimitKeyFromHeaders(h) ?? 'unknown');`],
  ['bad-constant-key', 1, `consumeRateLimit({ now }, 'shared', 1, 1);`],
  ['bad-derive-function-reads-other-header', 1, `function derive(headers: Headers): string {
    return \`k:\${headers.get('x-real-ip')}\`;
  }
  consumeRateLimit({ now }, derive(h), 1, 1);`],
  ['bad-store-key-not-helper', 1, `store.recordAttempt(h.get('x-real-ip') ?? 'u', now);`],
  ['bad-two-helper-calls-one-function', 1, `consumeRateLimit({ now }, rateLimitKeyOrUnknown(h, 'a'), 1, 1);
  await consumeDurableRateLimit({ scope: 'a', key: rateLimitKeyOrUnknown(h, 'a'), maxAttempts: 1, windowMs: 1 });`],
  ['bad-logger-outside-try', 1, `const ip = rateLimitKeyOrUnknown(h, 'a');
  consumeRateLimit({ now }, ip, 1, 1);`, helper(`console.warn(JSON.stringify({ event: 'rate_limit_key_unknown', scope }));`)],
  ['bad-helper-no-longer-logs', 1, `const ip = rateLimitKeyOrUnknown(h, 'a');
  consumeRateLimit({ now }, ip, 1, 1);`, helper('')],
  ['bad-aliased-sink', 1, `const limit = consumeRateLimit;
  limit({ now }, rateLimitKeyFromHeaders(h) ?? 'unknown', 1, 1);`],
  ['bad-destructured-sink-alias', 1, `const { consumeRateLimit: c } = await import('@/lib/limiter');
  c({ now }, rateLimitKeyFromHeaders(h) ?? 'unknown', 1, 1);`],
  ['bad-cross-module-rateLimitKey-property', 1, `const made = (await import('@/lib/keys')).make(h);
  consumeRateLimit({ now }, made.rateLimitKey, 1, 1);`, undefined, [KEYS_FILE]],
  ['bad-ip-derived-uid', 1, `const uid = rateLimitKeyFromHeaders(h) ?? 'x';
  consumeRateLimit({ now }, \`event-submit:\${uid}\`, 1, 1);`],
  ['bad-uid-property-of-unverified-object', 1, `const body = { uid: rateLimitKeyFromHeaders(h) ?? 'x' };
  consumeRateLimit({ now }, body.uid, 1, 1);`],
  ['ok-verified-session-uid', 0, `const { getAuth } = await import('@/lib/firebase-admin/auth');
  const decoded = await getAuth().verifyIdToken('t', true);
  consumeRateLimit({ now }, \`event-submit:\${decoded.uid}\`, 1, 1);`, undefined, [UID_FILE]],
  ['bad-unannotated-helper-object', 1, `const { limitWith } = await import('@/lib/limitwith');
  const input = { key: rateLimitKeyFromHeaders(h) ?? 'unknown' };
  limitWith(input);`, undefined, [LIMIT_WITH_FILE]],
  ['ok-unannotated-helper-object', 0, `const { limitWith } = await import('@/lib/limitwith');
  const input = { key: rateLimitKeyOrUnknown(h, 'a') };
  limitWith(input);`, undefined, [LIMIT_WITH_FILE]],
  ['bad-req-json-cast-property', 1, `const body = (await request.json()) as { key: string };
  consumeRateLimit({ now }, body.key, 1, 1);`],
  ['bad-req-json-cast-beside-good-writer', 1, `const good = { key: rateLimitKeyOrUnknown(h, 'a') };
  const body = (await request.json()) as { key: string };
  consumeRateLimit({ now }, body.key, 1, 1);
  consumeRateLimit({ now }, good.key, 1, 1);`],
  ['bad-req-json-cast-inline', 1, `consumeRateLimit({ now }, ((await request.json()) as { key: string }).key, 1, 1);`],
  ['bad-spread-with-bad-key', 1, `const opts = { key: rateLimitKeyFromHeaders(h) ?? 'unknown' };
  await consumeDurableRateLimit({ ...opts, scope: 'a', maxAttempts: 5, windowMs: 3600000 });`],
  ['ok-spread-with-good-key', 0, `const opts = { key: rateLimitKeyOrUnknown(h, 'a') };
  await consumeDurableRateLimit({ ...opts, scope: 'a', maxAttempts: 1, windowMs: 1 });`],
  ['bad-spread-of-parameter', 1, `async function limit(opts: { key: string }) {
    return consumeDurableRateLimit({ ...opts, scope: 'a', maxAttempts: 1, windowMs: 1 });
  }
  await limit({ key: 'x' });`],
  ['bad-spread-after-good-key', 1, `const opts = { key: 'unknown' };
  await consumeDurableRateLimit({ key: rateLimitKeyOrUnknown(h, 'a'), ...opts, scope: 'a', maxAttempts: 1, windowMs: 1 });`],
  ['ok-direct-key-overrides-spread', 0, `const opts = { key: 'unknown' };
  await consumeDurableRateLimit({ ...opts, key: rateLimitKeyOrUnknown(h, 'a'), scope: 'a', maxAttempts: 1, windowMs: 1 });`],
  ['bad-property-with-no-writer', 1, `const { run } = await import('@/lib/orphan');
  void run;`, undefined, [['lib/orphan.ts', orphan('rateLimitKey')]]],
  ['ok-named-exemption-handler-never-called', 0, GOOD, undefined, [[SUPPORTER_PATH, orphan('rateLimitKey')]]],
  ['bad-exemption-covers-only-rateLimitKey', 1, GOOD, undefined, [[SUPPORTER_PATH, orphan('key')]]],
  ['bad-exempt-handler-gets-bad-writer', 1, `const { run } = await import('@/lib/supporter-registration-handler');
  run({ rateLimitKey: rateLimitKeyFromHeaders(h) ?? 'unknown' });`, undefined, [[SUPPORTER_PATH, orphan('rateLimitKey')]]],
];

function runCase([name, expected, body, helperOverride, extraFiles = []]) {
  const dir = mkdtempSync(join(tmpdir(), `limiter-fixture-${name}-`));
  try {
    mkdirSync(join(dir, 'lib'));
    mkdirSync(join(dir, 'app', 'api', 'x'), { recursive: true });
    writeFileSync(join(dir, 'lib', 'client-ip.ts'), helperOverride ?? helper(WARN_IN_TRY));
    writeFileSync(join(dir, 'lib', 'limiter.ts'), LIMITER);
    writeFileSync(join(dir, 'lib', 'wrap.ts'), WRAP);
    writeFileSync(join(dir, 'app', 'api', 'x', 'route.ts'), route(body));
    for (const [rel, content] of extraFiles) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), content);
    }
    const result = spawnSync(process.execPath, [CHECK, dir], {
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    const ok = result.status === expected;
    const first = (result.stdout + result.stderr).split('\n')[0].replace(/^[^:]*:\d+: /, '');
    const detail = ok ? (expected === 1 ? ` [${first}]` : '') : `\n${result.stdout}${result.stderr}`;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: exit ${result.status} (want ${expected})${detail}`);
    return ok;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const results = CASES.map(runCase);
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} fixture cases behaved as expected`);
process.exit(failed === 0 ? 0 : 1);

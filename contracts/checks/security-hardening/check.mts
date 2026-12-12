// Checks for mission security-hardening. Usage: pnpm exec tsx contracts/checks/security-hardening/check.mts <mode>
// Exits 0 on pass, 1 on fail. No network, no live services. Fixtures are the authority:
// contracts/golden/security-hardening/fixtures/.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parse as parseYaml } from 'yaml';
import { checkLimiterBeforeBodyRead } from './formwiring-structure.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const GOLDEN = `${ROOT}contracts/golden/security-hardening/`;
const fails: string[] = [];
const fail = (message: string): number => fails.push(message);
const read = (path: string): string => readFileSync(`${ROOT}${path}`, 'utf8');
const fixture = <T,>(name: string): T => JSON.parse(readFileSync(`${GOLDEN}fixtures/${name}`, 'utf8')) as T;
const same = (label: string, actual: unknown, expected: unknown): void => {
  if (!Object.is(actual, expected)) fail(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};

type Expand = string | number | null | Record<string, unknown> | unknown[];
function expand(value: Expand): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && 'repeat' in value) {
    return String(value.repeat).repeat(Number(value.times)) + String(value.suffix ?? '');
  }
  return value;
}
function patched(base: Record<string, unknown>, patch: Record<string, Expand>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === '__delete__') delete out[key];
    else out[key] = expand(value);
  }
  return out;
}
const hex = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'hex'));
const strip = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const mustMatch = (label: string, source: string, pattern: RegExp): void => {
  if (!pattern.test(source)) fail(`${label}: pattern ${pattern} not found`);
};
const mustNotMatch = (label: string, source: string, pattern: RegExp): void => {
  if (pattern.test(source)) fail(`${label}: pattern ${pattern} must not be present`);
};
const code = (path: string): string => strip(read(path));

const EQUALITY_OPERATOR = /[!=]==?/;

/** The brace-matched body of `function name(...) {...}` in already-stripped source; '' when absent. */
function functionBody(source: string, name: string): string {
  const startAt = source.search(new RegExp(`function\\s+${name}\\b`));
  if (startAt < 0) { fail(`function ${name} not found`); return ''; }
  const parenAt = source.indexOf('(', startAt);
  let parens = 0;
  let afterParams = -1;
  for (let i = parenAt; i >= 0 && i < source.length; i += 1) {
    if (source[i] === '(') parens += 1;
    else if (source[i] === ')' && (parens -= 1) === 0) { afterParams = i; break; }
  }
  const openAt = afterParams < 0 ? -1 : source.indexOf('{', afterParams);
  let depth = 0;
  for (let i = openAt; i >= 0 && i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && (depth -= 1) === 0) return source.slice(openAt, i + 1);
  }
  fail(`function ${name} body not found`);
  return '';
}

const KEYWORD_AFTER = /^(?:null|undefined|true|false|typeof)\b/;
const KEYWORD_BEFORE = /(?:\b(?:null|undefined|true|false)|\btypeof\s+[\w$.]+)\s*$/;
const NUMBER_AFTER = /^-?\d+(?:\.\d+)?(?![\w$])/;
const NUMBER_BEFORE = /(?<![\w$.])\d+(?:\.\d+)?\s*$/;

/** True when the template literal whose backtick is at `open` has no `${` interpolation. */
function plainTemplateAt(source: string, open: number): boolean {
  for (let i = open + 1; i < source.length; i += 1) {
    if (source[i] === '\\') i += 1;
    else if (source[i] === '`') return true;
    else if (source[i] === '$' && source[i + 1] === '{') return false;
  }
  return false;
}

/** The index of the backtick that opens the template literal ending at `close`, or -1. */
function templateOpenBefore(source: string, close: number): number {
  for (let i = close - 1; i >= 0; i -= 1) {
    if (source[i] === '`' && source[i - 1] !== '\\') return i;
  }
  return -1;
}

/** A literal operand starts at `at`: a quoted string, a number token, a keyword or a plain template. */
function literalStartsAt(source: string, at: number): boolean {
  let i = at;
  while (/\s/.test(source[i] ?? '')) i += 1;
  const rest = source.slice(i, i + 40);
  if (source[i] === "'" || source[i] === '"') return true;
  if (source[i] === '`') return plainTemplateAt(source, i);
  return NUMBER_AFTER.test(rest) || KEYWORD_AFTER.test(rest);
}

/** A literal operand ends just before `at`: the mirror of literalStartsAt. */
function literalEndsAt(source: string, at: number): boolean {
  let i = at;
  while (i > 0 && /\s/.test(source[i - 1] ?? '')) i -= 1;
  const last = source[i - 1];
  if (last === "'" || last === '"') return true;
  if (last === '`') {
    const open = templateOpenBefore(source, i - 1);
    return open >= 0 && plainTemplateAt(source, open);
  }
  const before = source.slice(Math.max(0, i - 40), i);
  return NUMBER_BEFORE.test(before) || KEYWORD_BEFORE.test(before);
}

/** Every ==, ===, != or !== in stripped source where neither side is a literal (a coarse tripwire). */
function nonLiteralComparisons(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/!==|===|!=|==/g)) {
    const at = match.index ?? 0;
    const end = at + match[0].length;
    if (!literalStartsAt(source, end) && !literalEndsAt(source, at)) {
      const before = source.slice(Math.max(0, at - 40), at);
      const after = source.slice(end, end + 40);
      found.push(`${before.trim().slice(-20)} ${match[0]} ${after.trim().slice(0, 20)}`);
    }
  }
  return found;
}
const EQUALITY_OPERATORS = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

/** Methods that compare their receiver with, or search it for, their argument. */
const COMPARING_METHODS = new Set([
  'is', 'equals', 'localeCompare', 'compare', 'includes', 'startsWith', 'endsWith', 'indexOf',
  'lastIndexOf', 'isEqual', 'deepEqual', 'deepStrictEqual', 'strictEqual', 'equal', 'match',
]);

/** True when `node` or anything under it is an identifier or property named in `names`. */
function mentions(node: ts.Node, names: readonly string[]): boolean {
  if (ts.isIdentifier(node) && names.includes(node.text)) return true;
  if (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent) && names.includes(node.text)) return true;
  return ts.forEachChild(node, (child) => (mentions(child, names) ? true : undefined)) === true;
}

/** The method name of a call such as `a.b.equals(x)` or `Object.is(x, y)`, else null. */
function calledMethod(call: ts.CallExpression): string | null {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  if (ts.isIdentifier(callee)) return callee.text;
  return null;
}

/**
 * Parses a source file and returns one line per equality (==, !=, ===, !==) or comparing call
 * (Object.is, .equals, .localeCompare, .includes and the like) in which EITHER side contains a
 * reference to one of `names`, however it is wrapped (`.toLowerCase() ===`, `String(x) ===`,
 * inside `||`, `&&` or a ternary). Constant-time helpers are not in the list, so passing the
 * secret to them is fine.
 */
function plainComparisons(source: string, names: readonly string[]): string[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];
  const at = (node: ts.Node): string => `line ${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText()}`;
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && EQUALITY_OPERATORS.has(node.operatorToken.kind)) {
      if (mentions(node.left, names) || mentions(node.right, names)) hits.push(at(node));
    } else if (ts.isCallExpression(node)) {
      const method = calledMethod(node);
      if (method !== null && COMPARING_METHODS.has(method) && mentions(node, names)) hits.push(at(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}
const mustHaveNoPlainComparison = (label: string, path: string, names: readonly string[]): void => {
  for (const hit of plainComparisons(read(path), names)) fail(`${label}: plain comparison of ${names.join('/')} at ${hit}`);
};

/**
 * Grep hits for a client-address header named outside lib/client-ip.ts: app/ (any of the three
 * headers) and lib/ (the two headers the limiter key derives from; the payment providers keep a
 * documented x-real-ip fallback; lib/ test files are skipped).
 */
function clientHeaderLines(): string[] {
  const common = ['-rniI', '--include=*.ts', '--include=*.tsx'];
  const scans = [
    [...common, '-e', 'x-forwarded-for', '-e', 'x-fah-client-ip', '-e', 'x-real-ip', `${ROOT}app`],
    [...common, '--exclude=client-ip.ts', '--exclude=*.test.ts', '--exclude=*.test.tsx', '-e', 'x-forwarded-for', '-e', 'x-fah-client-ip', `${ROOT}lib`],
  ];
  return scans.flatMap((args) => {
    try {
      return execFileSync('grep', args, { encoding: 'utf8' }).split('\n').filter(Boolean);
    } catch (error) {
      // grep exits 1 when nothing matches, which is the clean outcome
      if ((error as { status?: number }).status === 1) return [];
      throw error;
    }
  });
}

const modes: Record<string, () => Promise<void> | void> = {
  // M2: helper with spoofed first hop
  async xff() {
    const { clientIpFromHeaders } = await import('../../../lib/client-ip.ts');
    for (const c of fixture<{ xff: string | null; fah?: string; expected: string | null }[]>('xff-cases.json')) {
      const values: Record<string, string | undefined> = {
        'x-forwarded-for': c.xff ?? undefined,
        'x-fah-client-ip': c.fah,
      };
      const headers = { get: (name: string): string | null => values[name] ?? null };
      same(`xff ${JSON.stringify(c.xff)} fah ${JSON.stringify(c.fah ?? null)}`, clientIpFromHeaders(headers), c.expected);
    }
  },
  // M2: no direct x-forwarded-for read in app/ and the three routes use the helper
  async xffwiring() {
    const routes = [
      'app/api/vendors/register/route.ts',
      'app/api/vendors/register/verify-code/route.ts',
      'app/api/vendors/register/marketing-asset/route.ts',
    ];
    for (const route of routes) {
      const source = code(route);
      mustMatch(`${route} uses helper`, source, /(?:clientIpFromHeaders|rateLimitKeyFromHeaders|rateLimitKeyOrUnknown)\(/);
      mustNotMatch(`${route} first-hop read`, source, /split\(','\)\[0\]/);
    }
    const listing = clientHeaderLines();
    for (const line of listing) {
      const text = line.slice(line.indexOf(':', line.indexOf(':') + 1) + 1);
      if (/^\s*(\*|\/\/|\/\*)/.test(text)) continue;
      fail(`direct client-address header read: ${line.trim()}`);
    }
  },
  // M1/M3: shared limiter constants and behaviour
  async limiter() {
    const limits = await import('../../../lib/public-form-rate-limit.ts');
    const { createAttemptStore, scopeAttemptsToRequest } = await import('../../../lib/newsletter-rate-store.ts');
    const { consumeRateLimit } = await import('../../../lib/newsletter-rate-limit.ts');
    same('max attempts', limits.PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS, 5);
    same('window ms', limits.PUBLIC_FORM_RATE_LIMIT_WINDOW_MS, 3_600_000);
    const store = createAttemptStore(limits.PUBLIC_FORM_RATE_LIMIT_WINDOW_MS);
    const now = new Date('2026-10-24T10:00:00Z');
    const attempt = (key: string) => {
      const scoped = scopeAttemptsToRequest(store);
      return consumeRateLimit({ now, ...scoped }, key, limits.PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS, limits.PUBLIC_FORM_RATE_LIMIT_WINDOW_MS);
    };
    for (let i = 1; i <= 5; i++) same(`attempt ${i} allowed`, attempt('contact:1.1.1.1').allowed, true);
    same('attempt 6 denied', attempt('contact:1.1.1.1').allowed, false);
    same('other key unaffected', attempt('contact:2.2.2.2').allowed, true);
  },
  // M1: contact validation
  async contact() {
    const f = fixture<{ valid: Record<string, unknown>; caps: Record<string, number>; rejects: { label: string; patch: Record<string, Expand> }[]; accepts: { label: string; patch: Record<string, Expand> }[]; nonObjectBodies: unknown[] }>('contact-cases.json');
    const mod = await import('../../../lib/contact-input.ts');
    same('caps', JSON.stringify(mod.CONTACT_FIELD_MAX_LENGTHS), JSON.stringify(f.caps));
    same('valid', mod.validateContactInput(f.valid).ok, true);
    for (const c of f.rejects) same(`reject: ${c.label}`, mod.validateContactInput(patched(f.valid, c.patch)).ok, false);
    for (const c of f.accepts) same(`accept: ${c.label}`, mod.validateContactInput(patched(f.valid, c.patch)).ok, true);
    for (const body of f.nonObjectBodies) same(`non-object ${JSON.stringify(body)}`, mod.validateContactInput(body).ok, false);
  },
  // M1: honeypot + content-length + base64 limit helpers
  async guards() {
    const g = await import('../../../lib/request-guards.ts');
    same('hp filled', g.isHoneypotHit({ _hp: 'x' }), true);
    same('hp empty', g.isHoneypotHit({ _hp: '' }), false);
    same('hp absent', g.isHoneypotHit({}), false);
    same('hp non-string', g.isHoneypotHit({ _hp: 1 }), false);
    same('hp null body', g.isHoneypotHit(null), false);
    same('limit 5MiB', g.base64BodyLimitBytes(5 * 1024 * 1024), 7_006_892);
    const max = 1000;
    same('cl null', g.isDeclaredLengthWithinLimit(null, max), true);
    same('cl empty', g.isDeclaredLengthWithinLimit('', max), false);
    same('cl nan', g.isDeclaredLengthWithinLimit('abc', max), false);
    same('cl float', g.isDeclaredLengthWithinLimit('10.5', max), false);
    same('cl negative', g.isDeclaredLengthWithinLimit('-1', max), false);
    same('cl over', g.isDeclaredLengthWithinLimit('1001', max), false);
    same('cl exact', g.isDeclaredLengthWithinLimit('1000', max), true);
    same('cl zero', g.isDeclaredLengthWithinLimit('0', max), true);
  },
  // M5: magic-byte sniff
  async sniff() {
    const f = fixture<{ sniff: { name: string; hex: string; expected: string | null }[]; matches: { hex: string; mime: string; expected: boolean }[] }>('sniff-cases.json');
    const mod = await import('../../../lib/upload-sniff.ts');
    for (const c of f.sniff) same(`sniff ${c.name}`, mod.sniffFileType(hex(c.hex)), c.expected);
    for (const c of f.matches) same(`matches ${c.hex.slice(0, 8)} ${c.mime}`, mod.matchesDeclaredMime(hex(c.hex), c.mime), c.expected);
  },
  // M6: csv
  async csv() {
    const { csvField } = await import('../../../lib/csv-field.ts');
    for (const c of fixture<{ input: string; expected: string }[]>('csv-cases.json')) {
      same(`csv ${JSON.stringify(c.input)}`, csvField(c.input), c.expected);
    }
    const route = code('app/api/admin/export-csv/route.ts');
    mustMatch('export-csv imports csvField', route, /from '@\/lib\/csv-field'/);
    mustNotMatch('export-csv escapeField', route, /function escapeField/);
    const newsletter = code('lib/newsletter.ts');
    mustMatch('newsletter imports csvField', newsletter, /csv-field/);
    mustNotMatch('newsletter local csvField', newsletter, /function csvField/);
  },
  // L1: constant-time compare helper and wiring
  async consttime() {
    const { constantTimeStringEqual } = await import('../../../lib/recovery-token.ts');
    same('equal', constantTimeStringEqual('abc123', 'abc123'), true);
    same('different', constantTimeStringEqual('abc123', 'abc124'), false);
    same('shorter', constantTimeStringEqual('abc', 'abc123'), false);
    same('longer', constantTimeStringEqual('abc123', 'abc'), false);
    same('empty vs nonempty', constantTimeStringEqual('', 'a'), false);
    same('case sensitive', constantTimeStringEqual('ABC', 'abc'), false);
    for (const file of ['lib/payments/ozow.ts', 'lib/payments/payfast.ts', 'lib/sanity-secret-auth.ts']) {
      mustMatch(`${file} uses constantTimeStringEqual`, code(file), /constantTimeStringEqual\(/);
    }
    // The two Sanity-secret routes compare through the shared helper: each must import it from
    // lib/sanity-secret-auth and call its authoriser (which compares in constant time, above).
    const revalidateRoute = code('app/api/revalidate/route.ts');
    mustMatch('revalidate imports the shared helper', revalidateRoute, /from '@\/lib\/sanity-secret-auth'/);
    mustMatch('revalidate calls isRevalidateAuthorised', revalidateRoute, /isRevalidateAuthorised\(/);
    const draftRoute = code('app/api/draft/route.ts');
    mustMatch('draft imports the shared helper', draftRoute, /from '@\/lib\/sanity-secret-auth'/);
    mustMatch('draft calls isDraftAuthorised', draftRoute, /isDraftAuthorised\(/);
    // The helper's authorisers both go through the one constant-time compare. This is a coarse
    // tripwire: the behaviour tests (lib/sanity-secret-auth.test.ts, which mocks the compare and
    // requires both authorisers to call it) are the primary guard. Each body is brace-matched, and
    // inside the three bodies no ==, ===, != or !== and no Object.is( is allowed at all.
    const helper = code('lib/sanity-secret-auth.ts');
    for (const name of ['isRevalidateAuthorised', 'isDraftAuthorised']) {
      mustMatch(`${name} calls secretMatches in its own body`, functionBody(helper, name), /\bsecretMatches\(/);
    }
    mustMatch('secretMatches calls constantTimeStringEqual', functionBody(helper, 'secretMatches'), /\bconstantTimeStringEqual\(/);
    for (const name of ['isRevalidateAuthorised', 'isDraftAuthorised', 'secretMatches']) {
      const body = functionBody(helper, name);
      mustNotMatch(`${name} has no equality operator`, body, EQUALITY_OPERATOR);
      mustNotMatch(`${name} has no Object.is`, body, /\bObject\s*\.\s*is\s*\(/);
    }
    mustNotMatch('ozow plain hash compare', code('lib/payments/ozow.ts'), /!==\s*receivedHash/);
    mustNotMatch('payfast plain signature compare', code('lib/payments/payfast.ts'), /!==\s*receivedSignature/);
    // Neither route may compare secrets itself: no Object.is, and no ==, ===, != or !== unless one
    // side is a literal (string, number, null, undefined, boolean, typeof). The authorisers are the
    // only place the secret is compared, so a route-level compare between two names is a plain compare.
    for (const [label, route] of [['revalidate', revalidateRoute], ['draft', draftRoute]] as const) {
      mustNotMatch(`${label} route has no Object.is`, route, /\bObject\s*\.\s*is\s*\(/);
      for (const compare of nonLiteralComparisons(route)) fail(`${label} route compares two non-literals: ${compare}`);
    }
    // The revalidate route takes the secret from the header only: no searchParams, no query url,
    // and no 'secret' key read in any form.
    mustNotMatch('revalidate reads no query', revalidateRoute, /searchParams|nextUrl|new\s+URL\s*\(|request\.url\b|\.search\b|[?&]secret=/);
    mustNotMatch('revalidate reads no secret key', revalidateRoute, /['"`]secret['"`]/);
    mustHaveNoPlainComparison('ozow', 'lib/payments/ozow.ts', ['receivedHash']);
    mustHaveNoPlainComparison('payfast', 'lib/payments/payfast.ts', ['receivedSignature']);
    mustNotMatch('revalidate plain compare', code('app/api/revalidate/route.ts'), /provided\s*!==\s*expected/);
    mustNotMatch('draft plain compare', code('app/api/draft/route.ts'), /secret\s*!==\s*expected/);
  },
  // L1: payment providers compare signatures in constant time; live payments are gated by environment and flag
  // REPAIRED (live-beta-split F4): the original property was "the SEC diff to the provider files is
  // comparison-only" (a diff-size scope check that cannot hold once the provider files take the
  // per-environment mode) plus "payments stay off" read from the deleted TICKETING_PAYMENTS_LIVE
  // constant. Live payments have been on deliberately since go-live (6326d81d9). What the check
  // protects survives as observed properties: (1) the providers still compare signatures in
  // constant time and never with a plain compare; (2) payments are live only when the request
  // environment is live AND LIVE_PAYMENTS_ENABLED is exactly 'true', observed by calling the real
  // paymentModeFor, so the beta host stays sandbox and an unknown host stays off; (3) the deleted
  // constant stays gone and apphosting.yaml declares the flag, so the live host can turn payments on.
  async paymentsdiff() {
    for (const file of ['lib/payments/ozow.ts', 'lib/payments/payfast.ts']) {
      mustMatch(`${file} compares in constant time`, code(file), /constantTimeStringEqual\(/);
    }
    mustHaveNoPlainComparison('ozow', 'lib/payments/ozow.ts', ['receivedHash']);
    mustHaveNoPlainComparison('payfast', 'lib/payments/payfast.ts', ['receivedSignature']);
    const { paymentModeFor } = await import('../../../lib/deploy-env.ts');
    for (const flag of [undefined, '', 'false', 'TRUE', '1', 'yes']) {
      same(`live host, flag ${JSON.stringify(flag)} is not live`, paymentModeFor('live', flag) === 'live', false);
    }
    same('live host, flag true', paymentModeFor('live', 'true'), 'live');
    same('beta host never live', paymentModeFor('beta', 'true'), 'sandbox');
    same('unknown host is off', paymentModeFor('unknown', 'true'), 'off');
    let constantExists = true;
    try { read('lib/ticketing-test-mode.ts'); } catch { constantExists = false; }
    same('the retired TICKETING_PAYMENTS_LIVE module is gone', constantExists, false);
    // Go-live (6326d81d9) deliberately declares the flag in apphosting.yaml; what must hold is that
    // the parsed apphosting.yaml declares it with value "true" (comments and quoting tricks cannot satisfy it) and the beta host stays sandbox.
    const hosting = parseYaml(read('apphosting.yaml')) as { env?: Array<{ variable?: string; value?: unknown }> };
    const liveFlags = (hosting.env ?? []).filter((entry) => entry.variable === 'LIVE_PAYMENTS_ENABLED');
    same('apphosting declares LIVE_PAYMENTS_ENABLED once', liveFlags.length, 1);
    same('apphosting LIVE_PAYMENTS_ENABLED is "true" (deliberate go-live state)', liveFlags[0]?.value, 'true');
  },
  // L2
  async redirect() {
    const { safeNextPath } = await import('../../../lib/safe-next-path.ts');
    for (const [input, expected] of [['https://evil.example', '/'], ['//evil.example', '/'], ['\\evil', '/'], ['/a\nb', '/'], ['/a\rb', '/'], ['/\t/evil.example', '/'], ['/\u0000/evil.example', '/'], ['/\n/evil.example', '/'], ['/\r/evil.example', '/'], ['/\u007f/evil.example', '/'], ['/\u001f/evil.example', '/'], [null, '/'], ['/orchids/x', '/orchids/x']] as const) {
      same(`safeNextPath ${JSON.stringify(input)}`, safeNextPath(input, '/'), expected);
    }
    const route = code('app/api/draft/route.ts');
    // The draft route redirects through draftRedirectTarget, which is safeNextPath in the helper.
    mustMatch('draft imports the shared helper', route, /from '@\/lib\/sanity-secret-auth'/);
    mustMatch('draft redirects via draftRedirectTarget', route, /redirect\(draftRedirectTarget\(/);
    const helper = code('lib/sanity-secret-auth.ts');
    // safeNextPath must be called inside the body of draftRedirectTarget itself, not elsewhere.
    const startAt = helper.search(/function draftRedirectTarget\b/);
    const openAt = startAt < 0 ? -1 : helper.indexOf('{', helper.indexOf(')', startAt));
    let depth = 0;
    let endAt = -1;
    for (let i = openAt; i >= 0 && i < helper.length; i += 1) {
      if (helper[i] === '{') depth += 1;
      else if (helper[i] === '}' && (depth -= 1) === 0) { endAt = i; break; }
    }
    if (endAt < 0) fail('draftRedirectTarget body not found');
    else mustMatch('draftRedirectTarget body calls safeNextPath', helper.slice(openAt, endAt), /\bsafeNextPath\(/);
    mustMatch('helper imports safeNextPath', helper, /from '@\/lib\/safe-next-path'/);
    // EVERY redirect call in the draft route (redirect(, NextResponse.redirect(, permanentRedirect()
    // must be redirect(draftRedirectTarget( : count them, and require at least one.
    const allRedirects = (route.match(/[Rr]edirect\s*\(/g) ?? []).length;
    const safeRedirects = (route.match(/(?<![.\w])redirect\s*\(\s*draftRedirectTarget\s*\(/g) ?? []).length;
    same('every draft redirect goes through draftRedirectTarget', allRedirects === safeRedirects && safeRedirects >= 1, true);
    // No hand-built redirect: the draft route must not name a Location header, build a Response or
    // NextResponse with a 3xx status, or rewrite. (The route tests in
    // contracts/checks/public-endpoint-hardening/check-draft-redirect.test.mjs observe the real target.)
    mustNotMatch('draft route has no Location header', route, /location/i);
    mustNotMatch('draft route has no 3xx status', route, /\bstatus\w*\s*[:=(]\s*3\d\d\b/i);
    mustNotMatch('draft route has no Response.redirect or NextResponse next/rewrite/redirect', route, /\bResponse\s*\.\s*redirect\b|\bNextResponse\s*\.\s*(?:next|rewrite|redirect)\b|\.rewrite\s*\(/);
  },
  // L3
  session() {
    const route = code('app/api/admin/session/route.ts');
    // The 413 (oversized) and 400 (invalid JSON) answers are proved by running the real POST in
    // lib/admin-session-route.test.ts, so swapping the branches fails there; readBodyCapped itself
    // is behaviour-tested in lib/admin-session-body.test.ts. The greps below only keep the wiring.
    mustMatch('session reads the body through readBodyCapped', route, /readBodyCapped\(/);
    const parseAt = route.indexOf('JSON.parse(');
    if (parseAt < 0) return void fail('session: JSON.parse( not found');
    mustMatch('session json parse guarded by try', route.slice(Math.max(0, parseAt - 80), parseAt), /try\s*\{/);
    mustMatch('session 400 body', route, /Invalid request body/);
    mustMatch('session 400 status', route, /status:\s*400/);
    mustMatch('session 413 for an oversized body', route, /status:\s*413/);
  },
  // M3: events/submit guard
  async events() {
    const f = fixture<{ now: string; valid: Record<string, unknown>; caps: Record<string, number>; rejects: { label: string; field: string; patch: Record<string, Expand> }[]; accepts: { label: string; patch: Record<string, Expand> }[] }>('event-cases.json');
    const mod = await import('../../../lib/event-submission-guard.ts');
    const now = new Date(f.now);
    same('caps', JSON.stringify(mod.EVENT_FIELD_MAX_LENGTHS), JSON.stringify(f.caps));
    same('valid', mod.validateEventSubmission(f.valid, now).ok, true);
    for (const c of f.rejects) {
      const result = mod.validateEventSubmission(patched(f.valid, c.patch), now);
      same(`reject: ${c.label}`, result.ok, false);
      if (!result.ok) same(`reject field: ${c.label}`, result.field, c.field);
    }
    for (const c of f.accepts) same(`accept: ${c.label}`, mod.validateEventSubmission(patched(f.valid, c.patch), now).ok, true);
    for (const body of [null, 'x', 5, []]) same(`non-object ${JSON.stringify(body)}`, mod.validateEventSubmission(body, now).ok, false);
    same('verified true', mod.isVerifiedSubmitter({ email_verified: true }), true);
    same('verified false', mod.isVerifiedSubmitter({ email_verified: false }), false);
    same('verified missing', mod.isVerifiedSubmitter({}), false);
    same('verified string', mod.isVerifiedSubmitter({ email_verified: 'true' }), false);
    same('society found', await mod.hostSocietyExists('s1', async () => true), true);
    same('society missing', await mod.hostSocietyExists('s1', async () => false), false);
    same('society lookup throws', await mod.hostSocietyExists('s1', async () => { throw new Error('boom'); }), false);
    let called = false;
    same('society empty id', await mod.hostSocietyExists('', async () => { called = true; return true; }), false);
    same('empty id skips lookup', called, false);
  },
  eventswiring() {
    const route = code('app/api/events/submit/route.ts');
    mustMatch('revocation check', route, /verifyIdToken\(\s*token\s*,\s*true\s*\)/);
    mustMatch('admin gate', route, /isAdminToken\(/);
    mustMatch('society lookup', route, /hostSocietyExists\(/);
    mustMatch('parameterised groq', route, /_id\s*==\s*\$id/);
    mustMatch('groq params', route, /\{\s*id\b/);
    mustNotMatch('interpolated groq', route, /_id\s*==\s*["'`]?\$\{/);
    mustMatch('validation helper', route, /validateEventSubmission\(/);
    mustMatch('uid key', route, /event-submit:\$\{uid\}/);
    mustMatch('limiter', route, /consumeRateLimit\(/);
    mustMatch('429', route, /429/);
    mustMatch('uses shared limits', route, /PUBLIC_FORM_RATE_LIMIT_/);
  },
  // M1 wiring: contact + apply
  formwiring() {
    for (const [route, key] of [['app/api/contact/route.ts', 'contact:'], ['app/api/vendors/apply/route.ts', 'vendor-apply:']] as const) {
      const source = code(route);
      mustMatch(`${route} ip helper`, source, /(?:clientIpFromHeaders|rateLimitKeyFromHeaders|rateLimitKeyOrUnknown)\(/);
      mustMatch(`${route} store`, source, /createAttemptStore\(/);
      mustMatch(`${route} per-request scope`, source, /scopeAttemptsToRequest\(/);
      mustMatch(`${route} 429`, source, /429/);
      mustMatch(`${route} Retry-After`, source, /Retry-After/);
      mustMatch(`${route} key`, source, new RegExp(key));
      mustMatch(`${route} honeypot`, source, /isHoneypotHit\(/);
      const wiring = checkLimiterBeforeBodyRead(read(route));
      if (!wiring.ok) fail(`${route}: ${wiring.reason}`);
    }
    mustMatch('contact validation', code('app/api/contact/route.ts'), /validateContactInput\(/);
  },
  // rules files
  rules() {
    same('firestore.rules', read('firestore.rules'), readFileSync(`${GOLDEN}firestore.rules.golden`, 'utf8'));
    same('storage.rules', read('storage.rules'), readFileSync(`${GOLDEN}storage.rules.golden`, 'utf8'));
    const base = execFileSync('git', ['-C', ROOT, 'merge-base', 'HEAD', 'origin/main'], { encoding: 'utf8' }).trim();
    const changed = execFileSync('git', ['-C', ROOT, 'diff', '--name-only', base, '--', 'firebase.json'], { encoding: 'utf8' }).trim();
    same('firebase.json untouched', changed, '');
  },
  // PR README
  docs() {
    const doc = read('docs/security-hardening.md');
    for (const needle of ['## Out of scope', 'firebase.json', 'Cloud Armor', 'honeypot', '254', 'known limit']) {
      if (!doc.toLowerCase().includes(needle.toLowerCase())) fail(`docs/security-hardening.md missing "${needle}"`);
    }
  },
};

const mode = process.argv[2] ?? '';
const run = modes[mode];
if (!run) {
  console.error(`unknown mode "${mode}"; one of: ${Object.keys(modes).join(', ')}`);
  process.exit(2);
}
try {
  await run();
} catch (error) {
  fail(`threw ${error instanceof Error ? error.message : String(error)}`);
}
if (fails.length > 0) {
  console.error(`FAIL ${mode}:\n  ${fails.join('\n  ')}`);
  process.exit(1);
}
console.log(`PASS ${mode}`);

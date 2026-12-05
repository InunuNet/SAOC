// Static, dependency-free pin for the show-path hand-off in proxy.ts: runs with plain node and the
// repo files only (no pnpm, no tsx, no node_modules, no network), because GitHub's static gate
// installs nothing.
//
// What it pins: every redirect the proxy builds takes its target from the environment's fixed
// origin helper (`originsFor(env)`, the www apex helper, or the cross-site hop resolver), keeps the
// path and query for the show hand-off, answers 308, and never reads a literal origin, a public
// site URL variable, or any request header or URL host while building a Location.
//
// What it cannot prove (and the build job does): the actual status and Location for /faq,
// /plant-entry and /tickets. That behaviour is asserted against the real `proxy` function by
//   scripts/checks/regressions/proxy-show-redirect.test.mjs (runs check-redirect.mjs through tsx), and by
//   lib/live-beta-split/proxy-requests.test.ts
// row 'show paths on a SAOC host: 308 to the same-environment show origin with path and query kept',
// run by the CI build job step "Proxy request tests (live/beta split)".
//
// The cross-site hop is made by app/go/[...path]/route.ts (a proxy redirect is relativised by Next),
// so this check reads that file too: no literal origin or host, no header read of its own, and a
// Location that comes only from resolveCrossSiteHop. The proxy must pass a hop through, never
// redirect it.
//
// Usage: node check-redirect-static.mjs [path/to/proxy.ts [path/to/route.ts]]   (the optional paths exist for mutation runs)
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const target = process.argv[2] ?? path.join(ROOT, 'proxy.ts');
const routeTarget = process.argv[3] ?? path.join(ROOT, 'app', 'go', '[...path]', 'route.ts');
const source = readFileSync(target, 'utf8');
// Comments may name the headers they forbid; the code checks must not trip on them.
const code = source.replace(/\/\/[^\n]*/g, '');
const failures = [];

// The redirect-building region: from the redirect helper to the end of host routing.
const start = source.indexOf('function redirectTo(');
const end = source.indexOf('function routeByHost(');
if (start === -1 || end === -1 || end < start) {
  failures.push('cannot locate redirectTo ... routeByHost in proxy.ts');
}
const region = start !== -1 && end > start ? code.slice(code.indexOf('function redirectTo('), code.indexOf('function routeByHost(') + 400) : '';

// 1. 308 on every redirect.
if (!/const PERMANENT_REDIRECT = 308;/.test(source)) failures.push('PERMANENT_REDIRECT is not 308');
if (!/function redirectTo\(location: string\): Response \{\s*return new Response\(null, \{ status: PERMANENT_REDIRECT, headers: \{ Location: location \} \}\);/.test(source)) {
  failures.push('redirectTo does not answer PERMANENT_REDIRECT with the given Location');
}

// 2. Every call site passes a target built from an environment origin (or the named resolver outputs).
const calls = [...source.matchAll(/\bredirectTo\((`[^`]*`|[A-Za-z_]+)\)/g)]
  .map((match) => match[1])
  ;
if (calls.length < 8) failures.push(`expected at least 8 redirectTo call sites, found ${calls.length}`);
for (const argument of calls) {
  const fromOrigins = /^`\$\{origins\.(nos|saoc)\}/.test(argument);
  const fromNamedHelper = argument === 'hop' || /^`\$\{apex\}/.test(argument);
  if (!fromOrigins && !fromNamedHelper) failures.push(`redirectTo(${argument}) is not built from an environment origin`);
}

// 3. The origins and the named helpers come from the environment helpers, nothing else.
if (!/const origins = originsFor\(env\);/.test(source)) failures.push('origins is not originsFor(env)');
if (!/const apex = context\.env === 'live' \? wwwRedirectOrigin\(request\) : null;/.test(source)) {
  failures.push('apex is not wwwRedirectOrigin(request) on live only');
}
if (!/const hop = resolveCrossSiteHop\(pathname, search, context\.env\);/.test(source)) {
  failures.push('hop is not resolveCrossSiteHop(..., context.env)');
}

// 4. The SAOC-host show hand-off keeps path and query and goes to the NOS origin of the same env.
if (!/isUnderAny\(pathname, SHOW_PREFIXES\)\) return redirectTo\(`\$\{origins\.nos\}\$\{pathname\}\$\{search\}`\);/.test(source)) {
  failures.push('the SAOC-host show hand-off is not redirectTo(`${origins.nos}${pathname}${search}`)');
}
if (!/const \{ pathname, search \} = request\.nextUrl;/.test(source)) failures.push('pathname and search no longer come from request.nextUrl');

// 5. The redirect-building region reads no literal origin, public-URL variable, header or host.
const FORBIDDEN = [
  [/https?:\/\//, 'a literal origin'],
  [/NEXT_PUBLIC/, 'a NEXT_PUBLIC variable'],
  [/process\.env/, 'process.env'],
  [/headers\.get\(/, 'a request header read'],
  [/x-forwarded/i, 'a forwarded header'],
  [/request\.url\b/, 'request.url'],
  [/nextUrl\.(host|hostname|origin)\b/, 'a request host or origin'],
];
for (const [pattern, label] of FORBIDDEN) {
  if (pattern.test(region)) failures.push(`the redirect-building code reads ${label}`);
}

// 6. The proxy passes a hop through; it never redirects one (a proxy Location can be relativised).
if (/redirectTo\(\s*hop\s*\)/.test(code)) failures.push('proxy.ts redirects a hop itself; the route handler must');
if (!/const hop = resolveCrossSiteHop\(pathname, search, context\.env\);\s*if \(hop !== null\) \{\s*return withEnvironmentHeaders\(\s*NextResponse\.next\(\)/.test(code)) {
  failures.push('proxy.ts does not pass a hop through with NextResponse.next() and the environment headers');
}

// 7. The route handler: Location only from the resolver, no host or header read of its own.
let routeSource = '';
try {
  routeSource = readFileSync(routeTarget, 'utf8');
} catch {
  failures.push(`cannot read the route handler ${routeTarget}`);
}
const routeCode = routeSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
if (routeSource !== '') {
  const ROUTE_FORBIDDEN = [
    [/https?:\/\//, 'a literal origin'],
    [/NEXT_PUBLIC/, 'a NEXT_PUBLIC variable'],
    [/process\.env/, 'process.env'],
    [/\.get\(\s*['"`](host|x-forwarded[^'"`]*|origin|referer)['"`]/i, 'a host, forwarded, origin or referer header read'],
    [/x-forwarded/i, 'a forwarded header'],
    [/\.(host|hostname|origin)\b/, 'a URL host or origin'],
    [/searchParams/, 'a query value'],
    [/\b(origins|originsFor|ENV_ORIGINS)\b/, 'the origin table directly instead of the resolver'],
  ];
  for (const [pattern, label] of ROUTE_FORBIDDEN) {
    if (pattern.test(routeCode)) failures.push(`the route handler reads ${label}`);
  }
  if (!/const hop = resolveCrossSiteHop\(url\.pathname, url\.search, env\);/.test(routeCode)) {
    failures.push('the route handler hop is not resolveCrossSiteHop(url.pathname, url.search, env)');
  }
  if (!/const \{ env \} = hostContextOfHeaders\(request\.headers\);/.test(routeCode)) {
    failures.push('the route handler env is not hostContextOfHeaders(request.headers).env');
  }
  if (!/hop === null\) return new NextResponse\(null, \{ status: 404 \}\)/.test(routeCode)) {
    failures.push('the route handler does not answer 404 when the resolver returns null');
  }
  if (!/status: PERMANENT_REDIRECT, headers: \{ Location: hop \}/.test(routeCode) || !/const PERMANENT_REDIRECT = 308;/.test(routeCode)) {
    failures.push('the route handler does not answer 308 with Location: hop');
  }
  const locations = [...routeCode.matchAll(/Location\s*:\s*([^,}\s]+)/g)].map((m) => m[1]);
  if (locations.length !== 1 || locations[0] !== 'hop') failures.push(`the route handler sets Location from ${locations.join(', ') || 'nothing'}, not only hop`);
  const exported = [...routeCode.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+([A-Z]+)\b/g)].map((m) => m[1]);
  if (exported.join(',') !== 'GET') failures.push(`the route handler exports ${exported.join(',') || 'nothing'}, expected GET only`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log(`PASS: ${calls.length} redirectTo sites take the environment origin, 308, path and query kept, no header or literal origin read`);

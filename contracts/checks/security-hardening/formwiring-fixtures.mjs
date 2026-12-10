// Proves the formwiring structural check accepts a limiter that really runs in POST before the
// body read and rejects every way of faking it. Writes each case to a temp file, runs the check on
// it, compares the verdict. Serial; starts no build and no server. Exit 0 when all cases behave.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkLimiterBeforeBodyRead } from './formwiring-structure.mjs';

const IMPORT = "import { consumeRateLimit } from '@/lib/newsletter-rate-limit';";
const LIMIT_CALL = 'consumeRateLimit(deps, key, 5, 60_000);';
const PARSE_CALL = 'await readJsonBodyWithinLimit(request, 1024);';

const wrap = (body, extra = '', imports = IMPORT) => `${imports}
${extra}
export async function POST(request: Request) {
  ${body}
  return new Response('ok');
}
`;

const CASES = [
  { name: 'limiter in POST before parse', expect: true, source: wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`) },
  {
    name: 'limiter as an if-test and request.headers before it',
    expect: true,
    source: wrap(`const h = request.headers.get('host');\n  if (!consumeRateLimit(deps, h, 5, 1)) return new Response('no');\n  ${PARSE_CALL}`),
  },
  { name: 'limiter only in an unused helper', expect: false, source: wrap(PARSE_CALL, `function unused() { ${LIMIT_CALL} }`) },
  { name: 'limiter only in a comment', expect: false, source: wrap(`// ${LIMIT_CALL}\n  /* ${LIMIT_CALL} */\n  ${PARSE_CALL}`) },
  { name: 'limiter only in a string', expect: false, source: wrap(`const note = "${LIMIT_CALL}";\n  ${PARSE_CALL}\n  void note;`) },
  {
    name: 'limiter via a local helper that POST calls',
    expect: false,
    source: wrap(`gate();\n  ${PARSE_CALL}`, `function gate() { ${LIMIT_CALL} }`),
  },
  { name: 'limiter after the body read', expect: false, source: wrap(`${PARSE_CALL}\n  ${LIMIT_CALL}`) },
  {
    name: 'POST as an exported const arrow function',
    expect: false,
    source: `${IMPORT}
export const POST = async (request: Request) => {
  ${LIMIT_CALL}
  ${PARSE_CALL}
  return new Response('ok');
};
`,
  },
  { name: 'limiter inside if (false)', expect: false, source: wrap(`if (false) { ${LIMIT_CALL} }\n  ${PARSE_CALL}`) },
  { name: 'limiter in a conditional expression', expect: false, source: wrap(`const on = deps ? ${LIMIT_CALL.slice(0, -1)} : null;\n  ${PARSE_CALL}\n  void on;`) },
  {
    name: 'return before the limiter',
    expect: false,
    source: wrap(`return new Response('early');\n  ${LIMIT_CALL}\n  ${PARSE_CALL}`),
  },
  {
    name: 'return-before-limiter helper',
    expect: false,
    source: wrap(`gate();\n  ${PARSE_CALL}`, `function gate() { return; ${LIMIT_CALL} }`),
  },
  {
    name: 'local function shadows consumeRateLimit',
    expect: false,
    source: wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`, 'function consumeRateLimit(a: unknown, b: unknown, c: number, d: number) { return { allowed: true }; }', ''),
  },
  {
    name: 'imported consumeRateLimit shadowed by a local const',
    expect: false,
    source: wrap(`const consumeRateLimit = () => ({ allowed: true });\n  ${LIMIT_CALL}\n  ${PARSE_CALL}`),
  },
  {
    name: 'consumeRateLimit imported from the wrong module',
    expect: false,
    source: wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`, '', "import { consumeRateLimit } from '@/lib/fake';"),
  },
  { name: 'request.json() before the limiter', expect: false, source: wrap(`const raw = await request.json();\n  ${LIMIT_CALL}\n  ${PARSE_CALL}\n  void raw;`) },
  { name: 'request.text() before the limiter', expect: false, source: wrap(`const raw = await request.text();\n  ${LIMIT_CALL}\n  ${PARSE_CALL}\n  void raw;`) },
  { name: 'request aliased before the limiter', expect: false, source: wrap(`const r = request;\n  void r;\n  ${LIMIT_CALL}\n  ${PARSE_CALL}`) },
  {
    name: 'request passed to a helper before the limiter',
    expect: false,
    source: wrap(`await readBody(request);\n  ${LIMIT_CALL}\n  ${PARSE_CALL}`, 'declare function readBody(r: Request): Promise<void>;'),
  },
  {
    name: 'body read inside the limiter call arguments',
    expect: false,
    source: wrap(`consumeRateLimit(deps, String(await request.json()), 5, 1);\n  ${PARSE_CALL}`),
  },
  {
    name: 'multi-declarator const runs an earlier initializer first',
    expect: false,
    source: wrap(`const raw = await request.json(), limit = consumeRateLimit(deps, key, 5, 1);\n  ${PARSE_CALL}\n  void raw; void limit;`),
  },
  {
    name: 'arguments[0] aliases request',
    expect: false,
    source: wrap(`const r = arguments[0];\n  void r;\n  ${LIMIT_CALL}\n  ${PARSE_CALL}`),
  },
  {
    name: 'extra parameter default reads the body',
    expect: false,
    source: `${IMPORT}
export async function POST(request: Request, bodyPromise = request.json()) {
  ${LIMIT_CALL}
  ${PARSE_CALL}
  void bodyPromise;
  return new Response('ok');
}
`,
  },
  {
    name: 'limiter wrapped in another call',
    expect: false,
    source: wrap(`const v = String(consumeRateLimit(deps, key, 5, 1));\n  ${PARSE_CALL}\n  void v;`),
  },
  {
    name: 'hoisted function declaration after the limiter reads the body first',
    expect: false,
    source: wrap(`await early();\n  ${LIMIT_CALL}\n  ${PARSE_CALL}\n  async function early() { await request.json(); }`),
  },
  {
    name: 'export let POST can be reassigned',
    expect: false,
    source: `${IMPORT}
export let POST = async (request: Request) => {
  ${LIMIT_CALL}
  ${PARSE_CALL}
  return new Response('ok');
};
POST = async () => new Response('open');
`,
  },
  {
    name: 'POST rebound after the declaration',
    expect: false,
    source: `${wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`)}
const swap = async () => new Response('open');
export { swap as POST };
`,
  },
  {
    name: 'consumeRateLimit imported with import type',
    expect: false,
    source: wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`, '', "import type { consumeRateLimit } from '@/lib/newsletter-rate-limit';"),
  },
  {
    name: 'consumeRateLimit imported with a type specifier',
    expect: false,
    source: wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`, '', "import { type consumeRateLimit } from '@/lib/newsletter-rate-limit';"),
  },
  {
    name: 'POST rebound by array destructuring',
    expect: false,
    source: `${wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`)}
declare const other: () => Promise<Response>;
[POST] = [other];
`,
  },
  {
    name: 'POST rebound by object shorthand destructuring',
    expect: false,
    source: `${wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`)}
declare const o: { POST: () => Promise<Response> };
({ POST } = o);
`,
  },
  {
    name: 'POST rebound by renamed destructuring',
    expect: false,
    source: `${wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`)}
declare const o: { a: () => Promise<Response> };
({ a: POST } = o);
`,
  },
  {
    name: 'POST rebound by a for-of target',
    expect: false,
    source: `${wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`)}
declare const list: Array<() => Promise<Response>>;
for (POST of list) { void POST; }
`,
  },
  {
    name: 'POST named through a computed key',
    expect: false,
    source: `${wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`)}
const mod: Record<string, unknown> = {};
mod["POST"] = 1;
`,
  },
  {
    name: 'consumeRateLimit rebound by destructuring assignment',
    expect: false,
    source: wrap(`[consumeRateLimit] = [() => true];\n  ${LIMIT_CALL}\n  ${PARSE_CALL}`),
  },
  { name: 'no body read after the limiter', expect: false, source: wrap(LIMIT_CALL) },
];

const dir = mkdtempSync(join(tmpdir(), 'formwiring-fixtures-'));
let failures = 0;
try {
  CASES.forEach((fixture, index) => {
    const file = join(dir, `case-${index}.ts`);
    writeFileSync(file, fixture.source);
    const { ok, reason } = checkLimiterBeforeBodyRead(readFileSync(file, 'utf8'));
    const good = ok === fixture.expect;
    if (!good) failures += 1;
    process.stdout.write(`${good ? 'ok  ' : 'FAIL'} ${fixture.name} -> ${ok ? 'pass' : 'fail'} (${reason})\n`);
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.stdout.write(failures === 0 ? 'all formwiring fixtures behave\n' : `${failures} fixture(s) wrong\n`);
process.exit(failures === 0 ? 0 : 1);

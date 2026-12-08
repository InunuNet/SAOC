// Proves the formwiring structural check accepts a limiter that really runs in POST before the
// body read and rejects every way of faking it. Writes each case to a temp file, runs the check on
// it, compares the verdict. Serial; starts no build and no server. Exit 0 when all cases behave.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkLimiterBeforeBodyRead } from './formwiring-structure.mjs';

const LIMIT_CALL = 'consumeRateLimit(deps, key, 5, 60_000);';
const PARSE_CALL = 'await readJsonBodyWithinLimit(request, 1024);';

const wrap = (body, extra = '') => `${extra}
export async function POST(request: Request) {
  ${body}
  return new Response('ok');
}
`;

const CASES = [
  { name: 'limiter in POST before parse', expect: true, source: wrap(`${LIMIT_CALL}\n  ${PARSE_CALL}`) },
  {
    name: 'limiter only in an unused helper',
    expect: false,
    source: wrap(PARSE_CALL, `function unused() { ${LIMIT_CALL} }`),
  },
  {
    name: 'limiter only in a comment',
    expect: false,
    source: wrap(`// ${LIMIT_CALL}\n  /* ${LIMIT_CALL} */\n  ${PARSE_CALL}`),
  },
  {
    name: 'limiter only in a string',
    expect: false,
    source: wrap(`const note = "${LIMIT_CALL}";\n  ${PARSE_CALL}\n  void note;`),
  },
  {
    name: 'limiter via a local helper that POST calls',
    expect: true,
    source: wrap(`gate();\n  ${PARSE_CALL}`, `function gate() { ${LIMIT_CALL} }`),
  },
  { name: 'limiter after the body read', expect: false, source: wrap(`${PARSE_CALL}\n  ${LIMIT_CALL}`) },
  {
    name: 'POST as an exported const arrow function',
    expect: true,
    source: `export const POST = async (request: Request) => {
  ${LIMIT_CALL}
  ${PARSE_CALL}
  return new Response('ok');
};
`,
  },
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

// Plain node, no install: the door-test marking modules may be imported only from
// lib/checkin-testing/** (and each other). Public routes, pages, components and the checkout and
// payment mail builders must never reach them, so public mail cannot carry the test marking and
// the OrderConfirmation `notice` slot is only ever filled by the door-test caller.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const SCAN_DIRS = ['app', 'components', 'lib', 'emails', 'scripts', 'proxy.ts'];
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'worktrees']);
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const MARKING_IMPORT =
  /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"][^'"]*(?:test-marking|DoorTestNotice)(?:\.[cm]?[jt]sx?)?['"]/;
const ALLOWED_PREFIXES = ['lib/checkin-testing/'];
const ALLOWED_FILES = new Set(['emails/_shared/DoorTestNotice.tsx']);

function* walk(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile()) {
    if (SOURCE_FILE.test(path)) yield path;
    return;
  }
  for (const name of readdirSync(path)) {
    if (SKIP_DIRS.has(name)) continue;
    yield* walk(join(path, name));
  }
}

const offenders = [];
let scanned = 0;
for (const entry of SCAN_DIRS) {
  for (const file of walk(join(ROOT, entry))) {
    const rel = relative(ROOT, file).split(sep).join('/');
    scanned += 1;
    if (ALLOWED_FILES.has(rel) || ALLOWED_PREFIXES.some((p) => rel.startsWith(p))) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (MARKING_IMPORT.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  }
}

if (scanned === 0) {
  console.error('FAIL: scanned no source files, the scan roots are wrong');
  process.exit(1);
}
if (offenders.length > 0) {
  console.error('FAIL: door-test marking imported outside lib/checkin-testing/**:');
  for (const o of offenders) console.error(`  ${o}`);
  process.exit(1);
}
console.log(`PASS: door-test marking imported only from lib/checkin-testing/** (${scanned} files)`);

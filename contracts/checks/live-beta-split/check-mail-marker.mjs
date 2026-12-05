// Plain node, no install. Compensates for the by-path tolerance of lib/mail-test-marker.ts in
// check-wording.mjs: the marker may carry the test wording only because it is env-gated and
// reachable from one send site. Fails when
//   (M1) subjectForEnv / isTestMailEnv would mark live or unknown mail, or marks beta/local not
//        exactly once, or
//   (M2) a file other than lib/email.ts imports lib/mail-test-marker outside lib/checkin-testing/**
//        and test files.
//   node contracts/checks/live-beta-split/check-mail-marker.mjs [rootDir]
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.argv[2] ?? path.join(here, '..', '..', '..'));

const SCAN_DIRS = ['app', 'components', 'lib', 'emails', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'worktrees']);
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const MARKER_IMPORT = /['"][^'"]*mail-test-marker(?:\.[cm]?[jt]sx?)?['"]/;
const ALLOWED_FILES = new Set(['lib/email.ts', 'lib/mail-test-marker.ts']);
const ALLOWED_PREFIXES = ['lib/checkin-testing/'];

const marker = await import(pathToFileURL(path.join(root, 'lib', 'mail-test-marker.ts')).href);
const prefix = marker.TEST_MAIL_SUBJECT_PREFIX;
assert.equal(typeof prefix, 'string');
let count = 0;
for (const env of ['live', 'unknown']) {
  assert.equal(marker.isTestMailEnv(env), false, `M1: isTestMailEnv(${env}) must be false`);
  assert.equal(marker.subjectForEnv(env, 'Hello'), 'Hello', `M1: ${env} subject was marked`);
  count += 2;
}
for (const env of ['beta', 'local']) {
  assert.equal(marker.isTestMailEnv(env), true, `M1: isTestMailEnv(${env}) must be true`);
  const once = `${prefix} Hello`;
  assert.equal(marker.subjectForEnv(env, 'Hello'), once, `M1: ${env} not marked exactly once`);
  assert.equal(marker.subjectForEnv(env, once), once, `M1: ${env} prefix doubled`);
  count += 3;
}

function* walk(entry) {
  const stat = statSync(entry, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile()) {
    if (SOURCE_FILE.test(entry)) yield entry;
    return;
  }
  for (const name of readdirSync(entry)) {
    if (!SKIP_DIRS.has(name)) yield* walk(path.join(entry, name));
  }
}

const offenders = [];
let scanned = 0;
for (const dir of SCAN_DIRS) {
  for (const file of walk(path.join(root, dir))) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    scanned += 1;
    if (TEST_FILE.test(rel) || ALLOWED_FILES.has(rel)) continue;
    if (ALLOWED_PREFIXES.some((p) => rel.startsWith(p))) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (MARKER_IMPORT.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  }
}
assert.ok(scanned > 50 && existsSync(path.join(root, 'lib', 'email.ts')), 'M2: wrong root');
if (offenders.length > 0) {
  console.error(`FAIL: lib/mail-test-marker imported outside lib/email.ts and lib/checkin-testing/**:\n${offenders.join('\n')}`);
  process.exit(1);
}
console.log(`PASS: mail test marker is env-gated and narrowly imported (${count} vectors, ${scanned} files)`);

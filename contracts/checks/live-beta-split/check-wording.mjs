// Plain node, no install (runs in the static-contract-gate job). Tracked twin of the `wording`
// suite in .agent/memory/project/specs/live-beta-split/goldens/check-env-vectors.mjs, reading the
// tracked golden next to it. Fails when a forbidden test string or render symbol ships under
// app, components, lib or emails, when a removed file exists, or when the by-path allowance is
// wrong (W1-W8 below).
//   node contracts/checks/live-beta-split/check-wording.mjs [rootDir]
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(path.join(here, 'forbidden-wording.json'), 'utf8'));
const root = path.resolve(process.argv[2] ?? path.join(here, '..', '..', '..'));

// A visible string is tolerated only in the exact file listed under allowedByPath; render symbols never are.
export function wordingAllowed(g, file, needle) {
  if (!g.visibleStrings.includes(needle)) return false;
  const list = Object.hasOwn(g.allowedByPath, file) && Array.isArray(g.allowedByPath[file]) ? g.allowedByPath[file] : [];
  return list.includes(needle);
}

function walk(dir, out) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(tsx?|jsx?|mjs|cjs|css)$/.test(entry)) out.push(full);
  }
  return out;
}

let count = 0;
for (const t of golden.allowanceVectors) {
  const actual = wordingAllowed(golden, t.file, t.needle) ? 'allowed' : 'forbidden';
  assert.equal(actual, t.expected, `vector ${t.id}: got ${actual}, expected ${t.expected}`);
  count += 1;
}

const excludes = golden.excludeFilePatterns.map((pattern) => new RegExp(pattern));
const files = golden.scanRoots
  .flatMap((dir) => walk(path.join(root, dir), []))
  .map((file) => path.relative(root, file).split(path.sep).join('/'))
  .filter((rel) => !excludes.some((re) => re.test(rel)));
assert.ok(files.length > 50, `scan found only ${files.length} source files under ${root}: wrong root?`);

const hits = [];
for (const rel of files) {
  const text = readFileSync(path.join(root, rel), 'utf8');
  for (const needle of [...golden.visibleStrings, ...golden.renderSymbols]) {
    if (text.includes(needle) && !wordingAllowed(golden, rel, needle)) hits.push(`${rel}: ${needle}`);
  }
}
if (hits.length > 0) {
  console.error(`FAIL: test wording or its render path is still shipped:\n${hits.join('\n')}`);
  process.exit(1);
}
count += files.length;
for (const file of golden.removedFiles) {
  assert.ok(!existsSync(path.join(root, file)), `${file} must be deleted`);
  count += 1;
}
console.log(`PASS: live-beta-split wording, ${count} checks`);

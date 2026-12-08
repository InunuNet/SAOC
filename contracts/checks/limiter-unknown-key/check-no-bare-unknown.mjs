// Fails when any source file builds a rate-limit key with a bare `?? 'unknown'` fallback.
// Routes must call rateLimitKeyOrUnknown(headers, scope) from lib/client-ip.ts, which logs once.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(process.argv[2] ?? process.cwd());
const SCAN_DIRS = ['app', 'lib'];
const EXTENSIONS = ['.ts', '.tsx'];
const BARE_FALLBACK = /\?\?\s*['"`]unknown['"`]/;
const KEY_SOURCE = /rateLimitKey|clientIpFromHeaders|x-forwarded-for|\bip\b/;
const HELPER_FILE = join('lib', 'client-ip.ts');

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (EXTENSIONS.some((ext) => name.endsWith(ext)) && !/\.test\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

const problems = [];
for (const dir of SCAN_DIRS) {
  for (const file of walk(join(ROOT, dir), [])) {
    const rel = relative(ROOT, file);
    if (rel === HELPER_FILE) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (BARE_FALLBACK.test(line) && KEY_SOURCE.test(line)) {
        problems.push(`${rel}:${i + 1}: bare unknown limiter key: ${line.trim()}`);
      }
    });
  }
}

const helper = readFileSync(join(ROOT, HELPER_FILE), 'utf8');
if (!helper.includes('rate_limit_key_unknown')) {
  problems.push(`${HELPER_FILE}: rateLimitKeyOrUnknown no longer logs rate_limit_key_unknown`);
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('limiter-unknown-key: no bare unknown limiter keys');

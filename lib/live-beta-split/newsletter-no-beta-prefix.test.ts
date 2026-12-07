/**
 * Split F5, static row: the newsletter has no 'beta-' subscriber id. LIVE = 'live-' + hash, BETA and
 * LOCAL = the bare hash. Non-test code must not build a 'beta-' + hash/id string for the newsletter,
 * nor mention BETA_SUBSCRIBER_ID_PREFIX or legacyBetaSubscriberId. Plain node, reads source only.
 * Scope: plant-entry ids legitimately use beta-{code} and beta-{token}, so the 'beta-' scan applies
 * only to newsletter files; the two removed identifiers are scanned across all non-test code.
 * Run: pnpm exec tsx --test lib/live-beta-split/newsletter-no-beta-prefix.test.ts
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.resolve(__dirname, '..', '..');
const SCAN_DIRS = ['app', 'lib', 'components', 'emails', 'scripts', 'execution'];
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'worktrees']);
const SOURCE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const TEST_FILE = /(\.test\.|\.spec\.|\/__tests__\/|\/live-beta-split\/)/;

// A template literal or concatenation that builds 'beta-' + a hash/id value.
const BETA_ID_BUILD = [
  /`beta-\$\{\s*(?:hash|id|docId|subscriberId|emailHash|digest|sha|key)\b/i,
  /['"]beta-['"]\s*\+\s*(?:hash|id|docId|subscriberId|emailHash|digest|sha|key)\b/i,
  /`beta-\$\{[^}]*(?:hash|docid|subscriberid|newsletterdocid)[^}]*\}`/i,
];
const REMOVED_IDENTIFIERS = [/BETA_SUBSCRIBER_ID_PREFIX/, /legacyBetaSubscriberId/];

function walk(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(full.split(path.sep).join('/'))) out.push(full);
  }
}

function newsletterScoped(file: string, text: string): boolean {
  return /newsletter/i.test(file) || /newsletterSubscribers/.test(text);
}

interface Offence {
  file: string;
  line: number;
  rule: string;
  text: string;
}

export function scanFiles(files: string[], base: string): Offence[] {
  const offences: Offence[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    const scoped = newsletterScoped(file, text);
    lines.forEach((content, index) => {
      const rel = path.relative(base, file);
      for (const pattern of REMOVED_IDENTIFIERS) {
        if (pattern.test(content)) offences.push({ file: rel, line: index + 1, rule: pattern.source, text: content.trim() });
      }
      if (scoped) {
        if (BETA_ID_BUILD.some((pattern) => pattern.test(content))) {
          offences.push({ file: rel, line: index + 1, rule: 'beta- id construction', text: content.trim() });
        }
      }
    });
  }
  return offences;
}

function productionFiles(): string[] {
  const files: string[] = [];
  for (const dir of SCAN_DIRS) walk(path.join(ROOT, dir), files);
  return files;
}

describe('newsletter has no beta- subscriber id', () => {
  it('SN1 the scan sees a realistic number of production files (positive control)', () => {
    const files = productionFiles();
    assert.ok(files.length > 200, `only ${files.length} files scanned`);
    assert.ok(files.some((file) => file.endsWith(path.join('lib', 'newsletter-store.ts'))), 'newsletter-store.ts not scanned');
  });

  it('SN2 no beta- id construction, BETA_SUBSCRIBER_ID_PREFIX or legacyBetaSubscriberId in non-test code', () => {
    const offences = scanFiles(productionFiles(), ROOT);
    assert.deepEqual(
      offences.map((o) => `${o.file}:${o.line} [${o.rule}] ${o.text}`),
      [],
    );
  });

  it('SN3 the scanner catches planted offenders and ignores legitimate beta- strings', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nl-scan-'));
    try {
      mkdirSync(path.join(dir, 'lib'), { recursive: true });
      const planted = path.join(dir, 'lib', 'newsletter-x.ts');
      writeFileSync(planted, ['const a = `beta-${hash}`;', "const b = 'beta-' + id;", 'const c = BETA_SUBSCRIBER_ID_PREFIX;'].join('\n'));
      const plantedOther = path.join(dir, 'lib', 'other.ts');
      writeFileSync(plantedOther, 'const d = legacyBetaSubscriberId(x);\n');
      const clean = path.join(dir, 'lib', 'plant-entry-store.ts');
      writeFileSync(clean, ['const e = `beta-${code}`;', 'const f = `beta-${token}`;', "const g = 'beta.nos.saoc.co.za';"].join('\n'));
      const offences = scanFiles([planted, plantedOther, clean], dir);
      assert.deepEqual(
        offences.map((o) => `${o.file}:${o.line}`).sort(),
        ['lib/newsletter-x.ts:1', 'lib/newsletter-x.ts:2', 'lib/newsletter-x.ts:3', 'lib/other.ts:1'],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

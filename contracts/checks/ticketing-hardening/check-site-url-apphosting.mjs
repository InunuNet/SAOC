// A12 — apphosting.yaml declares the site origins. Amended 5 Dec 2026 for live-beta-split F3
// (spec section F3): SITE_URL is gone (nothing reads it); payment notify/return/cancel URLs are
// built per request from lib/deploy-env.ts originsFor(env), so a beta request links to beta. The
// two live origins below are the build-time values and the fallback for jobs with no request.
// Checked by PARSING the YAML, not by grepping, so a mention in a comment cannot satisfy it.

import { readFileSync } from 'node:fs';

import { parse } from 'yaml';

const EXPECTED = {
  NEXT_PUBLIC_SAOC_SITE_URL: 'https://saoc.co.za',
  NEXT_PUBLIC_NOS_SITE_URL: 'https://nos.saoc.co.za',
};

const path = new URL('../../../apphosting.yaml', import.meta.url).pathname;
const doc = parse(readFileSync(path, 'utf8'));
const entries = Array.isArray(doc?.env) ? doc.env : [];

const failures = [];
if (entries.some((e) => e?.variable === 'SITE_URL')) {
  failures.push('SITE_URL is back in apphosting.yaml; nothing reads it since live-beta-split F3');
}
for (const [name, expected] of Object.entries(EXPECTED)) {
  const entry = entries.find((e) => e?.variable === name);
  if (!entry) {
    failures.push(`apphosting.yaml declares no ${name} env entry`);
    continue;
  }
  if (entry.secret !== undefined) failures.push(`${name} must not be declared as a \`secret:\``);
  if (entry.value !== expected) failures.push(`${name} must be '${expected}', got '${entry.value}'`);
  const availability = Array.isArray(entry.availability) ? [...entry.availability].sort() : [];
  if (availability.join(',') !== 'BUILD,RUNTIME') {
    failures.push(`${name} must be available at exactly BUILD and RUNTIME (Next inlines NEXT_PUBLIC_* at build)`);
  }
}

if (failures.length > 0) {
  console.error('FAIL: A12 site origins in apphosting.yaml');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('PASS: A12 apphosting.yaml declares the two live origins and no SITE_URL');

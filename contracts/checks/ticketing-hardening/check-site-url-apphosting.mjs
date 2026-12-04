// A12 — apphosting.yaml pins the two site origins exactly as the live/beta split spec F3
// states them (.agent/memory/project/specs/live-beta-split/spec.md, F3):
//   "apphosting.yaml: `NEXT_PUBLIC_SAOC_SITE_URL` `https://saoc.co.za`,
//    `NEXT_PUBLIC_NOS_SITE_URL` `https://nos.saoc.co.za`; delete `SITE_URL` (dead) and its
//    comment block."
// The YAML is PARSED, not grepped, so a mention in a comment cannot satisfy it.
//
// History: this check used to require a SITE_URL entry that was not saoc.co.za, because
// saoc.co.za then resolved to the old Joomla site. SITE_URL has no reader any more, and the
// domain move makes saoc.co.za the live origin, so the pinned values are now exact.

import { readFileSync } from 'node:fs';

import { parse } from 'yaml';

const EXPECTED = {
  NEXT_PUBLIC_SAOC_SITE_URL: 'https://saoc.co.za',
  NEXT_PUBLIC_NOS_SITE_URL: 'https://nos.saoc.co.za',
};
const DEAD_VARIABLE = 'SITE_URL';

const path = new URL('../../../apphosting.yaml', import.meta.url).pathname;
const doc = parse(readFileSync(path, 'utf8'));
const entries = Array.isArray(doc?.env) ? doc.env : [];

const failures = [];
for (const [name, expected] of Object.entries(EXPECTED)) {
  const entry = entries.find((e) => e?.variable === name);
  if (!entry) {
    failures.push(`apphosting.yaml declares no ${name} env entry`);
    continue;
  }
  if (entry.value !== expected) {
    failures.push(`${name} must be exactly '${expected}', got '${entry.value}'`);
  }
  if (entry.secret !== undefined) {
    failures.push(`${name} must be a plain \`value:\`, not a \`secret:\``);
  }
  const availability = Array.isArray(entry.availability) ? entry.availability : [];
  for (const phase of ['BUILD', 'RUNTIME']) {
    if (!availability.includes(phase)) {
      failures.push(`${name} must be available at ${phase} (NEXT_PUBLIC_* is inlined at build)`);
    }
  }
}
if (entries.some((e) => e?.variable === DEAD_VARIABLE)) {
  failures.push(`${DEAD_VARIABLE} must be deleted from apphosting.yaml (spec F3: dead, no reader)`);
}

if (failures.length > 0) {
  console.error('FAIL: A12 site origins in apphosting.yaml');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('PASS: A12 apphosting.yaml pins the SAOC and NOS origins and carries no SITE_URL');

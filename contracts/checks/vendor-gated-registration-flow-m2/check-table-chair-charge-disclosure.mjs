#!/usr/bin/env node
// Superseded by vendor-register-round1 F1 (Lee-Ann's vendor form, 9 Dec 2026): tables are R400
// and chairs R80, so the old "rate is to be confirmed" disclosure is gone and the rates are
// shown as hints on the two inputs. This check now proves, against the rendering file
// components/vendors/VendorBoothPositionFieldset.tsx (comments stripped first):
// (1) the hints "R400 per table" and "R80 per chair" are rendered;
// (2) the retired "rate is to be confirmed" sentence is not rendered.
//
// Run as: node contracts/checks/vendor-gated-registration-flow-m2/check-table-chair-charge-disclosure.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TARGET_PATH = path.join(ROOT, 'components/vendors/VendorBoothPositionFieldset.tsx');

let source;
try {
  source = readFileSync(TARGET_PATH, 'utf8');
} catch (err) {
  console.error(`FAIL: SETUP FAILURE: could not read ${TARGET_PATH} -- ${err.message}`);
  process.exit(1);
}

const code = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '')
  .replace(/\s+/g, ' ');

const failures = [];
for (const hint of ['R400 per table', 'R80 per chair']) {
  if (!code.includes(hint)) failures.push(`the rate hint "${hint}" is not rendered`);
}
if (/rate is to be confirmed/i.test(code)) {
  failures.push('the retired "rate is to be confirmed" sentence is still rendered');
}

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  process.exit(1);
}
console.log('PASS: table and chair rate hints are rendered and the retired disclosure is gone.');
process.exit(0);

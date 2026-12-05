// F1 (conference-workshop-tickets, M1) -- A5, rewritten 3 Dec 2026 as a source-text check.
// WORKSHOP_SESSION_PRICE (100) and WORKSHOP_SESSION_CAPACITY (10) are real, Brad-sourced
// constants, WORKSHOP_PRICING_STRUCTURE carries the same figures with a Brad sourceCitation, and
// the WORKSHOP_FIELD_TRIP_PRODUCTS rows (sunset-cocktails-single/couple, field-trip) keep their
// shape and read their prices from the named constants.
//
// The old version deep-equalled the products against a frozen pre-mission copy (cocktails single
// 800, field trip 200) and went stale when Lee-Ann's 16 Nov list set the live figures. The
// expected prices below are the current lib/provisional-figures.ts constants
// SUNSET_COCKTAILS_SINGLE_PRICE (350), SUNSET_COCKTAILS_COUPLE_PRICE (1500) and
// FIELD_TRIP_FLAT_PRICE (150). Reads source text only: no tsx, no node_modules.
//
// Run as: node contracts/checks/conference-workshop-tickets-f1/check-workshop-session-pricing.mjs

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(__dirname, '../../../lib/provisional-figures.ts'), 'utf8');

const failures = [];

function constant(name) {
  const match = source.match(new RegExp(`const ${name}\\s*=\\s*(\\d+);`));
  return match ? Number(match[1]) : null;
}

const EXPECTED_CONSTANTS = {
  WORKSHOP_SESSION_PRICE: 100,
  WORKSHOP_SESSION_CAPACITY: 10,
  SUNSET_COCKTAILS_SINGLE_PRICE: 350,
  SUNSET_COCKTAILS_COUPLE_PRICE: 1500,
  FIELD_TRIP_FLAT_PRICE: 150,
  SUNSET_COCKTAILS_POOL_CAPACITY: 100,
  FIELD_TRIP_POOL_CAPACITY: 60,
};
for (const [name, expected] of Object.entries(EXPECTED_CONSTANTS)) {
  const actual = constant(name);
  if (actual !== expected) failures.push(`${name} is ${JSON.stringify(actual)}, expected ${expected}`);
}

const structure = source.match(/export const WORKSHOP_PRICING_STRUCTURE = \{([\s\S]*?)\n\} as const;/);
if (!structure) {
  failures.push('WORKSHOP_PRICING_STRUCTURE block not found');
} else {
  const body = structure[1];
  if (!/estimatedSessionPrice: WORKSHOP_SESSION_PRICE,/.test(body)) {
    failures.push('WORKSHOP_PRICING_STRUCTURE.estimatedSessionPrice no longer reads WORKSHOP_SESSION_PRICE');
  }
  if (!/model: 'per-session'/.test(body)) failures.push("WORKSHOP_PRICING_STRUCTURE.model is not 'per-session'");
  if (!/provisional: false/.test(body)) {
    failures.push('WORKSHOP_PRICING_STRUCTURE.provisional is not false (Brad gave a direct figure)');
  }
  if (!/sourceCitation: WORKSHOP_SESSION_SOURCE_CITATION/.test(body)) {
    failures.push('WORKSHOP_PRICING_STRUCTURE.sourceCitation is not WORKSHOP_SESSION_SOURCE_CITATION');
  }
}
const citation = source.match(/const WORKSHOP_SESSION_SOURCE_CITATION =\s*([\s\S]*?);\n/);
if (!citation || !/brad/i.test(citation[1])) {
  failures.push('WORKSHOP_SESSION_SOURCE_CITATION does not mention Brad');
}

const products = source.match(/export const WORKSHOP_FIELD_TRIP_PRODUCTS[^=]*=\s*\[([\s\S]*?)\n\];/);
if (!products) {
  failures.push('WORKSHOP_FIELD_TRIP_PRODUCTS block not found');
} else {
  const EXPECTED_PRODUCTS = [
    ['sunset-cocktails-single', 'SUNSET_COCKTAILS_SINGLE_PRICE', 'SUNSET_COCKTAILS_POOL_CAPACITY', 'sunset-cocktails', 1],
    ['sunset-cocktails-couple', 'SUNSET_COCKTAILS_COUPLE_PRICE', 'SUNSET_COCKTAILS_POOL_CAPACITY', 'sunset-cocktails', 2],
    ['field-trip', 'FIELD_TRIP_FLAT_PRICE', 'FIELD_TRIP_POOL_CAPACITY', 'field-trip', 1],
  ];
  const rows = products[1].split(/\n  \},?/).filter((r) => r.includes('slug:'));
  if (rows.length !== EXPECTED_PRODUCTS.length) {
    failures.push(`WORKSHOP_FIELD_TRIP_PRODUCTS has ${rows.length} rows, expected ${EXPECTED_PRODUCTS.length}`);
  }
  EXPECTED_PRODUCTS.forEach(([slug, price, capacity, pool, headcount], i) => {
    const row = rows[i] ?? '';
    const want = [
      `slug: '${slug}'`,
      `price: ${price},`,
      `capacity: ${capacity},`,
      `capacityPool: '${pool}'`,
      `headcountPerUnit: ${headcount},`,
      "category: 'workshop-field-trip'",
    ];
    for (const fragment of want) {
      if (!row.includes(fragment)) failures.push(`WORKSHOP_FIELD_TRIP_PRODUCTS[${i}] (${slug}) lacks ${fragment}`);
    }
  });
}

if (failures.length > 0) {
  console.error('FAIL: check-workshop-session-pricing.mjs');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  'PASS: WORKSHOP_SESSION_PRICE (100) / WORKSHOP_SESSION_CAPACITY (10) are real and ' +
    'Brad-sourced, WORKSHOP_PRICING_STRUCTURE carries the same figures, and ' +
    'WORKSHOP_FIELD_TRIP_PRODUCTS keeps its shape and current prices.',
);

// Launch-protective static guards (launch-readiness-dec7, 3 Dec 2026). Reads source text only:
// no tsx, no node_modules, no network, no server. Admission rules: ../static-gate/README.md.
//
// Run as: node contracts/checks/launch-guards/check-launch-guards.mjs <lg1|lg2>
//   lg1  WOSA anchor: /tickets renders TicketCard id `ticket-${productId}` and the hub lists 'wosa'
//        (WOSA's live "Book the 2027 WOSA Conference" button links to /tickets#ticket-wosa).
//   lg2  No pending subject: no lib/ticket-email-copy.ts entry has subject '[To be confirmed]'
//        or null. NOT in the static-gate allowlist until PR #289 merges (see contract.yaml).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

const CARD = 'components/tickets/keepsake/TicketCard.tsx';
const PRESENTATION = 'lib/data/ticket-presentation.ts';
const HUB_PAGE = 'app/(nos)/national-show/tickets/page.tsx';
const EMAIL_COPY = 'lib/ticket-email-copy.ts';

function arrayBody(source, name) {
  const match = source.match(new RegExp(`export const ${name}[^=]*=\\s*\\[([^\\]]*)\\]`));
  return match ? match[1] : null;
}

function lg1() {
  const failures = [];
  if (!read(CARD).includes('id={`ticket-${productId}`}')) {
    failures.push(`${CARD}: the card no longer sets id={\`ticket-\${productId}\`}`);
  }
  const presentation = read(PRESENTATION);
  const order = arrayBody(presentation, 'TICKET_PRODUCT_ORDER');
  const programme = arrayBody(presentation, 'PROGRAMME_PRODUCTS');
  if (order === null || !/'wosa'/.test(order)) {
    failures.push(`${PRESENTATION}: TICKET_PRODUCT_ORDER is missing 'wosa'`);
  }
  if (programme === null || !/'wosa'/.test(programme)) {
    failures.push(`${PRESENTATION}: PROGRAMME_PRODUCTS is missing 'wosa'`);
  }
  if (!/\n\s+wosa:\s*\{\s*\n\s+id:\s*'wosa'/.test(presentation)) {
    failures.push(`${PRESENTATION}: the wosa product definition (id 'wosa') is gone`);
  }
  const hub = read(HUB_PAGE);
  if (!hub.includes('<TicketCard') || !hub.includes('renderCards(PROGRAMME_PRODUCTS)')) {
    failures.push(`${HUB_PAGE}: the hub no longer renders PROGRAMME_PRODUCTS through TicketCard`);
  }
  return failures;
}

function lg2() {
  const failures = [];
  const source = read(EMAIL_COPY);
  const marker = source.match(/export const PENDING_MARKER = '([^']+)'/);
  if (!marker) failures.push(`${EMAIL_COPY}: PENDING_MARKER constant not found`);
  const pending = marker ? marker[1] : '[To be confirmed]';
  const subjects = [...source.matchAll(/^\s+subject:\s*(.+?),\s*$/gm)];
  if (subjects.length < 8) {
    failures.push(`${EMAIL_COPY}: found ${subjects.length} subject lines, expected at least 8`);
  }
  for (const [, value] of subjects) {
    if (value === 'null' || value === `'${pending}'` || value === 'PENDING_MARKER') {
      failures.push(`${EMAIL_COPY}: an entry has a pending subject (${value})`);
    }
  }
  return failures;
}

const guards = { lg1, lg2 };
const name = process.argv[2];
if (!guards[name]) {
  console.error(`usage: check-launch-guards.mjs <${Object.keys(guards).join('|')}>`);
  process.exit(2);
}
const failures = guards[name]();
if (failures.length > 0) {
  console.error(`FAIL: ${name}`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS: ${name}`);

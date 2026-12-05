// The sandbox test-mode flag is read on the server only: no public route returns it and no public page
// renders a banner for it. Replaces the retired A5 (public status route fails closed) and A7 (banner
// constant is shared): both protected a route and a banner that were removed on purpose before go-live,
// and the property that outlives them is that the flag never reaches a buyer's browser.
//
// Observes (a) the removed public status route directory is absent, and (b) every file under app/ or
// components/ that mentions the flag helper, the banner constant or the status path is one of the
// known server-side consumers (admin settings and pages, the two payment initiators). A new reader
// outside that set, such as a revived public status route, fails the check and must be reviewed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { views } from '../_shared/secret-reads.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ALLOWED = new Set([
  'app/admin/(shell)/payments/page.tsx',
  'app/api/admin/settings/active-payment-gateway/route.ts',
  'app/api/admin/settings/ozow-sandbox-test-mode/route.ts',
  'app/api/tickets/checkout/route.ts',
  'app/api/vendors/stand-payment/initiate/route.ts',
  'components/admin/PaymentSettingsPanel.tsx',
]);
const NEEDLE = /isOzowSandboxTestModeEnabled|OZOW_SANDBOX_TEST_MODE_BANNER_TEXT|ozow-sandbox-test-mode/;
const failures = [];

if (fs.existsSync(path.join(ROOT, 'app/api/tickets/ozow-sandbox-test-mode'))) {
  failures.push('app/api/tickets/ozow-sandbox-test-mode exists: the public status route is back');
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
  }
}

const files = [];
for (const top of ['app', 'components']) walk(path.join(ROOT, top), files);
for (const file of files) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  if (ALLOWED.has(rel)) continue;
  const { clean } = views(fs.readFileSync(file, 'utf8'));
  if (NEEDLE.test(clean)) failures.push(`${rel}: reads or renders the sandbox flag but is not a known server-side consumer`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log('PASS: the sandbox flag has no public route or page, only the known server-side consumers');

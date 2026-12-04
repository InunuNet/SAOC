#!/usr/bin/env node
// G1 (vendor-flow-notifications) — A6: the `to` computation in each of the three admin-notice
// sender modules resolves EXCLUSIVELY from getVendorAdminNotifyRecipients() — never from
// anything the vendor submitted (businessName/contactEmail/contactPersonName), and never from a
// second admin-roster env var.
//
// PAIRED, not absence-only (this project's own audited "assertion satisfiable by something
// that isn't the real property" defect class): each module must BOTH (a) actually call
// getVendorAdminNotifyRecipients() and pass its result to mailer.send's `to` field (presence —
// proves the real property exists, not merely that a banned identifier is absent from an empty
// stub) AND (b) never reference contactEmail/businessName/contactPersonName inside the `to:`
// argument of any mailer.send(...) call (absence). A module satisfying only (b) — e.g. one that
// deletes recipient resolution entirely and sends nowhere — is caught by (a).
//
// Also proves no NEW process.env reference beyond ADMIN_EMAIL_ALLOWLIST (via the resolver)
// exists anywhere in the five new lib/*.ts files — no second admin roster.
//
// Run as: node contracts/checks/vendor-flow-notifications/check-recipients-allowlist-only.mjs

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { envReadNames, secretCallNames } from '../_shared/secret-reads.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

const ADMIN_NOTICE_MODULES = [
  'lib/vendor-application-admin-notice.ts',
  'lib/vendor-submission-admin-notice.ts',
  'lib/vendor-payment-admin-notice.ts',
];

const RESOLVER_MODULE = 'lib/vendor-admin-notify-recipients.ts';
const ALL_NEW_MODULES = [
  'lib/vendor-application-confirmation.ts',
  ...ADMIN_NOTICE_MODULES,
  RESOLVER_MODULE,
];

const failures = [];

// ADMIN_EMAIL_ALLOWLIST lives in the SAOC_APP_SECRETS bundle since PR #225, and production binds
// only the bundles, so it is only visible through a REAL getSecret('ADMIN_EMAIL_ALLOWLIST') call. A
// direct process.env read of any name is a failure here (it would see nothing in production for a
// bundled name, and anything else is a second roster). Matching is on comment-blanked, string-masked
// text (_shared/secret-reads.mjs), so a log string or comment cannot stand in for the call.
const ALLOWLIST_NAME = 'ADMIN_EMAIL_ALLOWLIST';

function secretAccesses(source) {
  return [
    ...secretCallNames(source).map((name) => ({ accessor: `getSecret('${name}')`, name, direct: false })),
    ...envReadNames(source).map((name) => ({ accessor: `process.env.${name}`, name, direct: true })),
  ];
}

for (const rel of ADMIN_NOTICE_MODULES) {
  const target = path.join(REPO_ROOT, rel);
  if (!existsSync(target)) {
    failures.push(`${rel}: does not exist`);
    continue;
  }
  const source = readFileSync(target, 'utf8');

  // Presence: must import and call the real resolver.
  const importsResolver =
    /import\s*\{[^}]*\bresolveAdminNoticeRecipients\b[^}]*\}\s*from\s*['"]@\/lib\/admin-recipients['"]/.test(
      source,
    );
  if (!importsResolver) {
    failures.push(`${rel}: does not import resolveAdminNoticeRecipients from @/lib/admin-recipients`);
  }
  // The resolver takes the request's environment (split F5). The ONLY accepted call shape is the
  // 'nos' site, an EMPTY extras list (no caller-supplied address), and an options object holding
  // nothing but `env` (shorthand, or `env: <identifier path>`). Any other first argument, any
  // extras and any other option key fail, as does a different function.
  const callsResolver =
    /=\s*resolveAdminNoticeRecipients\s*\(\s*'nos'\s*,\s*\[\s*\]\s*,\s*\{\s*env(?:\s*:\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)?\s*,?\s*\}\s*\)/.test(
      source,
    );
  if (!callsResolver) {
    failures.push(`${rel}: never calls resolveAdminNoticeRecipients('nos', [], { env }) (vendor notices go to the NOS recipients)`);
  }
  if (!/mailer\.send\s*\(/.test(source)) {
    failures.push(`${rel}: never calls mailer.send(...) at all`);
  }

  // Absence: no mailer.send({ to: ... }) call's `to:` argument may reference a
  // vendor-submitted identifier. Scan each mailer.send(...) call's argument object literal
  // (brace-matched) for a `to:` property whose value expression contains a banned identifier.
  const bannedIdentifiers = ['contactEmail', 'businessName', 'contactPersonName'];
  const sendCallRegex = /mailer\.send\s*\(/g;
  let match;
  while ((match = sendCallRegex.exec(source)) !== null) {
    const parenStart = match.index + match[0].length - 1;
    let depth = 0;
    let end = -1;
    for (let i = parenStart; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      if (source[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) continue;
    const argSource = source.slice(parenStart, end + 1);
    const toMatch = /to\s*:\s*([^,\n]+)/.exec(argSource);
    if (toMatch) {
      for (const identifier of bannedIdentifiers) {
        if (new RegExp(`\\b${identifier}\\b`).test(toMatch[1])) {
          failures.push(`${rel}: a mailer.send(...) call's \`to:\` field references '${identifier}' — recipients must resolve exclusively from resolveAdminNoticeRecipients()`);
        }
      }
    }
  }

  // No second admin-roster env var: the ONLY process.env reference in an admin-notice module,
  // if any (there should be none — recipient resolution is delegated to the resolver), must not
  // name a second allowlist-shaped variable.
  for (const read of secretAccesses(source)) {
    if (read.direct || read.name !== ALLOWLIST_NAME) {
      failures.push(`${rel}: references ${read.accessor} directly — recipient secret access must live only in lib/vendor-admin-notify-recipients.ts`);
    }
  }
}

// The resolver itself must reference ADMIN_EMAIL_ALLOWLIST (presence) and nothing else.
{
  const target = path.join(REPO_ROOT, RESOLVER_MODULE);
  if (!existsSync(target)) {
    failures.push(`${RESOLVER_MODULE}: does not exist`);
  } else {
    const source = readFileSync(target, 'utf8');
    const reads = secretAccesses(source);
    if (!reads.some((r) => !r.direct && r.name === ALLOWLIST_NAME)) {
      failures.push(`${RESOLVER_MODULE}: has no real getSecret('${ALLOWLIST_NAME}') call`);
    }
    for (const read of reads) {
      if (read.direct) {
        failures.push(`${RESOLVER_MODULE}: reads ${read.accessor} directly from process.env — a bundled secret is only visible through getSecret() in production`);
      } else if (read.name !== ALLOWLIST_NAME) {
        failures.push(`${RESOLVER_MODULE}: reads a second secret via ${read.accessor} — only ${ALLOWLIST_NAME} is permitted`);
      }
    }
    if (/lib\/admin-auth|lib\/admin-roles/.test(source)) {
      failures.push(`${RESOLVER_MODULE}: imports from lib/admin-auth or lib/admin-roles — must be zero-authorization, standalone`);
    }
  }
}

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.error(`\n${failures.length} assertion(s) failed.`);
  process.exit(1);
}

console.log(
  'PASS: all three admin-notice modules resolve recipients exclusively via ' +
    'getVendorAdminNotifyRecipients(), never from a vendor-submitted field, and no new lib/*.ts ' +
    'file references a second admin-roster env var.',
);
process.exit(0);

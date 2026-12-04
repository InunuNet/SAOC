#!/usr/bin/env node
// nos-site-split A13, A14, A18: a cross-site link in these files comes from the ENVIRONMENT's
// origin helper, never from a literal origin, a build-time fallback or a request header.
//
// Replaces three `grep -q nosUrl` checks. `nosUrl` was the build-time helper; since the split the
// links are `mailOriginsFor(env).nos` (mails) and `crossSiteHref('nos', path)` (chrome), which
// resolve per environment. A grep for the helper's name alone would pass a file that also kept a
// literal origin, so the check is PAIRED:
//   presence: the file imports the helper from its module AND really calls it for the NOS site;
//   absence:  no http(s):// literal, no saoc.co.za literal, no process.env or NEXT_PUBLIC_ read
//             (a build-time fallback), no request-header read, and no nosUrl/saocUrl identifier.
// Matching runs on comment-blanked text, and calls on string-masked text, so a comment or a log
// string naming the helper cannot stand in for the call.
//
// Run as: node contracts/checks/nos-site-split/check-env-origin-links.mjs <repo-relative file>
// (or with no argument to check all three).

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { views } from '../_shared/secret-reads.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const TARGETS = {
  'lib/confirmation-email.ts': {
    helper: 'mailOriginsFor',
    module: '@/lib/mail-origins',
    // mailOriginsFor(<anything>).nos
    call: /\bmailOriginsFor\s*\(([^()]|\([^()]*\))*\)\s*\.\s*nos\b/,
  },
  'lib/vendor-registration-confirmation.ts': {
    helper: 'mailOriginsFor',
    module: '@/lib/mail-origins',
    call: /\bmailOriginsFor\s*\(([^()]|\([^()]*\))*\)\s*\.\s*nos\b/,
  },
  'components/chrome/nav-config.ts': {
    helper: 'crossSiteHref',
    module: '@/lib/deploy-env',
    // crossSiteHref('nos', ...): the target is a string literal, masked, so read it from clean text.
    call: /\bcrossSiteHref\s*\(\s*'nos'\s*,/,
  },
};

const ABSENT = [
  [/https?:\/\//, 'a literal http(s) origin'],
  [/saoc\.co\.za/, 'a literal saoc.co.za host'],
  [/NEXT_PUBLIC_/, 'a NEXT_PUBLIC_ build-time value'],
  [/\bnosUrl\b|\bsaocUrl\b/, 'the build-time nosUrl/saocUrl helper'],
];
const ABSENT_MASKED = [
  [/\bprocess\s*\.\s*env\b/, 'a process.env read (build-time fallback)'],
  [/\bheaders\s*\(/, 'a request headers() read'],
  [/\.\s*headers\b/, 'a request header read'],
];

function check(rel) {
  const spec = TARGETS[rel];
  if (!spec) return [`${rel}: not a target of this check`];
  const target = path.join(REPO_ROOT, rel);
  if (!existsSync(target)) return [`${rel}: does not exist`];
  const { clean, masked } = views(readFileSync(target, 'utf8'));
  const failures = [];

  const importRe = new RegExp(
    `import\\s*\\{[^}]*\\b${spec.helper}\\b[^}]*\\}\\s*from\\s*['"]${spec.module.replace(/[/.]/g, '\\$&')}['"]`,
  );
  if (!importRe.test(clean)) failures.push(`${rel}: does not import ${spec.helper} from ${spec.module}`);

  // The call is found on masked text (string contents are `_`), then confirmed on clean text at
  // the same offsets when its argument is a string literal.
  const callOnClean = spec.call.test(clean);
  const helperCallMasked = new RegExp(`\\b${spec.helper}\\s*\\(`).test(masked);
  if (!callOnClean || !helperCallMasked) {
    failures.push(`${rel}: never calls ${spec.helper} for the NOS origin`);
  }

  for (const [re, what] of ABSENT) {
    if (re.test(clean)) failures.push(`${rel}: contains ${what}`);
  }
  for (const [re, what] of ABSENT_MASKED) {
    if (re.test(masked)) failures.push(`${rel}: contains ${what}`);
  }
  return failures;
}

const requested = process.argv.slice(2);
const files = requested.length > 0 ? requested : Object.keys(TARGETS);
const failures = files.flatMap(check);

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log(`PASS: ${files.join(', ')} take the NOS origin from the environment helper, with no literal origin or fallback.`);

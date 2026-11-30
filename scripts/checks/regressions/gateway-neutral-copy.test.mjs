// Regression test: people-facing text never names the payment gateway (Brad, 30 Nov 2026: "none of
// the tickets in payment, emails and stuff should ever refer to the actual gateway used").
// Fails when "payfast", "ozow" or "m_payment_id" (case-insensitive) appears in a JSX text node or a
// string / template literal in the emails and the ticket, vendor and national-show pages and
// components. Code identifiers, comments, imports and URL paths are out of scope.
//   node --test scripts/checks/regressions/gateway-neutral-copy.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const GATEWAY_WORDS = /pay\s?fast|ozow|m_payment_id/i;
// A gateway name can reach the screen through a value returned by a helper, which the literal scan
// cannot see. No scanned file may import a provider-label helper.
const FORBIDDEN_IMPORT = /payments-ui|provider-?label/i;

// Directories and files whose rendered strings reach buyers, vendors or admin inboxes.
// /admin/settings (components/admin/PaymentSettingsPanel.tsx) is deliberately NOT scanned: choosing
// the gateway by name is its job.
const SCAN_TARGETS = [
  'emails',
  'components/tickets',
  'components/vendors',
  'app/(nos)',
  'lib/reconciliation.ts',
  'lib/ticket-email-copy.ts',
];

// A literal that is a module specifier or an app URL path is not rendered text. The test-mode
// banner polls '/api/tickets/ozow-sandbox-test-mode'; that is the only justified hit.
const isPathLike = (text) => /^(\/|\.{1,2}\/|@\/)/.test(text) && !/\s/.test(text);

export function listSources(target, base = ROOT) {
  const full = path.join(base, target);
  if (statSync(full).isFile()) return [full];
  return readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(target, entry.name);
    if (entry.isDirectory()) return listSources(rel, base);
    return /\.(ts|tsx)$/.test(entry.name) ? [path.join(base, rel)] : [];
  });
}

export function findGatewayText(sourceText, fileName = 'file.tsx') {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const hits = [];
  const record = (node, text) => {
    if (!GATEWAY_WORDS.test(text) || isPathLike(text.trim())) return;
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    hits.push({ line: line + 1, text: text.trim() });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const specifier = node.moduleSpecifier.text;
      const importedNames = node.importClause?.getText(source) ?? '';
      if (FORBIDDEN_IMPORT.test(specifier) || FORBIDDEN_IMPORT.test(importedNames)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        hits.push({ line: line + 1, text: `import of a provider-label helper: ${specifier}` });
      }
      return;
    }
    if (ts.isExportDeclaration(node)) return;
    if (ts.isJsxText(node)) record(node, node.text);
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) record(node, node.text);
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      record(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

test('no people-facing string names the payment gateway', () => {
  const failures = [];
  for (const target of SCAN_TARGETS) {
    for (const file of listSources(target)) {
      for (const hit of findGatewayText(readFileSync(file, 'utf8'), file)) {
        failures.push(`${path.relative(ROOT, file)}:${hit.line} "${hit.text}"`);
      }
    }
  }
  assert.deepEqual(failures, [], `gateway name in people-facing text:\n${failures.join('\n')}`);
});

test('the public test-mode banner text is gateway-neutral', () => {
  const shared = readFileSync(path.join(ROOT, 'lib/ozow-sandbox-test-mode-shared.ts'), 'utf8');
  const match = /OZOW_SANDBOX_TEST_MODE_BANNER_TEXT =\s*'([^']+)'/.exec(shared);
  assert.ok(match, 'banner text constant not found');
  assert.doesNotMatch(match[1], GATEWAY_WORDS);
});

test('the detector flags JSX text, string and template literals but not identifiers or comments', () => {
  const sample = [
    '// PayFast comment',
    'const gatewayOzow = 1;',
    "const a = 'confirm with PayFast';",
    'const b = `ref m_payment_id: ${gatewayOzow}`;',
    'const c = <p>Ozow is down</p>;',
    "const d = fetch('/api/tickets/ozow-sandbox-test-mode');",
    'const e = { m_payment_id: null };',
    "const f = 'Pay Fast';",
    "import { providerLabel } from '@/lib/payments-ui';",
  ].join('\n');
  assert.deepEqual(findGatewayText(sample).map((hit) => hit.line), [3, 4, 5, 8, 9]);
});

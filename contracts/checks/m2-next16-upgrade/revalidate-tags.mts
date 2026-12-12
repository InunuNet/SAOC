// Contract A7 (m2-next16-upgrade): both revalidateTag() calls in the revalidate route take a
// 'max' cacheLife second argument, and updateTag is never used. Reads the real syntax tree, so
// comments (line, block, multi-line), string text and layout cannot satisfy or break it.
// Usage: pnpm exec tsx contracts/checks/m2-next16-upgrade/revalidate-tags.mts [route-path]
// Exits 0 on pass, 1 on fail.
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const ROUTE = process.argv[2] ?? 'app/api/revalidate/route.ts';
const REQUIRED_CALLS = ["'sanity','max'", "body._type,'max'"];

const source = readFileSync(ROUTE, 'utf8');
const file = ts.createSourceFile(ROUTE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const calls: string[] = [];
const problems: string[] = [];

const visit = (node: ts.Node): void => {
  if (ts.isIdentifier(node) && node.text === 'updateTag') problems.push('updateTag is used');
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'revalidateTag') {
    calls.push(node.arguments.map((argument) => argument.getText(file).replace(/\s+/g, '')).join(','));
  }
  ts.forEachChild(node, visit);
};
visit(file);

for (const required of REQUIRED_CALLS) {
  if (!calls.includes(required)) problems.push(`missing revalidateTag(${required})`);
}
for (const call of calls) {
  if (!call.endsWith(",'max'")) problems.push(`revalidateTag(${call}) has no 'max' second argument`);
}

if (problems.length > 0) {
  process.stderr.write(`A7 FAIL: ${problems.join('; ')}\n`);
  process.exit(1);
}
process.stdout.write('A7 PASS\n');

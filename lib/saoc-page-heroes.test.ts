// "All pages should have a hero image" (Brad, 28 Dec 2026), checked from the source of every public
// page a SAOC host can serve. Every return of a page, read as on a SAOC host, must render a hero that has
// a photograph; a new page without one fails here. Parses with the TypeScript compiler: no build, no server.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { SAOC_HERO_PHOTOS } from './data/saoc-hero-photos';
import { isUnderAny, SHOW_PREFIXES } from './site-routes';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = join(ROOT, 'app');

// Not public pages: the admin area and the Sanity Studio, the fixture pages (404 unless their env flag
// is set, never on the hosted runtime) and the development-only error previews.
const EXCLUDED_SEGMENT = /^(admin|studio|dev-error-preview|.*-fixtures)$/;
const NOS_GROUP = '(nos)';
const NOT_FOUND_FILES = ['app/not-found.tsx', 'app/(marketing)/not-found.tsx', 'app/(shared)/not-found.tsx'];
const EXITS = new Set(['notFound', 'redirect', 'permanentRedirect']);

type FunctionNode = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;
interface Component {
  fn: FunctionNode;
  file: ts.SourceFile;
}

function parse(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function resolveModule(from: string, specifier: string): string | null {
  if (!specifier.startsWith('@/') && !specifier.startsWith('.')) return null;
  const base = specifier.startsWith('@/') ? join(ROOT, specifier.slice(2)) : join(dirname(from), specifier);
  return ['.tsx', '.ts', '/index.tsx', '/index.ts'].map((end) => base + end).find((path) => existsSync(path)) ?? null;
}

/** The function behind a name in a file: declared there, or imported from this repository. */
function findComponent(name: string, file: ts.SourceFile): Component | null {
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return { fn: statement, file };
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const match = bindings.elements.find((element) => element.name.text === name);
    if (!match) continue;
    const path = resolveModule(file.fileName, statement.moduleSpecifier.text);
    return path ? findComponent((match.propertyName ?? match.name).text, parse(path)) : null;
  }
  return null;
}

function defaultExport(file: ts.SourceFile): Component {
  const fn = file.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) &&
      (ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword),
  );
  assert.ok(fn, `${file.fileName} has a default exported function`);
  return { fn, file };
}

/** What a site condition is on a SAOC host, or undefined when it is not a site condition. */
function onSaoc(condition: ts.Expression): boolean | undefined {
  if (ts.isParenthesizedExpression(condition)) return onSaoc(condition.expression);
  if (ts.isIdentifier(condition)) return condition.text === 'nos' || condition.text === 'isNos' ? false : undefined;
  if (ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = onSaoc(condition.operand);
    return inner === undefined ? undefined : !inner;
  }
  if (ts.isBinaryExpression(condition) && ts.isStringLiteral(condition.right) && condition.right.text === 'nos') {
    if (condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) return false;
    if (condition.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) return true;
  }
  return undefined;
}

/** The expressions a function can return on a SAOC host. */
function saocReturns(fn: FunctionNode): (ts.Expression | undefined)[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const found: (ts.Expression | undefined)[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) found.push(node.expression);
    if (ts.isIfStatement(node)) {
      const known = onSaoc(node.expression);
      if (known !== false) visit(node.thenStatement);
      if (known !== true && node.elseStatement) visit(node.elseStatement);
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn.body, visit);
  return found;
}

function attribute(element: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return element.attributes.properties.find(
    (property): property is ts.JsxAttribute => ts.isJsxAttribute(property) && property.name.getText() === name,
  );
}

function isHeroElement(element: ts.JsxOpeningLikeElement): boolean {
  const tag = element.tagName.getText();
  if (tag === 'Hero') return true;
  if (tag === 'PageHero') return Boolean(attribute(element, 'image') ?? attribute(element, 'studio'));
  if (tag !== 'RouteHero') return false;
  const route = attribute(element, 'route')?.initializer;
  return route !== undefined && ts.isStringLiteral(route) && route.text in SAOC_HERO_PHOTOS;
}

function componentHasHero(component: Component, seen: ReadonlySet<FunctionNode>): boolean {
  if (seen.has(component.fn)) return false;
  const returns = saocReturns(component.fn);
  const next = new Set(seen).add(component.fn);
  return returns.length > 0 && returns.every((value) => value !== undefined && rendersHero(value, component.file, next));
}

function rendersHero(node: ts.Node, file: ts.SourceFile, seen: ReadonlySet<FunctionNode>): boolean {
  if (ts.isParenthesizedExpression(node)) return rendersHero(node.expression, file, seen);
  if (ts.isJsxExpression(node)) return node.expression !== undefined && rendersHero(node.expression, file, seen);
  if (ts.isConditionalExpression(node)) {
    const known = onSaoc(node.condition);
    const branches = known === undefined ? [node.whenTrue, node.whenFalse] : [known ? node.whenTrue : node.whenFalse];
    return branches.every((branch) => rendersHero(branch, file, seen));
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return onSaoc(node.left) === true && rendersHero(node.right, file, seen);
  }
  if (ts.isJsxFragment(node)) return node.children.some((child) => rendersHero(child, file, seen));
  if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) return false;
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  if (isHeroElement(opening)) return true;
  const component = findComponent(opening.tagName.getText(), file);
  if (component && componentHasHero(component, seen)) return true;
  return ts.isJsxElement(node) && node.children.some((child) => rendersHero(child, file, seen));
}

/** True for a page that renders nothing: it only answers with a 404 or a redirect. */
function onlyExits(fn: FunctionNode): boolean {
  if (saocReturns(fn).length > 0 || !fn.body) return false;
  let exits = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && EXITS.has(node.expression.getText())) exits = true;
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return exits;
}

function pageFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return EXCLUDED_SEGMENT.test(entry.name) ? [] : pageFiles(join(dir, entry.name));
    return entry.name === 'page.tsx' ? [join(dir, entry.name)] : [];
  });
}

function routeOf(path: string): string {
  const segments = relative(APP_DIR, dirname(path)).split(sep).filter((segment) => segment && !segment.startsWith('('));
  return `/${segments.join('/')}`;
}

const allPages = pageFiles(APP_DIR);
const isNosPage = (path: string): boolean => relative(APP_DIR, path).startsWith(NOS_GROUP);

test('every show-site page is redirected away from SAOC hosts, so it needs no SAOC hero', () => {
  for (const path of allPages.filter(isNosPage)) {
    assert.ok(isUnderAny(routeOf(path), SHOW_PREFIXES), `${routeOf(path)} is reachable on a SAOC host`);
  }
});

test('every public page on a SAOC host renders a hero with a photograph', () => {
  const missing = allPages
    .filter((path) => !isNosPage(path))
    .filter((path) => {
      const page = defaultExport(parse(path));
      return !onlyExits(page.fn) && !componentHasHero(page, new Set());
    })
    .map(routeOf);
  assert.deepEqual(missing, []);
});

test('the SAOC 404 pages render a hero with a photograph', () => {
  for (const path of NOT_FOUND_FILES) {
    assert.ok(componentHasHero(defaultExport(parse(join(ROOT, path))), new Set()), `${path} has no hero`);
  }
});

// The literal text of the home hero h1, read from the source of components/home/Hero.tsx with JSX
// semantics, by parsing the file with the TypeScript compiler API.
//   pnpm exec tsx scripts/checks/hero-h1-text.mts <path to Hero.tsx>   prints the text
// Used by hero-h1-subset-covers.mts and by scripts/build-crimson-hero-subset.py, so both read one
// answer. Rules:
//   - Comments are never part of the answer: `//` and `/* */` inside JSX text stay literal text
//     (JSX keeps them), `{/* */}` expression comments are dropped, comments outside the h1 are ignored.
//   - Exactly one <h1> element must exist, and its children must be text or elements, never an
//     expression other than an empty comment.
//   - JSX whitespace rules apply (lines trimmed, blank lines dropped); other Unicode spaces
//     (U+00A0, U+2009) are kept so they are checked against the font like any character.
//   - Only entities that end in a semicolon decode (`&name;`, `&#N;`, `&#xH;`), like JSX.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { JSDOM } from 'jsdom';
import ts from 'typescript';

const ENTITY = /&(?:#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/g;
const LINE_BREAK = /\r\n|\n|\r/;
const NON_BLANK = /[^ \t]/;

function decodeEntities(text: string): string {
  const textarea = new JSDOM('<!doctype html><textarea></textarea>').window.document.querySelector(
    'textarea',
  );
  if (!textarea) throw new Error('jsdom did not create a textarea');
  return text.replace(ENTITY, (entity) => {
    textarea.innerHTML = entity;
    return textarea.value;
  });
}

/** JSX text whitespace: trim each line, drop blank lines, join with a single space. */
function cleanJsxText(raw: string): string {
  const lines = raw.split(LINE_BREAK);
  let lastNonBlank = 0;
  lines.forEach((line, index) => {
    if (NON_BLANK.test(line)) lastNonBlank = index;
  });
  let out = '';
  lines.forEach((line, index) => {
    let trimmed = line.replace(/\t/g, ' ');
    if (index !== 0) trimmed = trimmed.replace(/^ +/, '');
    if (index !== lines.length - 1) trimmed = trimmed.replace(/ +$/, '');
    if (trimmed) out += index === lastNonBlank ? trimmed : `${trimmed} `;
  });
  return out;
}

function childrenText(node: ts.JsxElement): string {
  let out = '';
  for (const child of node.children) {
    if (ts.isJsxText(child)) out += decodeEntities(cleanJsxText(child.text));
    else if (ts.isJsxElement(child)) out += childrenText(child);
    else if (ts.isJsxExpression(child) && !child.expression) continue;
    else throw new Error('the h1 holds a JSX expression; it must stay a literal');
  }
  return out;
}

export function extractHeroH1Text(source: string): string {
  const file = ts.createSourceFile('Hero.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const h1s: Array<ts.JsxElement | ts.JsxSelfClosingElement> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(file) === 'h1') h1s.push(node);
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(file) === 'h1') h1s.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (h1s.length !== 1) throw new Error(`want exactly one <h1> outside comments, found ${h1s.length}`);
  const [h1] = h1s;
  if (!ts.isJsxElement(h1)) throw new Error('the <h1> is self-closing and has no text');
  const text = childrenText(h1);
  if (!text.trim()) throw new Error('empty h1 text');
  return text;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(extractHeroH1Text(readFileSync(process.argv[2], 'utf8')));
  } catch (error) {
    process.stderr.write(`hero h1 text: ${(error as Error).message}\n`);
    process.exit(1);
  }
}

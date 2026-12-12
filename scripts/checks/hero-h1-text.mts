// The literal text of the home hero h1, read from the source of components/home/Hero.tsx.
// Used by hero-h1-subset-covers.mts; scripts/build-crimson-hero-subset.py applies the same rules.
//   - JSX and JS comments are stripped first, so a commented-out old <h1> is never read.
//   - Exactly one <h1> must remain, and it must be a literal (no JSX expression).
//   - HTML entities (named, decimal, hex) are decoded the way JSX does.
//   - Only CSS-collapsible whitespace (space, tab, CR, LF, FF) is collapsed; U+00A0, U+2009 and
//     every other Unicode space is kept so it is checked against the font like any other character.
import { JSDOM } from 'jsdom';

const COMMENTS = /\{\s*\/\*[\s\S]*?\*\/\s*\}|\/\*[\s\S]*?\*\/|(^|\s)\/\/[^\n]*/gm;
const H1_OPEN = /<h1(?=[\s>])/g;
const H1_BLOCK = /<h1(?=[\s>])[^>]*>([\s\S]*?)<\/h1>/;
const COLLAPSIBLE = /[ \t\r\n\f]+/g;

function decodeEntities(markup: string): string {
  const textarea = new JSDOM('<!doctype html><textarea></textarea>').window.document.querySelector(
    'textarea',
  );
  if (!textarea) throw new Error('jsdom did not create a textarea');
  textarea.innerHTML = markup;
  return textarea.value;
}

export function extractHeroH1Text(source: string): string {
  const code = source.replace(COMMENTS, '$1');
  const opens = code.match(H1_OPEN)?.length ?? 0;
  if (opens !== 1) throw new Error(`want exactly one <h1> outside comments, found ${opens}`);
  const match = H1_BLOCK.exec(code);
  if (!match) throw new Error('the <h1> has no closing tag');
  const inner = match[1];
  if (/[{}]/.test(inner)) throw new Error('the h1 holds a JSX expression; it must stay a literal');
  const text = decodeEntities(inner.replace(/<[^>]+>/g, ''))
    .replace(COLLAPSIBLE, ' ')
    .replace(/^ +| +$/g, '');
  if (!text) throw new Error('empty h1 text');
  return text;
}

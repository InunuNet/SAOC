// Static check: mail origins are bound only by AsyncLocalStorage.run around a render.
//  1. Nothing under emails/ or lib/ calls enterWith (it outlives the render and leaks into the
//     next mail rendered in the same async chain).
//  2. In the production mail modules every render( call sits inside a renderWithMailOrigins(
//     callback, and the only call to the store's run() is in emails/_shared/email-origins.tsx.
// Plain node, no build, no server. Exit 1 on any violation.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SOURCE_EXT = /\.(ts|tsx|mts|mjs|js)$/;
const TEST_FILE = /\.test\.(ts|tsx|mts|mjs|js)$/;
const MAIL_MODULES = ['lib/email.ts'];

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === 'node_modules') return [];
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/.*$/gm, '');
}

/** Index of the matching close paren for the open paren at `open`, or -1. */
function matchParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

const RENDERER_MODULES = /from\s+['"](?:react-dom\/server(?:\.\w+)?|@react-email\/render)['"]/;
const RENDER_SPECIFIER = /\b(?:render|renderAsync|renderToStaticMarkup|renderToString|renderToPipeableStream)\b/;

/** True when the module imports a renderer, under whatever local name (`render as r` included). */
function importsARenderer(text) {
  if (RENDERER_MODULES.test(text) || /require\(\s*['"](?:react-dom\/server|@react-email\/render)['"]\s*\)/.test(text)) {
    return true;
  }
  // The components barrel also exports render: only a render specifier from it counts.
  return [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]@react-email\/components['"]/g)]
    .some((m) => RENDER_SPECIFIER.test(m[1]));
}

const problems = [];

for (const dir of ['emails', 'lib']) {
  for (const file of walk(join(ROOT, dir))) {
    if (!SOURCE_EXT.test(file)) continue;
    const text = stripComments(readFileSync(file, 'utf8'));
    if (/\.enterWith\s*\(/.test(text)) problems.push(`${relative(ROOT, file)}: calls enterWith`);
    const rel = relative(ROOT, file);
    if (rel !== 'lib/email.ts' && !TEST_FILE.test(file) && /(?<![.\w])(render|renderAsync)\s*\(/.test(text)) {
      problems.push(`${rel}: render( outside lib/email.ts sendEmail`);
    }
    if (rel !== 'lib/email.ts' && !TEST_FILE.test(file) && importsARenderer(text)) {
      problems.push(`${rel}: imports a renderer (react-dom/server or react-email render) outside lib/email.ts`);
    }
    if (/\.run\s*\(/.test(text) && /new AsyncLocalStorage/.test(text)
        && !file.endsWith('emails/_shared/email-origins.tsx')) {
      problems.push(`${relative(ROOT, file)}: binds origins outside emails/_shared/email-origins.tsx`);
    }
  }
}

for (const rel of MAIL_MODULES) {
  const text = stripComments(readFileSync(join(ROOT, rel), 'utf8'));
  const guarded = [];
  for (const m of text.matchAll(/renderWithMailOrigins\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    guarded.push([open, matchParen(text, open)]);
  }
  for (const m of text.matchAll(/(?<![.\w])render\s*\(/g)) {
    const at = m.index;
    if (!guarded.some(([from, to]) => at > from && at < to)) {
      const line = text.slice(0, at).split('\n').length;
      problems.push(`${rel}:${line}: render( outside renderWithMailOrigins`);
    }
  }
  if (guarded.length === 0) problems.push(`${rel}: no renderWithMailOrigins call found`);
}

if (problems.length > 0) {
  for (const p of problems) console.error(`FAIL ${p}`);
  process.exit(1);
}
console.log('PASS mail origins are bound only with run() around a render; no enterWith');

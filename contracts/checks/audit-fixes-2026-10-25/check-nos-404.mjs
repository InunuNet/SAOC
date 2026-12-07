#!/usr/bin/env node
// NOS 404 structure (NOS Design G6, final; reshaped by the public error pages work): the NOS 404 is its
// own NOS page, PublicErrorHero site="nos" (the NosHero typographic variant on the lilac-muted band, h1 in the serif at
// weight 300, no photo), with the 404 number shown as "Error 404" under the lede, inside the band. The strings live in
// lib/public-error-copy.ts. Source check; the served-HTML check (status, lang, one h1, no photo, NOS
// copy) is in live-probe.mjs.
import { readFileSync } from 'node:fs';

const FILE = 'app/(nos)/national-show/not-found.tsx';
const GROUP_FILE = 'app/(nos)/not-found.tsx';
const COPY_FILE = 'lib/public-error-copy.ts';
const HERO_FILE = 'components/site-chrome/PublicErrorHero.tsx';
const COPY_STRINGS = [
  'This orchid has left the bench.',
  'The page you’re looking for doesn’t exist or may have moved.',
];
const FORBIDDEN_STRINGS = ['Find a society', 'Go home', 'Start from the home page'];
const problems = [];
const need = (ok, msg) => { if (!ok) problems.push(msg); };

const source = readFileSync(FILE, 'utf8');
const group = readFileSync(GROUP_FILE, 'utf8');
const copy = readFileSync(COPY_FILE, 'utf8');
const hero = readFileSync(HERO_FILE, 'utf8');

need(/from '@\/components\/site-chrome\/PublicErrorHero'/.test(source), `${FILE} must render PublicErrorHero (the NOS typographic hero on the band, with the error line)`);
need(/<PublicErrorHero[\s\S]*?site=["']nos["']/.test(source), `${FILE}: PublicErrorHero must be rendered with site="nos"`);
need(/status=\{PUBLIC_NOT_FOUND_COPY\.statusCode\}/.test(source), `${FILE} must pass the 404 status so the "Error 404" line is shown`);
need(/statusCode:\s*404/.test(copy), `${COPY_FILE}: PUBLIC_NOT_FOUND_COPY.statusCode must be 404`);
need(/codeLabel:\s*'Error'/.test(copy), `${COPY_FILE}: codeLabel must stay "Error" ("Error 404")`);
need(/nos-hero-type/.test(hero) && /data-nos-hero-variant="type"/.test(hero), `${HERO_FILE}: the NOS branch must stay the NosHero typographic variant`);
need(/bg-\[var\(--lilac-muted\)\]!/.test(hero) && !/nos-on-dark/.test(hero), `${HERO_FILE}: the NOS band must be --lilac-muted and not nos-on-dark`);
need(!/variant="(on-dark|ghost-on-dark)"/.test(source), `${FILE}: the NOS 404 actions must be the on-light Button pair (primary, ghost)`);
need(!/CODE_STRIP_CLASS/.test(hero), `${HERO_FILE}: the separate code strip is gone; the error line sits in the band`);
need(!/next\/image|<Image\b|<img\b/.test(source) && !/next\/image|<Image\b|<img\b/.test(hero), `NOS 404 must carry no photo`);
for (const s of COPY_STRINGS) need(copy.includes(s), `${COPY_FILE} lost existing string: ${s}`);
for (const s of FORBIDDEN_STRINGS) need(!source.includes(s) && !group.includes(s), `NOS not-found must not use "${s}" (SAOC wording)`);
need(!/saocLede/.test(source), `${FILE} must use the NOS lede, not the SAOC one`);

// The group-level not-found (tickets, vsp) must render the NOS page, not fall back to the SAOC one.
need(!/from '\.\.\/not-found'/.test(group) && !/NotFoundSection/.test(group), `${GROUP_FILE} still renders the SAOC NotFoundSection (SAOC copy)`);
need(/NosPageNotFound/.test(group), `${GROUP_FILE} must render NosPageNotFound`);
need(/robots:\s*\{\s*index:\s*false/.test(source), `${FILE} lost robots noindex`);

if (problems.length) {
  console.error('FAIL\n  ' + problems.join('\n  '));
  process.exit(1);
}
console.log('ok: NOS 404 is its own NOS page (PublicErrorHero, typographic) with "Error 404" shown');

#!/usr/bin/env node
// nos-hero-consistency (Brad, 25 Nov 2026): source checks, no server, no dependencies.
//   node check-static.mjs nav   a one-link nav group renders as a plain link, in the top row and the menu panel
//   node check-static.mjs css   the inner hero is the production layout, zoomed out (Brad, 30 Nov 2026): content-tall,
//                               all copy inside, a 2:1 photo frame flush right from 1024 (a 2:1 band below), PageHero's
//                               HeroPicture, and the eased copy scrim in the NOS ink
// Exit 0 pass, 1 finding, 2 a file could not be read or an unknown mode.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const HEADER = join('components', 'nos-chrome', 'NosHeader.tsx');
const STRUCTURE = join('app', '(nos)', 'national-show', 'nos-structure.css');
const THEME = join('app', '(nos)', 'national-show', 'nos-theme.css');
const HERO = join('components', 'nos', 'NosHero.tsx');
const SHARED = join('lib', 'interior-hero.ts');
const PAGE_HERO = join('components', 'ui', 'PageHero.tsx');

function read(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    console.error(`INFRA: cannot read ${path} (${error.code ?? error.constructor.name})`);
    process.exit(2);
  }
}

const failures = [];
const fail = (msg) => failures.push(msg);
const mode = process.argv[2];

if (mode === 'nav') {
  const src = read(HEADER);
  if (!/function soleLink\(group: NavColumn\): NavLeaf \| null \{\s*return group\.links\.length === 1 \? group\.links\[0\] : null;/.test(src)) {
    fail(`${HEADER}: soleLink() must return a group's only link when it has exactly one`);
  }
  const uses = src.match(/const sole = soleLink\(group\);\s*if \(sole\) \{/g) ?? [];
  if (uses.length !== 2) fail(`${HEADER}: the top row and the menu panel must each render a one-link group as a link (found ${uses.length} of 2)`);
  if (!/className="nh-link"[\s\S]{0,120}href=\{nosPath\(sole\.href\)\}/.test(src)) fail(`${HEADER}: the top-row sole link must be an .nh-link to the child's page`);
  if (!/className="nd-item"[\s\S]{0,80}href=\{nosPath\(sole\.href\)\}/.test(src)) fail(`${HEADER}: the menu-panel sole link must be an .nd-item to the child's page`);
} else if (mode === 'css') {
  const css = read(STRUCTURE);
  const theme = read(THEME);
  const hero = read(HERO);
  const shared = read(SHARED);
  const pageHero = read(PAGE_HERO);
  // Brad, 30 Nov 2026 (rejecting the locked box of PR #260): "I still prefer the before page. The orchid image isn't
  // overly zoomed in and all the text is on the hero and the breadcrumbs are just directly under the hero ... We need
  // to zoom out so you see the flower." The production layout is back: a content-tall hero holding the crumbs, h1,
  // lede, facts and actions, the sub-nav directly under it; the locked heights and the two-row grid are gone.
  if (/clamp\(268px,\s*20\.8vw,\s*480px\)/.test(css)) fail(`${STRUCTURE}: the locked hero box clamp(268px, 20.8vw, 480px) must be gone (Brad, 30 Nov 2026)`);
  if (/\.nos-hero-(box|head|detail)\b/.test(css + theme)) fail('nos CSS: the hero box / head / detail split must be gone (all copy sits in .nos-hero-copy)');
  if (/data-nos-hero-(box|head|detail)/.test(hero)) fail(`${HERO}: the hero box / head / detail wrappers must be gone (all copy sits in .nos-hero-copy)`);
  if (!/\.nos-theme \.nos-hero-inner \{\s*display:\s*grid;\s*align-content:\s*start;\s*min-height:\s*clamp\(320px,\s*22vw,\s*380px\);/.test(theme)) fail(`${THEME}: the inner hero is content-tall over the PG-1 floor clamp(320px, 22vw, 380px)`);
  // Zoomed out: from 1024 a 2:1 photo frame flush right at full hero height, at most 62% wide and 1150px.
  if (!/\.nos-hero-inner\.nos-hero-photo \.nos-hero-media \{\s*inset:\s*0 0 0 auto;\s*height:\s*100%;\s*width:\s*auto;\s*aspect-ratio:\s*2 \/ 1;\s*max-width:\s*min\(62%,\s*1150px\);/.test(css)) fail(`${STRUCTURE}: from 1024 the photo frame is 2:1, flush right at full hero height, max-width min(62%, 1150px)`);
  if (!/mask-image:\s*linear-gradient\(90deg, transparent 0, black 22%\);/.test(css)) fail(`${STRUCTURE}: the frame's left 22% fades into the ink (production mask)`);
  if (/\.nos-hero-inner\.nos-hero-photo::before/.test(css)) fail(`${STRUCTURE}: the old ramp over the whole frame (::before) must be gone; the eased copy scrim replaces it`);
  // Below 1024 the photo is a full-width 2:1 band over the copy (768-1023 too: the 42% panel held only a fragment).
  if (!/@media \(min-width: 768px\) and \(max-width: 1023px\) \{\s*\.nos-theme \.nos-hero-inner\.nos-hero-photo \{\s*min-height:\s*0;\s*padding-block:\s*0;\s*\}\s*\.nos-theme \.nos-hero-inner\.nos-hero-photo \.nos-hero-media \{\s*position:\s*relative;\s*inset:\s*auto;\s*width:\s*100%;\s*aspect-ratio:\s*2 \/ 1;/.test(theme)) fail(`${THEME}: from 768 to 1023 the photo hero stacks a full-width 2:1 band over the copy`);
  if (/width:\s*42%/.test(theme)) fail(`${THEME}: the 768-1023 42% photo panel must be gone`);
  if (!/\.nos-hero-inner \.nos-hero-img \{\s*object-position:\s*var\(--nos-hero-pos, 50% 50%\);/.test(theme)) fail(`${THEME}: the inner photo reads its crop's focal point (--nos-hero-pos)`);
  // The eased copy scrim (PR #260, kept): an overlay from 1024, ending at the copy column's edge.
  if (!/\.nos-hero-inner\.nos-hero-photo \.nos-hero-copy-scrim \{\s*display:\s*block;\s*position:\s*absolute;\s*inset:\s*0;\s*z-index:\s*1;\s*pointer-events:\s*none;\s*background-image:\s*var\(--scrim-gradient\);/.test(css)) fail(`${STRUCTURE}: from 1024 the copy scrim is an overlay painting --scrim-gradient`);
  if (!/--hero-copy-end:\s*calc\(\s*max\(0px, \(100cqw - var\(--nos-axis-max\)\) \/ 2\) \+ var\(--nos-axis-pad\) \+\s*min\(1080px, 0\.62 \* \(min\(var\(--nos-axis-max\), 100cqw\) - 2 \* var\(--nos-axis-pad\)\)\)\s*\);/.test(css)) fail(`${STRUCTURE}: the copy scrim ends at the production copy column's edge (min(1080px, 62% of the content width))`);
  if (!/const INNER_SCRIM = mirroredCopyScrimGradient\('11 10 20', 'var\(--hero-copy-end\)'\);/.test(hero)) fail(`${HERO}: the inner scrim is mirroredCopyScrimGradient in the NOS ink (11 10 20) at --hero-copy-end`);
  if (!/data-hero-scrim="copy"[\s\S]{0,120}className="nos-hero-copy-scrim"[\s\S]{0,80}'--scrim-gradient': INNER_SCRIM/.test(hero)) fail(`${HERO}: the inner photo hero renders the copy scrim overlay`);
  if (!/<HeroPicture[\s\S]{0,120}sizes=\{innerPhotoSizes\(photo\.src\)\}/.test(hero)) fail(`${HERO}: the inner photo is PageHero's HeroPicture with frame-driven sizes`);
  if (!/const SCRIM_BACKGROUND = copyScrimGradient\('34 40 31'\);/.test(pageHero)) fail(`${PAGE_HERO}: PageHero draws its scrim from the shared module`);
  if (!/\[0, 34\],\s*\[0\.06, 38\],\s*\[0\.16, 42\],\s*\[0\.32, 45\],\s*\[0\.52, 48\],\s*\[0\.7, 50\.5\],\s*\[0\.8, 52\],/.test(shared)) fail(`${SHARED}: the SCRIM_STOPS ramp is unchanged`);
} else {
  console.error(`INFRA: unknown mode '${mode}' (nav | css)`);
  process.exit(2);
}

if (failures.length) {
  console.log(`FAIL (${mode})`);
  for (const f of failures) console.log(`- ${f}`);
  process.exit(1);
}
console.log(`nos-hero-consistency static ${mode} pass`);

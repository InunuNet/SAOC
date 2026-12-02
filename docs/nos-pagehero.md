# NOS inner hero: split studio panel (PR-B)

Mission `nos-pagehero`, spec `.agent/memory/project/specs/nos-pagehero/` (NOS Design NH1-NH4, the WOSA-jump ruling, FQ7, PR-B inputs of 2026-10-24).

## What it does

- `NosHero` (inner) renders the split studio panel from 768px: copy on solid `#0B0A14` at the left, a photo panel 46% wide flush right at full hero height (hard edge, 16px bottom-left radius only, no scrim, no filter, no transform). Below 768px a full-width `aspect-ratio: 2 / 1` band leads and the copy follows on black. The hub (`titleSize="display"`) keeps its full-bleed hero.
- The copy column is top-anchored, never centred. The hero height is content-driven (PG-1): from 768px `min-height` is `clamp(320px, 22vw, 380px)` with `padding-block: clamp(48px, 4vw, 72px)`; below 768px there is no floor and the copy follows the band at `padding-block: 32px`. A longer lede grows the hero downward only, so the loader (the same `NosHero`) and the page put the h1 and the sub-nav in the same place. Root cause of the WOSA jump: `align-content: center` on `.nos-hero-inner`.
- Seven crops, cut from the original photographs to `public/images/nos-hero-<code>.jpg` (rects in `goldens/crop-map.json`), listed in `lib/hero-source-widths.json` and the `HERO_SOURCES` set of `scripts/generate-image-variants.mjs`, so they are served from the q88 set up to their native width. `components/nos/hero-photos.ts` maps each internal route to a crop code; `heroCropFor()` resolves by longest path prefix, so `/vendors/apply` inherits `/vendors` and `/tickets/<slug>`, `/tickets/confirmation` and `/tickets/cancelled` inherit `/tickets`. No crop is used twice within a menu group. A route with no crop gets the typographic hero (same min-height, top-anchored copy, no panel).
- `NosHero` takes an optional `eyebrow`, rendered first in the copy column (`data-nos-hero-eyebrow`) only where the page already has the string ("Legal" on privacy, terms, refunds and the newsletter unsubscribe page).
- `components/nos/LegalHero.tsx` renders the NOS hero on the NOS host and the SAOC `PageHero` on the SAOC host for the three shared legal pages.
- FQ7: the first block after the sub-nav (or after the hero where there is no sub-nav) has 64px of top padding from 1024px and up, 48px below 1024px. The sub-nav's bottom hairline is gone.
- `/symposium`: the Presenters `h2` is serif 32px / 300; the TBC pill became a quiet `※` legend line (`data-presenters-legend`), withheld in public mode exactly as the pill was.
- The `/tickets` fan masthead is unchanged. `/tickets/[slug]` no longer uses the compact buy hero (`nk-hero-compact`): it is the split hero with the S3a crop.

## One height per breakpoint (nos-hero-consistency, 25 Nov 2026)

Brad's ruling replaces the content-driven height and the 46% panel above. Spec and checks:
`.agent/memory/project/specs/nos-hero-consistency/`.

- `NosHero` (inner) splits its copy into a title block (`.nos-hero-head`: eyebrow, crumbs, h1) and a detail block
  (`.nos-hero-detail`: lede, facts, actions).
- From 1024px the hero is `max(420px, 29.3vw)` tall (the SAOC `PageHero` height) with `padding-block:
  clamp(32px, 2.5vw, 48px)`. The whole copy sits inside it; the lede fills the copy column (`max-width: none`,
  replacing R71's 46ch) and a three-fact row is one row.
- From 768px to 1023px the hero box is one 320px row with the title block over the photo. Below 768px a 2:1 photo
  band leads and the title block follows at a fixed height. In both, the detail block sits under the hero on the
  page ground, in ink with muted labels.
- Superseded on 26 Nov 2026 (Brad: "Where is the same system we use to fix the heroes on SAOC?"): the inner hero
  is the SAOC interior hero system, mirrored. From 768px the photograph is full bleed through PageHero's
  `HeroPicture` with aspect-driven `sizes`; nothing masks it. The copy column (left, ending at 48% of the width, or
  `axis + 570px` where that is wider) sits on an overlay scrim from `lib/interior-hero.ts` in the NOS ink: 0.8 over
  the copy, then the SAOC home hero's eased tail to clear over 22%, so the bloom side is the bare photograph and no
  seam or band shows. The box is locked (`height`, not `min-height`). The 768-1023 58/42 split panel is gone.
- The photographs are full-width 2:1 cuts of their originals at native resolution (S3a and D1 mirrored so the bloom
  sits right of the copy). A full-bleed box is wider than the old panel, so the flowers render 1.4-1.8x larger than
  on 25 Nov; a real zoom-out needs larger originals.
- Variant A2 (Brad, 26-27 Nov 2026): from 1024px the photo box is locked at `clamp(268px, 20.8vw, 480px)` and holds
  the crumbs, h1 and lede (every hero keeps its subtext inside the hero); the facts and actions sit under it on
  the page ground. From 768px to 1023px a long title (`.is-long`) keeps the tablet step-down size, so it holds
  two lines in the 268px box.
- Uniform height, copy trimmed to fit (Brad, 27 Nov 2026). The box never grows. Where a title plus subtext ran
  past it, the subtext was trimmed (the four vendor pages and the Speakers Partner gate here; four ticket
  descriptions in Sanity), and the NOS `/refunds` hero carries the short title "Refund and cancellation
  policy" while its body opens with the document's full title. A two-line ticket title over a one-line subtext
  may end up to 2px into the bottom padding at 1280-1288 (`check-rendered.mjs heights`). Below 1024 the subtext
  stays under the photograph.
- Photo test (Brad, 27 Nov 2026): every inner photo is sharp, with a flower (not a single petal or a leaf) on the
  right and darker on the left behind the copy, and none repeats within a menu group
  (`components/nos/hero-photos.ts`). S1b, S2c, H4b, PK3 and Y1 failed it and are retired; HB1 (Hendrik's
  Habenaria, mirrored, cut on a flower) and PH1 (`orchid-pink.jpg` whole, at `50% 36%`) joined.
- Slow pan on the home pages only (Brad, 27 Nov 2026). The NOS hub hero runs the SAOC home hero's drift as it
  is: `.home-hero-drift` in `app/globals.css`, a linear 4% zoom about `--hero-pos` over 8.4s (the 7s carousel
  interval plus 1400ms). It holds at its end and is off under `prefers-reduced-motion`. The origin is the
  Cattleya bloom (`55% 50%`), so the bloom stays put and the masked copy side stays dark. The hub media box
  clips the zoom. NOS inner heroes and SAOC `PageHero`s never animate: `check-rendered.mjs motion` (A7) asserts
  both at 1440 and 390.
- Scope: photo heroes only. A typographic hero (404, `/tickets/recover`) keeps its content-fit height, and
  `/tickets` keeps its fan masthead, like the hub (lead rulings, 25 Nov 2026).
- The Contact hero has the shared facts strip: Dates and Venue from the show facts, and Email (a mailto link).
- `NosHeader`: a nav group with exactly one link (Vendors today) renders as a plain link to that page, labelled
  with the group heading, in the top row and the menu panel.

## The production layout, zoomed out (Brad, 30 Nov 2026)

Brad rejected the locked box above: "I still prefer the before page. The orchid image isn't overly zoomed in and
all the text is on the hero and the breadcrumbs are just directly under the hero ... We need to zoom out so you
see the flower." This section replaces the height, box and full-bleed bullets above.

- Layout is production's again. The inner hero is content-tall over the PG-1 floor `clamp(320px, 22vw, 380px)`.
  The crumbs, h1, lede, facts and actions all sit in one `.nos-hero-copy`, inside the hero, and the group sub-nav
  sits directly under it. The `.nos-hero-box`, `.nos-hero-head` and `.nos-hero-detail` split is gone.
- From 1024px the photograph fills a 2:1 frame flush right at full hero height, never wider than 62% of the hero
  (as in production) or 1150px (never upscale). Its left 22% fades into the ink, as in production. Where 62% is
  narrower than 2:1 (1024 to about 1400px), the frame crops the sides only, and each crop's `objectPosition` x
  (`components/nos/hero-photos.ts`) keeps the flower in the window.
- Below 1024px the photograph is a full-width 2:1 band and the copy follows on the ink, still inside the hero. This
  now includes 768-1023px: the old 42% side panel was about 1:1 there and could only hold a fragment of a 2:1 photo.
- The 2:1 files show their full height at every width, so the whole flower shows. The portrait `orchid-pink.jpg`
  (PH1) shows a third of its height, placed on the top bloom (`50% 22%`).
- The copy sits on the eased copy scrim kept from PR #260 (`lib/interior-hero.ts`, NOS ink): 0.8 to the copy
  column's edge (`min(1080px, 62%` of the content width), then the home hero's eased tail to clear over 22% of the
  width. It replaces production's ramp over the whole frame, so the flower right of the copy is not darkened.
- The 27 Nov copy trims are reverted to main's exact text, since they only existed to fit the locked box (lead,
  30 Nov 2026: Lee-Ann's copy stays verbatim). That covers the four vendor page ledes, the Speakers Partner
  `GATE_LEDE` and the NOS `/refunds` short title. The NOS `/refunds` hero carries the document's full title again.
- The kept PR #260 parts: one-link nav groups, the eased scrim, the zoomed-out 2:1 source files and HeroPicture,
  the photo choices, the Contact facts, the hub's slow pan, and the e2e and test updates.
- Height rule (Brad, 30 Nov 2026: "keep it as narrow as possible, but still also fit all the text in"): the hero is
  as short as its copy allows, padding included, and always holds all of it: crumbs, title, subtext and the meta
  row (dates, time, venue, host). No fixed height ever pushes copy out. The only floor is production's PG-1 floor
  from 1024px, which keeps the 2:1 frame wide enough to show the flower.
- Checks: `.agent/memory/project/specs/nos-hero-consistency/checks/` (`check-static.mjs css`, and
  `check-rendered.mjs heights` against a NOS server you start yourself). `heights` looks up the hero copy in the
  whole page, so copy rendered after the hero still fails. At 16 widths from 320 to 2560 it asserts that the meta
  row renders on every route that has one in production and sits inside the hero element and its bounding box.
  It also asserts that the group sub-nav's top is 0 to 24px below the hero's bottom. F12-A16
  (`contracts/checks/launch-weekend/f12/check-j-inner-hero.mjs`) asserts the same geometry from 1024px.

## Known measurement limits (preview mode only)

The geometry gate measures the first text element after the sub-nav. In preview mode the first block of several pages is a padded placeholder box or marker chip (for example `.nos-surface`, the AI-placeholder notice, `inline-flex` status chips), so the measured gap is 64px plus that box's own padding. The block itself starts at 64px.

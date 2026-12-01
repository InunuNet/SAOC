# NOS inner hero consistency (Brad, 25 Nov to 30 Nov 2026)

The hub keeps its own hero. This golden covers the inner photo hero.

## Ruling (Brad, 30 Nov 2026)

"I still prefer the before page. The orchid image isn't overly zoomed in and all the text is on the hero and the
breadcrumbs are just directly under the hero. When we do it the other way and we put the subtext outside of the
hero, it pushes the breadcrumbs to the wrong position, it just doesn't work. And that's pretty much the same for all
of them. Why are we zooming so close in on the orchid images? We need to zoom out so you see the flower."

This withdraws the locked box of 26-27 Nov (`clamp(268px, 20.8vw, 480px)`, facts under the box) and the full-bleed
photo. The production layout (origin/main) is back, zoomed out.

## Layout

| Width | Hero | Copy | Photo |
|---|---|---|---|
| 1024 and up | content-tall, `min-height: clamp(320px, 22vw, 380px)`, `padding-block: clamp(40px, 3.2vw, 56px)` | crumbs, h1, lede, facts, actions, all inside, top-anchored, in a column of `min(1080px, 62%` of the content width) | a 2:1 frame flush right at full hero height, `min(2 x height, 62%, 1150px)` wide, left 22% masked into the ink |
| 768 to 1023 | the band, then the copy at 40px padding-block | all inside the hero, on the ink | full-width 2:1 band that leads |
| below 768 | the band, then the copy at 32px padding-block | all inside the hero, on the ink | full-width 2:1 band that leads |

The group sub-nav starts at the hero's bottom edge. Nothing scrolls sideways.

## Zoom

Every 2:1 hero file shows its full height at every width, and at least 72% of its width (the 62% cap between 1024
and about 1400px). Each crop's `objectPosition` x centres that window on the flower, measured on the file's pixels
(`components/nos/hero-photos.ts`), so a whole flower shows, never a petal fragment. The portrait PH1
(`orchid-pink.jpg`) shows a third of its height, on the top bloom.

## Scrim (kept from PR #260)

From 1024 the copy sits on an overlay scrim in the NOS ink (rgb 11 10 20) from `lib/interior-hero.ts`: 0.8 from the
left edge to the copy column's edge, then the SAOC home hero's eased tail (shares 1, .97, .90, .78, .65, .5, .35,
.22, .10, .03, 0 of 0.8, 2.2% apart) to clear over 22% of the width. It replaces production's ramp over the whole
frame. Below 1024 no text sits over the photograph.

## Scope

- A typographic hero (404, /tickets/recover, /archive) keeps its content-fit height and has no photo frame.
- /tickets keeps its fan masthead, like the hub.
- /media-kit follows the rule through NosHero; it is admin-gated, so the rendered checks cannot reach it.

## Contrast floor

Every hero text run over the photo (1024, 1280, 1440, 2056) clears 4.5:1 (h1 3:1) against the brightest pixel
behind it.

## Navigation

A nav group with exactly one link renders as a plain link to that page, labelled with the group heading, in the
top row and in the menu panel. Vendors is the current case. The R27 group sub-nav does not render for a one-link
group; Programme pages keep theirs.

## Contact

The Contact hero carries the shared facts strip: Dates and Venue from the show facts, and Email (the show
contact address, a mailto link). No new copy.

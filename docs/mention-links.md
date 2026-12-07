# Mention links

Every mention of SAOC, a member society, a partner or a sponsor in page copy links to that
body's website, on both saoc.co.za and nos.saoc.co.za. External links open in a new tab with the
screen-reader cue (`lib/link-target.ts`, `components/ui/SiteLink.tsx`). Link styling is the
existing `.inline-link` class. Brad's ruling: "YES, every mention".

## How a name becomes a link

- Wrap copy in `MentionText` (a string) or `MentionPortableText` (Sanity portable text) from
  `components/mentions/MentionText.tsx`, passing `own="saoc"` or `own="nos"`.
- The table of names comes from one Sanity read (`mentionEntitiesQuery`, `lib/data/mention-entities.ts`),
  built by `lib/mention-entities.ts`. The matcher is `lib/mentions.ts`.
- Longest name first, whole words only, case-sensitive. "Wild Orchids of Southern Africa (WOSA)" is
  one mention and one link. A space in a name also matches a no-break space or a line wrap.
- Every mention links, not only the first.

## Where each URL comes from

- Society: its `website`, otherwise its `facebookUrl`. Instagram is not used. A society with
  neither stays plain text. Only listed societies count.
- Sponsor: an active `sponsor` or `showSponsor` row with an http(s) website. On a name in both
  lists the site's own list wins.
- WOSA: fixed (`WOSA_HREF`). SAOC: linked on the National Show site only (it is the site itself on saoc.co.za).
- A name claimed twice keeps its first owner in the order SAOC, partner, society, sponsor. Only
  absolute http(s) addresses are accepted. Names under 3 characters are ignored.
- Historical names in the About copy ("Transvaal Orchid Society", "Orchid Society of the Northern
  Transvaal") are 1968 bodies and stay plain.

## Adding a website in the Studio

A name links once its website is added in the Studio: open the society (Website or Facebook page)
or the sponsor (Website) and publish. The site picks it up on the next revalidation; no code change.
If the Studio read fails, copy still renders and the names stay plain.

## No self-link, no nested anchors

- On a society's own page, `SocietyAbout` passes `selfId={societyMentionId(society.slug)}`, so the
  society's name stays plain there.
- A span already carrying a `link`, `saocLink` or `mentionLink` mark is untouched, and copy that
  sits inside a link (programme rows, sponsor reach cards, partner rows, event cards) is not
  passed through the linker. A link inside a link is invalid HTML, so a nested anchor is never produced.
- Pages render the async wrappers, so no `'use client'` module may import them, directly or through
  a barrel. `SocietiesClient` imports `SocietiesGrid` by its direct path for that reason.

## Out of scope

Hero titles, eyebrows, ledes and facts, navigation, breadcrumbs, the footer, directory cards,
metadata and JSON-LD. Email and PDF copy (`emails/`, `lib/email.ts`, ticket PDFs) are out of scope:
the linker is never imported there.

## Checks

The contract is `.agent/memory/project/specs/mention-links-remainder/contract-f1.yaml`. The
unit spec for the linker is `e2e/mentions.spec.ts`.

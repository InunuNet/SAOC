# AsideCard: the one floating sidebar card

`components/ui/AsideCard.tsx` is the only floating sidebar on both sites. Every card is an
`<aside>` named by its first-child `h2`, with content slots and an optional full-width CTA as the
last child. Mission post-golive-fixes-dec5, F11; it supersedes PR #351.

## Use

Pass an `AsideCard` to `DocumentLayout` as `aside`, or place it inside a page's own grid:

```tsx
<DocumentLayout
  aside={
    <AsideCard heading="More on About the show">
      <AsideLinks items={[{ label: 'Tickets', href: '/tickets' }]} />
    </AsideCard>
  }
>
```

`heading` is required and becomes the card's `h2`. The `h2` id defaults to `aside-<slug>`; pass
`headingId` and `labelSuffixId` when two cards share a heading on one page (/conferences).
`className` is placement only (grid area), never surface or type. `data-*` attributes pass through.

## Slots

An AsideCard holds any of these slots in any order, such as AsideLinks or AsideFacts, with AsideCta last.

| Component | Slot | Use |
|-----------|------|-----|
| `AsideSubline` | subline | one line under the heading (a date, a place name) |
| `AsideProse` | prose | short paragraphs, an address, a link |
| `AsideLinks` | links | rows that link elsewhere; the whole row is the target |
| `AsideList` | list | a plain bulleted list |
| `AsideFacts` | facts | label and value rows (opening hours, prices, an email) |
| `AsideGroup` | group | an `h3` title wrapping other slots |
| `AsideTicket` | ticket | the ticket keepsake block, unchanged |
| `AsideCta` | cta | the full-width button; must be the last child |

`AsideCta` renders the NOS `Button` with an arrow on `site="nos"` and the brass link on
`site="saoc"`. The index card that `DocumentLayout` renders for long documents is an `AsideCard`
with `kind="index"` headed "On this page".

## Rules

- **One card system.** No page renders a raw `<aside>` for a floating sidebar.
- **Rule D.** An aside never repeats links that the section tabs already show.
- **Rule G.** The page grid is one pair of tokens, `--doc-grid-columns` and `--doc-grid-gap`, in
  `app/globals.css`. `.doc-layout`, `.nos-hm-float`, `.nos-we-body` and `.nos-ct-body` read them.
- **Rule N.** `NosSubNav` renders only from `NosHero` and the NOS hub.
- From 1024px the card is sticky at `--doc-aside-top`; below, it is static and full width.

## Checks

`python3 execution/contract.py gate .agent/memory/project/specs/post-golive-fixes-dec5/contract-f11.yaml`
runs the static and render assertions; `checks/check-f11-asides.mts` is the reviewer check against a
running preview.

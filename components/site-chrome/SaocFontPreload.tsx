// =============================================================
// components/site-chrome/SaocFontPreload.tsx
// The font preloads on a SAOC route: Crimson Pro normal, the face the h1 and hero are set in (F1e),
// on every SaocFrame route (not the 404), and Crimson Pro italic on the home page only (SaocItalicFontPreload, rendered by
// app/(marketing)/page.tsx: other routes do not use italic above the fold). The italic was skipped at first to save a request; PageSpeed mobile on
// the live home page (2026-12-12) then showed CLS 0.223, its only non-green metric, caused by
// `div[data-hero-ctas]` moving when the hero h1's <em>orchid culture</em> re-wrapped as the italic
// swapped in over the Times fallback. Preloading it removes the late swap; the final render is
// unchanged.
// next/font's own preload is switched off in app/layout.tsx (it goes out as an HTTP Link header, not
// as a <link> in the HTML head). next/font emits each file with a content hash in its name,
// `static/media/CrimsonPro_latin_normal-s.<hash>.woff2` (and `_italic-`); those names are
// committed in crimson-preload.json and imported here, so there is no filesystem read at runtime.
// `pnpm build` runs scripts/crimson-font-preload.mjs --verify after `next build`, so a stale
// mapping fails the build. The same URL is the @font-face src, so the preload is the request the
// stylesheet would make and the file is fetched once. next dev names the file differently, so it
// renders nothing there and the face loads when first used.
// A Client Component on purpose: rendered in a Server Component, React Flight also turns this <link>
// into a preload hint, and the HTML then carries the preload twice (once from the hint, once from
// the element). In a Client Component only the element reaches the head.
// =============================================================

'use client';

import preload from './crimson-preload.json';

function FontPreloadLink({ file }: { file: string }) {
  return (
    <link
      rel="preload"
      as="font"
      type="font/woff2"
      crossOrigin="anonymous"
      href={`/_next/static/media/${file}`}
    />
  );
}

/** Crimson Pro normal: the h1/hero face, preloaded on every SaocFrame route (not the 404). */
export function SaocFontPreload() {
  if (process.env.NODE_ENV !== 'production') return null;
  // A rendered <link>, not ReactDOM.preload(): React delivers the preload() calls for fonts as an
  // HTTP Link header and keeps them out of the HTML head.
  return <FontPreloadLink file={preload.file} />;
}

/** Crimson Pro italic: rendered by the home page only, the one route with italic above the fold. */
export function SaocItalicFontPreload() {
  if (process.env.NODE_ENV !== 'production') return null;
  return <FontPreloadLink file={preload.italicFile} />;
}

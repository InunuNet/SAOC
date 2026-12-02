// =============================================================
// SAOC - components/ui/StudioHeroLayers.tsx
// Server Component: the layers every Hero Studio hero shares (mission studio-heroes), whatever the site or
// the page: the photograph (one source per size) with the side or even scrim over it, and the bottom-up
// scrim that sits inside the copy column. All of the numbers come from the pick through `studioStyle()` on
// the hero section; globals.css `[data-hero-studio]` reads them. Nothing here knows a page.
// =============================================================

import { StudioHeroPicture } from '@/components/ui/StudioHeroPicture';
import { studioPictureSizes, type HeroPageSettings } from '@/lib/hero-studio';

interface StudioHeroMediaProps {
  page: HeroPageSettings;
  /** The page's LCP image. */
  priority?: boolean;
  /** The hero's tall share of the viewport width from 1024px (see lib/hero-studio.ts). */
  boxVw?: number;
}

/** The photograph and the flat (even or side) scrim, both filling the hero. */
export function StudioHeroMedia({ page, priority = false, boxVw }: StudioHeroMediaProps) {
  const pictures = studioPictureSizes(page, boxVw);
  return (
    <>
      <div data-hero-studio-media="" className="hs-media">
        <StudioHeroPicture
          desktop={pictures.desktop}
          tablet={pictures.tablet}
          phone={pictures.phone}
          priority={priority}
        />
      </div>
      <div aria-hidden="true" data-hero-scrim="studio" className="hs-scrim" />
    </>
  );
}

/**
 * The bottom-up scrim. Render it as the first child of the copy column: it is positioned from the top of the
 * copy, which is where the pick measured its plateau from. Empty (`none`) at the sizes with no bottom scrim.
 */
export function StudioBottomScrim() {
  return <div aria-hidden="true" data-hero-scrim="studio-bottom" className="hs-scrim-bottom" />;
}

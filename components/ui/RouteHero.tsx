// =============================================================
// SAOC — components/ui/RouteHero.tsx
// Server Component — PageHero with the route's own photograph and crop (lib/data/saoc-hero-photos.ts).
// Every route has one: a route's approved Hero Studio pick wins, then a pick the route borrows, then the
// ruled photograph and crop. `studioPick` is a pick the page chooses itself (a society page's, per slug).
// =============================================================

import type { ComponentProps, ReactNode } from 'react';

import { PageHero } from '@/components/ui/PageHero';
import { HERO_SETTINGS } from '@/lib/data/hero-settings';
import { saocHeroPhoto } from '@/lib/data/saoc-hero-photos';
import { heroSettingsFor, type HeroPageSettings } from '@/lib/hero-studio';

type PageHeroProps = ComponentProps<typeof PageHero>;

export interface RouteHeroProps extends Omit<PageHeroProps, 'image' | 'imagePosition' | 'studio'> {
  /** The route key in SAOC_HERO_PHOTOS, e.g. "/about" or "/societies/[slug]". */
  route: string;
  /** A pick the page chose for itself; it replaces the route's pick and photograph. */
  studioPick?: HeroPageSettings;
  /** Rendered straight after the hero, so a band that must follow it stays its next sibling. */
  children?: ReactNode;
}

// The event and about heroes' facts are left-aligned to the h1 edge (NOS Design 2026-10-27).
const EVENT_HERO_ROUTE = '/events/[slug]';

function borrowedPick(key: string): HeroPageSettings {
  const pick = HERO_SETTINGS[key];
  if (!pick) throw new Error(`RouteHero: no Hero Studio pick named ${key}`);
  return pick;
}

export function RouteHero({ route, studioPick, children, ...rest }: RouteHeroProps) {
  const photo = saocHeroPhoto(route);
  const heroProps: PageHeroProps = {
    factsAlign: route === EVENT_HERO_ROUTE || route === '/about' ? 'start' : undefined,
    ...rest,
  };
  const studio =
    studioPick ??
    heroSettingsFor('saoc', route) ??
    ('pick' in photo && photo.pick !== undefined ? borrowedPick(photo.pick) : null);
  return (
    <>
      {studio ? (
        <PageHero studio={studio} {...heroProps} />
      ) : 'src' in photo ? (
        <PageHero image={photo.src} imagePosition={photo.objectPosition} {...heroProps} />
      ) : null}
      {children}
    </>
  );
}

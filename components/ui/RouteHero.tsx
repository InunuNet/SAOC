// =============================================================
// SAOC — components/ui/RouteHero.tsx
// Server Component — PageHero with the route's own photograph and crop (lib/data/saoc-hero-photos.ts),
// or none: a typographic route renders PageHero without media.
// =============================================================

import type { ComponentProps, ReactNode } from 'react';

import { PageHero } from '@/components/ui/PageHero';
import { saocHeroPhoto } from '@/lib/data/saoc-hero-photos';
import { heroSettingsFor } from '@/lib/hero-studio';

type PageHeroProps = ComponentProps<typeof PageHero>;

export interface RouteHeroProps extends Omit<PageHeroProps, 'image' | 'imagePosition'> {
  /** The route key in SAOC_HERO_PHOTOS, e.g. "/about" or "/societies/[slug]". */
  route: string;
  /** Rendered straight after the hero, so a band that must follow it stays its next sibling. */
  children?: ReactNode;
}

// The event and about heroes' facts are left-aligned to the h1 edge (NOS Design 2026-10-27).
const EVENT_HERO_ROUTE = '/events/[slug]';

export function RouteHero({ route, children, ...rest }: RouteHeroProps) {
  const photo = saocHeroPhoto(route);
  const studio = heroSettingsFor('saoc', route);
  const heroProps: PageHeroProps = {
    factsAlign: route === EVENT_HERO_ROUTE || route === '/about' ? 'start' : undefined,
    ...rest,
  };
  return (
    <>
      {studio ? (
        <PageHero studio={studio} {...heroProps} />
      ) : photo.typographic ? (
        <PageHero {...heroProps} />
      ) : (
        <PageHero image={photo.src} imagePosition={photo.objectPosition} {...heroProps} />
      )}
      {children}
    </>
  );
}

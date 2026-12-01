// =============================================================
// SAOC - components/ui/StudioHeroPicture.tsx
// The Hero Studio photograph (mission studio-heroes): one AVIF-first <picture> whose <source>s switch on the
// size (phone below 768px, tablet 768 to 1023px, desktop from 1024px), each with its own file and `sizes`.
// A flip or a zoom is already in the file (lib/hero-derived-sources.json), so nothing here transforms it.
// The object-position (and, for the one phone pick that stops short of the hero's bottom, the image height and
// mask) comes from the `--hero-pos` / `--hs-*` custom properties that `studioVars()` puts on an ancestor and
// globals.css `.hs-img` reads per size.
// Like HeroPicture it is a Client Component on purpose: preload() must run only for a hero that is really rendered.
// =============================================================

'use client';

import { preload } from 'react-dom';
import { heroVariantSrcSet, heroVariantUrl } from '@/lib/image-loader';

export interface StudioPictureSize {
  src: string;
  /** The `sizes` of the box this size's photograph fills. */
  sizes: string;
}

export interface StudioHeroPictureProps {
  desktop: StudioPictureSize;
  tablet: StudioPictureSize;
  phone: StudioPictureSize;
  /** The page's LCP image: high fetch priority, eager, preloaded for each size. */
  priority?: boolean;
}

const FALLBACK_WIDTH = 1200;
const TABLET_MEDIA = '(min-width: 768px) and (max-width: 1023px)';
const PHONE_MEDIA = '(max-width: 767px)';

function setsOf(size: StudioPictureSize): { avif: string; webp: string } {
  const avif = heroVariantSrcSet(size.src, 'avif');
  const webp = heroVariantSrcSet(size.src, 'webp');
  if (avif === null || webp === null) {
    throw new Error(`StudioHeroPicture: ${size.src} is not a hero source (lib/hero-source-widths.json)`);
  }
  return { avif, webp };
}

export function StudioHeroPicture({ desktop, tablet, phone, priority = false }: StudioHeroPictureProps) {
  const rows = [
    { size: phone, media: PHONE_MEDIA },
    { size: tablet, media: TABLET_MEDIA },
    { size: desktop, media: undefined },
  ] as const;
  const sets = rows.map((row) => ({ ...row, ...setsOf(row.size) }));
  if (priority) {
    for (const row of sets) {
      preload(heroVariantUrl(row.size.src, FALLBACK_WIDTH, 'avif'), {
        as: 'image',
        imageSrcSet: row.avif,
        imageSizes: row.size.sizes,
        type: 'image/avif',
        fetchPriority: 'high',
        media: row.media,
      });
    }
  }
  const fallback = sets[2];
  return (
    <picture>
      {sets.flatMap((row) => [
        <source key={`${row.size.src}-${row.media}-avif`} type="image/avif" media={row.media} srcSet={row.avif} sizes={row.size.sizes} />,
        <source key={`${row.size.src}-${row.media}-webp`} type="image/webp" media={row.media} srcSet={row.webp} sizes={row.size.sizes} />,
      ])}
      <img
        src={heroVariantUrl(fallback.size.src, FALLBACK_WIDTH, 'webp')}
        srcSet={fallback.webp}
        sizes={fallback.size.sizes}
        alt=""
        data-nimg="fill"
        aria-hidden="true"
        decoding="async"
        loading={priority ? 'eager' : 'lazy'}
        fetchPriority={priority ? 'high' : undefined}
        className="hs-img"
      />
    </picture>
  );
}

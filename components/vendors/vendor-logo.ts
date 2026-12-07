import type { SanityImageSource } from '@sanity/image-url';

import { urlFor } from '@/sanity/lib/image';

/**
 * The vendor card's logo image props. The box is unchanged from before (CSS h-16 = 64 px tall, the
 * 2:1 intrinsic ratio gives 128 px wide, object-contain): only the requested source changes.
 * next/image turns width 128 into a 1x/2x density srcset (128w, 256w) through lib/image-loader.ts,
 * which rewrites `w` on a Sanity CDN URL. The URL also carries h at 2x and fit=max, so the 2x
 * candidate is the logo fitted inside 256 x 128 and Sanity never upscales a small source.
 * `sizes` is deliberately absent: the box is a fixed size, so density descriptors are correct.
 *
 * REFERENCE GOLDEN.
 */
export const VENDOR_LOGO_BOX = { width: 128, height: 64 } as const;
const DENSITY = 2;

export interface VendorLogoImageProps {
  src: string;
  width: number;
  height: number;
  alt: string;
}

export function vendorLogoImage(logo: SanityImageSource, vendorName: string): VendorLogoImageProps {
  return {
    src: urlFor(logo)
      .width(VENDOR_LOGO_BOX.width * DENSITY)
      .height(VENDOR_LOGO_BOX.height * DENSITY)
      .fit('max')
      .url(),
    width: VENDOR_LOGO_BOX.width,
    height: VENDOR_LOGO_BOX.height,
    alt: `${vendorName} logo`,
  };
}

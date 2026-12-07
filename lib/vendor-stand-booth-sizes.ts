// Dependency-free home of the closed booth-size set. Kept apart from
// lib/vendor-stand-pricing.ts (which value-imports checkout-reservation and the '@/' alias)
// so the application validators and the plain-node regression tests can import it directly.
export const VENDOR_STAND_BOOTH_SIZES = [1, 2, 3] as const;

export type VendorStandBoothSizeValue = (typeof VENDOR_STAND_BOOTH_SIZES)[number];

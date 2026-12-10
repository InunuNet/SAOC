'use client';

// Page-level switches the registration form hands to its fields without threading props through
// every fieldset. Outside the registration form the defaults apply, so the short application form
// (which keeps its own "required unless marked" convention) is unchanged.
//   markOptional: every optional question shows an "(optional)" tag after its label.
//   onSessionExpired: a field that finds the registration session has ended (an upload refused
//   with 403) asks the form to show the re-entry panel; the form keeps every answer.
//   onCountryUnmatchedChange: the country field reports whether its typed text matches no country,
//   so the form can refuse to move on until the vendor picks one from the list.
import { createContext, useContext } from 'react';

interface VendorRegisterUi {
  markOptional: boolean;
  onSessionExpired: (() => void) | null;
  onCountryUnmatchedChange: ((unmatched: boolean) => void) | null;
}

const DEFAULT_UI: VendorRegisterUi = {
  markOptional: false,
  onSessionExpired: null,
  onCountryUnmatchedChange: null,
};

export const VendorRegisterUiContext = createContext<VendorRegisterUi>(DEFAULT_UI);

export function useVendorRegisterUi(): VendorRegisterUi {
  return useContext(VendorRegisterUiContext);
}

/** The "(optional)" tag after an optional question's label; nothing for a required one. */
export function VendorOptionalMark({ required }: { required: boolean }) {
  const { markOptional } = useVendorRegisterUi();
  if (!markOptional || required) return null;
  return (
    <span className="font-normal text-ink">
      {' '}
      (optional)
    </span>
  );
}

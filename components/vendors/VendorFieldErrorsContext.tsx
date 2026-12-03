'use client';

// Hands the registration form's per-field error sentences to the field components without
// threading an `error` prop through every fieldset. Each field component reads its own entry and
// shows the error presentation it already has (the one VendorApplyForm switches on with its
// `error` prop). An explicit `error` prop still wins; outside the registration form the context is
// empty, so no other caller changes.
import { createContext, useContext } from 'react';

const NO_ERRORS: ReadonlyMap<string, string> = new Map();

export const VendorFieldErrorsContext = createContext<ReadonlyMap<string, string>>(NO_ERRORS);

export function useVendorFieldError(fieldKey: string, explicitError?: string): string | undefined {
  const errors = useContext(VendorFieldErrorsContext);
  return explicitError ?? errors.get(fieldKey);
}

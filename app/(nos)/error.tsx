'use client';

import { NosThemeScope } from '@/components/nos/NosThemeScope';
import {
  PublicErrorView,
  safeDigest,
  type PublicErrorProps,
} from '@/components/site-chrome/PublicErrorView';

// Sits above the segment layouts that mount the `.nos-theme` scope, so it brings its own, as
// (nos)/not-found.tsx does.
export default function NosError({ error, reset }: PublicErrorProps) {
  return (
    <NosThemeScope>
      <PublicErrorView site="nos" digest={safeDigest(error.digest)} reset={reset} />
    </NosThemeScope>
  );
}

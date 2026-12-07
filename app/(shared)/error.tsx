'use client';

import {
  PublicErrorView,
  safeDigest,
  type PublicErrorProps,
} from '@/components/site-chrome/PublicErrorView';

// The shared tree serves both sites inside its layout's chrome, so the site is read from the host.
export default function SharedError({ error, reset }: PublicErrorProps) {
  return <PublicErrorView site="auto" digest={safeDigest(error.digest)} reset={reset} />;
}

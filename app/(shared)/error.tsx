'use client';

import { PublicErrorView, type PublicErrorProps } from '@/components/site-chrome/PublicErrorView';

// The shared tree serves both sites inside its layout's chrome, so the site is read from the host.
export default function SharedError(props: PublicErrorProps) {
  return <PublicErrorView site="auto" {...props} />;
}

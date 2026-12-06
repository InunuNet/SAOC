'use client';

import { PublicErrorView, type PublicErrorProps } from '@/components/site-chrome/PublicErrorView';

// A render error in a SAOC page: the section sits inside the marketing chrome, like its not-found.
export default function MarketingError({ error, reset }: PublicErrorProps) {
  return <PublicErrorView site="saoc" digest={error.digest} reset={reset} />;
}

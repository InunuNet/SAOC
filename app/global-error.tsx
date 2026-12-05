'use client';

import { GlobalErrorDocument } from '@/components/site-chrome/GlobalErrorDocument';
import type { PublicErrorProps } from '@/components/site-chrome/PublicErrorView';
import './globals.css';

// Last resort: the root layout itself failed, so this stands alone and depends on no layout. The
// stylesheet is imported here because the root layout, which normally loads it, is what failed.
export default function GlobalError(props: PublicErrorProps) {
  return <GlobalErrorDocument {...props} />;
}

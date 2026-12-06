'use client';

import { NosThemeScope } from '@/components/nos/NosThemeScope';
import { GlobalErrorDocument } from '@/components/site-chrome/GlobalErrorDocument';
import { safeDigest, type PublicErrorProps } from '@/components/site-chrome/PublicErrorView';
import './globals.css';

// Last resort: the root layout itself failed, so this stands alone and depends on no layout. The
// stylesheet is imported here because the root layout, which normally loads it, is what failed.
// The NOS theme scope brings its own stylesheets, used only when the host is a NOS host.
export default function GlobalError({ error, reset }: PublicErrorProps) {
  return <GlobalErrorDocument NosScope={NosThemeScope} digest={safeDigest(error.digest)} reset={reset} />;
}

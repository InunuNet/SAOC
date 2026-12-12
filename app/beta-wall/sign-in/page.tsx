// The styled sign-in a tester meets on the beta hosts instead of the browser's password box
// (docs/beta-password-wall.md, "Styled sign-in"). The proxy rewrites every unauthenticated page
// request here, so the address bar keeps the page the tester asked for. No site chrome and no
// CMS or database read: it shows nothing beta-specific.

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { NosThemeScope } from '@/components/nos/NosThemeScope';
import { isBetaWallPageAllowed } from '@/lib/beta-wall/policy';
import { requestHostContext } from '@/lib/request-deploy-env';
import { BetaWallSignIn } from './BetaWallSignIn';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Sign in',
  robots: { index: false, follow: false },
};

export default async function BetaWallSignInPage() {
  const ctx = await requestHostContext();
  if (!isBetaWallPageAllowed(ctx) || ctx.site === null) notFound();

  const form = <BetaWallSignIn site={ctx.site} />;
  return ctx.site === 'nos' ? <NosThemeScope>{form}</NosThemeScope> : form;
}

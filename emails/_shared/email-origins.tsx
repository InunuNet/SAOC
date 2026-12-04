import { createContext, useContext, type ReactElement, type ReactNode } from 'react';

import type { MailOrigins } from '@/lib/mail-origins';

/**
 * The origins a mail's static assets and site links resolve against (split F5). There is
 * deliberately no default value: a template rendered outside a provider throws, so a mail can
 * never fall back to the build-time live origin. sendEmail wraps every message in a provider
 * built from the environment that sends it.
 */
const EmailOriginsContext = createContext<MailOrigins | null>(null);

export function EmailOriginsProvider({
  origins,
  children,
}: {
  origins: MailOrigins;
  children: ReactNode;
}): ReactElement {
  return <EmailOriginsContext.Provider value={origins}>{children}</EmailOriginsContext.Provider>;
}

export function useEmailOrigins(): MailOrigins {
  const origins = useContext(EmailOriginsContext);
  if (origins === null) {
    throw new Error('email template rendered without EmailOriginsProvider (no default origin)');
  }
  return origins;
}

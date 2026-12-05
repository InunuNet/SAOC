import { AsyncLocalStorage } from 'node:async_hooks';

import type { ReactElement, ReactNode } from 'react';

import type { MailOrigins } from '@/lib/mail-origins';

/**
 * The origins a mail's static assets and site links resolve against (split F5). There is
 * deliberately no default value: a template rendered outside a provider throws, so a mail can
 * never fall back to the build-time live origin. sendEmail wraps every message in a provider
 * built from the environment that sends it.
 *
 * This is not a React context: route handlers bundle templates with the server-component build
 * of React, which has no createContext or useContext. The provider binds the origins to the
 * current async execution (AsyncLocalStorage), which the render that follows inherits.
 */
const originsStore = new AsyncLocalStorage<MailOrigins>();

export function EmailOriginsProvider({
  origins,
  children,
}: {
  origins: MailOrigins;
  children: ReactNode;
}): ReactElement {
  // Binds for the rest of this execution; the next provider replaces it, so one render never
  // sees another environment's origins. Children render after this component returns.
  originsStore.enterWith(origins);
  return <>{children}</>;
}

export function useEmailOrigins(): MailOrigins {
  const origins = originsStore.getStore();
  if (origins === undefined) {
    throw new Error('email template rendered without EmailOriginsProvider (no default origin)');
  }
  return origins;
}

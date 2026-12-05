import { AsyncLocalStorage } from 'node:async_hooks';

import type { MailOrigins } from '@/lib/mail-origins';

/**
 * The origins a mail's static assets and site links resolve against (split F5). There is
 * deliberately no default value: a template rendered with no binding throws, so a mail can never
 * fall back to the build-time live origin.
 *
 * Not a React context: route handlers bundle templates with the server-component build of React,
 * which has no createContext or useContext. The origins are bound with `run()` around the render
 * call (renderWithMailOrigins in lib/email.ts is the only caller), so the binding ends when that
 * render ends. Nothing in the mail path may bind with `enterWith`: that outlives the render and a
 * later render in the same async chain would silently reuse the previous mail's origins.
 */
const originsStore = new AsyncLocalStorage<MailOrigins>();

/** Runs `render` with `origins` bound for exactly its own execution (and its awaits). */
export function runWithOrigins<T>(origins: MailOrigins, render: () => T): T {
  return originsStore.run(origins, render);
}

export function useEmailOrigins(): MailOrigins {
  const origins = originsStore.getStore();
  if (origins === undefined) {
    throw new Error('email template rendered without bound origins (no default origin)');
  }
  return origins;
}

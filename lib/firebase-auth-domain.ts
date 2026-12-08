// Which host Firebase Auth's popup handler is served from.
//
// Firebase Auth runs its sign-in handler at https://<authDomain>/__/auth/handler. The default,
// saoc-webapp.firebaseapp.com, is what Google's consent screen names. next.config.ts proxies
// /__/auth/* and /__/firebase/init.json to that default, so every host we serve can host the
// handler itself and the sign-in then names our own domain.
//
// Rule: when the page is on one of the hosts below, authDomain is that host; any other host
// (localhost, nos.localhost, www, a *.hosted.app name, server render) keeps the configured
// firebaseapp default. Each host below needs https://<host>/__/auth/handler registered as an
// authorised redirect URI with Google, Microsoft and Apple BEFORE it is listed here; a host
// without it would break sign-in. localhost stays on the default on purpose: it has no https
// origin to register, and www.saoc.co.za 308s to the apex before any sign-in happens.
export const OWN_AUTH_DOMAIN_HOSTS: readonly string[] = [
  'saoc.co.za',
  'nos.saoc.co.za',
  'beta.saoc.co.za',
  'beta.nos.saoc.co.za',
  'dev.saoc.co.za',
];

export function resolveAuthDomain(
  hostname: string | undefined,
  fallback: string | undefined,
): string | undefined {
  if (hostname === undefined) return fallback;
  const host = hostname.trim().toLowerCase();
  return OWN_AUTH_DOMAIN_HOSTS.includes(host) ? host : fallback;
}

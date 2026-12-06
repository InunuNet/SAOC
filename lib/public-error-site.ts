// =============================================================
// lib/public-error-site.ts
// Which site a public error page belongs to, read in the browser from the host. It uses the same
// host table as the server and proxy (lib/deploy-env.ts, pure and client-safe), so every NOS host
// (nos.saoc.co.za, beta.nos.saoc.co.za, nos.localhost) resolves to NOS and anything else to SAOC.
// =============================================================

import { useSyncExternalStore } from 'react';

import type { ErrorSite } from '@/components/site-chrome/PublicErrorHero';
import { classifyHostname } from '@/lib/deploy-env';

/** The site for a hostname: NOS only when the shared host table says so, else SAOC. */
export function errorSiteForHostname(hostname: string): ErrorSite {
  // hostedRuntime false: the browser has no K_SERVICE, and the local names must classify too.
  return classifyHostname(hostname, { hostedRuntime: false })?.site === 'nos' ? 'nos' : 'saoc';
}

function noopSubscribe(): () => void {
  return () => undefined;
}

function browserSite(): ErrorSite {
  return errorSiteForHostname(window.location.hostname);
}

/**
 * The browser's site, with 'saoc' as the server snapshot so the first render matches the server
 * and React re-renders to the real site after hydration (no mismatch).
 */
export function useBrowserErrorSite(): ErrorSite {
  return useSyncExternalStore(noopSubscribe, browserSite, () => 'saoc' as const);
}

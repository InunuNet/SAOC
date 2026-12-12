// Pure rules of the styled beta sign-in (docs/beta-password-wall.md, "Styled sign-in"): which
// paths load without a pass, what counts as a page navigation, and which host a pass is bound to.
// Imports only lib/deploy-env, so proxy.ts can use it without pulling in the Admin SDK.

import { ENV_ORIGINS, type HostContext, type SiteId } from '@/lib/deploy-env';

export const BETA_SIGN_IN_PATH = '/beta-wall/sign-in';
export const BETA_SESSION_PATH = '/api/beta-wall/session';

const STATIC_PREFIX = '/_next/static/';
const READ_METHODS = new Set<string>(['GET', 'HEAD']);

// Only the content-hashed build files the sign-in page needs, and the sign-in POST. Every one of
// these bytes is already public on the live site, which is served by the same deploy. A path with
// '..', '%', a backslash or a double slash is never a real build file.
export function isBetaWallOpenPath(pathname: string, method: string): boolean {
  if (method === 'POST') return pathname === BETA_SESSION_PATH;
  if (!READ_METHODS.has(method)) return false;
  if (!pathname.startsWith(STATIC_PREFIX)) return false;
  return !(
    pathname.includes('..') ||
    pathname.includes('%') ||
    pathname.includes('\\') ||
    pathname.includes('//')
  );
}

// A browser asking for a page: GET with Sec-Fetch-Mode navigate and Sec-Fetch-Dest document. A
// browser that sends no Sec-Fetch-Mode at all (Safari before 16.4) is judged by Accept: text/html.
export function isDocumentNavigation(method: string, headers: { get(name: string): string | null }): boolean {
  if (method !== 'GET') return false;
  const mode = headers.get('sec-fetch-mode');
  if (mode === null) return (headers.get('accept') ?? '').toLowerCase().includes('text/html');
  return mode === 'navigate' && headers.get('sec-fetch-dest') === 'document';
}

// The hostname a pass is bound to, from the fixed origin table, never from a request header.
export function betaPassHost(site: SiteId): string {
  return new URL(ENV_ORIGINS.beta[site]).hostname;
}

// The sign-in page and its session route exist on the beta hosts only.
export function isBetaWallPageAllowed(ctx: HostContext): boolean {
  return ctx.env === 'beta' && ctx.site !== null;
}

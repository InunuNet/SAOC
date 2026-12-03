// Pure network policy for the launch suite: which hosts a browser request may reach. No
// Playwright import, so it is unit-testable with plain node. Fail-closed: anything not named
// here is aborted.

export type RequestVerdict = 'allow' | 'abort';

/** Tier (a): Ozow sandbox payment hosts (lib/ozow.ts), every method and resource type. Add the
 *  asset hosts the Ozow page needs after the first live run shows them in the abort log. */
export const OZOW_ALLOWED_HOSTS: readonly string[] = ['pay.ozow.com', 'api.ozow.com'];

/** Tier (b): read-only hosts the site renders (next.config.ts remotePatterns plus Google Fonts),
 *  GET only and only for image, font and stylesheet resources. */
export const ASSET_ALLOWED_HOSTS: readonly string[] = [
  'cdn.sanity.io',
  'firebasestorage.googleapis.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
];
export const ASSET_RESOURCE_TYPES: readonly string[] = ['image', 'font', 'stylesheet'];

export function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost');
}

export function decideRequest(url: string, method: string, resourceType: string): RequestVerdict {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return 'abort';
  }
  if (isLocalHostname(hostname)) return 'allow';
  if (OZOW_ALLOWED_HOSTS.includes(hostname)) return 'allow';
  if (
    ASSET_ALLOWED_HOSTS.includes(hostname) &&
    method.toUpperCase() === 'GET' &&
    ASSET_RESOURCE_TYPES.includes(resourceType)
  ) {
    return 'allow';
  }
  return 'abort';
}

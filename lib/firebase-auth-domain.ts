// The Firebase Auth handler is served from our own host (next.config.ts rewrites /__/auth/* to the
// Firebase-hosted handler), so Google's account chooser says "continue to saoc.co.za". Only hosts we
// actually serve may be used: any other hostname (localhost, dev.saoc.co.za, a *.hosted.app name,
// a spoofed Host) falls back to the configured Firebase domain. www.saoc.co.za is deliberately
// absent: proxy.ts answers it with a 308 to the apex, so no page ever renders there.
export const OWN_AUTH_DOMAIN_HOSTS: ReadonlySet<string> = new Set([
  'saoc.co.za',
  'beta.saoc.co.za',
  'nos.saoc.co.za',
  'beta.nos.saoc.co.za',
]);

/** The auth domain for a browser hostname; `fallback` when the host is not one of ours. */
export function resolveAuthDomain(
  hostname: string | null | undefined,
  fallback: string | undefined,
): string | undefined {
  if (typeof hostname === 'string' && OWN_AUTH_DOMAIN_HOSTS.has(hostname.toLowerCase())) {
    return hostname.toLowerCase();
  }
  return fallback;
}

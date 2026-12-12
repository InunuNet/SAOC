// Basic auth for browser-driven checks that open a walled beta host.
//
// Playwright's `httpCredentials` answers only a 401 that carries WWW-Authenticate. The beta
// hosts no longer send that header (they show the styled sign-in card instead), so a browser page
// given `httpCredentials` is never authenticated and silently lands on the sign-in card.
// `send: 'always'` does not help: it applies to APIRequestContext only, not to browser pages.
// This helper adds `Authorization: Basic` itself, and only on requests to a beta host.

export const BETA_HOSTNAMES = Object.freeze(['beta.saoc.co.za', 'beta.nos.saoc.co.za']);

export function isBetaHost(hostname) {
  return BETA_HOSTNAMES.includes(String(hostname).toLowerCase().replace(/\.$/, ''));
}

export function basicAuthHeader(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

/**
 * Install a route on a Playwright BrowserContext that adds the Basic header to requests whose
 * hostname is one of the beta hosts. Every other request continues untouched, so the credentials
 * are never sent to a third party. A script that targets a local server whose wall still issues a
 * challenge (BASE_URL on localhost) passes that hostname in `extraHosts`. Does nothing when either
 * credential is empty.
 */
export async function useBetaBasicAuth(context, username, password, extraHosts = []) {
  if (!username || !password) return false;
  const header = basicAuthHeader(username, password);
  const hosts = new Set([...BETA_HOSTNAMES, ...extraHosts.map((h) => h.toLowerCase())]);
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (!hosts.has(new URL(request.url()).hostname.toLowerCase())) {
      await route.continue();
      return;
    }
    await route.continue({ headers: { ...request.headers(), authorization: header } });
  });
  return true;
}

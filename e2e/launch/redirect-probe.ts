// Proves each server under test has ADMIN_NOTICE_TEST_REDIRECT live, via the local-only probe
// route. Used by globalSetup so no spec can run without it.
import { isLocalHostname } from './network-policy.ts';

export const REDIRECT_PROBE_PATH = '/api/dev/admin-notice-redirect';

export type ProbeFetch = (url: string, init: { redirect: 'manual' }) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;

export async function assertRedirectActive(origins: readonly string[], probe: ProbeFetch): Promise<void> {
  for (const origin of origins) {
    const url = `${origin}${REDIRECT_PROBE_PATH}`;
    if (!isLocalHostname(new URL(url).hostname)) throw new Error(`Refusing to probe non-local ${origin}.`);
    let response;
    try {
      response = await probe(url, { redirect: 'manual' });
    } catch (error) {
      throw new Error(`Redirect probe unreachable at ${origin}: start the dev server first. ${String(error)}`);
    }
    if (response.status !== 200) throw new Error(`Redirect probe at ${origin} answered ${response.status}.`);
    const body = (await response.json()) as { active?: unknown };
    if (body.active !== true) {
      throw new Error(`ADMIN_NOTICE_TEST_REDIRECT is not active on ${origin}; admin mail would reach real people.`);
    }
  }
}

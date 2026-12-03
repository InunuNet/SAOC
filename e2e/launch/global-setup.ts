// Refuses to run unless both origins are localhost or *.localhost, so test payments and
// test emails can never reach the deployed sites, and unless the admin-notice redirect is live
// on both servers, so no spec can email a real admin.
import { request } from '@playwright/test';

import { apiCall, LOCAL_ONLY_MESSAGE, nosOrigin, saocOrigin, isLocalHostname } from './helpers';
import { assertRedirectActive } from './redirect-probe';

// Every route the suite opens in a browser. Requesting each once makes the dev server compile it
// before any browser connects, which avoids the cold-compile HMR reload storm.
const NOS_WARM_PATHS = [
  '/tickets', '/tickets/vip', '/tickets/early-bird', '/tickets/weekend-pass',
  '/tickets/sunset-cocktails-single', '/tickets/saoc-symposium', '/tickets/wosa-conference',
  '/tickets/order', '/tickets/confirmation', '/tickets/cancelled', '/tickets/speakers-partner',
  '/contact', '/sponsors', '/plant-entry',
];
const SAOC_WARM_PATHS = ['/', '/contact', '/sponsors', '/unsubscribe', '/admin/tickets', '/admin/vendors'];
const WARM_TIMEOUT_MS = 120_000;

async function warmRoutes(): Promise<void> {
  const context = await request.newContext();
  try {
    const targets = [
      ...NOS_WARM_PATHS.map((path) => `${nosOrigin()}${path}`),
      ...SAOC_WARM_PATHS.map((path) => `${saocOrigin()}${path}`),
    ];
    for (const url of targets) {
      // Status is irrelevant here (admin pages redirect to login); only the compile matters.
      await apiCall(context, 'GET', url, { timeout: WARM_TIMEOUT_MS });
    }
  } finally {
    await context.dispose();
  }
}

export default async function globalSetup(): Promise<void> {
  const origins = [saocOrigin(), nosOrigin()];
  for (const origin of origins) {
    const { hostname } = new URL(origin);
    if (!isLocalHostname(hostname)) {
      throw new Error(`${LOCAL_ONLY_MESSAGE} Got host "${hostname}".`);
    }
  }
  await assertRedirectActive(origins, fetch);
  await warmRoutes();
}

// Refuses to run unless both origins are localhost or *.localhost, so test payments and
// test emails can never reach the deployed sites, and unless the admin-notice redirect is live
// on both servers, so no spec can email a real admin.
import { LOCAL_ONLY_MESSAGE, nosOrigin, saocOrigin, isLocalHostname } from './helpers';
import { assertRedirectActive } from './redirect-probe';

export default async function globalSetup(): Promise<void> {
  const origins = [saocOrigin(), nosOrigin()];
  for (const origin of origins) {
    const { hostname } = new URL(origin);
    if (!isLocalHostname(hostname)) {
      throw new Error(`${LOCAL_ONLY_MESSAGE} Got host "${hostname}".`);
    }
  }
  await assertRedirectActive(origins, fetch);
}

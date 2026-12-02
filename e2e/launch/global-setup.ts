// Refuses to run unless both origins are localhost or *.localhost, so test payments and
// test emails can never reach the deployed sites.
// (the origin hostnames are checked with isLocalHostname).
import { LOCAL_ONLY_MESSAGE, nosOrigin, saocOrigin, isLocalHostname } from './helpers';

export default function globalSetup(): void {
  for (const origin of [saocOrigin(), nosOrigin()]) {
    const { hostname } = new URL(origin);
    if (!isLocalHostname(hostname)) {
      throw new Error(`${LOCAL_ONLY_MESSAGE} Got host "${hostname}".`);
    }
  }
}

import { headers } from 'next/headers';

import { hostContext } from '@/lib/deploy-env';
import type { HostContext } from '@/lib/deploy-env';
import { isHostedRuntime } from '@/lib/fixture-route-guard';

export function hostContextOfHeaders(headerBag: {
  get(name: string): string | null;
}): HostContext {
  return hostContext({
    host: headerBag.get('host'),
    forwardedHost: headerBag.get('x-forwarded-host'),
    hostedRuntime: isHostedRuntime(),
  });
}

// Reads next/headers, so any route that calls it is dynamic.
export async function requestHostContext(): Promise<HostContext> {
  return hostContextOfHeaders(await headers());
}

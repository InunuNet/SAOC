import { headers } from 'next/headers';

import { hostContext, paymentModeFor, type DeployEnv, type PaymentMode } from '@/lib/deploy-env';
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

// live-beta-split F4: the payment mode for an environment, reading the launch flag here so
// request routes never touch the environment variable themselves.
export function currentPaymentMode(env: DeployEnv): PaymentMode {
  return paymentModeFor(env, process.env.LIVE_PAYMENTS_ENABLED);
}

// live-beta-split F4: true when this request is served in a mode that takes real money or is
// refused outright (live, off, unknown); false only in the sandbox. QA fixtures show only here.
export async function requestPaymentsLive(): Promise<boolean> {
  const { env } = await requestHostContext();
  return currentPaymentMode(env) !== 'sandbox';
}

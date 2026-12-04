/**
 * The provider-selection point.
 *
 * `resolveProvider` is the ONLY sanctioned way to turn a request-supplied providerId into a
 * PaymentProvider. It never throws and never falls back to a default, because a caller that
 * mistook "unknown id" for "assume PayFast" is exactly the defect this exists to rule out.
 * `Object.prototype.hasOwnProperty.call` is load-bearing, not decoration: a bare bracket lookup
 * resolves prototype-pollution-shaped ids like '__proto__'/'constructor' to inherited
 * Object.prototype members, which are truthy and NOT null.
 * See contracts/golden/ozow-m1-f2/README.md §1.
 *
 * live-beta-split F4: a provider is built per MODE, and reads only that mode's key names. The
 * mode comes from the request environment (paymentModeFor), never from a notification's host.
 */
import { createOzowProvider } from './ozow';
import { createPayfastProvider } from './payfast';

import type { GatewayMode } from '@/lib/deploy-env';
import type {
  NotificationRequestLike,
  PaymentProvider,
  ProviderNotification,
  VerifyFailureReason,
} from './types';

export interface ProviderFactoryDeps {
  /** Defaults to the secrets environment. Injected by tests so no real key is read. */
  readonly env?: Record<string, string | undefined>;
  /** Defaults to globalThis.fetch. */
  readonly fetch?: typeof fetch;
}

type ProviderFactory = (mode: GatewayMode, deps: ProviderFactoryDeps) => PaymentProvider;

const providerFactories: Readonly<Record<string, ProviderFactory>> = {
  payfast: (mode, deps) => createPayfastProvider({ mode, env: deps.env, fetch: deps.fetch }),
  ozow: (mode, deps) => createOzowProvider({ mode, env: deps.env, fetch: deps.fetch }),
};

export function resolveProvider(
  id: string,
  mode: GatewayMode,
  deps: ProviderFactoryDeps = {}
): PaymentProvider | null {
  if (!Object.prototype.hasOwnProperty.call(providerFactories, id)) return null;
  return providerFactories[id](mode, deps);
}

/** The modes a notification for this provider can have been signed under, in the order tried.
 *  PayFast is never live (CLAUDE.md), so its only candidate is the sandbox. */
function notificationModesFor(id: string): readonly GatewayMode[] {
  return id === 'payfast' ? ['sandbox'] : ['live', 'sandbox'];
}

/** A signature that did not verify under one key may still verify under the other mode's key. */
const TRY_NEXT_MODE_REASONS: ReadonlySet<VerifyFailureReason> = new Set([
  'not-configured',
  'missing-signature',
  'signature-mismatch',
]);

export type AnyModeVerification =
  | {
      readonly verified: true;
      /** The mode whose private key verified the notification. Fixed here, never recomputed. */
      readonly mode: GatewayMode;
      readonly provider: PaymentProvider;
      readonly notification: ProviderNotification;
    }
  | {
      readonly verified: false;
      readonly reason: VerifyFailureReason;
      readonly reference: string | null;
    };

/**
 * Notification verification for a webhook. The notify host is irrelevant: the live private key is
 * tried first, then the sandbox key, and the result carries the mode of the key that verified.
 * A notice that verifies but whose IsTest does not equal that mode is refused by the adapter
 * ('mode-mismatch') and is NOT retried under the other key.
 */
export async function verifyNotificationAnyMode(
  id: string,
  request: NotificationRequestLike,
  deps: ProviderFactoryDeps = {}
): Promise<AnyModeVerification> {
  let last: AnyModeVerification = { verified: false, reason: 'not-configured', reference: null };
  for (const mode of notificationModesFor(id)) {
    const provider = resolveProvider(id, mode, deps);
    if (provider === null) return last;
    const result = await provider.verifyNotification(request);
    if (result.verified) {
      return { verified: true, mode, provider, notification: result.notification };
    }
    last = { verified: false, reason: result.reason, reference: result.reference };
    if (!TRY_NEXT_MODE_REASONS.has(result.reason)) return last;
  }
  return last;
}

export type {
  ConfirmResult,
  InitiateInput,
  InitiateResult,
  NotificationRequestLike,
  PaymentProvider,
  PaymentStatus,
  ProviderNotification,
  ProviderOperation,
  ProviderReadiness,
  RefundInput,
  RefundResult,
  VerifyFailureReason,
  VerifyNotificationResult,
} from './types';

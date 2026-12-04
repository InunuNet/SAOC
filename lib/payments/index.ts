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

import { envOfPaymentRecord } from '@/lib/deploy-env';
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

/** Form field that carries OUR reference in each gateway's notification body. */
const REFERENCE_FIELD_BY_PROVIDER: Readonly<Record<string, string>> = {
  payfast: 'm_payment_id',
  ozow: 'TransactionReference',
};

/**
 * The reference an UNAUTHENTICATED notification body claims, read only so the caller can find the
 * order BEFORE any key is read. It is attacker-controlled and is used for nothing but a lookup;
 * the signature check that follows decides whether the notice is believed.
 */
export function peekNotificationReference(id: string, rawBody: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(REFERENCE_FIELD_BY_PROVIDER, id)) return null;
  const value = new URLSearchParams(rawBody).get(REFERENCE_FIELD_BY_PROVIDER[id]);
  return value === null || value === '' ? null : value;
}

export type OrderVerification =
  | {
      readonly verified: true;
      /** The mode the ORDER was created in; the only key set that was read. */
      readonly mode: GatewayMode;
      readonly provider: PaymentProvider;
      readonly notification: ProviderNotification;
    }
  | {
      readonly verified: false;
      /** 'unknown-order-mode' = the order's stamp is malformed; no key name was read. */
      readonly reason: VerifyFailureReason | 'unknown-order-mode';
      readonly reference: string | null;
      /** The mode whose key was used; null when no key name was read. */
      readonly mode: GatewayMode | null;
    };

/**
 * Notification verification for a webhook, keyed by the ORDER (live-beta-split F4, amended
 * 5 Dec). The caller has already read the order; its stored `issuedInTestMode` fixes the mode
 * ('live' -> live, 'beta' -> sandbox). A malformed stamp is refused before any key name is read.
 * The signature is then checked with that mode's key ONLY: there is no fallback to the other
 * mode's key on any host. A valid signature whose IsTest disagrees is 'mode-mismatch'.
 */
export async function verifyNotificationForOrder(
  id: string,
  request: NotificationRequestLike,
  orderIssuedInTestMode: unknown,
  deps: ProviderFactoryDeps = {}
): Promise<OrderVerification> {
  const orderEnv = envOfPaymentRecord(orderIssuedInTestMode);
  if (orderEnv === 'unknown') {
    return { verified: false, reason: 'unknown-order-mode', reference: null, mode: null };
  }
  const mode: GatewayMode = orderEnv === 'live' ? 'live' : 'sandbox';
  const provider = resolveProvider(id, mode, deps);
  if (provider === null) {
    return { verified: false, reason: 'not-configured', reference: null, mode: null };
  }
  const result = await provider.verifyNotification(request);
  if (!result.verified) {
    return { verified: false, reason: result.reason, reference: result.reference, mode };
  }
  return { verified: true, mode, provider, notification: result.notification };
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

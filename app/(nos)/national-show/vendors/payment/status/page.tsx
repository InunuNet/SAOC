import type { Metadata } from 'next';
import { getFirestore } from 'firebase-admin/firestore';

import { AnalyticsMarker } from '@/components/analytics/AnalyticsMarker';
import { PurchaseEvent, STAND_ITEM_ID } from '@/components/analytics/FunnelEvents';
import { standOrderFactsOf, standPurchaseFacts, type StandOrderFacts } from '@/lib/analytics/purchase-facts';
import { initAdmin } from '@/lib/firebase-admin';
import { NosHero } from '@/components/nos/NosHero';
import { MentionText } from '@/components/mentions/MentionText';
import { VENDOR_STAND_ORDERS_COLLECTION } from '@/lib/vendor-stand-orders';
import {
  resolveVendorStandReturnState,
  type VendorStandReturnState,
} from '@/lib/vendor-stand-return';
import { buildPageMetadata } from '@/lib/seo';
import { nosOgImage } from '@/app/(nos)/national-show/og-image';

/**
 * Gateway return page for vendor stand payments. Success, cancel and error all land here with
 * only `?a=<attemptId>`. It mints and verifies no token, reads no submission or PII, writes nothing
 * and never redirects: the outcome comes solely from the stored order's status.
 */
export const metadata: Metadata = buildPageMetadata({
  title: 'Vendor stand payment',
  image: nosOgImage('Vendor stand payment — National Orchid Show'),
  description: 'Payment status for your 2027 National Orchid Show vendor stand.',
  path: '/national-show/vendors/payment/status',
  noIndex: true,
});

// Reads Firestore per request; must never be prerendered or cached.
export const dynamic = 'force-dynamic';

interface VendorStandPaymentStatusPageProps {
  searchParams: Promise<{ a?: string | string[] }>;
}

const COPY: Record<VendorStandReturnState, { heading: string; body: string }> = {
  paid: {
    heading: 'Stand Payment Confirmed',
    body: 'Your stand payment for the National Orchid Show has been received.',
  },
  pending: {
    heading: 'Payment Not Yet Confirmed',
    body: 'Your payment has not been confirmed yet. This can take a few minutes. Please check again shortly.',
  },
  'not-completed': {
    heading: 'Payment Not Completed',
    body: 'Your payment was not completed. Use the payment link in your email to try again.',
  },
};

export default async function VendorStandPaymentStatusPage({
  searchParams,
}: VendorStandPaymentStatusPageProps) {
  const resolvedSearchParams = await searchParams;
  const attemptId = resolvedSearchParams.a;

  // The order's status, stamp and price feed the GA purchase event only; no PII is read.
  const loaded: { order: StandOrderFacts | null } = { order: null };
  const state = await resolveVendorStandReturnState({
    attemptId,
    loadOrderStatus: async (id) => {
      loaded.order = await loadStandOrder(id);
      return typeof loaded.order?.status === 'string' ? loaded.order.status : null;
    },
  });
  // Only a paid order reaches GA; the facts builder also refuses anything not stamped live.
  const purchase = state === 'paid' && loaded.order ? standPurchaseFacts(loaded.order) : null;
  const copy = COPY[state];

  return (
    <>
      {purchase && purchase.facts.realness !== 'real' ? (
        <AnalyticsMarker kind="test" />
      ) : null}
      {purchase ? (
        <PurchaseEvent facts={purchase.facts} dedupeKey={purchase.dedupeKey} itemId={STAND_ITEM_ID} />
      ) : null}
      <NosHero
        route="/national-show/vendors/payment/status"
        title="Vendor stand payment"
        lede="Payment status for your 2027 National Orchid Show vendor stand."
        priority
      />

      <div className="mx-auto max-w-2xl px-6 py-16 sm:px-8 sm:py-20">
        <h2 className="font-serif text-[20px] font-normal text-ink">{copy.heading}</h2>
        <p className="mt-4 font-sans text-[length:var(--fs-body,1rem)] leading-[1.55] text-ink">{copy.body}</p>
        <p className="mt-4 font-sans text-[length:var(--fs-body,1rem)] leading-[1.55] text-ink">
          <MentionText own="nos">Please contact SAOC if you believe this is an error.</MentionText>
        </p>
      </div>
    </>
  );
}

/**
 * Single-field equality plus limit(1): served by Firestore's automatic single-field index, so no
 * composite index is needed. Returns only the id, status, price and test stamp, for the GA purchase event. On failure logs
 * the attempt id alone and rethrows so the resolver maps it to the neutral pending state.
 */
async function loadStandOrder(attemptId: string): Promise<StandOrderFacts | null> {
  try {
    const db = getFirestore(initAdmin());
    const snapshot = await db
      .collection(VENDOR_STAND_ORDERS_COLLECTION)
      .where('attemptId', '==', attemptId)
      .limit(1)
      .get();
    if (snapshot.empty) return null;
    const doc = snapshot.docs[0];
    return standOrderFactsOf(doc.id, doc.data());
  } catch (error) {
    console.error('[vendors/payment/status] Order lookup failed.', { attemptId, error });
    throw error;
  }
}

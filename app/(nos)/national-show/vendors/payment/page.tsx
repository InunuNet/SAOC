import { getSecret } from '@/lib/secrets';
import type { Metadata } from 'next';
import { getFirestore } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { NosHero } from '@/components/nos/NosHero';
import {
  VendorStandPaymentForm,
  type VendorStandOrdersBySize,
  type VendorStandPaymentOrder,
} from '@/components/vendors/VendorStandPaymentForm';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { VENDOR_STAND_ORDERS_COLLECTION } from '@/lib/vendor-stand-orders';
import {
  PENDING_NOTICE_BODY,
  PENDING_NOTICE_HEADING,
  isPendingPaymentHoldActive,
} from '@/lib/payments/pending-hold';
import { verifyVendorStandPaymentToken } from '@/lib/vendor-stand-payment-token';
import { decideStandLinkUse } from '@/lib/vendor-stand-payment-link';
import { isStandAttemptInFlight } from '@/lib/stand-order-standing';
import type { VendorStandBoothSizeValue } from '@/lib/vendor-stand-pricing';
import { buildVendorStandPriceQuotes, type VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { deriveVendorStandEarlyBirdCutoffIso } from '@/lib/vendor-stand-pricing';
import { resolveVendorOrderCharge, resolveVendorOrdersBySize } from '@/lib/vendor-order-charge';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { buildPageMetadata } from '@/lib/seo';
import { nosOgImage } from '@/app/(nos)/national-show/og-image';
import { saocUrl } from '@/lib/site-hosts';
import { SiteLink } from '@/components/ui/SiteLink';

/**
 * Public stand-payment page (mission vendor-gated-registration-flow, M3/F29). Token-gated via
 * a `?token=` search param -- mirrors M1's ORIGINAL register-page posture (a public-facing
 * token, unlike M4's internal cookie session), since F27's token is deliberately NOT single-use
 * and must survive a vendor reloading this exact link days later. See
 * contracts/golden/vendor-gated-registration-flow-m3/README.md "Token mechanism".
 *
 * This is a client-side UX check ONLY -- never authorizing by itself. Every money-moving
 * decision is re-verified server-side again by POST /api/vendors/stand-payment/initiate, which
 * re-reads the submission's CURRENT status rather than trusting this page's read.
 */
// noIndex: token-gated, not public content, and excluded from the sitemap. No Event or Offer
// markup here either — the stand fee is a gated B2B transaction, not a public ticket sale
// (M6/B8c).
export const metadata: Metadata = buildPageMetadata({
  title: 'Vendor stand payment',
  image: nosOgImage('Vendor stand payment — National Orchid Show'),
  description: 'Complete payment for the 2027 National Orchid Show.',
  path: '/national-show/vendors/payment',
  noIndex: true,
});

// Reads Firestore at request time -- must never be prerendered at build time (FIREBASE_ADMIN_*
// secrets are runtime-only), same rationale as the gated vendor registration page's own
// `dynamic = 'force-dynamic'`.
export const dynamic = 'force-dynamic';

interface VendorStandPaymentPageProps {
  searchParams: Promise<{ token?: string | string[] }>;
}

// A compact hero (Brad, 11 Dec 2026): 0vw leaves the pick's own height (about 200px) at every desktop width,
// so the whole payment form, Pay Now included, is on the first screen.
const COMPACT_HERO_BOX_VW = 0;

/** Same sentence the initiate route (app/api/vendors/stand-payment/initiate/route.ts) answers with. */
const ALREADY_PAID_MESSAGE = 'This stand has already been paid for.';
/** Same sentence the initiate route answers with when the stored order cannot be charged. */
const ORDER_REFUSED_MESSAGE = 'Please contact SAOC about your stand order.';

interface UsabilityResult {
  usable: boolean;
  /** The token and submission are valid and the stand order is already paid. */
  paid: boolean;
  businessName: string;
  /** F31 -- the gateway reported Pending for the current attempt; payment may still complete. */
  awaitingConfirmation: boolean;
  /** The stand size the vendor registered for, or null when it does not map onto 1, 2 or 3. */
  registeredBoothSize: VendorStandBoothSizeValue | null;
  /** Per-size prices the server will charge today, or null when they cannot be resolved. */
  prices: VendorStandPriceQuote[] | null;
  /** The registered order as the charge prices it; null for a legacy record with no size. */
  order: VendorStandPaymentOrder | null;
  /** A legacy record with no size: the whole order for each size the vendor may choose. */
  orderBySize: VendorStandOrdersBySize | null;
  /** The stored order cannot be charged (invalid counts, prices not set): the vendor is sent to SAOC. */
  orderRefused: boolean;
}

/**
 * Registration stores boothSize as 'single' | 'double' | 'triple'; this page's options are
 * keyed 1 | 2 | 3. Anything else (missing on legacy records, unknown text, a number) is null,
 * never guessed, so the form keeps its default of Single Booth.
 */
function registeredBoothSizeFromStored(stored: unknown): VendorStandBoothSizeValue | null {
  if (stored === 'single') return 1;
  if (stored === 'double') return 2;
  if (stored === 'triple') return 3;
  return null;
}

export default async function VendorStandPaymentPage({
  searchParams,
}: VendorStandPaymentPageProps) {
  const resolvedSearchParams = await searchParams;
  const token = typeof resolvedSearchParams.token === 'string' ? resolvedSearchParams.token : '';

  const { usable, paid, businessName, awaitingConfirmation, registeredBoothSize, prices, order, orderBySize, orderRefused } =
    await resolveUsability(token);

  return (
    <>
      {/* F11 (nos-design-system, M3): restraint scales with transaction risk — someone
          entering card details should feel the page is boring and safe, so this stays the
          same conventional hero treatment as the rest of the site, nothing more decorative.
          VendorStandPaymentForm is SAOC-owned and untouched. */}
      <NosHero
        route="/national-show/vendors/payment"
        title="Vendor stand payment"
        lede="Complete payment for the 2027 National Orchid Show."
        priority
        boxVw={COMPACT_HERO_BOX_VW}
        className="nos-hero-compact"
      />

      <div className="mx-auto max-w-2xl px-6 pb-16 pt-8 sm:px-8 sm:pb-20 sm:pt-10">
        {usable && awaitingConfirmation ? (
          <div role="status" aria-live="polite">
            <h2 className="font-sans text-[15px] font-semibold text-ink">
              {PENDING_NOTICE_HEADING}
            </h2>
            <p className="mt-2 font-sans text-[15px] text-ink">{PENDING_NOTICE_BODY}</p>
          </div>
        ) : usable && orderRefused ? (
          <p className="font-sans text-[15px] text-ink">{ORDER_REFUSED_MESSAGE}</p>
        ) : usable ? (
          <VendorStandPaymentForm
            token={token}
            businessName={businessName}
            initialBoothSize={registeredBoothSize ?? undefined}
            prices={prices}
            order={order}
            orderBySize={orderBySize}
          />
        ) : paid ? (
          <p className="font-sans text-[15px] text-ink">{ALREADY_PAID_MESSAGE}</p>
        ) : (
          <p className="font-sans text-[15px] text-ink">
            This payment link is no longer valid. Please{' '}
            <SiteLink own="nos" href={saocUrl('/contact')} className="text-ink underline underline-offset-2">
              contact SAOC
            </SiteLink>{' '}
            if you believe this is an error.
          </p>
        )}
      </div>
    </>
  );
}

/**
 * Read-only gate check -- does NOT consume anything, since F27's token is not single-use.
 * Returns `usable: false` on ANY failure mode (missing/malformed/expired token, submission not
 * found, not approved, or its stand order already 'paid') so the page always falls back to the
 * same generic message, never a distinguishing outcome -- same enumeration-blindness posture as
 * the register page's own gate check. The one exception is `paid`: it is only reachable with a
 * valid, unexpired token for an approved submission, i.e. the vendor's own link.
 */
async function resolveUsability(token: string): Promise<UsabilityResult> {
  const fallback: UsabilityResult = {
    usable: false,
    paid: false,
    businessName: '',
    awaitingConfirmation: false,
    registeredBoothSize: null,
    prices: null,
    order: null,
    orderBySize: null,
    orderRefused: false,
  };
  if (!token) return fallback;

  const secret = getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET');
  if (!secret) {
    console.error(
      '[vendors/payment/page] VENDOR_STAND_PAYMENT_TOKEN_SECRET is unset; refusing all stand-payment sessions.'
    );
    return fallback;
  }

  const verification = verifyVendorStandPaymentToken({ token, secret, now: new Date() });
  if (!verification.ok) return fallback;

  const db = getFirestore(initAdmin());
  const submissionSnapshot = await db
    .collection(VENDOR_SUBMISSIONS_COLLECTION)
    .doc(verification.vendorSubmissionId)
    .get();
  if (!submissionSnapshot.exists) return fallback;

  const data = submissionSnapshot.data();
  if (data?.status !== 'approved') return fallback;

  // SEC-22 (D1): a superseded, revoked or malformed link falls back to the generic message. No
  // record means a link emailed before link tracking, which is accepted.
  const linkUse = decideStandLinkUse({
    tokenNonce: verification.nonce,
    record: data?.standPaymentLink,
  });
  if (!linkUse.ok) return fallback;

  const standOrderSnapshot = await db
    .collection(VENDOR_STAND_ORDERS_COLLECTION)
    .doc(verification.vendorSubmissionId)
    .get();
  const standOrder = standOrderSnapshot.data();
  if (standOrderSnapshot.exists && standOrder?.status === 'paid') {
    return { ...fallback, paid: true };
  }

  const now = new Date();
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  const showWindow = lookupShowWindow(NATIONAL_SHOW_ID);
  const cutoffIso = showWindow ? deriveVendorStandEarlyBirdCutoffIso(showWindow.startDate) : null;
  // The same function the initiate route charges from, so what is shown is what is charged. A
  // legacy record with no stored size ('size-required') keeps the size choice; any other refusal
  // shows no order and no pay button.
  const charge = resolveVendorOrderCharge({
    submission: data ?? {},
    requestedBoothSize: null,
    now,
    cutoffIso,
  });
  return {
    usable: true,
    paid: false,
    businessName: (data?.businessName as string | undefined) ?? '',
    registeredBoothSize: registeredBoothSizeFromStored(data?.boothSize),
    prices: buildVendorStandPriceQuotes(now, cutoffIso),
    order: charge.ok ? { lines: charge.lines, totalCents: charge.totalCents } : null,
    orderBySize:
      !charge.ok && charge.reason === 'size-required'
        ? resolveVendorOrdersBySize({ submission: data ?? {}, now, cutoffIso })
        : null,
    orderRefused: !charge.ok && charge.reason !== 'size-required',
    // The gateway reported Pending, or a fresh attempt is still inside the 30 minute window
    // (SEC-22, D2): the pending notice shows instead of a form that initiate would refuse.
    awaitingConfirmation:
      (standOrder?.status === 'pending' && isPendingPaymentHoldActive(standOrder.gatewayPending)) ||
      isStandAttemptInFlight(standOrder, now),
  };
}

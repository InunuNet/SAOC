// Server-only data for the admin dashboard and the sidebar pending badge. Counts use
// Firestore count() aggregations, never full-collection reads. A failed count degrades to
// null (the card shows an em dash, the badge hides) instead of taking the whole shell down.
import { getFirestore, type Firestore, type Query } from 'firebase-admin/firestore';

import { isNewsletterAvailable } from '@/lib/admin-nav-config';
import { formRecordVisibleIn, type DeployEnv } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { countSubscribedSubscribers } from '@/lib/newsletter-store';
import { ORDERS_COLLECTION } from '@/lib/orders';
import { serializeVendorApplication } from '@/lib/firestore-serialization';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import type { OrderStatus, VendorApplication } from '@/types/index';

const TICKETS_COLLECTION = 'tickets';
const NEWSLETTER_SUBSCRIBERS_COLLECTION = 'newsletterSubscribers';
const NEEDS_ATTENTION_LIMIT = 5;

export interface PendingApplicationSummary {
  id: string;
  businessName: string;
  submittedAt: Date;
}

export interface DashboardData {
  ticketsSold: number | null;
  orders: number | null;
  pendingApplications: number | null;
  vendorsApproved: number | null;
  newsletterSubscribers: number | null;
  needsAttention: PendingApplicationSummary[];
  generatedAt: Date;
}

const ISSUED_IN_TEST_MODE_FIELD = 'issuedInTestMode';
const DEPLOY_ENV_FIELD = 'deployEnv';

/**
 * Count of the payment records (tickets, orders) of ONE environment, never a mix (split F5).
 * The one rule (lib/deploy-env.ts paymentRecordVisibleIn): live is exactly the records stamped
 * `issuedInTestMode == false`; beta and local are the rest of `base` (true, missing or malformed),
 * so beta is all minus live. Equality filters only: no composite index.
 */
async function paymentCountOf(label: string, env: DeployEnv, base: Query): Promise<number | null> {
  return liveOrRestCountOf(label, env, base, ISSUED_IN_TEST_MODE_FIELD, false);
}

/**
 * Count of the form records (applications, subscribers) of ONE environment (split F5). The one
 * rule (formRecordVisibleIn): live is exactly the records stamped `deployEnv == 'live'`; beta and
 * local are the rest of `base` (no stamp, a beta stamp or a malformed stamp), all minus live.
 */
async function formCountOf(label: string, env: DeployEnv, base: Query): Promise<number | null> {
  return liveOrRestCountOf(label, env, base, DEPLOY_ENV_FIELD, 'live');
}

async function liveOrRestCountOf(
  label: string,
  env: DeployEnv,
  base: Query,
  field: string,
  liveValue: boolean | string,
): Promise<number | null> {
  if (env === 'unknown') return 0;
  const live = await countOf(`${label}-live`, base.where(field, '==', liveValue));
  if (env === 'live') return live;
  const all = await countOf(label, base);
  return live === null || all === null ? null : all - live;
}

/**
 * Live counts by equality (its records sit only at `live-` ids). Beta and local count the very
 * rows the subscriber list shows, so the dashboard and the list never disagree.
 */
async function newsletterCountOf(env: DeployEnv, db: Firestore): Promise<number | null> {
  if (env === 'live') {
    return formCountOf(
      'newsletter-subscribers',
      env,
      db.collection(NEWSLETTER_SUBSCRIBERS_COLLECTION).where('status', '==', 'subscribed'),
    );
  }
  if (env === 'unknown') return 0;
  try {
    return await countSubscribedSubscribers(env);
  } catch (error) {
    console.error('[admin-dashboard] count failed', {
      operation: 'newsletter-subscribers',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

async function countOf(label: string, query: Query): Promise<number | null> {
  try {
    const snapshot = await query.count().get();
    return snapshot.data().count;
  } catch (error) {
    console.error('[admin-dashboard] count failed', {
      operation: label,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

export async function fetchPendingApplicationCount(env: DeployEnv): Promise<number | null> {
  const db = getFirestore(initAdmin());
  return formCountOf(
    'pending-applications',
    env,
    db.collection(VENDOR_APPLICATIONS_COLLECTION).where('status', '==', 'pending'),
  );
}

/** The 5 oldest pending applications, ordered in memory: the pending set is small, and this
 *  avoids a (status, submittedAt) composite index. */
async function fetchNeedsAttention(env: DeployEnv): Promise<PendingApplicationSummary[]> {
  try {
    const db = getFirestore(initAdmin());
    const snapshot = await db
      .collection(VENDOR_APPLICATIONS_COLLECTION)
      .where('status', '==', 'pending')
      .get();
    return snapshot.docs
      .filter((doc) => formRecordVisibleIn(env, doc.data()[DEPLOY_ENV_FIELD]))
      .map((doc): VendorApplication => serializeVendorApplication(doc.id, doc.data()))
      .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime())
      .slice(0, NEEDS_ATTENTION_LIMIT)
      .map((app) => ({ id: app.id, businessName: app.businessName, submittedAt: app.submittedAt }));
  } catch (error) {
    console.error('[admin-dashboard] needs-attention query failed', {
      operation: 'needs-attention',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return [];
  }
}

export async function fetchDashboardData(
  ordersStatus: OrderStatus,
  env: DeployEnv,
): Promise<DashboardData> {
  const db = getFirestore(initAdmin());
  const [ticketsSold, orders, pendingApplications, vendorsApproved, newsletterSubscribers, needsAttention] =
    await Promise.all([
      paymentCountOf(
        'tickets-sold',
        env,
        db.collection(TICKETS_COLLECTION).where('status', 'in', ['paid', 'checked-in']),
      ),
      paymentCountOf(
        'orders',
        env,
        db.collection(ORDERS_COLLECTION).where('status', '==', ordersStatus),
      ),
      fetchPendingApplicationCount(env),
      formCountOf(
        'vendors-approved',
        env,
        db.collection(VENDOR_APPLICATIONS_COLLECTION).where('status', '==', 'approved'),
      ),
      isNewsletterAvailable()
        ? newsletterCountOf(env, db)
        : Promise.resolve(null),
      fetchNeedsAttention(env),
    ]);

  return {
    ticketsSold,
    orders,
    pendingApplications,
    vendorsApproved,
    newsletterSubscribers,
    needsAttention,
    generatedAt: new Date(),
  };
}

export async function fetchCheckedInCount(env: DeployEnv): Promise<number | null> {
  const db = getFirestore(initAdmin());
  return paymentCountOf(
    'checked-in',
    env,
    db.collection(TICKETS_COLLECTION).where('status', '==', 'checked-in'),
  );
}

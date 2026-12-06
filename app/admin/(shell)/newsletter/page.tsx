import { PageHeader, PageShell } from '@/components/admin/PageHeader';
import { BUTTON_SECONDARY } from '@/components/admin/tokens';
import { NewsletterSubscribersTable, type SubscriberRow } from '@/components/admin/NewsletterSubscribersTable';
import { requireAdminPage, strictCapabilityAllowed } from '@/lib/admin-page-guard';
import { NEWSLETTER_COPY } from '@/lib/newsletter-copy';
import {
  listCounts,
  NEWSLETTER_LIST_FILTERS,
  NEWSLETTER_STATUS_FILTERS,
  rowMatches,
  type NewsletterListFilter,
  type NewsletterStatusFilter,
} from '@/lib/newsletter-preferences';
import { listAllSubscribers } from '@/lib/newsletter-store';
import { requestHostContext } from '@/lib/request-deploy-env';

// Firestore must only be read at request time, never during the build (see the vendors page).
export const dynamic = 'force-dynamic';

type SearchParams = Promise<{ list?: string | string[]; status?: string | string[] }>;

// An unknown or repeated value falls back to the default view rather than erroring.
function pickFilter<T extends string>(value: string | string[] | undefined, allowed: readonly T[], fallback: T): T {
  const single = Array.isArray(value) ? value[0] : value;
  return allowed.find((candidate) => candidate === single) ?? fallback;
}

export default async function NewsletterAdminPage({ searchParams }: { searchParams: SearchParams }) {
  // Subscribers are buyer data: the page needs the buyer-export capability. The unsubscribe route
  // is strict (no legacy no-roles fallback), so the control is shown by that same strict check.
  const session = await requireAdminPage('export-buyer-data');
  const canManage = await strictCapabilityAllowed(session.decodedToken, 'export-buyer-data');
  const params = await searchParams;
  const list: NewsletterListFilter = pickFilter(params.list, NEWSLETTER_LIST_FILTERS, 'all');
  const status: NewsletterStatusFilter = pickFilter(params.status, NEWSLETTER_STATUS_FILTERS, 'all');

  const subscribers = await listAllSubscribers((await requestHostContext()).env);
  const sorted = [...subscribers].sort(
    (a, b) => (b.subscribedAt?.getTime() ?? 0) - (a.subscribedAt?.getTime() ?? 0),
  );
  const subscribedCount = sorted.filter((row) => row.status === 'subscribed').length;
  const rows: SubscriberRow[] = sorted
    .filter((row) => rowMatches(row, list, status))
    .map((row) => ({
      id: row.id,
      email: row.email,
      source: row.source,
      status: row.status,
      topics: row.topics,
      topicRemovals: row.topicRemovals.map((entry) => ({
        topic: entry.topic,
        removedAt: entry.removedAt ? entry.removedAt.toISOString() : null,
      })),
      restoreTopics: row.restoreTopics,
      subscribedAt: row.subscribedAt ? row.subscribedAt.toISOString() : null,
    }));
  const counts = `${subscribedCount} ${NEWSLETTER_COPY.adminCountSubscribed}, ${
    sorted.length - subscribedCount
  } ${NEWSLETTER_COPY.adminCountUnsubscribed}`;

  return (
    <PageShell>
      <PageHeader
        title={NEWSLETTER_COPY.adminHeading}
        subtitle={counts}
        actions={
          <>
            {status !== 'subscribed' ? (
              <p className="font-sans text-[13px] text-muted">{NEWSLETTER_COPY.adminExportHint}</p>
            ) : null}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- API download endpoint, full navigation intended (root catch-all makes the rule match every path) */}
            <a href={`/api/admin/newsletter/export-csv?list=${list}`} className={BUTTON_SECONDARY}>
              {NEWSLETTER_COPY.adminDownloadCsv}
            </a>
          </>
        }
      />
      <NewsletterSubscribersTable
        rows={rows}
        list={list}
        status={status}
        counts={listCounts(sorted, status)}
        canManage={canManage}
      />
    </PageShell>
  );
}

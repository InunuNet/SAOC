import { ANALYTICS_NOT_FOUND_ATTR, ANALYTICS_TEST_ATTR } from '@/lib/analytics';

type MarkerKind = 'not-found' | 'test';

const ATTRIBUTE_OF: Readonly<Record<MarkerKind, string>> = {
  'not-found': ANALYTICS_NOT_FOUND_ATTR,
  test: ANALYTICS_TEST_ATTR,
};

// Server-rendered flag the analytics client reads from the DOM (lib/analytics/browser.ts).
// - "not-found": every not-found page, so a typed path is reported as /[not-found], never as typed.
// - "test": a page that shows test or sandbox data, so the checkout funnel events stay silent.
export function AnalyticsMarker({ kind }: { kind: MarkerKind }) {
  const attribute = { [ATTRIBUTE_OF[kind]]: '' };
  return <span hidden aria-hidden="true" {...attribute} />;
}

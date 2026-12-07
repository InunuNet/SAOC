import { ANALYTICS_MARKER_ATTR, type AnalyticsMarker as MarkerKind } from '@/lib/analytics';

// Server-rendered flag the analytics gate reads from the DOM (GoogleAnalytics.tsx).
// - kind "allow": rendered by a dynamic page (event, society, archive year) only after its lookup
//   found the record, so a made-up slug that ends in a 404 never loads the tag.
// - kind "block": rendered by every not-found page, which loads nothing whatever the path.
export function AnalyticsMarker({ kind }: { kind: MarkerKind }) {
  const attribute = { [ANALYTICS_MARKER_ATTR]: kind };
  return <span hidden aria-hidden="true" {...attribute} />;
}

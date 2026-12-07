'use client';

import { useState } from 'react';

import { browserClientOptions } from '@/lib/analytics/browser';
import { createAnalyticsClient } from '@/lib/analytics/client';

// A client for event calls from public components. It only ever sends through the closed event
// schema, and does nothing off a live host, on a staff route, or when gtag is blocked or offline.
// Staff surfaces never import this: they send page views only (docs/analytics.md).
export function useAnalytics() {
  const [client] = useState(() => createAnalyticsClient(browserClientOptions()));
  return client;
}

// lib/request-site.ts
// Mission nos-site-split F1 — which site the current request is for, read from the request headers.
// Server-only (next/headers). The site comes from the same `hostContext` agreement rule proxy.ts
// uses (Host and every X-Forwarded-Host entry), so both agree. An unknown host reads as 'saoc' for
// rendering only; the proxy has already answered it with 401. Calling this makes a route dynamic.
import { headers } from 'next/headers';

import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import type { Site } from '@/lib/site-hosts';

export async function requestSite(): Promise<Site> {
  return hostContextOfHeaders(await headers()).site ?? 'saoc';
}

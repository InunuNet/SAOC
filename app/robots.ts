import type { MetadataRoute } from 'next';

import { originsFor, wallPolicy } from '@/lib/deploy-env';
import { requestHostContext } from '@/lib/request-deploy-env';

// Mission beta-password-wall F1 — force-dynamic, never statically generated: this must re-read
// SITE_PUBLIC_LAUNCH on every request, not bake in whatever value was present at build time.
// Per environment (live/beta split): `wallPolicy` decides. Beta, local and an unknown host are
// disallow-all always; live is disallow-all until SITE_PUBLIC_LAUNCH is exactly 'true', then open
// with its own sitemap (each site lists its own, nos-site-split F1).
export const dynamic = 'force-dynamic';

// AI / LLM crawlers explicitly welcomed to index SAOC content.
const AI_BOTS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-User',
  'PerplexityBot',
  'Google-Extended',
] as const;

// Non-public surfaces: admin, API and Studio are never crawl targets. /og stays crawlable: it serves every page's share-card image.
const PRIVATE_PATHS = ['/admin', '/api', '/studio'];

export default async function robots(): Promise<MetadataRoute.Robots> {
  const context = await requestHostContext();
  const policy = wallPolicy(context.env, process.env.SITE_PUBLIC_LAUNCH);
  if (policy.noindex || context.env === 'unknown' || context.site === null) {
    return {
      rules: [
        {
          userAgent: '*',
          disallow: '/',
        },
      ],
    };
  }

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: PRIVATE_PATHS,
      },
      ...AI_BOTS.map((userAgent) => ({
        userAgent,
        allow: '/',
        disallow: PRIVATE_PATHS,
      })),
      {
        // Bytespider ignores robots directives and violates site TOS — disallow.
        userAgent: 'Bytespider',
        disallow: '/',
      },
    ],
    // Each site lists its own sitemap (nos-site-split F1).
    sitemap: `${originsFor(context.env)[context.site]}/sitemap.xml`,
  };
}

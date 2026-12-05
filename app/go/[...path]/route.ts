import { NextResponse } from 'next/server';

import { resolveCrossSiteHop } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';

/**
 * The /go/{saoc|nos}/... cross-site hops. The proxy decides who may pass (wall, unknown host) and
 * lets a hop through; the redirect itself is made here because a redirect built in the proxy is
 * rewritten by Next to a bare path whenever its target origin equals the server's own origin
 * (resolve-routes.js relativises every proxy Location), which sent a visitor on the show host
 * who followed /go/saoc to "/" on the show site. A route handler's Location is sent as written.
 * The target comes only from the fixed origin table (`resolveCrossSiteHop`), never from a header.
 */
const PERMANENT_REDIRECT = 308;

export function GET(request: Request): Response {
  const url = new URL(request.url);
  const { env } = hostContextOfHeaders(request.headers);
  const hop = resolveCrossSiteHop(url.pathname, url.search, env);
  if (hop === null) return new NextResponse(null, { status: 404 });
  return new Response(null, { status: PERMANENT_REDIRECT, headers: { Location: hop } });
}

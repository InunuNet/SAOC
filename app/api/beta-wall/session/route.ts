// POST /api/beta-wall/session: turns a Firebase ID token into the beta pass cookie
// (docs/beta-password-wall.md, "Styled sign-in"). Beta hosts only. It never reads or sets the admin
// `session` cookie: passing the wall grants no admin right.

import { NextRequest, NextResponse } from 'next/server';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';

import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { readBodyCapped } from '@/lib/admin-session-body';
import { isBetaPassEligible } from '@/lib/beta-wall/eligibility';
import { BETA_PASS_TTL_MS, betaPassSetCookie, signBetaPass } from '@/lib/beta-wall/pass-cookie';
import { betaPassHost, isBetaWallPageAllowed } from '@/lib/beta-wall/policy';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { getSecret } from '@/lib/secrets';

const WALL_SECRET_KEY = 'BETA_WALL_SESSION_SECRET';
const MIN_SECRET_LENGTH = 32;

export async function POST(request: NextRequest) {
  const context = hostContextOfHeaders(request.headers);
  if (!isBetaWallPageAllowed(context) || context.site === null) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // Login CSRF: a sibling-host page could otherwise post an attacker's idToken and sign the
  // victim in as the attacker.
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const capped = await readBodyCapped(request);
  if (!capped.ok) {
    return capped.reason === 'too-large'
      ? NextResponse.json({ error: 'Request body too large' }, { status: 413 })
      : NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  let idToken: unknown;
  try {
    const parsed: unknown = JSON.parse(capped.text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }
    idToken = (parsed as { idToken?: unknown }).idToken; // object-checked above; idToken is checked next
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }
  if (typeof idToken !== 'string' || !idToken) {
    return NextResponse.json({ error: 'idToken is required' }, { status: 400 });
  }

  const secret = getSecret(WALL_SECRET_KEY);
  if (secret === undefined || secret.length < MIN_SECRET_LENGTH) {
    // The key name only, never a value.
    console.error('[beta-wall] session unavailable', { operation: 'mint pass', missing: WALL_SECRET_KEY });
    return NextResponse.json({ error: 'Unavailable' }, { status: 503 });
  }

  let decoded: DecodedIdToken;
  try {
    decoded = await getAuth(initAdmin()).verifyIdToken(idToken, true);
  } catch {
    return NextResponse.json({ error: 'Failed to sign in' }, { status: 401 });
  }

  if (!isBetaPassEligible(decoded)) {
    // Reason and uid stay in the server log; the body never says why, and no email is logged.
    console.warn('[beta-wall] refused', { operation: 'mint pass', uid: decoded.uid });
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const nowMs = Date.now();
  const pass = await signBetaPass(
    { u: decoded.uid, h: betaPassHost(context.site), iat: nowMs, exp: nowMs + BETA_PASS_TTL_MS },
    secret,
  );
  const response = NextResponse.json({ status: 'ok' }, { status: 200 });
  response.headers.append('Set-Cookie', betaPassSetCookie(pass));
  return response;
}

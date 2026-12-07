import { getSecret } from '@/lib/secrets';
import { NextRequest, NextResponse } from 'next/server';
import { isDeclaredLengthWithinLimit, readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getAuth } from 'firebase-admin/auth';
import { createClient } from '@sanity/client';

import { classifyRefusal, isAdminToken } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { rateLimitKeyFromHeaders } from '@/lib/client-ip';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import {
  buildEventSlug,
  hostSocietyExists,
  trimEventText,
  validateEventSubmission,
} from '@/lib/event-submission-guard';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore, scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import {
  PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS,
  PUBLIC_FORM_RATE_LIMIT_WINDOW_MS,
} from '@/lib/public-form-rate-limit';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import { sendEventSubmissionAdminNotice } from '@/lib/event-submission-admin-notice';
import { logFailureSafely } from '@/lib/safe-log';
import { projectId, dataset, apiVersion } from '@/sanity/env';

export const runtime = 'nodejs';

// Parameterised: the id is a GROQ parameter, never interpolated into the query string.
// Draft ids (`drafts.*`) are unpublished and must not count as a known society.
const SOCIETY_EXISTS_QUERY =
  'count(*[_type == "society" && _id == $id && !(_id in path("drafts.**"))]) > 0';

type SubmitBody = {
  title: string;
  kind: string;
  date: string;
  endDate?: string;
  venue: string;
  location: string;
  description: string;
  hostSocietyId?: string;
};

const attempts = createAttemptStore(PUBLIC_FORM_RATE_LIMIT_WINDOW_MS);

function tooManyAttempts(retryAfterSeconds: number): NextResponse {
  return NextResponse.json(
    { error: 'Too many attempts. Please try again later.' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
  );
}

// Cap on the request body: a declared Content-Length over it is refused up front, and the
// bytes actually read are counted as they stream in.
const MAX_BODY_BYTES = 32768;

export async function POST(req: NextRequest): Promise<NextResponse> {
  // The environment comes from the request host only; unknown writes and mails nothing.
  const formEnv = formEnvOfRequest(req.headers);
  if (!formEnv) return unknownEnvironmentResponse();
  if (!isDeclaredLengthWithinLimit(req.headers.get('content-length'), MAX_BODY_BYTES)) {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  // 1. Extract bearer token
  const authz = req.headers.get('authorization') ?? '';
  const token = authz.startsWith('Bearer ') ? authz.slice(7) : null;
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  // 2. Verify token (revocation checked) and require the shared admin gate
  let uid: string;
  try {
    initAdmin();
    const decoded = await getAuth().verifyIdToken(token, true);
    if (!isAdminToken(decoded)) {
      classifyRefusal(decoded);
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    // This route is admin-only (not a public form). It writes a Sanity draft, and there is no
    // content capability, so it needs view-admin-dashboard (manager and owner); a no-roles or
    // door-staff admin is refused.
    if (!(await adminHasCapability(decoded, 'view-admin-dashboard'))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    uid = decoded.uid;
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // 3. Rate limit per uid, before the body is parsed
  const durableUid = await consumeDurableRateLimit({
    scope: 'event-submit',
    key: uid,
    maxAttempts: PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: PUBLIC_FORM_RATE_LIMIT_WINDOW_MS,
  });
  if (durableUid.state === 'denied') return tooManyAttempts(durableUid.retryAfterSeconds);
  const limit = consumeRateLimit(
    { now: new Date(), ...scopeAttemptsToRequest(attempts) },
    `event-submit:${uid}`,
    PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS,
    PUBLIC_FORM_RATE_LIMIT_WINDOW_MS,
  );
  if (!limit.allowed) return tooManyAttempts(limit.retryAfterSeconds);

  // 4. Parse + validate body
  const parsed = await readJsonBodyWithinLimit(req, MAX_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.reason === 'too-large'
      ? NextResponse.json({ error: 'Request body too large.' }, { status: 413 })
      : NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }
  const raw = parsed.value;

  const validation = validateEventSubmission(raw, new Date());
  if (!validation.ok) {
    return NextResponse.json(
      { error: validation.error, field: validation.field },
      { status: 400 },
    );
  }
  const body = raw as SubmitBody; // validateEventSubmission() checked every field's type above
  const { kind, date, endDate, location, hostSocietyId } = body;
  const { title, venue, description } = trimEventText(body);

  // 4a. Rate limit per client IP: uids are free to mint, so the per-uid limit above does not
  // bound a caller who registers new accounts. Only a verified submitter with a valid body
  // counts, so unauthenticated or malformed requests cannot use up the allowance of real users
  // behind a shared address.
  const ip = rateLimitKeyFromHeaders(req.headers);
  const durableIp = await consumeDurableRateLimit({
    scope: 'event-submit-ip',
    key: ip ?? 'unknown',
    maxAttempts: PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: PUBLIC_FORM_RATE_LIMIT_WINDOW_MS,
  });
  if (durableIp.state === 'denied') return tooManyAttempts(durableIp.retryAfterSeconds);
  const ipLimit = consumeRateLimit(
    { now: new Date(), ...scopeAttemptsToRequest(attempts) },
    `event-submit-ip:${ip ?? 'unknown'}`,
    PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS,
    PUBLIC_FORM_RATE_LIMIT_WINDOW_MS,
  );
  if (!ipLimit.allowed) return tooManyAttempts(ipLimit.retryAfterSeconds);

  // 5. Build write client
  const sanityToken = getSecret('SANITY_API_TOKEN');
  if (!projectId || !sanityToken) {
    return NextResponse.json({ error: 'CMS not configured' }, { status: 500 });
  }
  const writeClient = createClient({
    projectId,
    dataset,
    apiVersion,
    token: sanityToken,
    useCdn: false,
  });

  // An empty id means no host society, exactly as the draft below treats it.
  if (hostSocietyId) {
    const societyExists = await hostSocietyExists(hostSocietyId, async (id) =>
      writeClient.fetch<boolean>(SOCIETY_EXISTS_QUERY, { id }),
    );
    if (!societyExists) {
      return NextResponse.json(
        { error: 'Unknown host society', field: 'hostSocietyId' },
        { status: 400 },
      );
    }
  }

  // 6. Compute slug + draft id
  const id = `drafts.societyEvent-${crypto.randomUUID()}`;
  const slug = buildEventSlug(title, date, id);

  // 7. Create draft
  const doc: { _id: string; _type: string; [key: string]: unknown } = {
    _id: id,
    _type: 'societyEvent',
    title,
    slug: { _type: 'slug', current: slug },
    date,
    ...(endDate ? { endDate } : {}),
    kind,
    description,
    venue,
    location,
    isFeatured: false,
    ...(hostSocietyId
      ? { hostSociety: { _type: 'reference', _ref: hostSocietyId } }
      : {}),
    submittedByUid: uid,
    // Environment stamp (split F5). Like submittedByUid it is not declared in the Studio schema.
    deployEnv: formEnv.deployEnv,
  };

  try {
    await writeClient.createIfNotExists(doc);
  } catch {
    return NextResponse.json({ error: 'Failed to create draft' }, { status: 500 });
  }

  // 8. Notify admins (non-blocking: a failure never changes the response)
  await deliverConfirmationEmailAfterCommit(
    () =>
      sendEventSubmissionAdminNotice({
        eventDraftId: id,
        title,
        kind,
        date,
        endDate: endDate ?? null,
        venue,
        location,
        description,
        hostSocietyId: hostSocietyId ?? null,
        submittedByUid: uid,
        submittedAt: new Date(),
        env: formEnv.env,
      }),
    (error) => logFailureSafely('[events/submit] admin notice failed (non-fatal)', error),
  );

  // 9. Respond 201
  return NextResponse.json({ id, slug }, { status: 201 });
}

import { NextRequest, NextResponse } from 'next/server';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getFirestore } from 'firebase-admin/firestore';

import { NEWSLETTER_COPY } from '@/components/chrome/newsletter-copy';
import { initAdmin } from '@/lib/firebase-admin';
import {
  handleNewsletterUnsubscribeByEmail,
  NEWSLETTER_MIN_SUCCESS_RESPONSE_MS,
} from '@/lib/newsletter-handler';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { legacyBetaSubscriberId } from '@/lib/newsletter';
import { padToFloor, toNewsletterResponse } from '@/lib/newsletter-http';
import { scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import { sharedNewsletterAttempts, sharedNewsletterRateLimitKey } from '@/lib/newsletter-rate-shared';
import { newsletterTx, removeSubscriberTopicsAtIds } from '@/lib/newsletter-store';
import { requestSite } from '@/lib/request-site';

const HTTP_SERVER_ERROR = 500;
const HTTP_OK = 200;

function logError(message: string, context: Record<string, string>): void {
  console.error(`[newsletter/unsubscribe-email] ${message}`, context);
}

// Cap on the request body, counted as it streams in (the Content-Length header is not trusted).
const MAX_BODY_BYTES = 4096;

export async function POST(request: NextRequest) {
  // The environment comes from the request host only; unknown changes nothing.
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();
  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok && parsed.reason === 'too-large') {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  const body: unknown = parsed.ok ? parsed.value : null;
  const startedAt = Date.now();

  try {
    initAdmin();
    // Which newsletter to leave comes from the host the form was served on, never from the body.
    const site = await requestSite();
    const requestAttempts = scopeAttemptsToRequest(sharedNewsletterAttempts());
    const rateLimitKey = sharedNewsletterRateLimitKey(request);
    const result = await getFirestore().runTransaction((tx) => {
      const ntx = newsletterTx(tx);
      return handleNewsletterUnsubscribeByEmail(
        { body, site, rateLimitKey, env: formEnv.deployEnv },
        {
          now: new Date(),
          getPriorAttempts: requestAttempts.getPriorAttempts,
          recordAttempt: requestAttempts.recordAttempt,
          removeTopicByEmailId: async (id, topic, now) => {
            const audit = { via: 'self-service-form', by: null, now } as const;
            // A beta address an older build stored at the bare hash is still beta's. Both reads
            // happen before either write; live never touches the bare id.
            const legacyId = legacyBetaSubscriberId(id);
            const ids = legacyId === null ? [id] : [id, legacyId];
            await removeSubscriberTopicsAtIds(ids, [topic], audit, ntx, formEnv.env);
          },
          logError,
        },
      );
    });
    // Subscribed, unknown, already-unsubscribed and honeypot answers all wait out the same floor.
    if (result.status === HTTP_OK) await padToFloor(startedAt, NEWSLETTER_MIN_SUCCESS_RESPONSE_MS);
    return toNewsletterResponse(result);
  } catch (error) {
    logError('unexpected failure', {
      operation: 'unsubscribe-email',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json({ error: NEWSLETTER_COPY.genericError }, { status: HTTP_SERVER_ERROR });
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getFirestore } from 'firebase-admin/firestore';

import { NEWSLETTER_COPY } from '@/components/chrome/newsletter-copy';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { initAdmin } from '@/lib/firebase-admin';
import { generateUnsubscribeToken } from '@/lib/newsletter';
import {
  handleNewsletterSubscribe,
  NEWSLETTER_MIN_SUCCESS_RESPONSE_MS,
  NEWSLETTER_RATE_LIMIT_MAX_ATTEMPTS,
  NEWSLETTER_RATE_LIMIT_WINDOW_MS,
} from '@/lib/newsletter-handler';
import { padToFloor, toNewsletterResponse } from '@/lib/newsletter-http';
import { scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import { sharedNewsletterAttempts, sharedNewsletterRateLimitKey } from '@/lib/newsletter-rate-shared';
import {
  newsletterTx,
  resolveSubscriber,
  subscriberRef,
  toSubscriberDoc,
} from '@/lib/newsletter-store';

const HTTP_SERVER_ERROR = 500;
const HTTP_OK = 200;

function logError(message: string, context: Record<string, string>): void {
  console.error(`[newsletter/subscribe] ${message}`, context);
}

// Cap on the request body, counted as it streams in (the Content-Length header is not trusted).
const MAX_BODY_BYTES = 4096;

export async function POST(request: NextRequest) {
  // The environment comes from the request host only; unknown writes nothing.
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();
  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok && parsed.reason === 'too-large') {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  const body: unknown = parsed.ok ? parsed.value : null;
  const rateLimitKey = sharedNewsletterRateLimitKey(request);

  const durable = await consumeDurableRateLimit({
    scope: 'newsletter-subscribe',
    key: rateLimitKey,
    maxAttempts: NEWSLETTER_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: NEWSLETTER_RATE_LIMIT_WINDOW_MS,
  });
  if (durable.state === 'denied') {
    return NextResponse.json(
      { error: NEWSLETTER_COPY.rateLimited },
      { status: 429, headers: { 'Retry-After': String(durable.retryAfterSeconds) } },
    );
  }

  const startedAt = Date.now();
  const requestAttempts = scopeAttemptsToRequest(sharedNewsletterAttempts());
  try {
    initAdmin();
    // The read-decide-write runs inside one transaction so two concurrent submits of the same
    // address cannot both create a document with a different unsubscribe token.
    const result = await getFirestore().runTransaction((tx) => {
      // One id per address per environment (live `live-` hash, beta/local the bare hash); the
      // store's resolver reads it and blocks a record of another stamp. Reset per attempt.
      const ntx = newsletterTx(tx);
      let writeId: string | null = null;
      // A record already at this environment's own id but of another stamp is left alone.
      let blocked = false;
      return handleNewsletterSubscribe(
        { body, rateLimitKey, env: formEnv.deployEnv },
        {
          now: new Date(),
          getPriorAttempts: requestAttempts.getPriorAttempts,
          recordAttempt: requestAttempts.recordAttempt,
          getSubscriber: async (id) => {
            const resolved = await resolveSubscriber(ntx, id, formEnv.env);
            writeId = resolved.id;
            blocked = resolved.blocked;
            return resolved.data === null ? null : toSubscriberDoc(resolved.data);
          },
          writeSubscriber: async (id, doc) => {
            if (blocked) return;
            tx.set(subscriberRef(writeId ?? id), { ...doc, deployEnv: formEnv.deployEnv });
          },
          generateToken: generateUnsubscribeToken,
          logError,
        },
      );
    });
    if (result.status === HTTP_OK) await padToFloor(startedAt, NEWSLETTER_MIN_SUCCESS_RESPONSE_MS);
    return toNewsletterResponse(result);
  } catch (error) {
    logError('transaction failed', {
      operation: 'subscribe',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json({ error: NEWSLETTER_COPY.genericError }, { status: HTTP_SERVER_ERROR });
  }
}

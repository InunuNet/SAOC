import { NextRequest, NextResponse } from 'next/server';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getFirestore } from 'firebase-admin/firestore';

import { NEWSLETTER_COPY } from '@/components/chrome/newsletter-copy';
import { formEnvOfRequest, formWriteMayReplace, unknownEnvironmentResponse } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import { generateUnsubscribeToken } from '@/lib/newsletter';
import {
  handleNewsletterSubscribe,
  NEWSLETTER_MIN_SUCCESS_RESPONSE_MS,
} from '@/lib/newsletter-handler';
import { padToFloor, toNewsletterResponse } from '@/lib/newsletter-http';
import { scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import { sharedNewsletterAttempts, sharedNewsletterRateLimitKey } from '@/lib/newsletter-rate-shared';
import { subscriberRef, toSubscriberDoc } from '@/lib/newsletter-store';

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

  const startedAt = Date.now();
  const requestAttempts = scopeAttemptsToRequest(sharedNewsletterAttempts());
  try {
    initAdmin();
    // The read-decide-write runs inside one transaction so two concurrent submits of the same
    // address cannot both create a document with a different unsubscribe token.
    const result = await getFirestore().runTransaction((tx) => {
      // Set when the address already belongs to a record this request may not touch (a live
      // subscriber met from beta). The handler then answers as it does for a duplicate and the
      // write below is skipped, so the live record keeps its stamp and its data. Reset per
      // transaction attempt, since Firestore may retry the callback.
      let foreignRecord = false;
      return handleNewsletterSubscribe(
        { body, rateLimitKey },
        {
          now: new Date(),
          getPriorAttempts: requestAttempts.getPriorAttempts,
          recordAttempt: requestAttempts.recordAttempt,
          getSubscriber: async (id) => {
            const snapshot = await tx.get(subscriberRef(id));
            foreignRecord =
              snapshot.exists && !formWriteMayReplace(formEnv.deployEnv, snapshot.data()?.deployEnv);
            return snapshot.exists ? toSubscriberDoc(snapshot.data() ?? {}) : null;
          },
          writeSubscriber: async (id, doc) => {
            // The subscriber id is a hash of the email, so one address is one document. A beta
            // sign-up never changes a live record; a live sign-up may replace a beta one.
            if (foreignRecord) return;
            tx.set(subscriberRef(id), { ...doc, deployEnv: formEnv.deployEnv });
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

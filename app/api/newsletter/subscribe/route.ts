import { NextRequest, NextResponse } from 'next/server';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getFirestore } from 'firebase-admin/firestore';

import { NEWSLETTER_COPY } from '@/components/chrome/newsletter-copy';
import { envOfFormRecord, formRecordVisibleIn } from '@/lib/deploy-env';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import { generateUnsubscribeToken, legacyBetaSubscriberId } from '@/lib/newsletter';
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
      // The id the write lands on. Live and beta keep separate records (beta ids are prefixed),
      // so neither blocks the other. A beta address an older build stored at the bare hash is
      // still beta's and is updated in place; a beta record at the live id is rehearsal data
      // that a live sign-up replaces as if the address were new. Reset per transaction attempt,
      // since Firestore may retry the callback.
      let writeId: string | null = null;
      // A record with a stamp this build does not know is left alone by both environments.
      let unclassifiable = false;
      return handleNewsletterSubscribe(
        { body, rateLimitKey, env: formEnv.deployEnv },
        {
          now: new Date(),
          getPriorAttempts: requestAttempts.getPriorAttempts,
          recordAttempt: requestAttempts.recordAttempt,
          getSubscriber: async (id) => {
            writeId = id;
            unclassifiable = false;
            const own = await tx.get(subscriberRef(id));
            if (own.exists && formRecordVisibleIn(formEnv.env, own.data()?.deployEnv)) {
              return toSubscriberDoc(own.data() ?? {});
            }
            unclassifiable = own.exists && envOfFormRecord(own.data()?.deployEnv) === 'unknown';
            if (formEnv.deployEnv === 'live') return null;
            const legacyId = legacyBetaSubscriberId(id);
            if (legacyId === null) return null;
            const legacy = await tx.get(subscriberRef(legacyId));
            if (!legacy.exists || !formRecordVisibleIn(formEnv.env, legacy.data()?.deployEnv)) return null;
            writeId = legacyId;
            return toSubscriberDoc(legacy.data() ?? {});
          },
          writeSubscriber: async (id, doc) => {
            if (unclassifiable) return;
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

import { NextRequest, NextResponse } from 'next/server';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getFirestore } from 'firebase-admin/firestore';

import { NEWSLETTER_COPY } from '@/components/chrome/newsletter-copy';
import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import {
  handleNewsletterPreferences,
  NEWSLETTER_RATE_LIMIT_WINDOW_MS,
} from '@/lib/newsletter-handler';
import { toNewsletterResponse } from '@/lib/newsletter-http';
import {
  createAttemptStore,
  scopeAttemptsToRequest,
} from '@/lib/newsletter-rate-store';
import {
  addRecordTopics,
  findSubscriberByToken,
  newsletterTx,
  removeRecordTopics,
  restoreRecord,
} from '@/lib/newsletter-store';

const HTTP_SERVER_ERROR = 500;

const attempts = createAttemptStore(NEWSLETTER_RATE_LIMIT_WINDOW_MS);

function logError(message: string, context: Record<string, string>): void {
  console.error(`[newsletter/preferences] ${message}`, context);
}

function rateLimitKeyFor(request: NextRequest): string {
  const ip = rateLimitKeyOrUnknown(request.headers, 'newsletter-preferences');
  return `newsletter-preferences:${ip}`;
}

// Cap on the request body, counted as it streams in (the Content-Length header is not trusted).
const MAX_BODY_BYTES = 4096;

export async function POST(request: NextRequest) {
  // First statement: an unknown host is refused before the body is read, before initAdmin and
  // before any transaction. Token links stay environment-blind between known environments only.
  if (!formEnvOfRequest(request.headers)) return unknownEnvironmentResponse();
  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok && parsed.reason === 'too-large') {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  const body: unknown = parsed.ok ? parsed.value : null;

  try {
    initAdmin();
    const requestAttempts = scopeAttemptsToRequest(attempts);
    const rateLimitKey = rateLimitKeyFor(request);
    // The lookup and every change to the address share one transaction: the bearer link is read
    // once and each patch is layered over that read (see NewsletterTx).
    const result = await getFirestore().runTransaction((tx) => {
      const ntx = newsletterTx(tx);
      // A link acts on the record it was issued for, by that record's own id.
      return handleNewsletterPreferences(
        { body, rateLimitKey },
        {
          now: new Date(),
          getPriorAttempts: requestAttempts.getPriorAttempts,
          recordAttempt: requestAttempts.recordAttempt,
          findByToken: (token) => findSubscriberByToken(token, ntx),
          removeTopics: (id, topics, now) =>
            removeRecordTopics(id, topics, { via: 'link', by: null, now }, ntx),
          addTopics: (id, topics) => addRecordTopics(id, topics, ntx),
          restore: (id) => restoreRecord(id, ntx),
          logError,
        },
      );
    });
    return toNewsletterResponse(result);
  } catch (error) {
    logError('unexpected failure', {
      operation: 'preferences',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json({ error: NEWSLETTER_COPY.genericError }, { status: HTTP_SERVER_ERROR });
  }
}

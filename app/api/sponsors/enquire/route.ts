import { NextRequest, NextResponse } from 'next/server';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { createBudgetedMailer } from '@/lib/courtesy-mail-budget';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { formEnvOfRequest, unknownEnvironmentResponse, type KnownFormEnv } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import { createAttemptStore, scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import { siteForHost } from '@/lib/site-hosts';
import { sendSponsorEnquiryAdminNotice } from '@/lib/sponsor-enquiry-admin-notice';
import { sendSponsorEnquiryConfirmationEmail } from '@/lib/sponsor-enquiry-confirmation';
import {
  handleSponsorEnquiry,
  SPONSOR_ENQUIRY_RATE_LIMIT_MAX_ATTEMPTS,
  SPONSOR_ENQUIRY_RATE_LIMIT_WINDOW_MS,
  type SponsorEnquiryHandlerResult,
} from '@/lib/sponsor-enquiry-handler';
import { SPONSOR_ENQUIRY_COLLECTION, type SponsorEnquiryDoc } from '@/lib/sponsor-enquiry';

const HTTP_SERVER_ERROR = 500;

const attempts = createAttemptStore(SPONSOR_ENQUIRY_RATE_LIMIT_WINDOW_MS);

function logError(message: string, context: Record<string, string>): void {
  console.error(`[sponsors/enquire] ${message}`, context);
}

function toResponse(result: SponsorEnquiryHandlerResult): NextResponse {
  const headers: Record<string, string> = {};
  if (result.retryAfterSeconds !== undefined) {
    headers['Retry-After'] = String(result.retryAfterSeconds);
  }
  return NextResponse.json(result.body, { status: result.status, headers });
}

async function writeEnquiry(doc: SponsorEnquiryDoc, formEnv: KnownFormEnv): Promise<string> {
  const db = getFirestore(initAdmin());
  const ref = await db
    .collection(SPONSOR_ENQUIRY_COLLECTION)
    .add({ ...doc, deployEnv: formEnv.deployEnv, submittedAt: Timestamp.fromDate(doc.submittedAt) });
  return ref.id;
}

// Each email is isolated on its own: one failing never stops the other, and neither reaches the
// response. Only the error name is logged, a mailer message can embed an address.
async function notify(id: string, doc: SponsorEnquiryDoc, formEnv: KnownFormEnv): Promise<void> {
  const onError = (operation: string) => (error: unknown) =>
    logError('notification failed', {
      operation,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
  await Promise.all([
    deliverConfirmationEmailAfterCommit(
      () =>
        sendSponsorEnquiryAdminNotice(
          { enquiryId: id, doc, env: formEnv.env },
          { mailer: createBudgetedMailer(formEnv.env, 'adminNotice') },
        ),
      onError('admin-notice'),
    ),
    deliverConfirmationEmailAfterCommit(
      () =>
        sendSponsorEnquiryConfirmationEmail(
          {
            contactName: doc.contactName,
            email: doc.email,
            site: doc.source,
            env: formEnv.env,
          },
          { mailer: createBudgetedMailer(formEnv.env, 'courtesy') },
        ),
      onError('acknowledgement'),
    ),
  ]);
}

// Cap on the request body, counted as it streams in (the Content-Length header is not trusted).
const MAX_BODY_BYTES = 32768;

export async function POST(request: NextRequest) {
  // The environment comes from the request host only; unknown writes and mails nothing.
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();
  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok && parsed.reason === 'too-large') {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  const body: unknown = parsed.ok ? parsed.value : null;
  const malformed = !parsed.ok;
  const ip = rateLimitKeyOrUnknown(request.headers, 'sponsor-enquiry');
  const requestAttempts = scopeAttemptsToRequest(attempts);
  // The site comes from the Host, never from the body: a spoofed host is not the NOS site.
  const site = siteForHost(request.headers.get('x-forwarded-host') ?? request.headers.get('host'));

  const durable = await consumeDurableRateLimit({
    scope: 'sponsor-enquiry',
    key: ip,
    maxAttempts: SPONSOR_ENQUIRY_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: SPONSOR_ENQUIRY_RATE_LIMIT_WINDOW_MS,
  });
  if (durable.state === 'denied') {
    return NextResponse.json(
      { error: 'Too many attempts. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(durable.retryAfterSeconds) } },
    );
  }

  try {
    const result = await handleSponsorEnquiry(
      { body, malformed, rateLimitKey: `sponsor-enquiry:${ip}`, site },
      {
        now: new Date(),
        getPriorAttempts: requestAttempts.getPriorAttempts,
        recordAttempt: requestAttempts.recordAttempt,
        writeEnquiry: (doc) => writeEnquiry(doc, formEnv),
        afterCommit: (id, doc) => notify(id, doc, formEnv),
        logError,
      },
    );
    return toResponse(result);
  } catch (error) {
    logError('unexpected failure', {
      operation: 'enquire',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json(
      { error: 'Failed to submit. Please try again.' },
      { status: HTTP_SERVER_ERROR },
    );
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { createBudgetedMailer } from '@/lib/courtesy-mail-budget';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { validateContactInput } from '@/lib/contact-input';
import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore, scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import {
  PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS,
  PUBLIC_FORM_RATE_LIMIT_WINDOW_MS,
} from '@/lib/public-form-rate-limit';
import { isDeclaredLengthWithinLimit, isHoneypotHit, readJsonBodyWithinLimit } from '@/lib/request-guards';
import { buildContactSubmissionDoc, sendContactAcknowledgement } from '@/lib/contact-submission';
import { siteForHost } from '@/lib/site-hosts';
import { deliverContactEmails } from '@/lib/contact-delivery';
import { sendContactSubmissionAdminNotice } from '@/lib/contact-submission-admin-notice';
import { logFailureSafely } from '@/lib/safe-log';

const HTTP_BAD_REQUEST = 400;
const HTTP_CREATED = 201;
const HTTP_TOO_MANY_REQUESTS = 429;

const attempts = createAttemptStore(PUBLIC_FORM_RATE_LIMIT_WINDOW_MS);

// Cap on the request body: a declared Content-Length over it is refused up front, and the
// bytes actually read are counted as they stream in.
const MAX_BODY_BYTES = 32768;

export async function POST(request: NextRequest) {
  // The environment comes from the request host only; unknown writes and mails nothing.
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();
  if (!isDeclaredLengthWithinLimit(request.headers.get('content-length'), MAX_BODY_BYTES)) {
    return NextResponse.json({ error: 'Request body too large.' }, { status: 413 });
  }
  const ip = rateLimitKeyOrUnknown(request.headers, 'contact');
  const durable = await consumeDurableRateLimit({
    scope: 'contact',
    key: ip,
    maxAttempts: PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: PUBLIC_FORM_RATE_LIMIT_WINDOW_MS,
  });
  if (durable.state === 'denied') {
    return NextResponse.json(
      { error: 'Too many attempts. Please try again later.' },
      { status: HTTP_TOO_MANY_REQUESTS, headers: { 'Retry-After': String(durable.retryAfterSeconds) } },
    );
  }
  const limit = consumeRateLimit(
    { now: new Date(), ...scopeAttemptsToRequest(attempts) },
    `contact:${ip}`,
    PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS,
    PUBLIC_FORM_RATE_LIMIT_WINDOW_MS,
  );
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many attempts. Please try again later.' },
      { status: HTTP_TOO_MANY_REQUESTS, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    );
  }

  try {
    const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
    if (!parsed.ok) {
    return parsed.reason === 'too-large'
      ? NextResponse.json({ error: 'Request body too large.' }, { status: 413 })
      : NextResponse.json({ error: 'Invalid request body.' }, { status: HTTP_BAD_REQUEST });
    }
    const body = parsed.value;

    // A bot filled the hidden field: answer as if it worked, store and send nothing.
    if (isHoneypotHit(body)) {
      return NextResponse.json({ success: true }, { status: HTTP_CREATED });
    }

    const validation = validateContactInput(body);
    if (!validation.ok) {
      return NextResponse.json({ error: validation.error }, { status: HTTP_BAD_REQUEST });
    }
    const { name, email, subject, message } = validation.value;

    initAdmin();
    const db = getFirestore();

    // The site comes from the request host, never from the body.
    const site = siteForHost(request.headers.get('x-forwarded-host') ?? request.headers.get('host'));
    const doc = buildContactSubmissionDoc({ name, email, subject, message }, site, new Date(), formEnv.deployEnv);

    const ref = await db
      .collection('contactSubmissions')
      .add({ ...doc, submittedAt: Timestamp.fromDate(doc.submittedAt) });

    await deliverContactEmails(doc, {
      sendAcknowledgement: async () => {
        const mailer = createBudgetedMailer(formEnv.env, 'courtesy');
        await sendContactAcknowledgement(
          { name: doc.name, email, subject: doc.subject, site, env: formEnv.env },
          { mailer },
        );
        return mailer.sentCount() === 0 ? 'skipped' : undefined;
      },
      sendAdminNotice: async () => {
        const mailer = createBudgetedMailer(formEnv.env, 'adminNotice');
        const outcome = await sendContactSubmissionAdminNotice(
          {
            submissionId: ref.id,
            name: doc.name,
            email: doc.email,
            subject: doc.subject,
            message: doc.message,
            submittedAt: doc.submittedAt,
            site,
            env: formEnv.env,
          },
          { mailer },
        );
        return outcome === 'sent' && mailer.sentCount() === 0 ? 'skipped' : outcome;
      },
      recordStatus: async (status) => {
        await ref.update({ emailDelivery: status });
      },
      logError: (label, context) => console.error(label, context),
    });

    return NextResponse.json({ success: true }, { status: HTTP_CREATED });
  } catch (error) {
    logFailureSafely('[contact/route] submit failed', error);
    return NextResponse.json(
      { error: 'Failed to submit. Please try again.' },
      { status: 500 }
    );
  }
}

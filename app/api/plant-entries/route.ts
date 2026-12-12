import { NextRequest } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { formEnvOfRequest, unknownEnvironmentResponse } from '@/lib/form-env';
import { initAdmin } from '@/lib/firebase-admin';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import { createBudgetedMailer } from '@/lib/courtesy-mail-budget';
import { consumeDurableRateLimit } from '@/lib/durable-rate-limit';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore } from '@/lib/newsletter-rate-store';
import { isPlantEntryOpen } from '@/lib/plant-entry';
import { sendPlantEntryAdminNoticeEmail } from '@/lib/plant-entry-admin-notice';
import { sendPlantEntryConfirmationEmail } from '@/lib/plant-entry-confirmation';
import { commitPlantEntry } from '@/lib/plant-entry-store';
import {
  PLANT_ENTRY_RATE_LIMIT_WINDOW_MS,
  handlePlantEntrySubmit,
} from '@/lib/plant-entry-submit';
import { isHoneypotHit } from '@/lib/request-guards';
import { logFailureSafely } from '@/lib/safe-log';

/**
 * POST /api/plant-entries: public, unauthenticated plant entry submission. All logic and the
 * guard order live in lib/plant-entry-submit.ts; this file wires the real collaborators. The
 * browser never supplies a code, an id, a status or a time: commitPlantEntry issues them in one
 * Firestore transaction.
 */

const attempts = createAttemptStore(PLANT_ENTRY_RATE_LIMIT_WINDOW_MS);

export async function POST(request: NextRequest): Promise<Response> {
  // The environment comes from the request host only; unknown writes and mails nothing.
  const formEnv = formEnvOfRequest(request.headers);
  if (!formEnv) return unknownEnvironmentResponse();
  return handlePlantEntrySubmit(request, {
    now: () => new Date(),
    attempts,
    isHoneypotHit,
    consumeDurableRateLimit,
    consumeRateLimit,
    isPlantEntryOpen,
    commitPlantEntry: (input, now, submissionToken, isOpen) => {
      initAdmin();
      return commitPlantEntry(getFirestore(), input, now, submissionToken, isOpen, formEnv.deployEnv);
    },
    deliverConfirmationEmailAfterCommit,
    // Over the daily budget the grower's entry is still stored and shown; only the mail is skipped.
    sendConfirmation: (input) =>
      sendPlantEntryConfirmationEmail(
        { ...input, env: formEnv.env },
        { mailer: createBudgetedMailer(formEnv.env, 'courtesy') },
      ),
    sendAdminNotice: (input) =>
      sendPlantEntryAdminNoticeEmail(
        { ...input, env: formEnv.env },
        { mailer: createBudgetedMailer(formEnv.env, 'adminNotice') },
      ),
    logFailure: logFailureSafely,
  });
}

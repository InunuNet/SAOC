import type { DeployEnv } from '@/lib/deploy-env';
import React from 'react';

import { mailerFor, FORMS_FROM_ADDRESS } from '@/lib/email';
import { resolveAdminNoticeRecipients, sendToAllRecipients } from '@/lib/admin-recipients';
import PlantEntryAdminNotice from '@/emails/PlantEntryAdminNotice';
import { PLANT_ENTRY_EMAIL_HEADING } from '@/lib/plant-entry-copy';

/**
 * Admin notice for a new plant entry. Recipients resolve only via resolveAdminNoticeRecipients,
 * never from the grower's own input. The notice carries the entry id (grower code) only. The one
 * log line is the vendor notice's non-PII warning for an empty recipient list.
 */

export interface PlantEntryAdminNoticeInput {
  /** Environment this mail belongs to (split F5): caps beta mail, picks the notice audience. */
  env: DeployEnv;
  growerCode: string;
}

export interface PlantEntryAdminNoticeMailer {
  send(args: { to: string; subject: string; react: React.ReactElement }): Promise<void>;
}

export interface SendPlantEntryAdminNoticeDeps {
  mailer?: PlantEntryAdminNoticeMailer;
}

export async function sendPlantEntryAdminNoticeEmail(
  input: PlantEntryAdminNoticeInput,
  deps: SendPlantEntryAdminNoticeDeps = {},
): Promise<void> {
  const mailer = deps.mailer ?? mailerFor(input.env);
  const recipients = resolveAdminNoticeRecipients('nos', [], { env: input.env });

  if (recipients.length === 0) {
    console.warn(
      '[plant-entry-admin-notice] ADMIN_EMAIL_ALLOWLIST resolved zero recipients — no admin notice sent.',
    );
    return;
  }

  const react = React.createElement(PlantEntryAdminNotice, { growerCode: input.growerCode });
  await sendToAllRecipients(recipients, (to) =>
    mailer.send({ to, subject: PLANT_ENTRY_EMAIL_HEADING, react, from: FORMS_FROM_ADDRESS }),
  );
}

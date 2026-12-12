import React from 'react';

import type { DeployEnv } from '@/lib/deploy-env';
import { sanitiseEchoedEmail, sanitiseEchoedLabel, sanitiseEchoedName } from '@/lib/email-echo-sanitise';
import { mailerFor, NOS_FORMS_FROM_ADDRESS } from '@/lib/email';
import PlantEntryConfirmation, {
  type PlantEntryConfirmationProps,
} from '@/emails/PlantEntryConfirmation';
import { PLANT_ENTRY_EMAIL_HEADING } from '@/lib/plant-entry-copy';

/**
 * The grower's copy of the form (her term 1), sent to the address entered and nowhere else.
 * Same injectable-mailer shape as lib/vendor-application-confirmation.ts. Contains no logging
 * call: name, cell and email are personal data and must never reach a log line.
 */

export type PlantEntryConfirmationInput = PlantEntryConfirmationProps & {
  /** Environment this mail belongs to (split F5): caps beta mail. */
  env: DeployEnv;
};

export interface PlantEntryConfirmationMailer {
  send(args: { to: string; subject: string; react: React.ReactElement }): Promise<void>;
}

export interface SendPlantEntryConfirmationDeps {
  mailer?: PlantEntryConfirmationMailer;
}

export async function sendPlantEntryConfirmationEmail(
  input: PlantEntryConfirmationInput,
  deps: SendPlantEntryConfirmationDeps = {},
): Promise<void> {
  const { env, ...props } = input;
  const mailer = deps.mailer ?? mailerFor(env);

  await mailer.send({
    to: input.email,
    subject: PLANT_ENTRY_EMAIL_HEADING,
    react: React.createElement(PlantEntryConfirmation, {
      ...props,
      name: sanitiseEchoedName(props.name),
      surname: sanitiseEchoedName(props.surname),
      // Shown in the body only; the To: address above stays exactly as stored.
      email: sanitiseEchoedEmail(props.email),
      societyName: sanitiseEchoedLabel(props.societyName),
      plants: props.plants.map((plant) => ({
        ...plant,
        classNumber: sanitiseEchoedLabel(plant.classNumber),
        plantName: sanitiseEchoedLabel(plant.plantName),
      })),
    }),
    from: NOS_FORMS_FROM_ADDRESS,
    site: 'nos',
  });
}

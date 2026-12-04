/**
 * The site origins a mail may link to (split F5). Every link in a mail comes from the
 * environment that sends it: the request's environment for a form mail, the ORDER's stamp for a
 * payment mail (the provider's notification can arrive on any host). There is no build-time
 * default: an unknown environment throws, and sendEmail would refuse it anyway.
 */
import { originsFor } from '@/lib/deploy-env';
import type { DeployEnv } from '@/lib/deploy-env';

export interface MailOrigins {
  saoc: string;
  nos: string;
}

export function mailOriginsFor(env: DeployEnv): MailOrigins {
  if (env === 'unknown') {
    throw new Error('mail origins: the environment is unknown, so no link can be built');
  }
  return originsFor(env);
}

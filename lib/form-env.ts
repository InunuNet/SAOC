/**
 * The environment of a public form write (split F5). It is taken from the request's host
 * headers through lib/request-deploy-env.ts, never from the body, a query parameter or any
 * client-supplied field. An unknown environment writes nothing and mails no one.
 */
import { NextResponse } from 'next/server';

import { envOfFormRecord, formRecordStamp } from '@/lib/deploy-env';
import type { DeployEnv, KnownEnv } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';

const HTTP_FORBIDDEN = 403;

export interface KnownFormEnv {
  env: KnownEnv;
  /** The value stored in the record's `deployEnv` field. */
  deployEnv: 'live' | 'beta';
}

/** Pure: narrows a resolved environment to a known one and derives the stored stamp. */
export function knownFormEnv(env: DeployEnv): KnownFormEnv | null {
  if (env === 'unknown') return null;
  return { env, deployEnv: formRecordStamp(env) };
}

/** Reads the environment from the request headers; null when it is unknown. */
export function formEnvOfRequest(headers: { get(name: string): string | null }): KnownFormEnv | null {
  return knownFormEnv(hostContextOfHeaders(headers).env);
}

/**
 * Whether a write stamped `stamp` may change or replace an EXISTING record whose own stamp is
 * `existingDeployEnv`. Used wherever a document id is derived from user input (a newsletter
 * address hash, a submission token): a beta write never changes or removes a live record, and
 * a record with a stamp this build does not know is left alone by both. A live write may
 * replace a beta record, which is rehearsal data. A record with no stamp is live.
 */
export function formWriteMayReplace(stamp: 'live' | 'beta', existingDeployEnv: unknown): boolean {
  const existing = envOfFormRecord(existingDeployEnv);
  if (existing === 'unknown') return false;
  return stamp === 'live' || existing === 'beta';
}

/** The refusal for an unknown environment. Reuses the shipped generic 'Forbidden' body. */
export function unknownEnvironmentResponse(): NextResponse {
  return NextResponse.json({ error: 'Forbidden' }, { status: HTTP_FORBIDDEN });
}

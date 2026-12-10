// Server-only: derives the draft key from the verified application. The key is a one-way hash,
// so the application id never reaches the browser. It carries no code generation: a reissued
// code must not orphan the vendor's draft.
import { createHash } from 'node:crypto';

const DRAFT_KEY_SEED = 'saoc-vendor-register-draft';
const DRAFT_KEY_HEX_LENGTH = 16;

export function vendorRegisterDraftKey(applicationId: string): string {
  return createHash('sha256')
    .update(`${DRAFT_KEY_SEED}:${applicationId}`)
    .digest('hex')
    .slice(0, DRAFT_KEY_HEX_LENGTH);
}

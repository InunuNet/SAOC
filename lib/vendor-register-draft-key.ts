// Server-only: derives the sessionStorage draft key from the verified application and the
// registration-code generation. The key is a one-way hash, so the application id never reaches
// the browser, and a new code generation starts a fresh draft.
import { createHash } from 'node:crypto';

const DRAFT_KEY_SEED = 'saoc-vendor-register-draft';
const DRAFT_KEY_HEX_LENGTH = 16;

export function vendorRegisterDraftKey(applicationId: string, generation: number): string {
  return createHash('sha256')
    .update(`${DRAFT_KEY_SEED}:${applicationId}:${generation}`)
    .digest('hex')
    .slice(0, DRAFT_KEY_HEX_LENGTH);
}

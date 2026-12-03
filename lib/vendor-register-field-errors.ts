import { humaniseFieldError } from '@/lib/vendor-register-response';

/**
 * Groups raw validator messages ("<fieldKey> is required ...") into one humanised sentence per
 * field key, first message wins. The sentence is exactly the one the error summary prints for
 * that message (humaniseFieldError), so a field and the summary never disagree. Same grouping
 * rule as vendorApplyErrorsByField() in lib/vendor-apply-form-validation.ts.
 */
export function vendorRegisterErrorsByKey(rawErrors: readonly string[]): Map<string, string> {
  const byKey = new Map<string, string>();
  for (const raw of rawErrors) {
    const key = raw.split(' ')[0];
    if (key !== '' && !byKey.has(key)) {
      byKey.set(key, humaniseFieldError(raw));
    }
  }
  return byKey;
}

import { formRecordVisibleIn } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';

/**
 * Whether a single form-collection record (vendor application, vendor submission, newsletter
 * subscriber, plant entry) is visible in the environment of this request. Same classifier the
 * admin list views use (formRecordVisibleIn), so a by-id route can never reach a record the
 * list would not show. An unknown environment sees nothing.
 */
export function formRecordVisibleToRequest(
  request: { headers: { get(name: string): string | null } },
  record: { deployEnv?: unknown } | undefined,
): boolean {
  const { env } = hostContextOfHeaders(request.headers);
  return formRecordVisibleIn(env, record?.deployEnv);
}

// Pure, import-light: builds the /admin/login redirect for a signed-out visitor so the page they
// asked for survives sign-in. The path comes from a request header the proxy sets, but it is
// still validated here: only a same-origin /admin path (never /admin/login) is ever carried.

import { safeNextPath } from './safe-next-path';

export const ADMIN_PATH_HEADER = 'x-saoc-admin-path';
export const ADMIN_LOGIN_PATH = '/admin/login';

const ADMIN_ROOT = '/admin';

function isCarriableAdminPath(path: string): boolean {
  const underAdmin = path === ADMIN_ROOT || path.startsWith(`${ADMIN_ROOT}/`);
  const isLogin = path === ADMIN_LOGIN_PATH || path.startsWith(`${ADMIN_LOGIN_PATH}/`);
  return underAdmin && !isLogin;
}

/** `/admin/login?next=<path>` when `requestedPath` is a safe /admin page, else bare login. */
export function adminLoginUrlFor(requestedPath: string | null | undefined): string {
  const safe = safeNextPath(requestedPath, '');
  if (safe === '' || !isCarriableAdminPath(safe)) return ADMIN_LOGIN_PATH;
  return `${ADMIN_LOGIN_PATH}?next=${encodeURIComponent(safe)}`;
}

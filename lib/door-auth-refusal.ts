// Pure, import-free: classifies a door check-in response so staff never see a bare 401/403.
// Ticket refusals (already_checked_in, not_show_day, wrong_day) carry their own `code` and are
// never touched here.

export const DOOR_PATH = '/admin/door';
export const DOOR_LOGIN_URL = `/admin/login?next=${encodeURIComponent(DOOR_PATH)}`;
export const DOOR_RELOAD_MESSAGE = "Couldn't check your access, please reload.";

export type DoorAuthOutcome = 'sign-in' | 'reload' | 'none';

const AUTH_CODE = 'not-authorized';

/** What the scanner should do with this response, given its status and parsed JSON body. */
export function classifyDoorResponse(status: number, body: unknown): DoorAuthOutcome {
  if (status === 401) return 'sign-in';
  if (status !== 403) return 'none';
  const code = body && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
  // A 403 with its own ticket code is a genuine refusal; no code, or the auth code, is access.
  return code === undefined || code === AUTH_CODE ? 'reload' : 'none';
}

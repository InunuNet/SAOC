/**
 * Round 2 BUG 23 -- reads an admin API response body without ever throwing. A non-JSON body
 * (a plain-text 401 from the beta wall, a gateway error page) or a JSON `null` / array counts
 * as no body, so the caller falls through to its own `!res.ok` branch instead of the generic
 * "failed to reach the server" catch.
 */
export async function readAdminResponseBody<T extends object = Record<string, never>>(
  res: Response,
): Promise<Partial<T>> {
  const parsed: unknown = await res.json().catch(() => null);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  // Cast: the shape of an admin API body is the caller's declared contract; every field is
  // read as optional, so a body that lacks one behaves like an absent field.
  return parsed as Partial<T>;
}

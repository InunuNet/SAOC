// lib/admin-json-body.ts
// One shared reader for admin request bodies (round 2, A-BUG 8): a body that is not a JSON
// object (unparseable, the literal `null`, an array or a scalar) is a 400, never a TypeError.

import { NextResponse } from 'next/server';

export const INVALID_ADMIN_BODY_ERROR = 'Invalid request body.';

export type AdminJsonBody =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; reason: 'unreadable' | 'not-an-object' };

export async function readAdminJsonObject(request: Request): Promise<AdminJsonBody> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'not-an-object' };
  }
  return { ok: true, body: parsed as Record<string, unknown> }; // object-checked above
}

/** The 400 the admin routes answer with when `readAdminJsonObject` refuses the body. */
export function invalidAdminBodyResponse(): NextResponse {
  return NextResponse.json({ error: INVALID_ADMIN_BODY_ERROR }, { status: 400 });
}

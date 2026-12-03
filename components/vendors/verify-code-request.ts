const GENERIC_ERROR_FALLBACK = 'Something went wrong. Please try again.';
const NETWORK_ERROR_MESSAGE = 'Failed to reach the server. Please try again.';

export type VerifyCodeResult = { ok: true } | { ok: false; message: string };

interface VerifyCodeRequest {
  businessName: string;
  codeId: string;
  fetchImpl: typeof fetch;
}

/** POSTs the business name and code; resolves to a result instead of throwing. */
export async function verifyVendorCode({
  businessName,
  codeId,
  fetchImpl,
}: VerifyCodeRequest): Promise<VerifyCodeResult> {
  try {
    const res = await fetchImpl('/api/vendors/register/verify-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ businessName, codeId }),
    });
    const body = (await res.json().catch(() => undefined)) as
      | { ok?: boolean; error?: string }
      | undefined;
    if (res.ok && body?.ok) return { ok: true };
    return { ok: false, message: body?.error ?? GENERIC_ERROR_FALLBACK };
  } catch {
    return { ok: false, message: NETWORK_ERROR_MESSAGE };
  }
}

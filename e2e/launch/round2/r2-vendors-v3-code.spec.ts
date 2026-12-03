// V3 (API half): registration code verification. Uses applications from V1, approved via the bridge.
import { expect, test } from '@playwright/test';

import { apiCall, ipHeaders, nosOrigin, recordResult, runId } from './r2-common';
import { bridgeAdmin, findRow, parse, withApi } from './r2-vendors';

const AREA = 'vendors';
const BASE = '/api/admin/vendors/applications';
const VERIFY = '/api/vendors/register/verify-code';
const LOCKOUT_ATTEMPTS = 10;

test.describe.configure({ mode: 'serial' });

interface Target { id: string; name: string; code: string }

async function target(needle: string, approve: boolean): Promise<Target> {
  let row = findRow((await bridgeAdmin('GET', BASE)).body, needle);
  if (!row) throw new Error(`no row ${needle}`);
  if (approve && row.status === 'pending') {
    await bridgeAdmin('POST', `${BASE}/${String(row.id)}/review`, { action: 'approve' });
    row = findRow((await bridgeAdmin('GET', BASE)).body, needle);
  }
  return { id: String(row?.id), name: String(row?.businessName), code: String(row?.registrationCodeId ?? '') };
}

function verify(group: string, body: unknown) {
  return withApi(async (api) => parse(await apiCall(api, 'POST', `${nosOrigin()}${VERIFY}`, {
    headers: { ...ipHeaders(group, runId()), 'content-type': 'application/json' },
    data: body,
  })));
}

function wrongCode(real: string): string {
  return String((Number(real) + 1) % 10000).padStart(4, '0');
}

test('V3-01 wrong code is a uniform 403, right code is 200 with an HttpOnly cookie and no token in body', async () => {
  const t = await target('e2e1203v2 S3', true);
  const wrong = await verify('v3-01', { businessName: t.name, codeId: wrongCode(t.code) });
  const unknown = await verify('v3-01b', { businessName: 'No Such Business Ltd', codeId: '1234' });
  const right = await verify('v3-01c', { businessName: t.name, codeId: t.code });
  const sameBody = wrong.text === unknown.text;
  const cookie = right.headers['set-cookie'] ?? '';
  const ok = wrong.status === 403 && unknown.status === 403 && sameBody && right.status === 200
    && /HttpOnly/i.test(cookie) && !/token|session/i.test(right.text);
  recordResult(AREA, { id: 'V3-01', verdict: ok ? 'PASS' : 'FAIL', note: `wrong ${wrong.status}, unknown ${unknown.status}, identical body ${sameBody}, right ${right.status}, cookie ${cookie.slice(0, 60)}, body ${right.text.slice(0, 80)}` });
  expect(ok).toBe(true);
});

test('V3-02 malformed bodies are 400, never a server error', async () => {
  const empty = await verify('v3-02', {});
  const numeric = await verify('v3-02b', { businessName: 5, codeId: 1234 });
  const ok = empty.status === 400 && numeric.status === 400;
  recordResult(AREA, { id: 'V3-02', verdict: ok ? 'PASS' : 'FAIL', note: `empty ${empty.status}, numeric ${numeric.status}` });
  expect(ok).toBe(true);
});

test('V3-03 ten wrong codes lock the application; the right code is then refused (uniform 403)', async () => {
  const t = await target('e2e1203v2 S2', true);
  const statuses: number[] = [];
  for (let i = 0; i < LOCKOUT_ATTEMPTS; i += 1) {
    statuses.push((await verify(`v3-03-${i}`, { businessName: t.name, codeId: wrongCode(t.code) })).status);
  }
  const right = await verify('v3-03-right', { businessName: t.name, codeId: t.code });
  const ok = statuses.every((s) => s === 403) && right.status === 403;
  recordResult(AREA, { id: 'V3-03', verdict: ok ? 'PASS' : 'FAIL', note: `wrong x10: ${statuses.join(',')}; right after lockout: ${right.status} ${right.text.slice(0, 100)} (lock clears in 15 min)` });
  expect(ok, 'locked application must refuse even the right code').toBe(true);
});

test('V3-04 after reissue the previous code stops working', async () => {
  const t = await target('e2e1203v2 S3', false);
  await bridgeAdmin('POST', `${BASE}/${t.id}/reissue-code`, {});
  const fresh = await target('e2e1203v2 S3', false);
  const old = t.code === fresh.code ? null : await verify('v3-04', { businessName: t.name, codeId: t.code });
  const neu = await verify('v3-04b', { businessName: t.name, codeId: fresh.code });
  const ok = old !== null && old.status === 403 && neu.status === 200;
  recordResult(AREA, { id: 'V3-04', verdict: ok ? 'PASS' : 'FAIL', note: `old ${old?.status ?? 'code unchanged by reissue'}, new ${neu.status}` });
  expect(ok).toBe(true);
});

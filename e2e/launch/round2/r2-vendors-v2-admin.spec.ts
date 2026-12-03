// V2: admin review states on vendor applications created by V1, driven through the admin bridge.
// Uses existing records only (no new applications). Approve/reissue send emails to the redirect.
import { expect, test } from '@playwright/test';

import { recordResult, runId } from './r2-common';
import { bridgeAdmin, findRow } from './r2-vendors';

const AREA = 'vendors';
const BASE = '/api/admin/vendors/applications';
const V1_RUN_IDS = ['e2e1203v2', 'e2e1203v3'];

test.describe.configure({ mode: 'serial' });

async function idOf(needle: string): Promise<string> {
  const list = await bridgeAdmin('GET', BASE);
  const row = findRow(list.body, needle);
  if (!row) throw new Error(`no application row mentioning ${needle}`);
  return String(row.id);
}

async function statusOf(id: string): Promise<string> {
  const list = await bridgeAdmin('GET', BASE);
  const row = findRow(list.body, id);
  return String(row?.status ?? 'missing');
}

function review(id: string, action: string) {
  return bridgeAdmin('POST', `${BASE}/${id}/review`, { action });
}

function note(label: string, ...parts: Array<{ status: number; body: unknown }>): string {
  return `${label}: ${parts.map((p) => `${p.status} ${JSON.stringify(p.body).slice(0, 110)}`).join(' | ')}`;
}

test('V2-01 unknown id and bad action', async () => {
  const missing = await review('doesNotExist000000000', 'approve');
  const id = await idOf(`${V1_RUN_IDS[0]} S3`);
  const bad = await review(id, 'explode');
  recordResult(AREA, { id: 'V2-01', verdict: missing.status === 404 && bad.status === 400 ? 'PASS' : 'FAIL', note: note('missing id / bad action', missing, bad) });
  expect(missing.status).toBe(404);
  expect(bad.status).toBe(400);
});

test('V2-02 decline, approve-while-declined, undo, approve, approve twice, decline approved', async () => {
  const id = await idOf(`${V1_RUN_IDS[0]} S3`);
  const decline = await review(id, 'decline');
  const approveDeclined = await review(id, 'approve');
  const undo = await bridgeAdmin('POST', `${BASE}/${id}/undo-decline`, {});
  const afterUndo = await statusOf(id);
  const approve = await review(id, 'approve');
  const again = await review(id, 'approve');
  const declineApproved = await review(id, 'decline');
  const final = await statusOf(id);
  const ok = decline.status === 200 && approveDeclined.status === 409 && undo.status === 200
    && approve.status === 200 && again.status === 409 && declineApproved.status === 409 && final === 'approved';
  recordResult(AREA, {
    id: 'V2-02', verdict: ok ? 'PASS' : 'FAIL',
    note: `${note('decline/approveDeclined/undo/approve/again/declineApproved', decline, approveDeclined, undo, approve, again, declineApproved)} afterUndo=${afterUndo} final=${final}`,
  });
  expect(ok).toBe(true);
});

test('V2-03 reissue code on approved, and on a non-approved application', async () => {
  const approvedId = await idOf(`${V1_RUN_IDS[0]} S3`);
  const pendingId = await idOf(`${V1_RUN_IDS[0]} S2`);
  const reissue = await bridgeAdmin('POST', `${BASE}/${approvedId}/reissue-code`, {});
  const reissuePending = await bridgeAdmin('POST', `${BASE}/${pendingId}/reissue-code`, {});
  const ok = reissue.status === 200 && reissuePending.status >= 400 && reissuePending.status < 500;
  recordResult(AREA, { id: 'V2-03', verdict: ok ? 'PASS' : 'FAIL', note: note('reissue approved / reissue pending', reissue, reissuePending) });
  expect(ok).toBe(true);
});

test('V2-04 approving a business name with no letters or digits is refused and stays pending', async () => {
  const id = await idOf('Q6me6Nh9KtD69zHCaXXe');
  const res = await review(id, 'approve');
  const status = await statusOf(id);
  const ok = res.status === 409 && status === 'pending';
  recordResult(AREA, { id: 'V2-04', verdict: ok ? 'PASS' : 'FAIL', note: `${note('approve whitespace-name record', res)} status=${status}` });
  expect(ok).toBe(true);
});

test('V2-05 payment and listing actions on an application with no submission', async () => {
  const id = await idOf(`${V1_RUN_IDS[0]} S3`);
  const link = await bridgeAdmin('POST', `/api/admin/vendors/${id}/resend-payment-link`, {});
  const photo = await bridgeAdmin('POST', `/api/admin/vendors/${id}/resend-photo-link`, {});
  const publish = await bridgeAdmin('POST', `/api/admin/vendors/${id}/publish-listing`, {});
  const startReview = await bridgeAdmin('POST', `/api/admin/vendors/${id}/review`, { action: 'approve' });
  const rejected = [link, photo, publish, startReview].every((r) => r.status >= 400 && r.status < 500);
  recordResult(AREA, { id: 'V2-05', verdict: rejected ? 'PASS' : 'FAIL', note: note('resend-pay / resend-photo / publish / submission-approve before submit', link, photo, publish, startReview) });
  expect(rejected, 'none of these may succeed before a vendor has registered').toBe(true);
});

test('V2-06 admin list shows the script-named business as text, not markup', async () => {
  const list = await bridgeAdmin('GET', BASE);
  const row = findRow(list.body, 'S5 xxxxxxx');
  recordResult(AREA, { id: 'V2-06', verdict: row ? 'PASS' : 'FAIL', note: `row present=${Boolean(row)} (API returns raw string; rendering check is a UI case) run=${runId()}` });
  expect(row).not.toBeNull();
});

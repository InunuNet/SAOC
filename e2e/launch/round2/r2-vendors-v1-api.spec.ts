// V1 (API half): the vendor application endpoint, straight at POST /api/vendors/apply.
// Rejections send no email. At most MAX_APPLY_SUCCESSES applications may succeed in the whole of
// V1 (browser half included, see r2-vendors-v1-ui.spec.ts), each success sends two emails.
import { expect } from '@playwright/test';

import { plusAddress, registerCases, tag, type TableCase } from './r2-common';
import { applyApi, brief, MAX_APPLY_BODY_BYTES, MAX_APPLY_SUCCESSES, validApplication, withApi, type ApplyPayload } from './r2-vendors';

const AREA = 'vendors';
const ID_LENGTH_MIN = 10;
const TOO_MANY_CATEGORIES = 1_000;
const REJECTED = 400;
const UI_RESERVED_SUCCESSES = 1;

let successes = 0;
function countSuccess(status: number): void {
  if (status === 201) successes += 1;
}

function email(kind: string): string {
  return plusAddress('nos', 'v1', kind);
}

// ---- Valid applications (each is a real record and two emails) ----------------------------

interface ValidCase { label: string; over: ApplyPayload; group: string }

const VALID: Array<TableCase<ValidCase>> = [
  { id: 'V1-S1', title: 'orchids, 1 stand, no trading name, +27, plus forged status/id fields', input: { label: 'S1 Orchids', group: 's1', over: { vendorCategory: ['orchids'], indicativeBoothCount: 1, status: 'approved', id: 'forged', registrationCode: '1234' } } },
  { id: 'V1-S2', title: 'succulents, 2 stands, trading name, +44', input: { label: 'S2 Succulents', group: 's2', over: { vendorCategory: ['succulents'], indicativeBoothCount: 2, tradingName: tag('S2 Trading'), contactCellPhone: '+447911123456' } } },
  { id: 'V1-S3', title: 'multi-category art + ceramics, 3 stands, +1', input: { label: 'S3 Art', group: 's3', over: { vendorCategory: ['art', 'ceramics'], indicativeBoothCount: 3, contactCellPhone: '+12025550143' } } },
  { id: 'V1-S5', title: 'business name exactly 200 chars with <script>', input: { label: 'S5', group: 's5', over: {
    businessName: `<script>alert(1)</script> ${tag('S5')} `.padEnd(200, 'x').slice(0, 200),
    vendorCategory: ['indigenous-plants'],
  } } },
];

registerCases(AREA, VALID, async (input) => {
  expect(successes, 'V1 success cap').toBeLessThan(MAX_APPLY_SUCCESSES);
  const res = await withApi((api) => applyApi(api, input.group, validApplication(input.label, email(input.group), input.over)));
  countSuccess(res.status);
  expect(res.status, brief(res)).toBe(201);
  expect(res.json?.success).toBe(true);
  expect(String(res.json?.id ?? '').length).toBeGreaterThan(ID_LENGTH_MIN);
  return `id ${String(res.json?.id)}`;
});

// ---- Rejected: every case must answer 400 with fieldErrors and create nothing ----------------

const longText = (n: number): string => 'x'.repeat(n);

interface RejectCase { over: ApplyPayload; expect?: number }

const REJECT: Array<TableCase<RejectCase>> = [
  { id: 'V1-R01', title: 'businessName missing', input: { over: { businessName: undefined } } },
  { id: 'V1-R02', title: 'contactPersonName missing', input: { over: { contactPersonName: undefined } } },
  { id: 'V1-R03', title: 'contactEmail missing', input: { over: { contactEmail: undefined } } },
  { id: 'V1-R04', title: 'contactCellPhone missing', input: { over: { contactCellPhone: undefined } } },
  { id: 'V1-R05', title: 'vendorCategory missing', input: { over: { vendorCategory: undefined } } },
  { id: 'V1-R06', title: 'indicativeBoothCount missing', input: { over: { indicativeBoothCount: undefined } } },
  { id: 'V1-R07', title: 'businessName 201 chars', input: { over: { businessName: longText(201) } } },
  { id: 'V1-R08', title: 'tradingName 201 chars', input: { over: { tradingName: longText(201) } } },
  { id: 'V1-R09', title: 'contactPersonName 151 chars', input: { over: { contactPersonName: longText(151) } } },
  { id: 'V1-R10', title: 'local phone 0821234567 (no country code)', input: { over: { contactCellPhone: '0821234567' } } },
  { id: 'V1-R11', title: 'phone with letters', input: { over: { contactCellPhone: '+2782abc4567' } } },
  { id: 'V1-R12', title: 'email plainaddress', input: { over: { contactEmail: 'plainaddress' } } },
  { id: 'V1-R13', title: 'email a@@b.co', input: { over: { contactEmail: 'a@@b.co' } } },
  { id: 'V1-R14', title: 'email with a space', input: { over: { contactEmail: 'a b@c.co' } } },
  { id: 'V1-R15', title: 'two recipients in one email field', input: { over: { contactEmail: 'a@b.co,c@d.co' } } },
  { id: 'V1-R16', title: 'display-name email', input: { over: { contactEmail: 'Name <a@b.co>' } } },
  { id: 'V1-R17', title: 'email with CRLF header injection', input: { over: { contactEmail: 'a@b.co\r\nBcc: c@d.co' } } },
  { id: 'V1-R18', title: 'email 255 chars', input: { over: { contactEmail: `${longText(243)}@example.com` } } },
  { id: 'V1-R19', title: 'booth count 0', input: { over: { indicativeBoothCount: 0 } } },
  { id: 'V1-R20', title: 'booth count -1', input: { over: { indicativeBoothCount: -1 } } },
  { id: 'V1-R21', title: 'booth count 1.5', input: { over: { indicativeBoothCount: 1.5 } } },
  { id: 'V1-R22', title: 'booth count as string "2"', input: { over: { indicativeBoothCount: '2' } } },
  { id: 'V1-R23', title: 'booth count null', input: { over: { indicativeBoothCount: null } } },
  { id: 'V1-R24', title: 'unknown category', input: { over: { vendorCategory: ['not-a-category'] } } },
  { id: 'V1-R25', title: 'empty category list', input: { over: { vendorCategory: [] } } },
  { id: 'V1-R26', title: 'category as a string, not a list', input: { over: { vendorCategory: 'orchids' } } },
  { id: 'V1-R27', title: 'valid + unknown category mixed', input: { over: { vendorCategory: ['orchids', 'zzz'] } } },
  { id: 'V1-R28', title: 'tradingName as a number', input: { over: { tradingName: 5 } } },
  { id: 'V1-R29', title: 'businessName as an object', input: { over: { businessName: { a: 1 } } } },
];

registerCases(AREA, REJECT, async (input, info) => {
  const group = `reject-${info.title.slice(0, 7)}`;
  const res = await withApi((api) => applyApi(api, group, validApplication('Reject', email('rej'), input.over)));
  countSuccess(res.status);
  expect(res.status, brief(res)).toBe(input.expect ?? REJECTED);
  expect(Array.isArray(res.json?.fieldErrors), 'fieldErrors list in body').toBe(true);
  return brief(res);
});

registerCases(AREA, [{ id: 'V1-D01', title: 'S1 application sent a second time: duplicate handling', input: null }], async () => {
  // Same business name, person and email as V1-S1, from another client IP.
  const body = validApplication('S1 Orchids', email('s1'));
  const second = await withApi((api) => applyApi(api, 'dup-b', body));
  countSuccess(second.status);
  // No stated rule exists for duplicates (inventory B-F 8). Record what happens; a second
  // record from the same email and business name is an OBSERVATION, not asserted here.
  expect([201, 409], brief(second)).toContain(second.status);
  return `second ${second.status} id ${String(second.json?.id)} (201 = duplicate stored, OBSERVATION)`;
});

// ---- Gaps the inventory suspects: rules the client enforces, so the server should too ----------

const GAPS: Array<TableCase<{ over: ApplyPayload; skipWhenCapped: boolean }>> = [
  { id: 'V1-G01', title: 'whitespace-only businessName (client trims, server must too)', input: { skipWhenCapped: false, over: { businessName: '   ' } } },
  { id: 'V1-G02', title: 'whitespace-only contactPersonName', input: { skipWhenCapped: true, over: { contactPersonName: '   ' } } },
  { id: 'V1-G03', title: 'booth count 1e9', input: { skipWhenCapped: true, over: { indicativeBoothCount: 1e9 } } },
  { id: 'V1-G04', title: '1,000 copies of one valid category', input: { skipWhenCapped: true, over: { vendorCategory: Array.from({ length: TOO_MANY_CATEGORIES }, () => 'orchids') } } },
];

registerCases(AREA, GAPS, async (input, info) => {
  if (input.skipWhenCapped && successes >= MAX_APPLY_SUCCESSES - UI_RESERVED_SUCCESSES) {
    return 'NOT RUN: V1 success cap reached (one slot is kept for the browser test)';
  }
  const res = await withApi((api) => applyApi(api, `gap-${info.title.slice(0, 7)}`, validApplication('Gap', email('gap'), input.over)));
  countSuccess(res.status);
  expect(res.status, `a stored record is the defect: ${brief(res)}`).toBe(REJECTED);
  return brief(res);
});

// ---- Transport, honeypot, duplicate -----------------------------------------------------------

registerCases(AREA, [{ id: 'V1-T01', title: 'honeypot filled: fake 201, no id', input: null }], async () => {
  const res = await withApi((api) => applyApi(api, 'honeypot', validApplication('Honeypot', email('hp'), { _hp: 'bot' })));
  expect(res.status, brief(res)).toBe(201);
  expect(res.json?.id, 'no record id for a bot').toBeUndefined();
  return brief(res);
});

registerCases(AREA, [{ id: 'V1-T02', title: 'body over 16,384 bytes -> 413', input: null }], async () => {
  const body = validApplication('Big', email('big'), { businessName: tag('Big'), tradingName: 'y'.repeat(MAX_APPLY_BODY_BYTES) });
  const res = await withApi((api) => applyApi(api, 'toobig', body));
  expect(res.status, brief(res)).toBe(413);
  return brief(res);
});

registerCases(AREA, [{ id: 'V1-T03', title: 'declared length over limit -> 413 before parsing', input: null }], async () => {
  const res = await withApi((api) => applyApi(api, 'toobig2', null, { raw: `{"businessName":"${'z'.repeat(MAX_APPLY_BODY_BYTES + 10)}"}` }));
  expect(res.status, brief(res)).toBe(413);
  return brief(res);
});

registerCases(AREA, [{ id: 'V1-T04', title: 'malformed JSON -> 400', input: null }], async () => {
  const res = await withApi((api) => applyApi(api, 'badjson', null, { raw: '{"businessName": ' }));
  expect(res.status, brief(res)).toBe(400);
  return brief(res);
});

registerCases(AREA, [{ id: 'V1-T05', title: 'JSON null and array bodies -> 400', input: null }], async () => {
  const asNull = await withApi((api) => applyApi(api, 'nullbody', null, { raw: 'null' }));
  const asArray = await withApi((api) => applyApi(api, 'arraybody', null, { raw: '[]' }));
  expect([asNull.status, asArray.status], `${brief(asNull)} / ${brief(asArray)}`).toEqual([400, 400]);
  return `${asNull.status} ${asArray.status}`;
});

registerCases(AREA, [{ id: 'V1-T06', title: 'text/plain content type with a valid JSON body', input: null }], async () => {
  const res = await withApi((api) => applyApi(api, 'plain', null, {
    contentType: 'text/plain',
    raw: JSON.stringify(validApplication('Plain', email('plain'), { contactEmail: undefined })),
  }));
  countSuccess(res.status);
  // The body lacks the email on purpose: whichever way content type is treated, no record.
  expect([400, 415], brief(res)).toContain(res.status);
  return brief(res);
});

registerCases(AREA, [{ id: 'V1-T07', title: 'GET and PUT on the route -> 405', input: null }], async () => {
  const res = await withApi(async (api) => {
    const get = await api.fetch(`${process.env.E2E_NOS_ORIGIN ?? 'http://nos.localhost:3002'}/api/vendors/apply`, { method: 'GET', maxRedirects: 0 });
    const put = await api.fetch(`${process.env.E2E_NOS_ORIGIN ?? 'http://nos.localhost:3002'}/api/vendors/apply`, { method: 'PUT', maxRedirects: 0 });
    return [get.status(), put.status()];
  });
  expect(res).toEqual([405, 405]);
  return res.join(' ');
});

registerCases(AREA, [{ id: 'V1-L01', title: 'limiter: 10 pass, 11th is 429 with Retry-After', input: null }], async () => {
  const statuses: number[] = [];
  let last = null as Awaited<ReturnType<typeof applyApi>> | null;
  await withApi(async (api) => {
    // Invalid bodies: the limiter counts before validation, so these cost no record and no email.
    for (let i = 0; i < 11; i += 1) {
      last = await applyApi(api, 'limiter', { businessName: '' });
      statuses.push(last.status);
    }
  });
  expect(statuses.slice(0, 10), statuses.join(',')).toEqual(Array(10).fill(400));
  expect(statuses[10]).toBe(429);
  expect(Number(last?.headers['retry-after'])).toBeGreaterThan(0);
  expect(String(last?.json?.error ?? '')).toMatch(/too many/i);
  return `${statuses.join(',')} retry-after ${last?.headers['retry-after']}`;
});

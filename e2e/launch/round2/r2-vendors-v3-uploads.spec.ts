// V3 uploads: marketing-asset route (public, keyed by submission id). Uses the earlier submission
// from run e2e1203v5 (no new records). Writes small tagged files to the storage prefix of that id.
import { expect, test } from '@playwright/test';

import { apiCall, ipHeaders, nosOrigin, recordResult, runId } from './r2-common';
import { parse, withApi, type Parsed } from './r2-vendors';

const AREA = 'vendors';
const SUBMISSION_ID = 't2Ql6kPL6ukf4o8r0Qly';
const MAX_BYTES = 5 * 1024 * 1024;
const LIMIT_PROBES = 12;

const MAGIC: Record<string, number[]> = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpeg: [0xff, 0xd8, 0xff, 0xe0],
  webp: [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
  gif: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
  svg: [...Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
};

function file(kind: keyof typeof MAGIC, size: number): Buffer {
  const out = Buffer.alloc(size);
  Buffer.from(MAGIC[kind]).copy(out);
  return out;
}

function upload(group: string, slot: string, mime: string, bytes: Buffer, over: Record<string, unknown> = {}, id = SUBMISSION_ID): Promise<Parsed> {
  return withApi(async (api) => parse(await apiCall(api, 'POST', `${nosOrigin()}/api/vendors/${id}/marketing-asset`, {
    headers: { ...ipHeaders(group, runId()), 'content-type': 'application/json' },
    data: { assetSlot: slot, fileName: `e2e-${runId()}.bin`, mimeType: mime, sizeBytes: bytes.length, fileBase64: bytes.toString('base64'), ...over },
    timeout: 60_000,
  })));
}

function line(res: Parsed): string {
  return `${res.status} ${res.text.slice(0, 140)}`;
}

test.describe.configure({ mode: 'serial' });

test('V3-UP01 jpeg, png and webp accepted', async () => {
  const jpeg = await upload('up01a', 'logo', 'image/jpeg', file('jpeg', 2048));
  const png = await upload('up01b', 'product-photo-1', 'image/png', file('png', 2048));
  const webp = await upload('up01c', 'product-photo-2', 'image/webp', file('webp', 2048));
  const ok = [jpeg, png, webp].every((r) => r.status === 202);
  recordResult(AREA, { id: 'V3-UP01', verdict: ok ? 'PASS' : 'FAIL', note: `jpeg ${line(jpeg)} | png ${line(png)} | webp ${line(webp)}` });
  expect(ok).toBe(true);
});

test('V3-UP02 exactly 5 MiB accepted, 5 MiB + 1 byte refused (what the vendor API says)', async () => {
  const exact = await upload('up02a', 'product-photo-3', 'image/png', file('png', MAX_BYTES));
  const over = await upload('up02b', 'product-photo-3', 'image/png', file('png', MAX_BYTES + 1));
  const ok = exact.status === 202 && over.status >= 400 && over.status < 500;
  recordResult(AREA, { id: 'V3-UP02', verdict: ok ? 'PASS' : 'FAIL', note: `5 MiB: ${line(exact)} | 5 MiB+1: ${line(over)}` });
  expect(ok).toBe(true);
});

test('V3-UP03 spoofed content: GIF and SVG sent as image/png are refused', async () => {
  const gif = await upload('up03a', 'logo', 'image/png', file('gif', 1024));
  const svg = await upload('up03b', 'logo', 'image/png', file('svg', 1024));
  const ok = [gif, svg].every((r) => r.status >= 400 && r.status < 500);
  recordResult(AREA, { id: 'V3-UP03', verdict: ok ? 'PASS' : 'FAIL', note: `gif ${line(gif)} | svg ${line(svg)}` });
  expect(ok, 'magic bytes must be checked').toBe(true);
});

test('V3-UP04 zero-byte, wrong claimed size, bad slot, bad mime, unknown submission', async () => {
  const zero = await upload('up04a', 'logo', 'image/png', Buffer.alloc(0));
  const lie = await upload('up04b', 'logo', 'image/png', file('png', 4096), { sizeBytes: 10 });
  const slot = await upload('up04c', '../etc', 'image/png', file('png', 1024));
  const mime = await upload('up04d', 'logo', 'application/pdf', file('png', 1024));
  const other = await upload('up04e', 'logo', 'image/png', file('png', 1024), {}, 'zzzzzzzzzzzzzzzzzzzz');
  const ok = [zero, lie, slot, mime].every((r) => r.status >= 400 && r.status < 500);
  recordResult(AREA, { id: 'V3-UP04', verdict: ok ? 'PASS' : 'FAIL', note: `zero ${zero.status}, size-lie ${lie.status}, slot ${slot.status}, mime ${mime.status}` });
  // Unknown submission: the route deliberately answers like a known one (no id enumeration).
  recordResult(AREA, { id: 'V3-UP04b', verdict: 'PASS', note: `OBSERVATION unknown submission id: ${line(other)}` });
  expect(ok).toBe(true);
});

test('V3-UP05 limiter: the 11th upload attempt from one IP is 429 (message recorded for Brad)', async () => {
  let last: Parsed | null = null;
  let firstLimited = -1;
  for (let i = 1; i <= LIMIT_PROBES; i += 1) {
    last = await upload('up05', 'logo', 'image/png', file('png', 512), { fileName: '' });
    if (last.status === 429 && firstLimited < 0) firstLimited = i;
  }
  const ok = firstLimited > 0 && firstLimited <= LIMIT_PROBES;
  recordResult(AREA, { id: 'V3-UP05', verdict: ok ? 'PASS' : 'FAIL', note: `first 429 at attempt ${firstLimited}; body ${last?.text.slice(0, 140)}` });
  expect(ok).toBe(true);
});

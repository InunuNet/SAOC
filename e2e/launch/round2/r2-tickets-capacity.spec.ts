// Round 2, T1 capacity: held-seat cap (PR #291) and the pool-fill oversell case. These HOLD seats
// for RESERVATION_TTL_MINUTES on the shared database, so this file runs after everything else in
// tier 1. The expiry baseline is written to scratch so r2-tickets-restore can prove seats return.
import fs from 'node:fs';

import { expect } from '@playwright/test';

import { registerCases, runId } from './r2-common';
import {
  cart,
  checkout,
  line,
  loadCatalogue,
  type ApiResult,
} from './r2-tickets';

const AREA = 'tickets';
const BASELINE_FILE = '/Users/vetus/ai/SAOC/.agent/memory/scratch/round2-tickets-capacity-baseline.json';
const CAP = 40;
const BATCH = 20;
const OVERSHOOT_SEATS = 10;
const CAP_SLUG = 'weekend-pass';
const READABLE = /try again|too many|sold out|not enough|unavailable|available/i;

function seats(result: ApiResult): number {
  return result.status === 201 ? ((result.json?.positions as unknown[]) ?? []).length : 0;
}

function lines(id: string, slug: string, count: number, email: string) {
  return Array.from({ length: count }, (_, i) => ({ ...line(id, slug, i + 1), attendeeEmail: email }));
}

registerCases(AREA, [{ id: 'T1-120', title: `held-seat cap per IP: ${CAP} held, the next is refused readably`, input: 0 }], async (_n, _i, request) => {
  const group = 'cap-ip';
  const first = await checkout(request, group, cart(lines(group, CAP_SLUG, BATCH, `${runId().toLowerCase()}.ip1@example.com`)), { group });
  const second = await checkout(request, group, cart(lines(group, CAP_SLUG, BATCH, `${runId().toLowerCase()}.ip2@example.com`)), { group });
  const over = await checkout(request, group, cart(lines(group, CAP_SLUG, 1, `${runId().toLowerCase()}.ip3@example.com`)), { group });
  expect([first.status, second.status], 'two batches of 20 are held').toEqual([201, 201]);
  expect(over.status, over.text.slice(0, 200)).toBe(429);
  expect(over.json?.error ?? '', 'readable message').toMatch(READABLE);
  return `held=${seats(first) + seats(second)} refusal=${over.status}`;
});

registerCases(AREA, [{ id: 'T1-121', title: `held-seat cap per buyer email across IPs: ${CAP} held, next refused`, input: 0 }], async (_n, _i, request) => {
  const email = `${runId().toLowerCase()}.capmail@example.com`;
  const first = await checkout(request, 'cap-mail-a', cart(lines('capm', CAP_SLUG, BATCH, email)));
  const second = await checkout(request, 'cap-mail-b', cart(lines('capm', CAP_SLUG, BATCH, email)));
  const over = await checkout(request, 'cap-mail-c', cart(lines('capm', CAP_SLUG, 1, email)));
  expect([first.status, second.status]).toEqual([201, 201]);
  expect(over.status, over.text.slice(0, 200)).toBe(429);
  expect(over.json?.error ?? '', 'readable message').toMatch(READABLE);
});

registerCases(AREA, [{ id: 'T1-122', title: 'held-seat cap: email case and plus-tag variants count as the same buyer', input: 0 }], async (_n, _i, request) => {
  const local = `${runId().toLowerCase()}.capnorm`;
  const first = await checkout(request, 'cap-norm-a', cart(lines('capn', CAP_SLUG, BATCH, `${local}@example.com`)));
  const second = await checkout(request, 'cap-norm-b', cart(lines('capn', CAP_SLUG, BATCH, `${local.toUpperCase()}@Example.com`)));
  const over = await checkout(request, 'cap-norm-c', cart(lines('capn', CAP_SLUG, 1, `${local}+tag@example.com`)));
  expect([first.status, second.status]).toEqual([201, 201]);
  expect(over.status, `plus-tag variant: ${over.text.slice(0, 200)}`).toBe(429);
});

registerCases(AREA, [{ id: 'T1-130', title: 'oversell: parallel checkouts exceeding the pool never hold more than remains', input: 0 }], async (_n, _i, request) => {
  const catalogue = await loadCatalogue(request, true);
  const pool = catalogue.get('vip');
  expect(pool?.remaining, 'vip remaining readable from the hub').not.toBeNull();
  const remaining = pool?.remaining ?? 0;
  const attempts = Math.ceil((remaining + OVERSHOOT_SEATS) / BATCH);
  const started = Date.now();
  const results = await Promise.all(
    Array.from({ length: attempts }, (_, i) => {
      const id = `fill${i}`;
      const email = `${runId().toLowerCase()}.fill${i}@example.com`;
      return checkout(request, id, cart(lines(id, 'vip', BATCH, email)), { group: id });
    }),
  );
  const held = results.reduce((sum, r) => sum + seats(r), 0);
  const statuses = results.map((r) => r.status).join(',');
  expect(held, `held ${held} of ${remaining} remaining; statuses ${statuses}`).toBeLessThanOrEqual(remaining);
  const refused = results.filter((r) => r.status === 409);
  expect(refused.length, 'at least one 409 sold-out').toBeGreaterThan(0);
  expect(String(refused[0]?.json?.error ?? ''), '409 body is readable').toMatch(READABLE);
  const after = await loadCatalogue(request, true);
  const left = after.get('vip')?.remaining ?? -1;
  const hubNote = left === remaining - held ? 'hub remaining reflects holds' : `OBSERVATION hub remaining=${left} does not reflect ${held} held seats`;
  const probe = await checkout(request, 'fill-final', cart(lines('fillf', 'vip', remaining - held + 1, `${runId().toLowerCase()}.fillf@example.com`)), { group: 'fill-final' });
  expect(probe.status, 'one more than left is refused').toBe(409);
  const expiresAt = new Date(started + 30 * 60_000).toISOString();
  fs.writeFileSync(BASELINE_FILE, JSON.stringify({ slug: 'vip', before: remaining, held, left, holdsExpireAfter: expiresAt }, null, 2));
  return `${hubNote}; before=${remaining} held=${held} holds expire after ${expiresAt}`;
});

registerCases(AREA, [{ id: 'T1-131', title: 'full pool: single-seat checkouts drain the last seats then 409, never oversell', input: 0 }], async (_n, _i, request) => {
  let granted = 0;
  let last: ApiResult | null = null;
  for (let i = 0; i < BATCH; i += 1) {
    const id = `drain${i}`;
    last = await checkout(request, id, cart(lines(id, 'vip', 1, `${runId().toLowerCase()}.drain${i}@example.com`)), { group: id });
    if (last.status !== 201) break;
    granted += 1;
  }
  expect(last?.status, `granted ${granted}; last ${last?.text.slice(0, 160)}`).toBe(409);
  expect(String(last?.json?.error ?? '')).toMatch(READABLE);
  return `granted ${granted} more then 409`;
});

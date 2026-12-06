// The door-test ticket read pages to the end; its safety bound is reported, never silent.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Firestore } from 'firebase-admin/firestore';

import type { DoorConfig } from './manifest-build';
import { doorKeyParamsOf } from './manifest-build';
import { createTestTicketSource } from './manifest-testing';

const CONFIG = { salt: 'ab'.repeat(8), iterations: 1 } as unknown as DoorConfig; // only salt and iterations are read

interface FakeDoc { id: string; data: () => Record<string, unknown> }

function fakeDb(count: number): Firestore {
  const ids = Array.from({ length: count }, (_, i) => `tt${String(i).padStart(4, '0')}`);
  const make = (size: number, after: string | null): unknown => ({
    where: () => make(size, after),
    orderBy: () => make(size, after),
    limit: (n: number) => make(n, after),
    startAfter: (id: string) => make(size, id),
    get: async () => ({
      docs: ids
        .filter((id) => after === null || id > after)
        .slice(0, size)
        .map((id): FakeDoc => ({
          id,
          data: () => ({
            bookingRef: `TEST-2027-${id.replace('tt', '').padStart(12, 'A')}`,
            env: 'beta',
            ticketType: 'vip',
            status: 'paid',
            chosenDay: null,
            checkIns: null,
            doorKey: 'f'.repeat(64),
            doorKeyParams: doorKeyParamsOf(CONFIG),
          }),
        })),
    }),
  });
  return { collection: () => make(Infinity, null) } as unknown as Firestore; // a query-chain stand-in
}

describe('createTestTicketSource', () => {
  it('lists every ticket past one page and reports complete', async () => {
    const read = await createTestTicketSource({ env: 'beta', db: fakeDb(201) })(CONFIG);
    assert.equal(read.entries.length, 201);
    assert.equal(read.complete, true);
  });

  it('reports complete false when the safety bound stops the read', async () => {
    const read = await createTestTicketSource({ env: 'beta', db: fakeDb(7), pageSize: 3, maxTickets: 6 })(CONFIG);
    assert.equal(read.complete, false);
    assert.equal(read.entries.length, 6);
  });
});

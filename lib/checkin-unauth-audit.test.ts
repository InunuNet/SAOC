import assert from 'node:assert/strict';
import test from 'node:test';

import type { AppendOnlyCheckinAttemptsStore } from './checkin-audit';
import {
  auditNotAuthorizedAttempt,
  CHECKIN_UNAUTH_AUDIT_GLOBAL_MAX_ATTEMPTS,
  CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS,
  CHECKIN_UNAUTH_AUDIT_WINDOW_MS,
} from './checkin-unauth-audit';
import { createAttemptStore } from './newsletter-rate-store';

function headersOf(ip: string) {
  return { get: (name: string): string | null => (name.toLowerCase() === 'x-forwarded-for' ? ip : null) };
}

function fakeStore(): { store: AppendOnlyCheckinAttemptsStore; writes: unknown[] } {
  const writes: unknown[] = [];
  const store: AppendOnlyCheckinAttemptsStore = {
    addCheckinAttempt: async (record) => {
      writes.push(record);
      return { id: `doc-${writes.length}` };
    },
  };
  return { store, writes };
}

const NOW = new Date('2026-11-29T10:00:00Z');

test('attempts under the limit are still audited', async () => {
  const { store, writes } = fakeStore();
  const attempts = createAttemptStore(CHECKIN_UNAUTH_AUDIT_WINDOW_MS);
  for (let i = 0; i < CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS; i++) {
    const wrote = await auditNotAuthorizedAttempt({
      headers: headersOf('203.0.113.7'), store, error: 'Unauthorized', now: NOW, attempts,
    });
    assert.equal(wrote, true);
  }
  assert.equal(writes.length, CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS);
});

test('a flood from one IP stops writing to Firestore once over the limit', async () => {
  const { store, writes } = fakeStore();
  const attempts = createAttemptStore(CHECKIN_UNAUTH_AUDIT_WINDOW_MS);
  for (let i = 0; i < CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS + 50; i++) {
    await auditNotAuthorizedAttempt({
      headers: headersOf('203.0.113.7'), store, error: 'Unauthorized', now: NOW, attempts,
    });
  }
  assert.equal(writes.length, CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS);
});

test('another IP is audited independently, and the window reopens', async () => {
  const { store, writes } = fakeStore();
  const attempts = createAttemptStore(CHECKIN_UNAUTH_AUDIT_WINDOW_MS);
  for (let i = 0; i < CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS + 5; i++) {
    await auditNotAuthorizedAttempt({
      headers: headersOf('203.0.113.7'), store, error: 'Unauthorized', now: NOW, attempts,
    });
  }
  const other = await auditNotAuthorizedAttempt({
    headers: headersOf('198.51.100.9'), store, error: 'Forbidden', now: NOW, attempts,
  });
  assert.equal(other, true);
  const later = new Date(NOW.getTime() + CHECKIN_UNAUTH_AUDIT_WINDOW_MS + 1000);
  const reopened = await auditNotAuthorizedAttempt({
    headers: headersOf('203.0.113.7'), store, error: 'Unauthorized', now: later, attempts,
  });
  assert.equal(reopened, true);
  assert.equal(writes.length, CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS + 2);
});

function platformHeaders(spoofed: string, client: string) {
  const values: Record<string, string> = {
    'x-forwarded-for': `${spoofed}, ${client}, 10.0.0.1, 10.0.0.2`,
    'x-fah-client-ip': 'not-an-ip',
  };
  return { get: (name: string): string | null => values[name.toLowerCase()] ?? null };
}

test('a client-supplied X-Forwarded-For prefix cannot buy a fresh allowance', async () => {
  const { store, writes } = fakeStore();
  const attempts = createAttemptStore(CHECKIN_UNAUTH_AUDIT_WINDOW_MS, undefined, 400);
  for (let i = 0; i < CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS * 4; i++) {
    await auditNotAuthorizedAttempt({
      headers: platformHeaders(`198.51.100.${i}`, '203.0.113.7'),
      store, error: 'Unauthorized', now: NOW, attempts,
    });
  }
  assert.equal(writes.length, CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS);
});

test('rotating addresses cannot exceed the process-wide cap', async () => {
  const { store, writes } = fakeStore();
  const attempts = createAttemptStore(CHECKIN_UNAUTH_AUDIT_WINDOW_MS, undefined, 400);
  for (let i = 0; i < CHECKIN_UNAUTH_AUDIT_GLOBAL_MAX_ATTEMPTS * 3; i++) {
    await auditNotAuthorizedAttempt({
      headers: headersOf(`2001:db8:0:${i.toString(16)}::1`),
      store, error: 'Unauthorized', now: NOW, attempts,
    });
  }
  assert.equal(writes.length, CHECKIN_UNAUTH_AUDIT_GLOBAL_MAX_ATTEMPTS);
});

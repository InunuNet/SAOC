import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  CSP_REPORT_MAX_BODY_BYTES,
  CSP_REPORT_MAX_PER_REQUEST,
  buildCountFields,
  cspReportKey,
  normaliseBlockedOrigin,
  normaliseDocumentPath,
  parseCspReports,
  recordCspViolations,
  type CspCountDoc,
  type CspCountStore,
  type CspViolation,
} from './csp-report';
import { consumeDurableRateLimit, type WindowCounterStore } from './durable-rate-limit';
import { readJsonBodyWithinLimit } from './request-guards';

const NOW = new Date('2026-12-12T10:00:00Z');

const LEGACY = {
  'csp-report': {
    'document-uri': 'https://site.example/events?token=SECRET#frag',
    'effective-directive': 'script-src-elem',
    'blocked-uri': 'https://evil.example.com/a/b.js?x=1',
    'violated-directive': 'script-src',
  },
};

const REPORTING_API = [
  {
    type: 'csp-violation',
    url: 'https://site.example/events?token=SECRET',
    body: {
      documentURL: 'https://site.example/events?token=SECRET',
      effectiveDirective: 'img-src',
      blockedURL: 'https://img.example.com/p.png?u=1',
    },
  },
  { type: 'deprecation', body: { id: 'x' } },
];

test('parses the legacy application/csp-report body', () => {
  assert.deepEqual(parseCspReports(LEGACY), [
    { effectiveDirective: 'script-src-elem', blockedOrigin: 'https://evil.example.com', documentPath: '/events' },
  ]);
});

test('parses the Reporting API array and skips other report types', () => {
  assert.deepEqual(parseCspReports(REPORTING_API), [
    { effectiveDirective: 'img-src', blockedOrigin: 'https://img.example.com', documentPath: '/events' },
  ]);
});

test('falls back to the violated directive and keywords for inline and eval', () => {
  const [inline] = parseCspReports({
    'csp-report': { 'violated-directive': "script-src 'self'", 'blocked-uri': 'inline', 'document-uri': 'https://site.example/' },
  });
  assert.deepEqual(inline, { effectiveDirective: 'script-src', blockedOrigin: 'inline', documentPath: '/' });
  assert.equal(normaliseBlockedOrigin('eval'), 'eval');
  assert.equal(normaliseBlockedOrigin('data:image/png;base64,AAAA'), 'data');
  assert.equal(normaliseBlockedOrigin(''), 'inline');
});

test('garbage bodies parse to nothing', () => {
  for (const value of [null, 5, 'x', [], {}, [null, 1, 'a'], { 'csp-report': 'x' }, { 'csp-report': [] }]) {
    assert.deepEqual(parseCspReports(value), []);
  }
});

test('a batch is capped', () => {
  const many = Array.from({ length: 50 }, () => REPORTING_API[0]);
  assert.equal(parseCspReports(many).length, CSP_REPORT_MAX_PER_REQUEST);
});

test('the document path drops the query and fragment and collapses long segments', () => {
  assert.equal(normaliseDocumentPath('https://site.example/a/b?q=1#h'), '/a/b');
  assert.equal(normaliseDocumentPath('https://site.example/tickets/abcdefghijklmnopqrstuvwxyz0123456789'), '/tickets/:x');
  assert.equal(normaliseDocumentPath('not a url'), 'unknown');
});

test('the key and stored fields hold no query string, token or address', () => {
  const [violation] = parseCspReports(LEGACY);
  assert.ok(violation);
  const fields = buildCountFields('2026-12-12', violation, NOW);
  const serialised = JSON.stringify(fields) + cspReportKey('2026-12-12', violation);
  for (const leak of ['SECRET', 'token', '?', '#', '/a/b.js', 'x=1']) {
    assert.equal(serialised.includes(leak), false, leak);
  }
  for (const value of Object.values(fields)) assert.notEqual(value, undefined);
});

test('the key is stable, per day and per field', () => {
  const base: CspViolation = { effectiveDirective: 'img-src', blockedOrigin: 'https://a.example', documentPath: '/x' };
  const key = cspReportKey('2026-12-12', base);
  assert.equal(key, cspReportKey('2026-12-12', { ...base }));
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.notEqual(key, cspReportKey('2026-12-13', base));
  assert.notEqual(key, cspReportKey('2026-12-12', { ...base, documentPath: '/y' }));
  assert.notEqual(key, cspReportKey('2026-12-12', { ...base, blockedOrigin: 'https://b.example' }));
});

function memoryStore(): { store: CspCountStore; docs: Map<string, CspCountDoc> } {
  const docs = new Map<string, CspCountDoc>();
  const store: CspCountStore = {
    increment: async (id, fields, now) => {
      const existing = docs.get(id);
      docs.set(id, { ...fields, count: (existing?.count ?? 0) + 1, firstSeen: existing?.firstSeen ?? now });
    },
  };
  return { store, docs };
}

test('recording aggregates by key, keeps firstSeen and updates lastSeen', async () => {
  const { store, docs } = memoryStore();
  const violations = parseCspReports(LEGACY);
  await recordCspViolations(violations, NOW, store);
  const later = new Date('2026-12-12T15:00:00Z');
  await recordCspViolations(violations, later, store);
  assert.equal(docs.size, 1);
  const [doc] = [...docs.values()];
  assert.ok(doc);
  assert.equal(doc.count, 2);
  assert.deepEqual(doc.firstSeen, NOW);
  assert.deepEqual(doc.lastSeen, later);
  for (const value of Object.values(doc)) assert.notEqual(value, undefined);
});

test('a failing store never throws', async () => {
  const failing: CspCountStore = {
    increment: async () => {
      throw new Error('boom');
    },
  };
  await recordCspViolations(parseCspReports(LEGACY), NOW, failing);
});

function body(text: string, headers: Record<string, string> = {}): Request {
  return new Request('https://site.example/api/csp-report', { method: 'POST', body: text, headers });
}

test('the size cap refuses an oversized body, declared or streamed', async () => {
  const big = JSON.stringify({ 'csp-report': { 'blocked-uri': 'x'.repeat(CSP_REPORT_MAX_BODY_BYTES) } });
  const result = await readJsonBodyWithinLimit(body(big), CSP_REPORT_MAX_BODY_BYTES);
  assert.deepEqual(result, { ok: false, reason: 'too-large' });
  const small = await readJsonBodyWithinLimit(body(JSON.stringify(LEGACY)), CSP_REPORT_MAX_BODY_BYTES);
  assert.equal(small.ok, true);
  const garbage = await readJsonBodyWithinLimit(body('not json'), CSP_REPORT_MAX_BODY_BYTES);
  assert.deepEqual(garbage, { ok: false, reason: 'invalid-json' });
});

test('the durable limiter denies past the cap, as the route uses it', async () => {
  const counts = new Map<string, number>();
  const store: WindowCounterStore = {
    consume: async (id, _doc, max) => {
      const n = counts.get(id) ?? 0;
      if (n >= max) return false;
      counts.set(id, n + 1);
      return true;
    },
  };
  const input = { scope: 'csp-report', key: 'ip-key', maxAttempts: 2, windowMs: 3_600_000, now: NOW };
  const deps = { store, secret: 'test-secret' };
  assert.equal((await consumeDurableRateLimit(input, deps)).state, 'allowed');
  assert.equal((await consumeDurableRateLimit(input, deps)).state, 'allowed');
  assert.equal((await consumeDurableRateLimit(input, deps)).state, 'denied');
});

test('the route answers 204 on every path, sends no mail and stores nothing sensitive', () => {
  const route = readFileSync(join(process.cwd(), 'app/api/csp-report/route.ts'), 'utf8');
  assert.match(route, /HTTP_NO_CONTENT = 204/);
  assert.equal(/status:\s*(?![\s]|HTTP_NO_CONTENT)/.test(route), false);
  assert.equal(/resend|sendMail|mailer|nodemailer/i.test(route), false);
  assert.match(route, /consumeDurableRateLimit/);
  assert.match(route, /csp-report-global/);
});

test('the config sends report-uri and the proxy exempts the endpoint exactly', () => {
  const config = readFileSync(join(process.cwd(), 'next.config.ts'), 'utf8');
  assert.match(config, /report-uri \/api\/csp-report; report-to csp-endpoint/);
  assert.match(config, /Reporting-Endpoints/);
  assert.match(config, /Content-Security-Policy-Report-Only/);
  assert.equal(/key: 'Content-Security-Policy',/.test(config), false);
  const proxy = readFileSync(join(process.cwd(), 'proxy.ts'), 'utf8');
  assert.match(proxy, /'\/api\/csp-report',/);
});

test('the route replies 204 to garbage, oversize and empty bodies without touching Firestore', async () => {
  const { POST } = await import('../app/api/csp-report/route');
  const oversize = JSON.stringify({ pad: 'x'.repeat(CSP_REPORT_MAX_BODY_BYTES) });
  for (const text of ['not json', '', '{}', '[]', '{"csp-report":5}', oversize]) {
    const response = await POST(body(text, { 'content-type': 'application/csp-report' }));
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
  }
});

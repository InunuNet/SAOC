import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  CSP_REPORT_GLOBAL_DAILY_MAX,
  CSP_REPORT_INSTANCE_DURABLE_CALLS_PER_HOUR,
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
import { createClientReportGate, createDurableCallGuard, handleCspReport } from './csp-report-handler';
import { consumeDurableRateLimit, type DurableLimitDecision, type WindowCounterStore } from './durable-rate-limit';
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
  const fields = buildCountFields(violation, NOW);
  const serialised = JSON.stringify(fields) + cspReportKey(violation);
  for (const leak of ['SECRET', 'token', '?', '#', '/a/b.js', 'x=1']) {
    assert.equal(serialised.includes(leak), false, leak);
  }
  for (const value of Object.values(fields)) assert.notEqual(value, undefined);
});

test('the key is stable and per field, with no date in it', () => {
  const base: CspViolation = { effectiveDirective: 'img-src', blockedOrigin: 'https://a.example', documentPath: '/x' };
  const key = cspReportKey(base);
  assert.equal(key, cspReportKey({ ...base }));
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.notEqual(key, cspReportKey({ ...base, documentPath: '/y' }));
  assert.notEqual(key, cspReportKey({ ...base, blockedOrigin: 'https://b.example' }));
  assert.equal('day' in buildCountFields(base, NOW), false);
  assert.equal('expiresAt' in buildCountFields(base, NOW), false);
});

test('personal and id-like path segments collapse, ordinary slugs stay', () => {
  const path = (p: string): string => normaliseDocumentPath(`https://site.example${p}`);
  assert.equal(path('/tickets/SAOC-2027-0123456789AB'), '/tickets/:x');
  assert.equal(path('/people/jane@example.com'), '/people/:x');
  assert.equal(path('/people/jane%40example.com'), '/people/:x');
  assert.equal(path('/admin/vendors/abcdefghij0123456789'), '/admin/vendors/:x');
  assert.equal(path('/x/jane.doe@gmail.com/ABCD-EFGH-JKMN-PQRS'), '/x/:x/:x');
  assert.equal(path('/national-show-2027'), '/national-show-2027');
  assert.equal(path('/societies/pretoria-orchid-society'), '/societies/pretoria-orchid-society');
  assert.equal(path('/national-show/vendors'), '/national-show/vendors');
  assert.equal(path('/events/2026'), '/events/2026');
});

test('path segments are an allowlist: only public slugs are kept', () => {
  const path = (p: string): string => normaliseDocumentPath(`https://site.example${p}`);
  assert.equal(path('/events/19th-south-african-national-orchid-show'), '/events/19th-south-african-national-orchid-show');
  assert.equal(path('/memorandum-of-incorporation'), '/memorandum-of-incorporation');
  assert.equal(path('/societies/orchid-society-of-pretoria'), '/societies/orchid-society-of-pretoria');
  assert.equal(path('/t/SAOC-2027-ABCDEFGHJKMN'), '/t/:x');
  assert.equal(path('/t/saoc-2027-abcdefghjkmn'), '/t/:x');
  assert.equal(path('/t/Saoc-2027-AbCdEfGhJkMn'), '/t/:x');
  assert.equal(path('/t/nos-2027-ab12'), '/t/:x');
  assert.equal(path('/p/YWxpY2VAZXhhbXBsZS5jb20='), '/p/:x');
  assert.equal(path('/p/YWxpY2VAZXhhbXBsZS5jb20%3D'), '/p/:x');
  assert.equal(path('/people/Jane-Doe'), '/people/:x');
  assert.equal(path('/x/john.smith'), '/x/:x');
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

function realisticChromeReport(i: number): object {
  const originalPolicy = `default-src 'self'; ${"script-src 'self' https://www.googletagmanager.com https://apis.example.com; ".repeat(14)}report-uri /api/csp-report`;
  assert.ok(originalPolicy.length > 1000);
  return {
    type: 'csp-violation',
    age: 12,
    url: `https://site.example/page-${i}?token=SECRET`,
    user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    body: {
      documentURL: `https://site.example/page-${i}?token=SECRET`,
      effectiveDirective: 'script-src-elem',
      blockedURL: `https://a${i}.example/x.js`,
      originalPolicy,
      disposition: 'report',
      statusCode: 200,
      sample: '',
    },
  };
}

test('a batch of 10 realistic Chrome reports (about 1.6 KB each) fits the body cap and is kept', async () => {
  const text = JSON.stringify(Array.from({ length: 10 }, (_, i) => realisticChromeReport(i)));
  assert.ok(text.length > 8192, 'the old 8 KB cap would have dropped this');
  assert.ok(text.length < CSP_REPORT_MAX_BODY_BYTES);
  const weights: number[] = [];
  const { store, docs } = memoryStore();
  const response = await handleCspReport(body(text, { 'content-type': 'application/reports+json' }), {
    instanceAllows: () => true,
    durableGuard: createDurableCallGuard(1000),
    consumeGlobal: async (weight) => {
      weights.push(weight);
      return { state: 'allowed' };
    },
    store,
    now: () => NOW,
  });
  assert.equal(response.status, 204);
  assert.deepEqual(weights, [10]);
  assert.equal(docs.size, 10);
});

test('the in-memory client gate really denies: the 61st single-report request gets no durable call', async () => {
  const gate = createClientReportGate();
  let durableCalls = 0;
  let writes = 0;
  const counting: CspCountStore = {
    increment: async () => {
      writes += 1;
    },
  };
  const deps = {
    instanceAllows: (key: string, weight: number) => gate.allows(key, weight, NOW),
    durableGuard: createDurableCallGuard(1000),
    consumeGlobal: async (): Promise<DurableLimitDecision> => {
      durableCalls += 1;
      return { state: 'allowed' };
    },
    store: counting,
    now: () => NOW,
  };
  const headers = { 'x-forwarded-for': '203.0.113.9' };
  const one = (): Request => body(JSON.stringify(LEGACY), headers);
  for (let i = 0; i < 60; i += 1) await handleCspReport(one(), deps);
  assert.equal(durableCalls, 60);
  assert.equal(writes, 60);
  await handleCspReport(one(), deps);
  assert.equal(durableCalls, 60, 'the 61st request must not reach the durable counter');
  assert.equal(writes, 60);
});

test('the client gate charges per report, so one client cannot spend the global budget', () => {
  const gate = createClientReportGate(60, 3_600_000, 100);
  for (let i = 0; i < 6; i += 1) assert.equal(gate.allows('a', 10, NOW), true);
  assert.equal(gate.allows('a', 1, NOW), false);
  assert.equal(gate.allows('b', 10, NOW), true);
  assert.equal(gate.allows('a', 10, new Date(NOW.getTime() + 3_600_000)), true);
});

test('the client gate bounds its memory by evicting the least recently active key', () => {
  const gate = createClientReportGate(1, 3_600_000, 2);
  assert.equal(gate.allows('a', 1, NOW), true);
  assert.equal(gate.allows('b', 1, NOW), true);
  assert.equal(gate.allows('c', 1, NOW), true);
  assert.equal(gate.allows('a', 1, NOW), true, 'a was evicted, so its budget reset');
  assert.equal(gate.allows('c', 1, NOW), false);
});

test('the durable limiter rejects a weight that is not an integer of at least 1', async () => {
  let consumed = 0;
  const store: WindowCounterStore = {
    consume: async () => {
      consumed += 1;
      return true;
    },
  };
  const input = { scope: 's', key: 'k', maxAttempts: 10, windowMs: 1000, now: NOW };
  for (const weight of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    const result = await consumeDurableRateLimit({ ...input, weight }, { store, secret: 'x' });
    assert.equal(result.state, 'unavailable', String(weight));
  }
  assert.equal(consumed, 0);
  assert.equal((await consumeDurableRateLimit({ ...input, weight: 1 }, { store, secret: 'x' })).state, 'allowed');
});

test('the size cap refuses an oversized body, declared or streamed', async () => {
  const big = JSON.stringify({ 'csp-report': { 'blocked-uri': 'x'.repeat(CSP_REPORT_MAX_BODY_BYTES) } });
  const result = await readJsonBodyWithinLimit(body(big), CSP_REPORT_MAX_BODY_BYTES);
  assert.deepEqual(result, { ok: false, reason: 'too-large' });
  const small = await readJsonBodyWithinLimit(body(JSON.stringify(LEGACY)), CSP_REPORT_MAX_BODY_BYTES);
  assert.equal(small.ok, true);
  const garbage = await readJsonBodyWithinLimit(body('not json'), CSP_REPORT_MAX_BODY_BYTES);
  assert.deepEqual(garbage, { ok: false, reason: 'invalid-json' });
});

test('the durable limiter charges by weight and a denied call changes nothing', async () => {
  const counts = new Map<string, number>();
  let writes = 0;
  const store: WindowCounterStore = {
    consume: async (id, _doc, max, weight = 1) => {
      const n = counts.get(id) ?? 0;
      if (n + weight > max) return false;
      counts.set(id, n + weight);
      writes += 1;
      return true;
    },
  };
  const input = { scope: 'csp-report-global', key: 'all', maxAttempts: 10, windowMs: 86_400_000, now: NOW };
  const deps = { store, secret: 'test-secret' };
  assert.equal((await consumeDurableRateLimit({ ...input, weight: 6 }, deps)).state, 'allowed');
  assert.equal((await consumeDurableRateLimit({ ...input, weight: 6 }, deps)).state, 'denied');
  assert.equal(writes, 1);
  assert.equal((await consumeDurableRateLimit({ ...input, weight: 4 }, deps)).state, 'allowed');
  assert.equal((await consumeDurableRateLimit(input, deps)).state, 'denied');
  assert.equal(writes, 2);
});

test('the route is a thin wrapper, answers 204 on every path and sends no mail', () => {
  const route = readFileSync(join(process.cwd(), 'app/api/csp-report/route.ts'), 'utf8');
  assert.match(route, /handleCspReport/);
  const handler = readFileSync(join(process.cwd(), 'lib/csp-report-handler.ts'), 'utf8');
  assert.match(handler, /HTTP_NO_CONTENT = 204/);
  assert.equal(/status:\s*(?![\s]|HTTP_NO_CONTENT)/.test(handler), false);
  assert.equal(/resend|sendMail|mailer|nodemailer/i.test(handler + route), false);
  assert.match(handler, /csp-report-global/);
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

function batch(count: number): Request {
  const reports = Array.from({ length: count }, (_, i) => ({
    type: 'csp-violation',
    body: { documentURL: `https://site.example/p${i}`, effectiveDirective: 'img-src', blockedURL: `https://a${i}.example/x.js` },
  }));
  return body(JSON.stringify(reports), { 'content-type': 'application/reports+json' });
}

function spies(global: DurableLimitDecision, instanceAllowed = true) {
  const calls: string[] = [];
  const weights: number[] = [];
  const { store, docs } = memoryStore();
  let writes = 0;
  const counting: CspCountStore = {
    increment: async (id, fields, now) => {
      writes += 1;
      return store.increment(id, fields, now);
    },
  };
  const deps = {
    instanceAllows: () => {
      calls.push('instance');
      return instanceAllowed;
    },
    durableGuard: createDurableCallGuard(1000),
    consumeGlobal: async (weight: number) => {
      calls.push('global');
      weights.push(weight);
      return global;
    },
    store: counting,
    now: () => NOW,
  };
  return { deps, calls, weights, docs, writes: () => writes };
}

test('route: the in-memory gate runs first and a refusal touches no Firestore', async () => {
  const s = spies({ state: 'allowed' }, false);
  const response = await handleCspReport(batch(10), s.deps);
  assert.equal(response.status, 204);
  assert.deepEqual(s.calls, ['instance']);
  assert.equal(s.writes(), 0);
});

test('route: a denied global counter writes nothing', async () => {
  const s = spies({ state: 'denied', retryAfterSeconds: 60 });
  assert.equal((await handleCspReport(batch(10), s.deps)).status, 204);
  assert.deepEqual(s.calls, ['instance', 'global']);
  assert.equal(s.writes(), 0);
});

test('route: an unavailable limiter drops the reports', async () => {
  const s = spies({ state: 'unavailable' });
  assert.equal((await handleCspReport(batch(10), s.deps)).status, 204);
  assert.equal(s.writes(), 0);
  assert.equal(s.docs.size, 0);
});

test('route: a 10-report batch costs one counter charge of 10 and 10 report writes', async () => {
  const s = spies({ state: 'allowed' });
  assert.equal((await handleCspReport(batch(10), s.deps)).status, 204);
  assert.deepEqual(s.weights, [10]);
  assert.equal(s.writes(), 10);
  assert.equal(s.docs.size, 10);
});

test('the worst-case daily writes stay under the stated budget', () => {
  const FIXED_WINDOWS_PER_DAY = 2;
  const WRITES_PER_REPORT = 2;
  const worst = CSP_REPORT_GLOBAL_DAILY_MAX * WRITES_PER_REPORT * FIXED_WINDOWS_PER_DAY;
  assert.ok(worst <= 3000, String(worst));
});

function distinctIpRequest(i: number): Request {
  return body(JSON.stringify(LEGACY), { 'x-forwarded-for': `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}` });
}

function countingDeps(decision: DurableLimitDecision, clock: { at: Date }) {
  const state = { durableCalls: 0, writes: 0 };
  const deps = {
    instanceAllows: () => true,
    durableGuard: createDurableCallGuard(),
    consumeGlobal: async (): Promise<DurableLimitDecision> => {
      state.durableCalls += 1;
      return decision;
    },
    store: {
      increment: async (): Promise<void> => {
        state.writes += 1;
      },
    } satisfies CspCountStore,
    now: () => clock.at,
  };
  return { deps, state };
}

test('once the global counter denies, 1,000 more requests from 1,000 IPs make zero durable calls', async () => {
  const clock = { at: NOW };
  const { deps, state } = countingDeps({ state: 'denied', retryAfterSeconds: 3600 }, clock);
  assert.equal((await handleCspReport(distinctIpRequest(0), deps)).status, 204);
  assert.equal(state.durableCalls, 1);
  for (let i = 1; i <= 1000; i += 1) {
    assert.equal((await handleCspReport(distinctIpRequest(i), deps)).status, 204);
  }
  assert.equal(state.durableCalls, 1, 'a denied counter is remembered until its window ends');
  assert.equal(state.writes, 0);
  clock.at = new Date(NOW.getTime() + 3600 * 1000);
  await handleCspReport(distinctIpRequest(2000), deps);
  assert.equal(state.durableCalls, 2, 'the guard reopens when the window ends');
});

test('after an unavailable counter the instance backs off for 60 seconds', async () => {
  const clock = { at: NOW };
  const { deps, state } = countingDeps({ state: 'unavailable' }, clock);
  for (let i = 0; i < 200; i += 1) await handleCspReport(distinctIpRequest(i), deps);
  assert.equal(state.durableCalls, 1);
  clock.at = new Date(NOW.getTime() + 61 * 1000);
  await handleCspReport(distinctIpRequest(999), deps);
  assert.equal(state.durableCalls, 2);
});

test('an allowing counter is still capped per instance per hour across all clients', async () => {
  const clock = { at: NOW };
  const { deps, state } = countingDeps({ state: 'allowed' }, clock);
  for (let i = 0; i < 1000; i += 1) await handleCspReport(distinctIpRequest(i), deps);
  assert.equal(state.durableCalls, CSP_REPORT_INSTANCE_DURABLE_CALLS_PER_HOUR);
  clock.at = new Date(NOW.getTime() + 3600 * 1000);
  await handleCspReport(distinctIpRequest(5000), deps);
  assert.equal(state.durableCalls, CSP_REPORT_INSTANCE_DURABLE_CALLS_PER_HOUR + 1);
});

test('worst-case reads a day stay well under the free 50,000', () => {
  const HOURS_PER_DAY = 24;
  const MAX_INSTANCES = 2;
  const counterReads = CSP_REPORT_INSTANCE_DURABLE_CALLS_PER_HOUR * HOURS_PER_DAY * MAX_INSTANCES;
  const FIXED_WINDOWS_PER_DAY = 2;
  const reportReads = CSP_REPORT_GLOBAL_DAILY_MAX * FIXED_WINDOWS_PER_DAY;
  assert.ok(counterReads + reportReads <= 3000, String(counterReads + reportReads));
});

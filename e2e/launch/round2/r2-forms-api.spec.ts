// Round 2 section F, API tier. Every case here is a refusal, a honeypot or a read, so none sends
// email. Each case uses its own synthetic client IP (own limiter bucket) and stays at or under
// the 5-attempt bucket, except the dedicated rate-limit cases that spend a whole bucket.
import { expect, request } from '@playwright/test';

import { apiCall, registerCases } from './r2-common';
import {
  contactBody,
  ensureResultsFile,
  getJson,
  HTTP_TOO_MANY,
  newsletterEmail,
  postJson,
  postRaw,
  RATE_LIMIT_MAX,
  runId,
  saocOrigin,
  sponsorBody,
  type Site,
} from './r2-forms';

ensureResultsFile();

const JSON_TYPE = 'application/json';
// Playwright re-serialises a non-parsable string sent as application/json, which would turn a
// malformed body into a valid JSON string. text/plain sends the bytes untouched; the routes parse
// the body text without checking the content type.
const RAW_TYPE = 'text/plain';
const BAD_REQUEST = 400;
const TOO_LARGE = 413;
const OVERSIZE_BYTES = 40_000;
const SITES: Site[] = ['saoc', 'nos'];

async function api<T>(run: (ctx: Awaited<ReturnType<typeof request.newContext>>) => Promise<T>): Promise<T> {
  const ctx = await request.newContext();
  try {
    return await run(ctx);
  } finally {
    await ctx.dispose();
  }
}

interface ContactCase {
  site: Site;
  overrides: Record<string, unknown>;
  error: string;
}

const REQUIRED = 'All fields are required.';
const INVALID_EMAIL = 'Invalid email address.';

const contactRows = SITES.flatMap((site) => {
  const s = site.toUpperCase();
  const rows: Array<{ id: string; title: string; input: ContactCase }> = [
    { id: `F1-${s}-API-01`, title: `${site} contact: empty name refused`, input: { site, overrides: { name: '' }, error: REQUIRED } },
    { id: `F1-${s}-API-02`, title: `${site} contact: whitespace-only message refused`, input: { site, overrides: { message: '   ' }, error: REQUIRED } },
    { id: `F1-${s}-API-03`, title: `${site} contact: non-string name refused`, input: { site, overrides: { name: 123 }, error: REQUIRED } },
    { id: `F1-${s}-API-04`, title: `${site} contact: email without domain refused`, input: { site, overrides: { email: 'nobody@x' }, error: INVALID_EMAIL } },
    { id: `F1-${s}-API-05`, title: `${site} contact: two recipients in email refused`, input: { site, overrides: { email: 'a@b.co,c@d.co' }, error: INVALID_EMAIL } },
  ];
  return rows;
});

registerCases('forms', contactRows, async (input, info) => {
  const group = `f1-api-${info.title}`;
  return api(async (ctx) => {
    const reply = await postJson(ctx, input.site, '/api/contact', contactBody(input.site, 'api', input.overrides), group);
    expect(reply.status, JSON.stringify(reply.body)).toBe(BAD_REQUEST);
    expect(reply.body.error).toBe(input.error);
    return `400 "${String(reply.body.error)}"`;
  });
});

interface LengthCase {
  field: string;
  length: number;
}

const lengthRows = [
  { id: 'F1-API-LEN-01', title: 'contact: name over 100 chars refused', input: { field: 'name', length: 101 } },
  { id: 'F1-API-LEN-02', title: 'contact: subject over 200 chars refused', input: { field: 'subject', length: 201 } },
  { id: 'F1-API-LEN-03', title: 'contact: message over 5000 chars refused', input: { field: 'message', length: 5001 } },
  { id: 'F1-API-LEN-04', title: 'contact: email over 254 chars refused', input: { field: 'email', length: 255 } },
];

registerCases<LengthCase>('forms', lengthRows, async (input, info) =>
  api(async (ctx) => {
    const value = input.field === 'email' ? `${'a'.repeat(input.length - 7)}@x.co.za` : 'x'.repeat(input.length);
    const reply = await postJson(ctx, 'saoc', '/api/contact', contactBody('saoc', 'len', { [input.field]: value }), `f1-len-${info.title}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(BAD_REQUEST);
    return `400 "${String(reply.body.error)}"`;
  }),
);

registerCases('forms', [
  { id: 'F1-API-BODY-01', title: 'contact: declared oversize body gets 413', input: 'oversize' },
  { id: 'F1-API-BODY-02', title: 'contact: malformed JSON gets 400', input: 'malformed' },
  { id: 'F1-API-BODY-03', title: 'contact: JSON array body gets 400', input: 'array' },
  { id: 'F1-API-HP-01', title: 'contact: filled honeypot answers fake 201', input: 'honeypot' },
], async (kind, info) =>
  api(async (ctx) => {
    const group = `f1-body-${info.title}`;
    if (kind === 'oversize') {
      const reply = await postRaw(ctx, 'saoc', '/api/contact', JSON.stringify({ message: 'x'.repeat(OVERSIZE_BYTES) }), JSON_TYPE, group);
      expect(reply.status).toBe(TOO_LARGE);
    } else if (kind === 'malformed') {
      const reply = await postRaw(ctx, 'saoc', '/api/contact', '{"name": ', RAW_TYPE, group);
      expect(reply.body.error).toBe('Invalid request body.');
      expect(reply.status).toBe(BAD_REQUEST);
    } else if (kind === 'array') {
      const reply = await postRaw(ctx, 'saoc', '/api/contact', '[1,2,3]', JSON_TYPE, group);
      expect(reply.status).toBe(BAD_REQUEST);
    } else {
      const reply = await postJson(ctx, 'saoc', '/api/contact', contactBody('saoc', 'hp', { _hp: 'bot' }), group);
      expect(reply.status).toBe(201);
      expect(reply.body).toEqual({ success: true });
    }
    return kind;
  }),
);

registerCases('forms', SITES.map((site) => ({
  id: `F1-${site.toUpperCase()}-RATE-01`,
  title: `${site} contact: 6th attempt in a bucket gets 429, other IP unaffected`,
  input: site,
})), async (site) =>
  api(async (ctx) => {
    const group = `f1-rate-${site}`;
    for (let attempt = 1; attempt <= RATE_LIMIT_MAX; attempt += 1) {
      const reply = await postJson(ctx, site, '/api/contact', { name: '' }, group);
      expect(reply.status, `attempt ${attempt}`).toBe(BAD_REQUEST);
    }
    const limited = await postJson(ctx, site, '/api/contact', { name: '' }, group);
    expect(limited.status).toBe(HTTP_TOO_MANY);
    expect(limited.body.error).toBe('Too many attempts. Please try again later.');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    const other = await postJson(ctx, site, '/api/contact', { name: '' }, `${group}-other`);
    expect(other.status).toBe(BAD_REQUEST);
    return `Retry-After ${limited.headers['retry-after']}`;
  }),
);

interface SponsorCase {
  overrides: Record<string, unknown>;
  field: string;
}

const sponsorRows: Array<{ id: string; title: string; input: SponsorCase }> = [
  { id: 'F2-API-01', title: 'sponsor: missing consent refused', input: { overrides: { consent: undefined }, field: 'consent' } },
  { id: 'F2-API-02', title: 'sponsor: consent as string "true" refused', input: { overrides: { consent: 'true' }, field: 'consent' } },
  { id: 'F2-API-03', title: 'sponsor: empty contact name refused', input: { overrides: { contactName: '' }, field: 'contactName' } },
  { id: 'F2-API-04', title: 'sponsor: invalid email refused', input: { overrides: { email: 'nope' }, field: 'email' } },
  { id: 'F2-API-05', title: 'sponsor: message under 10 chars refused', input: { overrides: { message: 'short' }, field: 'message' } },
  { id: 'F2-API-06', title: 'sponsor: message over 5000 chars refused', input: { overrides: { message: 'x'.repeat(5001) }, field: 'message' } },
  { id: 'F2-API-07', title: 'sponsor: unknown level refused', input: { overrides: { level: 'platinum' }, field: 'level' } },
  { id: 'F2-API-08', title: 'sponsor: javascript: website refused', input: { overrides: { website: 'javascript:alert(1)' }, field: 'website' } },
  { id: 'F2-API-09', title: 'sponsor: ftp website refused', input: { overrides: { website: 'ftp://example.com' }, field: 'website' } },
  { id: 'F2-API-10', title: 'sponsor: website over 200 chars refused', input: { overrides: { website: `https://example.com/${'a'.repeat(190)}` }, field: 'website' } },
  { id: 'F2-API-11', title: 'sponsor: phone with letters refused', input: { overrides: { phone: 'call me maybe' }, field: 'phone' } },
  { id: 'F2-API-12', title: 'sponsor: contact name over 120 chars refused', input: { overrides: { contactName: 'n'.repeat(121) }, field: 'contactName' } },
  { id: 'F2-API-13', title: 'sponsor: organisation over 160 chars refused', input: { overrides: { organisation: 'o'.repeat(161) }, field: 'organisation' } },
  { id: 'F2-API-14', title: 'sponsor: two recipients in email refused', input: { overrides: { email: 'a@b.co,c@d.co' }, field: 'email' } },
];

registerCases('forms', sponsorRows, async (input, info) =>
  api(async (ctx) => {
    const reply = await postJson(ctx, 'saoc', '/api/sponsors/enquire', sponsorBody('api', input.overrides), `f2-api-${info.title}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(BAD_REQUEST);
    const fields = reply.body.fieldErrors as Record<string, string> | undefined;
    expect(fields, 'fieldErrors present').toBeDefined();
    expect(Object.keys(fields ?? {}), 'names the offending field').toContain(input.field);
    return `400 fieldErrors.${input.field}`;
  }),
);

registerCases('forms', [
  { id: 'F2-API-BODY-01', title: 'sponsor: oversize body gets 413', input: 'oversize' },
  { id: 'F2-API-BODY-02', title: 'sponsor: malformed JSON gets 400', input: 'malformed' },
  { id: 'F2-API-HP-01', title: 'sponsor: filled honeypot answers fake 201', input: 'honeypot' },
  { id: 'F2-NOS-API-01', title: 'sponsor on NOS host: missing consent refused', input: 'nos' },
], async (kind, info) =>
  api(async (ctx) => {
    const group = `f2-body-${info.title}`;
    if (kind === 'oversize') {
      const reply = await postRaw(ctx, 'saoc', '/api/sponsors/enquire', JSON.stringify({ message: 'x'.repeat(OVERSIZE_BYTES) }), JSON_TYPE, group);
      expect(reply.status).toBe(TOO_LARGE);
    } else if (kind === 'malformed') {
      const reply = await postRaw(ctx, 'saoc', '/api/sponsors/enquire', '{"contactName": ', RAW_TYPE, group);
      expect(reply.status).toBe(BAD_REQUEST);
      expect(reply.body.error).toBe('Malformed JSON body.');
    } else if (kind === 'honeypot') {
      const reply = await postJson(ctx, 'saoc', '/api/sponsors/enquire', sponsorBody('hp', { _hp: 'bot' }), group);
      expect(reply.status).toBe(201);
      expect(reply.body).toEqual({ success: true });
    } else {
      const reply = await postJson(ctx, 'nos', '/api/sponsors/enquire', sponsorBody('nos', { consent: false }), group);
      expect(reply.status).toBe(BAD_REQUEST);
    }
    return kind;
  }),
);

registerCases('forms', [
  { id: 'F2-RATE-01', title: 'sponsor: 6th attempt gets 429, other IP unaffected', input: 'rate' },
], async () =>
  api(async (ctx) => {
    const group = 'f2-rate';
    for (let attempt = 1; attempt <= RATE_LIMIT_MAX; attempt += 1) {
      const reply = await postJson(ctx, 'saoc', '/api/sponsors/enquire', {}, group);
      expect(reply.status, `attempt ${attempt}`).toBe(BAD_REQUEST);
    }
    const limited = await postJson(ctx, 'saoc', '/api/sponsors/enquire', {}, group);
    expect(limited.status).toBe(HTTP_TOO_MANY);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    const other = await postJson(ctx, 'saoc', '/api/sponsors/enquire', {}, `${group}-other`);
    expect(other.status).toBe(BAD_REQUEST);
    return `Retry-After ${limited.headers['retry-after']}`;
  }),
);

// F4: societies search (public GET, no limiter), events/submit auth gate.
registerCases('forms', [
  { id: 'F4-SOC-01', title: 'societies search: normal query returns an array', input: 'orchid' },
  { id: 'F4-SOC-02', title: 'societies search: empty query returns an array', input: '' },
  { id: 'F4-SOC-03', title: 'societies search: query over 80 chars returns []', input: 'a'.repeat(81) },
  { id: 'F4-SOC-04', title: 'societies search: regex and script characters are inert', input: '<script>alert(1)</script>.*(' },
], async (query) => {
  const ctx = await request.newContext();
  try {
    const response = await apiCall(ctx, 'GET', `${saocOrigin()}/api/societies/search?q=${encodeURIComponent(query)}`);
    expect(response.status()).toBe(200);
    const body: unknown = await response.json();
    expect(Array.isArray(body) || Array.isArray((body as { results?: unknown }).results)).toBe(true);
    if (query.length > 80) expect(body).toEqual([]);
    return `${response.status()} ${JSON.stringify(body).length} bytes`;
  } finally {
    await ctx.dispose();
  }
});

registerCases('forms', [
  { id: 'F4-EVT-01', title: 'events/submit: no token gets 401', input: {} },
  { id: 'F4-EVT-02', title: 'events/submit: junk bearer token gets 401', input: { authorization: 'Bearer not.a.token' } },
  { id: 'F4-EVT-03', title: 'events/submit: empty bearer gets 401', input: { authorization: 'Bearer ' } },
], async (headers, info) =>
  api(async (ctx) => {
    const reply = await postJson(ctx, 'saoc', '/api/events/submit', { title: `E2E ${runId()} event` }, `f4-evt-${info.title}`, headers);
    expect(reply.status, JSON.stringify(reply.body)).toBe(401);
    return '401';
  }),
);

// F3 API tier: no email is sent by any newsletter endpoint.
registerCases('forms', [
  { id: 'F3-API-01', title: 'newsletter: missing email refused', input: { body: { source: 'saoc-footer' }, field: 'email' } },
  { id: 'F3-API-02', title: 'newsletter: invalid email refused', input: { body: { email: 'nope', source: 'saoc-footer' }, field: 'email' } },
  { id: 'F3-API-03', title: 'newsletter: formula-leading email refused', input: { body: { email: '=cmd@x.co', source: 'saoc-footer' }, field: 'email' } },
  { id: 'F3-API-04', title: 'newsletter: plus-leading email refused', input: { body: { email: '+1@x.co', source: 'saoc-footer' }, field: 'email' } },
  { id: 'F3-API-05', title: 'newsletter: unknown source refused', input: { body: { email: 'a@b.co', source: 'evil' }, field: '' } },
  { id: 'F3-API-06', title: 'newsletter: empty topics refused', input: { body: { email: 'a@b.co', source: 'saoc-footer', topics: [] }, field: 'topics' } },
  { id: 'F3-API-07', title: 'newsletter: unknown topic refused', input: { body: { email: 'a@b.co', source: 'saoc-footer', topics: ['x'] }, field: 'topics' } },
], async (input, info) =>
  api(async (ctx) => {
    const reply = await postJson(ctx, 'saoc', '/api/newsletter/subscribe', input.body, `f3-api-${info.title}`);
    expect(reply.status, JSON.stringify(reply.body)).toBe(BAD_REQUEST);
    if (input.field) expect(reply.body.field).toBe(input.field);
    return `400 "${String(reply.body.error)}"`;
  }),
);

registerCases('forms', [
  { id: 'F3-API-BODY-01', title: 'newsletter: oversize body refused', input: 'oversize' },
  { id: 'F3-API-BODY-02', title: 'newsletter: malformed JSON refused', input: 'malformed' },
  { id: 'F3-API-HP-01', title: 'newsletter: filled honeypot answers fake 200', input: 'honeypot' },
  { id: 'F3-TOK-01', title: 'newsletter unsubscribe: malformed token gets 400', input: 'badtoken' },
  { id: 'F3-TOK-02', title: 'newsletter unsubscribe: well-formed unknown token gets 400', input: 'unknown' },
  { id: 'F3-TOK-03', title: 'newsletter preferences: bad token gets 400', input: 'prefs' },
  { id: 'F3-TOK-04', title: 'newsletter one-click: junk token still answers 200', input: 'oneclick' },
  { id: 'F3-TOK-05', title: 'newsletter one-click: wrong form body gets 400', input: 'oneclick-bad' },
], async (kind, info) =>
  api(async (ctx) => {
    const group = `f3-misc-${info.title}`;
    const unknown = 'A'.repeat(43);
    if (kind === 'oversize') {
      const reply = await postRaw(ctx, 'saoc', '/api/newsletter/subscribe', JSON.stringify({ email: 'x'.repeat(5000) }), JSON_TYPE, group);
      expect(reply.status).toBeGreaterThanOrEqual(BAD_REQUEST);
    } else if (kind === 'malformed') {
      const reply = await postRaw(ctx, 'saoc', '/api/newsletter/subscribe', '{"email":', RAW_TYPE, group);
      expect(reply.status).toBe(BAD_REQUEST);
    } else if (kind === 'honeypot') {
      const reply = await postJson(ctx, 'saoc', '/api/newsletter/subscribe', { email: newsletterEmail('saoc', 'hp'), source: 'saoc-footer', _hp: 'bot' }, group);
      expect(reply.status).toBe(200);
    } else if (kind === 'badtoken') {
      const reply = await postJson(ctx, 'saoc', '/api/newsletter/unsubscribe', { token: 'short' }, group);
      expect(reply.status).toBe(BAD_REQUEST);
    } else if (kind === 'unknown') {
      const reply = await postJson(ctx, 'saoc', '/api/newsletter/unsubscribe', { token: unknown }, group);
      expect(reply.status).toBe(BAD_REQUEST);
    } else if (kind === 'prefs') {
      const reply = await postJson(ctx, 'saoc', '/api/newsletter/preferences', { token: unknown, topics: ['saoc'] }, group);
      expect(reply.status).toBe(BAD_REQUEST);
    } else if (kind === 'oneclick') {
      const reply = await postRaw(ctx, 'saoc', `/api/newsletter/unsubscribe?token=${unknown}`, 'List-Unsubscribe=One-Click', 'application/x-www-form-urlencoded', group);
      expect(reply.status).toBe(200);
    } else {
      const reply = await postRaw(ctx, 'saoc', `/api/newsletter/unsubscribe?token=${unknown}`, 'nope=1', 'application/x-www-form-urlencoded', group);
      expect(reply.status).toBe(BAD_REQUEST);
    }
    return kind;
  }),
);

registerCases('forms', [
  { id: 'F3-RATE-01', title: 'newsletter subscribe: 6th attempt gets 429', input: 'rate' },
], async () =>
  api(async (ctx) => {
    const group = 'f3-rate';
    for (let attempt = 1; attempt <= RATE_LIMIT_MAX; attempt += 1) {
      const reply = await postJson(ctx, 'saoc', '/api/newsletter/subscribe', { email: 'nope' }, group);
      expect(reply.status, `attempt ${attempt}`).toBe(BAD_REQUEST);
    }
    const limited = await postJson(ctx, 'saoc', '/api/newsletter/subscribe', { email: 'nope' }, group);
    expect(limited.status).toBe(HTTP_TOO_MANY);
    return `Retry-After ${limited.headers['retry-after']}`;
  }),
);

registerCases('forms', [
  { id: 'F4-GET-01', title: 'GET on contact route is not a form submit (405)', input: '/api/contact' },
  { id: 'F4-GET-02', title: 'GET on sponsors/enquire is not a form submit (405)', input: '/api/sponsors/enquire' },
], async (route) =>
  api(async (ctx) => {
    const reply = await getJson(ctx, 'saoc', route);
    expect(reply.status).toBe(405);
    return '405';
  }),
);

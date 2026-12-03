// Ticket helpers for round 2 (tickets dev). Local-only: every call goes through a wrapper that
// refuses a non-local host, the same rule as apiCall in ../helpers.ts (which only allows GET/POST).
import { expect, type APIRequestContext } from '@playwright/test';

import { isLocalHostname, LOCAL_ONLY_MESSAGE } from '../helpers';

import { ipHeaders, nosOrigin, runId } from './r2-common';

export const TERMS_VERSION = '01/12/2026';
export const REFUND_VERSION = '01/12/2026';
export const SHOW_ID = 'nationalShow';
export const CHECKOUT_PATH = '/api/tickets/checkout';
const HUB_PATH = '/tickets';
const UUID_VERSION_NIBBLE = '4';

export interface ApiResult {
  status: number;
  text: string;
  json: Record<string, unknown> | null;
  headers: Record<string, string>;
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

interface CallOptions {
  headers?: Record<string, string>;
  data?: string | Buffer;
}

/** Local-only fetch with no redirect following; supports every method the transport cases need. */
export async function localCall(
  request: APIRequestContext,
  method: Method,
  url: string,
  options: CallOptions = {},
): Promise<ApiResult> {
  const { hostname } = new URL(url);
  if (!isLocalHostname(hostname)) throw new Error(`${LOCAL_ONLY_MESSAGE} Refusing call to "${hostname}".`);
  const response = await request.fetch(url, { ...options, method, maxRedirects: 0 });
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>; // JSON.parse output narrowed to a plain object above
    }
  } catch {
    json = null;
  }
  return { status: response.status(), text, json, headers: response.headers() };
}

/** A random v4 UUID (never nil or max). */
export function newKey(): string {
  const hex = (n: number): string =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  const variant = ['8', '9', 'a', 'b'][Math.floor(Math.random() * 4)];
  return `${hex(8)}-${hex(4)}-${UUID_VERSION_NIBBLE}${hex(3)}-${variant}${hex(3)}-${hex(12)}`;
}

export interface Line {
  ticketType: string;
  attendeeName?: string;
  attendeeEmail?: string;
  chosenDay?: unknown;
  registration?: unknown;
  [extra: string]: unknown;
}

/** Unique buyer mailbox per case. Not an inbox plus-address: nothing here is paid, so no mail is
 *  sent, and the held-seat cap (PR #291) collapses plus-tags into one mailbox. */
export function buyerEmail(caseId: string, n = 1): string {
  return `${runId().toLowerCase()}.${caseId.toLowerCase()}.${n}@example.com`;
}

export function attendee(caseId: string, n = 1): { attendeeName: string; attendeeEmail: string } {
  return { attendeeName: `E2E ${runId()} ${caseId} ${n}`, attendeeEmail: buyerEmail(caseId, 1) };
}

/** A plain line for `slug`, with a day when given. */
export function line(caseId: string, slug: string, n = 1, day?: string): Line {
  return { ticketType: slug, ...attendee(caseId, n), ...(day ? { chosenDay: day } : {}) };
}

export interface CheckoutBody {
  showId?: unknown;
  lineItems?: unknown;
  termsAccepted?: unknown;
  termsVersion?: unknown;
  refundPolicyVersion?: unknown;
  [extra: string]: unknown;
}

export function cart(lines: unknown, overrides: CheckoutBody = {}): CheckoutBody {
  return {
    showId: SHOW_ID,
    termsAccepted: true,
    termsVersion: TERMS_VERSION,
    refundPolicyVersion: REFUND_VERSION,
    lineItems: lines,
    ...overrides,
  };
}

interface CheckoutOptions {
  key?: string | null;
  extraHeaders?: Record<string, string>;
  contentType?: string | null;
  rawBody?: string | Buffer;
  method?: Method;
  /** Limiter group: each case gets its own synthetic IP unless it shares one on purpose. */
  group?: string;
}

/** POSTs a checkout from a synthetic IP unique to `caseId` (or `opts.group`). */
export async function checkout(
  request: APIRequestContext,
  caseId: string,
  body: unknown,
  opts: CheckoutOptions = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { ...ipHeaders(opts.group ?? caseId, runId()), ...opts.extraHeaders };
  if (opts.key !== null) headers['Idempotency-Key'] = opts.key ?? newKey();
  if (opts.contentType !== null) headers['content-type'] = opts.contentType ?? 'application/json';
  const data = opts.rawBody ?? JSON.stringify(body);
  return localCall(request, opts.method ?? 'POST', `${nosOrigin()}${CHECKOUT_PATH}`, { headers, data });
}

export async function ticketStatus(
  request: APIRequestContext,
  ref: string,
  group = 'status',
): Promise<ApiResult> {
  const url = `${nosOrigin()}/api/tickets/status?ref=${encodeURIComponent(ref)}`;
  return localCall(request, 'GET', url, { headers: ipHeaders(group, runId()) });
}

// ---- Catalogue (parsed from the live hub, so totals follow whatever Sanity sells today) ----

export interface CatalogueEntry {
  slug: string;
  price: number;
  remaining: number | null;
  state: string;
}

let catalogueCache: Map<string, CatalogueEntry> | null = null;

const ENTRY_PATTERN =
  /\\"slug\\":\\"([a-z0-9-]+)\\",\\"name\\":(?:null|\\"[^"\\]*\\"),\\"state\\":\\"([a-z-]+)\\",\\"price\\":(\d+(?:\.\d+)?)[^]*?\\"scarcity\\":(null|\{\\"remaining\\":(\d+))/g;

/** Reads slug, price, state and remaining seats from the hub's server-rendered payload. */
export async function loadCatalogue(request: APIRequestContext, refresh = false): Promise<Map<string, CatalogueEntry>> {
  if (catalogueCache && !refresh) return catalogueCache;
  const hub = await localCall(request, 'GET', `${nosOrigin()}${HUB_PATH}`, { headers: ipHeaders('hub', runId()) });
  expect(hub.status, 'hub renders').toBe(200);
  const found = new Map<string, CatalogueEntry>();
  for (const match of hub.text.matchAll(ENTRY_PATTERN)) {
    const [, slug, state, price, , remaining] = match;
    if (!found.has(slug)) {
      found.set(slug, { slug, price: Number(price), state, remaining: remaining === undefined ? null : Number(remaining) });
    }
  }
  expect(found.size, 'hub lists ticket types').toBeGreaterThan(3);
  catalogueCache = found;
  return found;
}

export function priceOf(catalogue: Map<string, CatalogueEntry>, slug: string): number {
  const entry = catalogue.get(slug);
  if (!entry) throw new Error(`Ticket type ${slug} is not on the hub.`);
  return entry.price;
}

/** Sum of price over lines, as the server's two-decimal string. */
export function expectedTotal(catalogue: Map<string, CatalogueEntry>, lines: Array<{ ticketType: string }>): string {
  return lines.reduce((sum, item) => sum + priceOf(catalogue, item.ticketType), 0).toFixed(2);
}

/** Asserts a 201 and returns the booking ref; also checks amount and positions against the lines. */
export async function expectCreated(
  request: APIRequestContext,
  result: ApiResult,
  lines: Array<{ ticketType: string }>,
): Promise<string> {
  expect(result.status, `checkout body: ${result.text.slice(0, 300)}`).toBe(201);
  const body = result.json ?? {};
  const catalogue = await loadCatalogue(request);
  expect(body.amount, 'amount equals sum(price)').toBe(expectedTotal(catalogue, lines));
  const positions = body.positions as unknown[];
  expect(Array.isArray(positions) && positions.length, 'one position per ticket').toBe(lines.length);
  const ref = String(body.bookingRef);
  const status = await ticketStatus(request, ref);
  expect(status.json?.status, 'new order is reserved, not paid').toBe('reserved');
  return ref;
}

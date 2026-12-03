// Helpers for launch test round 2, vendors (matrix section V). Local only: every call goes
// through apiCall (refuses a non-local host) and every record carries the run id.
import { request as playwrightRequest, type APIRequestContext, type APIResponse } from '@playwright/test';

import { apiCall, ipHeaders, nosOrigin, runId, tag } from './r2-common';

export const BRIDGE_ORIGIN = process.env.R2_BRIDGE_ORIGIN ?? 'http://127.0.0.1:47613';
const BRIDGE_POLL_MS = 1_000;
const BRIDGE_TIMEOUT_MS = 120_000;
export const MAX_APPLY_SUCCESSES = 8;
export const MAX_APPLY_BODY_BYTES = 16_384;

export const VALID_PHONE = '+27821234567';
export const CATEGORY_SLUGS = [
  'orchids', 'cites-listed-plants', 'indoor-plants', 'succulents', 'rare-plants',
  'exotic-plants', 'indigenous-plants', 'orchid-growing-supplies',
  'greenhouse-hardware-infrastructure', 'fertilisers-growing-media', 'books-publications',
  'art', 'ceramics', 'food-beverage-retailer',
] as const;

export interface ApplyPayload {
  businessName?: unknown;
  tradingName?: unknown;
  contactPersonName?: unknown;
  contactEmail?: unknown;
  contactCellPhone?: unknown;
  vendorCategory?: unknown;
  indicativeBoothCount?: unknown;
  _hp?: unknown;
  [extra: string]: unknown;
}

/** A valid application. Pass `undefined` for a key in `over` to drop it from the body. */
export function validApplication(label: string, email: string, over: ApplyPayload = {}): ApplyPayload {
  const base: ApplyPayload = {
    businessName: tag(label),
    contactPersonName: tag(`${label} Contact`),
    contactEmail: email,
    contactCellPhone: VALID_PHONE,
    vendorCategory: ['orchids'],
    indicativeBoothCount: 1,
  };
  const merged: ApplyPayload = { ...base, ...over };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return merged;
}

/** Runs `fn` with a fresh local API context that is always disposed. */
export async function withApi<T>(fn: (api: APIRequestContext) => Promise<T>): Promise<T> {
  const api = await playwrightRequest.newContext();
  try {
    return await fn(api);
  } finally {
    await api.dispose();
  }
}

export interface Parsed {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: Record<string, unknown> | null;
}

export async function parse(response: APIResponse): Promise<Parsed> {
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null) json = value as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: response.status(), headers: response.headers(), text, json };
}

/** POST to /api/vendors/apply from a synthetic client IP unique to `group`. */
export async function applyApi(
  api: APIRequestContext,
  group: string,
  body: unknown,
  extra: { raw?: string; contentType?: string } = {},
): Promise<Parsed> {
  const headers: Record<string, string> = { ...ipHeaders(group, runId()) };
  headers['content-type'] = extra.contentType ?? 'application/json';
  const response = await apiCall(api, 'POST', `${nosOrigin()}/api/vendors/apply`, {
    headers,
    data: extra.raw !== undefined ? Buffer.from(extra.raw, 'utf8') : body,
  });
  return parse(response);
}

/** Short summary of a response for the results table. */
export function brief(res: Parsed): string {
  return `${res.status} ${res.text.slice(0, 160)}`;
}

// ---- Admin bridge client (queue server: e2e/launch/round2/bridge-server.mjs) --------------

export interface BridgeResult {
  status: number;
  body: unknown;
}

/** Sends one /api/admin/ call through the lead's signed-in tab and waits for the answer. */
export async function bridgeAdmin(
  method: 'GET' | 'POST',
  urlPath: string,
  data?: unknown,
): Promise<BridgeResult> {
  if (!urlPath.startsWith('/api/admin/')) throw new Error(`bridge: not an admin path: ${urlPath}`);
  const queued = await fetch(`${BRIDGE_ORIGIN}/enqueue`, {
    method: 'POST',
    body: JSON.stringify({ method, path: urlPath, data: data ?? null }),
  });
  if (!queued.ok) throw new Error(`bridge enqueue refused: ${queued.status}`);
  const { id } = (await queued.json()) as { id: number };
  const deadline = Date.now() + BRIDGE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const res = await fetch(`${BRIDGE_ORIGIN}/result/${id}`);
    if (res.status === 200) return (await res.json()) as BridgeResult;
    await new Promise((resolve) => setTimeout(resolve, BRIDGE_POLL_MS));
  }
  throw new Error(`bridge call ${id} (${method} ${urlPath}) unanswered after ${BRIDGE_TIMEOUT_MS} ms; is the pump injected?`);
}

/** True when the pump is currently long-polling the queue (an admin tab is attached). */
export async function bridgeAttached(): Promise<boolean> {
  try {
    const res = await fetch(`${BRIDGE_ORIGIN}/status`);
    const body = (await res.json()) as { polling: number };
    return body.polling > 0;
  } catch {
    return false;
  }
}

/** Finds the first object in a nested admin list response whose JSON mentions `needle`. */
export function findRow(rows: unknown, needle: string): Record<string, unknown> | null {
  const lower = needle.toLowerCase();
  const stack: unknown[] = [rows];
  while (stack.length > 0) {
    const item = stack.pop();
    if (Array.isArray(item)) {
      for (const entry of item) {
        if (
          typeof entry === 'object' && entry !== null
          && typeof (entry as Record<string, unknown>).id === 'string'
          && JSON.stringify(entry).toLowerCase().includes(lower)
        ) {
          return entry as Record<string, unknown>;
        }
        stack.push(entry);
      }
    } else if (typeof item === 'object' && item !== null) {
      stack.push(...Object.values(item));
    }
  }
  return null;
}

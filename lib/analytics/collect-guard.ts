// Rewrites or drops every hit to a GA collect endpoint, including gtag.js automatic hits. See docs/analytics.md.
import { ALLOWED_EVENTS, AUTOMATIC_EVENTS, EVENT_SCHEMA, isPublicSlug, sanitisePageLocation, sanitiseReferrer } from './sanitise';

export const OWN_ORIGINS: readonly string[] = ['https://saoc.co.za', 'https://www.saoc.co.za', 'https://nos.saoc.co.za'];

const COLLECT_PATH = /\/(?:[gjr]\/)?collect\/?$/;
const SAFE_EP = /^[A-Za-z0-9._:/ -]{0,100}$/;
const RESIDUAL = [/[^\s@]+@[^\s@]+/, /[a-z]{3,5}-\d{4}-[a-z0-9]{4,8}/i, /[?&](?:ref|token|code|email|name|phone)=/i, /tkn_/i];

export function isCollectUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  const h = u.hostname;
  const ga = h === 'google-analytics.com' || h.endsWith('.google-analytics.com') || h === 'analytics.google.com' || h.endsWith('.analytics.google.com');
  const gtm = h === 'googletagmanager.com' || h.endsWith('.googletagmanager.com');
  return (ga || gtm) && COLLECT_PATH.test(u.pathname);
}

function allowedParamNames(en: string): string[] {
  const own = Object.hasOwn(EVENT_SCHEMA, en) ? Object.keys(EVENT_SCHEMA[en]) : [];
  return [...own.filter((k) => k !== 'items' && k !== 'currency'), 'engagement_time_msec'];
}

function itemOk(v: string): boolean {
  const [id, ...rest] = v.split('~');
  if (!id.startsWith('id') || !isPublicSlug(id.slice(2))) return false;
  return rest.every((t) => /^qt\d{1,2}$/.test(t) || /^pr\d+(\.\d+)?$/.test(t));
}

function scrubLine(p: URLSearchParams, fallback: { title: string | null; staff: boolean }): { p: URLSearchParams; title: string | null; staff: boolean } | null {
  const en = p.get('en');
  if (en === null || !ALLOWED_EVENTS.includes(en)) return null;
  let title = fallback.title;
  let staff = fallback.staff;
  const dl = p.get('dl');
  if (dl !== null) {
    let u: URL;
    try {
      u = new URL(dl);
    } catch {
      return null;
    }
    if (!OWN_ORIGINS.includes(u.origin)) return null;
    const page = sanitisePageLocation(u.origin, u.pathname);
    p.set('dl', page.location);
    title = page.title;
    staff = page.staff;
  }
  const dr = p.get('dr');
  if (dr !== null) p.set('dr', sanitiseReferrer(dr, OWN_ORIGINS));
  if (p.has('dt')) {
    if (title) p.set('dt', title);
    else p.delete('dt');
  }
  // Staff surfaces (admin, door, studio, api): automatic events only, never a custom one.
  if (staff && !AUTOMATIC_EVENTS.includes(en)) return null;
  const names = allowedParamNames(en);
  for (const key of [...new Set(p.keys())]) {
    const value = p.get(key) ?? '';
    if (key === 'uid' || key.startsWith('up.') || key.startsWith('upn.')) {
      p.delete(key);
    } else if (key.startsWith('ep.') || key.startsWith('epn.')) {
      const name = key.slice(key.indexOf('.') + 1);
      if (!names.includes(name)) p.delete(key);
      else if (!SAFE_EP.test(value)) return null;
    } else if (/^pr\d+$/.test(key)) {
      if (!itemOk(value)) return null;
    } else if (!['dl', 'dr', 'dt', 'en'].includes(key)) {
      if (RESIDUAL.some((re) => re.test(value))) return null;
    }
  }
  return { p, title, staff };
}

export function scrubCollect(rawUrl: string, body: string | null): { url: string; body: string | null } | null {
  if (!isCollectUrl(rawUrl)) return { url: rawUrl, body };
  try {
    return scrubCollectUnsafe(rawUrl, body);
  } catch {
    return null;
  }
}

function scrubCollectUnsafe(rawUrl: string, body: string | null): { url: string; body: string | null } | null {
  const u = new URL(rawUrl);
  const head = scrubLine(new URLSearchParams(u.search), { title: null, staff: false });
  if (!head) return null;
  u.search = head.p.toString();
  if (body === null || body === '') return { url: u.toString(), body };
  const kept: string[] = [];
  for (const line of body.split('\n')) {
    if (line.trim() === '') continue;
    const s = scrubLine(new URLSearchParams(line), { title: head.title, staff: head.staff });
    if (s) kept.push(s.p.toString());
  }
  return { url: u.toString(), body: kept.join('\n') };
}

type Fn = (...args: never[]) => unknown;
export interface GuardTarget {
  navigator?: { sendBeacon?: (url: string, data?: unknown) => boolean };
  fetch?: (input: unknown, init?: { body?: unknown }) => Promise<unknown>;
  XMLHttpRequest?: { prototype: Record<string, unknown> };
  HTMLImageElement?: { prototype: object };
  Response?: new (body: null, init: { status: number }) => unknown;
}

export function installCollectGuard(t: GuardTarget): void {
  const nav = t.navigator;
  if (nav && typeof nav.sendBeacon === 'function') {
    const orig = nav.sendBeacon.bind(nav);
    nav.sendBeacon = (url: string, data?: unknown): boolean => {
      if (!isCollectUrl(String(url))) return orig(url, data);
      if (data !== undefined && data !== null && typeof data !== 'string') return true;
      const s = scrubCollect(String(url), (data as string | undefined) ?? null);
      if (s === null) return true;
      try {
        return orig(s.url, s.body ?? undefined);
      } catch {
        return false;
      }
    };
  }
  if (typeof t.fetch === 'function') {
    const orig = t.fetch.bind(t);
    t.fetch = (input: unknown, init?: { body?: unknown }): Promise<unknown> => {
      const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
      if (!isCollectUrl(url)) return orig(input, init);
      const raw = init?.body;
      if (raw !== undefined && raw !== null && typeof raw !== 'string') return Promise.resolve(new (t.Response ?? Response)(null, { status: 204 }));
      const s = scrubCollect(url, (raw as string | undefined) ?? null);
      if (s === null) return Promise.resolve(new (t.Response ?? Response)(null, { status: 204 }));
      return orig(s.url, { ...init, body: s.body ?? undefined });
    };
  }
  const xhr = t.XMLHttpRequest?.prototype;
  if (xhr) {
    const open = xhr.open as Fn;
    const send = xhr.send as Fn;
    const setHeader = xhr.setRequestHeader as Fn | undefined;
    const pending = new WeakMap<object, { args: unknown[]; headers: unknown[][] }>();
    xhr.open = function (this: object, ...args: unknown[]): unknown {
      if (!isCollectUrl(String(args[1]))) return (open as unknown as (...a: unknown[]) => unknown).apply(this, args);
      pending.set(this, { args, headers: [] });
      return undefined;
    };
    if (setHeader) {
      xhr.setRequestHeader = function (this: object, ...args: unknown[]): unknown {
        const p = pending.get(this);
        if (p) {
          p.headers.push(args);
          return undefined;
        }
        return (setHeader as unknown as (...a: unknown[]) => unknown).apply(this, args);
      };
    }
    xhr.send = function (this: object, body?: unknown): unknown {
      const p = pending.get(this);
      if (!p) return (send as unknown as (...a: unknown[]) => unknown).call(this, body);
      pending.delete(this);
      if (body !== undefined && body !== null && typeof body !== 'string') return undefined;
      const s = scrubCollect(String(p.args[1]), (body as string | undefined) ?? null);
      if (s === null) return undefined;
      try {
        (open as unknown as (...a: unknown[]) => unknown).apply(this, [p.args[0], s.url, ...p.args.slice(2)]);
        for (const h of p.headers) (setHeader as unknown as (...a: unknown[]) => unknown).apply(this, h);
        return (send as unknown as (...a: unknown[]) => unknown).call(this, s.body ?? undefined);
      } catch {
        return undefined;
      }
    };
  }
  const img = t.HTMLImageElement?.prototype;
  if (img) {
    const d = Object.getOwnPropertyDescriptor(img, 'src');
    if (d?.set && d.get) {
      const set = d.set;
      Object.defineProperty(img, 'src', {
        configurable: true,
        get: d.get,
        set(this: object, value: string) {
          if (!isCollectUrl(String(value))) return set.call(this, value);
          const s = scrubCollect(String(value), null);
          if (s !== null) set.call(this, s.url);
        },
      });
    }
  }
}

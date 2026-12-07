// Rebuilds or drops every hit to a GA collect endpoint, including gtag.js automatic hits. See docs/analytics.md.
// The guard REBUILDS every collect hit from a closed allowlist of keys. It never edits the incoming hit, so a key
// nobody thought of cannot pass: it is not copied.
import { ALLOWED_EVENTS, EVENT_SCHEMA, STAFF_EVENTS, isEngagementText, isMoneyText, isPublicSlug, isQtyText, sanitiseOutboundUrl, sanitisePageLocation, sanitiseReferrer } from './sanitise';

export const OWN_ORIGINS: readonly string[] = ['https://saoc.co.za', 'https://www.saoc.co.za', 'https://nos.saoc.co.za'];

const COLLECT_PATH = /\/(?:[gjr]\/)?collect\/?$/;
const SAFE_EP = /^[A-Za-z0-9._:/ -]{0,100}$/;

// Closed set of plain keys GA4 needs, each with a strict format. A key outside this table, outside the rebuilt keys
// (dl dr dt en), outside ep.* and epn.* and outside pr<n> is DELETED. A key in the table whose value fails its
// format, or that appears more than once, DROPS the whole hit: it is no longer a hit this site produced.
const PLAIN_KEYS: Readonly<Record<string, RegExp>> = {
  v: /^2$/,
  tid: /^G-[A-Z0-9]{6,12}$/,
  gtm: /^[0-9a-z]{2,20}$/,
  // GA's own client id shape: a 5 to 10 digit random part, a dot, a 10 digit unix time. A bare number (a phone
  // number) or any word does not match.
  cid: /^\d{5,10}\.(?:1[6-9]|[23]\d|40)\d{8}$/,
  // sid and the time half of cid are unix seconds, 1.6e9 to 4.1e9, so they are never a phone-shaped number.
  sid: /^(?:1[6-9]|[23]\d|40)\d{8}$/,
  sct: /^\d{1,3}$/,
  seg: /^[01]$/,
  _p: /^\d{1,16}$/,
  _s: /^\d{1,4}$/,
  _et: /^[1-9]\d{0,6}$/,
  _fv: /^[01]$/,
  _nsi: /^[01]$/,
  _ss: /^[01]$/,
  _ee: /^[01]$/,
  ul: /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/,
  sr: /^\d{3,5}x\d{3,5}$/,
  gcd: /^[0-9A-Za-z]{4,40}$/,
  npa: /^[01]$/,
  dma: /^[01]$/,
  tag_exp: /^[0-9a-z~.]{1,120}$/,
  cu: /^[A-Z]{3}$/,
};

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

// A custom parameter value must pass the same rule the client schema applies, not just a character set.
// link_origin is the outbound rule: an origin (no path) or the mailto and tel scheme, nothing else.
function paramOk(en: string, name: string, value: string, numeric: boolean): boolean {
  if (name === 'engagement_time_msec') return isEngagementText(value);
  if (name === 'link_origin') {
    const clean = sanitiseOutboundUrl(value, OWN_ORIGINS);
    return clean !== '' && clean === value;
  }
  if (!SAFE_EP.test(value)) return false;
  // A numeric parameter is a plain decimal in the money rule, never exponent or a long digit run.
  if (numeric && !isMoneyText(value)) return false;
  const rule = Object.hasOwn(EVENT_SCHEMA, en) ? EVENT_SCHEMA[en][name] : undefined;
  return rule === undefined ? true : rule(numeric ? Number(value) : value);
}

function itemOk(v: string): boolean {
  const [id, ...rest] = v.split('~');
  if (!id.startsWith('id') || !isPublicSlug(id.slice(2))) return false;
  const qts = rest.filter((t) => t.startsWith('qt'));
  const prs = rest.filter((t) => t.startsWith('pr'));
  if (qts.length > 1 || prs.length > 1 || qts.length + prs.length !== rest.length) return false;
  return qts.every((t) => isQtyText(t.slice(2))) && prs.every((t) => isMoneyText(t.slice(2)));
}

// fallback is null for the head line (the URL query): that line MUST carry its own dl, so a hit whose page cannot be
// classified is dropped (fail closed). A body line without dl inherits the head's page.
function scrubLine(input: URLSearchParams, fallback: { title: string | null; staff: boolean } | null): { p: URLSearchParams; title: string | null; staff: boolean } | null {
  if (input.getAll('en').length !== 1) return null;
  const en = input.get('en') ?? '';
  if (!ALLOWED_EVENTS.includes(en)) return null;
  let title = fallback ? fallback.title : null;
  let staff = fallback ? fallback.staff : false;
  if (!fallback && !input.has('dl')) return null;
  const dl = input.get('dl');
  let location: string | null = null;
  if (input.has('dl')) {
    if (input.getAll('dl').length !== 1 || dl === null) return null;
    let u: URL;
    try {
      u = new URL(dl);
    } catch {
      return null;
    }
    if (!OWN_ORIGINS.includes(u.origin)) return null;
    const page = sanitisePageLocation(u.origin, u.pathname);
    location = page.location;
    title = page.title;
    staff = page.staff;
  }
  // Staff surfaces (admin, door, studio, api): page_view only. Automatic events such as session_start,
  // first_visit and user_engagement are dropped too, so the rule has no list to keep in step.
  if (staff && !STAFF_EVENTS.includes(en)) return null;
  const names = allowedParamNames(en);
  const out = new URLSearchParams();
  for (const key of [...new Set(input.keys())]) {
    const values = input.getAll(key);
    if (key === 'dl') {
      out.append('dl', location ?? '');
    } else if (key === 'dr') {
      if (values.length !== 1) return null;
      out.append('dr', sanitiseReferrer(values[0], OWN_ORIGINS));
    } else if (key === 'dt') {
      if (title) out.append('dt', title);
    } else if (key === 'en') {
      out.append('en', en);
    } else if (Object.hasOwn(PLAIN_KEYS, key)) {
      if (values.length !== 1 || !PLAIN_KEYS[key].test(values[0])) return null;
      out.append(key, values[0]);
    } else if (key.startsWith('ep.') || key.startsWith('epn.')) {
      const name = key.slice(key.indexOf('.') + 1);
      if (!names.includes(name)) continue;
      if (values.length !== 1 || !paramOk(en, name, values[0], key.startsWith('epn.'))) return null;
      out.append(key, values[0]);
    } else if (/^pr\d+$/.test(key)) {
      if (values.length !== 1 || !itemOk(values[0])) return null;
      out.append(key, values[0]);
    }
    // Anything else (uid, user_id, up.*, upn.*, ref, id, foo, a future key) is not copied.
  }
  return { p: out, title, staff };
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
  const head = scrubLine(new URLSearchParams(u.search), null);
  if (!head) return null;
  u.search = head.p.toString();
  u.hash = '';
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
    const abort = xhr.abort as Fn | undefined;
    const pending = new WeakMap<object, { args: unknown[]; headers: unknown[][] }>();
    xhr.open = function (this: object, ...args: unknown[]): unknown {
      // A new open() always replaces the previous one, so a pending collect request never outlives it.
      if (!isCollectUrl(String(args[1]))) {
        pending.delete(this);
        return (open as unknown as (...a: unknown[]) => unknown).apply(this, args);
      }
      pending.set(this, { args, headers: [] });
      return undefined;
    };
    if (abort) {
      // abort() cancels the held request, so a later send() on the same object has nothing to send.
      xhr.abort = function (this: object, ...args: unknown[]): unknown {
        pending.delete(this);
        return (abort as unknown as (...a: unknown[]) => unknown).apply(this, args);
      };
    }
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
  const img = t.HTMLImageElement?.prototype as Record<string, unknown> | undefined;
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
    // img.setAttribute('src', url) reaches the same network request as the src setter, so it gets the same rule.
    const setAttribute = img.setAttribute as ((...a: unknown[]) => unknown) | undefined;
    if (typeof setAttribute === 'function') {
      img.setAttribute = function (this: object, name: unknown, value: unknown): unknown {
        if (String(name).toLowerCase() !== 'src' || !isCollectUrl(String(value))) return setAttribute.call(this, name, value);
        const s = scrubCollect(String(value), null);
        return s === null ? undefined : setAttribute.call(this, name, s.url);
      };
    }
  }
}

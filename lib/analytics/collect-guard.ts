// Rebuilds or drops every hit to a GA collect endpoint, including gtag.js automatic hits. See docs/analytics.md.
// The guard REBUILDS every collect hit from a closed allowlist of keys. It never edits the incoming hit, so a key
// nobody thought of cannot pass: it is not copied.
import { GA_MEASUREMENT_ID } from '@/lib/analytics';
import { ENV_HOSTS } from '@/lib/deploy-env';

import { ALLOWED_EVENTS, ENGAGEMENT_MAX_MS, EVENT_SCHEMA, ITEM_IDS, MAX_ITEMS, STAFF_EVENTS, intText, isEngagementText, isMoneyText, isQtyText, sanitiseOutboundUrl, sanitisePageLocation, sanitiseReferrer } from './sanitise';

const HTTPS_SCHEME = 'https://';

// The live hosts of the one host table (lib/deploy-env.ts), the same table the tag's host gate reads, as https
// origins: saoc.co.za, www.saoc.co.za and nos.saoc.co.za. No literal origin in lib/ (audit-fixes-2026-10-25 A9).
export const OWN_ORIGINS: readonly string[] = Object.keys(ENV_HOSTS.live).map((host) => `${HTTPS_SCHEME}${host}`);

const COLLECT_PATH = /\/(?:[gjr]\/)?collect\/?$/;
const SAFE_EP = /^[A-Za-z0-9._:/ -]{0,100}$/;

// Closed set of plain keys GA4 reporting needs. Each is a constant, a closed enum or a numerically bounded value, in
// the shortest format that works (docs/analytics.md). A key outside this table, outside the rebuilt keys
// (dl dr dt en), outside ep.* and epn.* and outside pr1 to pr10 is DELETED. A key in the table whose value fails
// its rule, or that appears more than once, DROPS the whole line: it is no longer a hit this site produced.
// Dropped from the table as not needed for our reports: gtm, gcd, tag_exp, npa, dma (Tag Manager and consent-mode
// internals, we use gtag.js with no Consent Mode and no ads).
const flag = (v: string): boolean => v === '0' || v === '1';
const unixSeconds = (v: string): boolean => intText(v, 1_600_000_000, 4_100_000_000);
const PLAIN_KEYS: Readonly<Record<string, (v: string) => boolean>> = {
  v: (v) => v === '2',
  // The one measurement ID the tag loads (lib/analytics.ts), never a second copy.
  tid: (v) => v === GA_MEASUREMENT_ID,
  // GA's own client id: a random part of 5 to 10 digits, a dot, unix seconds. We never feed data into it (static check ids).
  cid: (v) => {
    const m = /^(\d{5,10})\.(\d{10})$/.exec(v);
    return m !== null && unixSeconds(m[2]);
  },
  sid: unixSeconds,
  sct: (v) => intText(v, 1, 999),
  seg: flag,
  _p: (v) => intText(v, 1, 9_999_999_999_999_999),
  _s: (v) => intText(v, 1, 9999),
  _et: (v) => intText(v, 1, ENGAGEMENT_MAX_MS),
  _fv: flag,
  _nsi: flag,
  _ss: flag,
  _ee: flag,
  // Two lowercase letters, with an optional dash and two lowercase letters (en, en-us, af, zu-za). Anything else drops.
  ul: (v) => /^[a-z]{2}(?:-[a-z]{2})?$/.test(v),
  sr: (v) => {
    const m = /^(\d{3,5})x(\d{3,5})$/.exec(v);
    return m !== null && intText(m[1], 100, 20000) && intText(m[2], 100, 20000);
  },
  cu: (v) => v === 'ZAR',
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
  if (!id.startsWith('id') || !ITEM_IDS.includes(id.slice(2))) return false;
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
    // Staff wins: a staff head or a staff line makes the line staff, so a mixed batch never upgrades to public.
    staff = staff || page.staff;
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
      if (values.length !== 1 || !PLAIN_KEYS[key](values[0])) return null;
      out.append(key, values[0]);
    } else if (key.startsWith('ep.') || key.startsWith('epn.')) {
      const name = key.slice(key.indexOf('.') + 1);
      if (!names.includes(name)) continue;
      if (values.length !== 1 || !paramOk(en, name, values[0], key.startsWith('epn.'))) return null;
      out.append(key, values[0]);
    } else if (/^pr\d+$/.test(key)) {
      // pr1 to pr10 only (the client sends at most MAX_ITEMS items); any other index, even pr0 or pr01, drops the line.
      if (!intText(key.slice(2), 1, MAX_ITEMS)) return null;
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

// The wrapper never throws or changes behaviour for input it cannot classify. The target is read ONCE, inside a try:
// a string as is, a Request-like object by its url, anything else coerced with String() exactly once. `arg` is what to
// hand the native function when the call is not a collect hit: the coerced string when we coerced (native would coerce
// the same value to the same string, and a toString with side effects now runs once, as natively), the original
// otherwise (null, undefined, a Symbol, an object we did not coerce, or any value whose coercion threw).
interface Target {
  collect: string | null;
  arg: unknown;
}
function targetOf(v: unknown): Target {
  try {
    if (typeof v === 'string') return { collect: isCollectUrl(v) ? v : null, arg: v };
    if (v === null || v === undefined || typeof v === 'symbol') return { collect: null, arg: v };
    if (typeof v === 'object') {
      const u = (v as { url?: unknown }).url;
      if (typeof u === 'string') return { collect: isCollectUrl(u) ? u : null, arg: v };
    }
    const s = String(v);
    return { collect: isCollectUrl(s) ? s : null, arg: s };
  } catch {
    return { collect: null, arg: v };
  }
}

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
      const target = targetOf(url);
      if (target.collect === null) return orig(target.arg as string, data);
      if (data !== undefined && data !== null && typeof data !== 'string') return true;
      const s = scrubCollect(target.collect, (data as string | undefined) ?? null);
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
      const target = targetOf(input);
      if (target.collect === null) return orig(target.arg, init);
      const url = target.collect;
      let raw: unknown;
      try {
        raw = init?.body;
      } catch {
        return Promise.resolve(new (t.Response ?? Response)(null, { status: 204 }));
      }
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
    const pending = new WeakMap<object, { args: unknown[]; collect: string; headers: unknown[][] }>();
    xhr.open = function (this: object, ...args: unknown[]): unknown {
      // A new open() always replaces the previous one, so a pending collect request never outlives it.
      const target = targetOf(args[1]);
      if (target.collect === null) {
        pending.delete(this);
        const passed = args.slice();
        if (passed.length > 1) passed[1] = target.arg;
        return (open as unknown as (...a: unknown[]) => unknown).apply(this, passed);
      }
      pending.set(this, { args, collect: target.collect, headers: [] });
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
      const s = scrubCollect(p.collect, (body as string | undefined) ?? null);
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
          const target = targetOf(value);
          if (target.collect === null) return set.call(this, target.arg as string);
          const s = scrubCollect(target.collect, null);
          if (s !== null) set.call(this, s.url);
        },
      });
    }
    // img.setAttribute('src', url) reaches the same network request as the src setter, so it gets the same rule.
    const setAttribute = img.setAttribute as ((...a: unknown[]) => unknown) | undefined;
    if (typeof setAttribute === 'function') {
      img.setAttribute = function (this: object, name: unknown, value: unknown): unknown {
        // The name is coerced the way native does (a String object or any toString object), once, inside a try.
        let nameStr: string | null = null;
        try {
          nameStr = typeof name === 'string' ? name : String(name);
        } catch {
          nameStr = null;
        }
        if (nameStr === null || nameStr.toLowerCase() !== 'src') return setAttribute.call(this, nameStr ?? name, value);
        const target = targetOf(value);
        if (target.collect === null) return setAttribute.call(this, nameStr, target.arg);
        const s = scrubCollect(target.collect, null);
        return s === null ? undefined : setAttribute.call(this, nameStr, s.url);
      };
    }
  }
}

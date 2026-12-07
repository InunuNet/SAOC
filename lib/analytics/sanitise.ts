// Route templating, closed event schema and purchase gate for GA4. Pure and edge-safe; see docs/analytics.md.
export interface RouteHit {
  id: string;
  title: string;
  path: string;
  // Staff surfaces (admin, door, studio, api, admin fixtures): page_view only, never a custom event.
  staff: boolean;
}

const SEG = /^(?:[a-z][a-z0-9-]{0,48}|\d{4})$/;
const REF = /^[a-z]{3,5}-\d{4}-[a-z0-9]{4,8}$/i;

export function isPublicSlug(s: string): boolean {
  return SEG.test(s) && !REF.test(s) && !/\d{6,}/.test(s) && !/[a-f0-9]{16,}/.test(s.replace(/-/g, ''));
}

const TITLES: Readonly<Record<string, string>> = {
  home: 'Home',
  'not-found': 'Page not found',
  'tickets-hub': 'Tickets',
  'ticket-type': 'Ticket purchase',
  'ticket-flow': 'Ticket purchase step',
  'ticket-confirmation': 'Ticket confirmation',
  'ticket-cancelled': 'Ticket payment cancelled',
  'ticket-recover': 'Ticket recovery',
  'vendors-hub': 'Vendors',
  'vendor-apply': 'Vendor application',
  'vendor-register': 'Vendor registration',
  'vendor-payment': 'Vendor stand payment',
  'vendor-payment-status': 'Vendor payment status',
  'vendor-photos': 'Vendor photo upload',
  'vendors-other': 'Vendors page',
  'vsp-other': 'Vendor payment return',
  events: 'Events',
  'event-submit': 'Event submission',
  'event-page': 'Event',
  societies: 'Societies',
  'society-page': 'Society',
  contact: 'Contact',
  members: 'Members',
  'media-kit': 'Media kit',
  'newsletter-unsubscribe': 'Newsletter unsubscribe',
  'newsletter-other': 'Newsletter',
  'content-page': 'Content page',
  'admin-home': 'Admin home',
  'admin-login': 'Admin sign in',
  'admin-tickets': 'Admin tickets',
  'admin-payments': 'Admin payments',
  'admin-settings': 'Admin settings',
  'admin-newsletter': 'Admin newsletter',
  'admin-vendors': 'Admin vendors',
  'admin-vendor-applications': 'Admin vendor applications',
  'admin-vendor': 'Admin vendor',
  'admin-other': 'Admin page',
  door: 'Door scanner',
  studio: 'Studio',
  api: 'API',
  'ticket-fixture': 'Ticket fixture',
  'events-fixture': 'Events fixture',
  'media-kit-fixture': 'Media kit fixture',
  'admin-fixture': 'Admin fixture',
};

export const ROUTE_IDS: readonly string[] = Object.keys(TITLES);
export const STAFF_IDS: readonly string[] = ['admin-home', 'admin-login', 'admin-tickets', 'admin-payments', 'admin-settings', 'admin-newsletter', 'admin-vendors', 'admin-vendor-applications', 'admin-vendor', 'admin-other', 'door', 'studio', 'api', 'admin-fixture'];

function hit(id: string, path: string): RouteHit {
  return { id, title: TITLES[id], path, staff: STAFF_IDS.includes(id) };
}

// Every real static content page under (marketing), (nos)/national-show and (shared), with the national-show prefix
// removed. The tree check (A10) fails if a page.tsx exists that is not listed here, so a new page needs a decision.
export const CONTENT_PAGES: readonly string[] = [
  'about', 'judging', 'memorandum-of-incorporation', 'photo-credits', 'sponsors', 'privacy', 'refunds', 'terms', 'unsubscribe',
  'dev-error-preview', 'dev-error-preview/404', 'archive', 'conferences', 'faq', 'international-guests', 'plan-your-visit',
  'plant-entry', 'plant-entry/form', 'programme', 'symposium', 'what-to-expect', 'workshops', 'wosa-conference',
];

// A template this module emitted (the guard re-resolves what the client already templated) maps to itself, so resolveRoute is idempotent.
const PLACEHOLDER = /^\[(?:slug|\.\.\.path)\]$/;
const slugOr = (s: string): string => (isPublicSlug(s) || PLACEHOLDER.test(s) ? s : '[slug]');

// Never returns null: every path gets a template, a static title and a staff flag. A dynamic segment that
// is not a public slug becomes a placeholder; query and hash are cut off before anything else.
// Segments are classified on their DECODED form, so %61dmin cannot hide a staff path. Fail closed: an encoded character in
// the first segment, or any segment that does not decode, is a staff path (a visitor never types one, an attacker might).
function decodeSegments(trimmed: string): string[] | null {
  const parts = trimmed.split('/').filter(Boolean);
  const out: string[] = [];
  for (const [i, seg] of parts.entries()) {
    if (i === 0 && seg.includes('%')) return null;
    try {
      out.push(decodeURIComponent(seg));
    } catch {
      return null;
    }
  }
  return out;
}

export function resolveRoute(pathname: string): RouteHit {
  const cut = pathname.split(/[?#]/)[0];
  const trimmed = cut.replace(/\/+$/, '') || '/';
  const parts = decodeSegments(trimmed);
  if (parts === null) return hit('admin-other', '/admin/[...path]');
  const all = parts.map((s) => s.toLowerCase());
  const root = all[0] ?? '';

  if (root === '[not-found]') return hit('not-found', '/[not-found]');
  if (root === 'studio') return hit('studio', '/studio');
  if (root === 'api') return hit('api', '/api/[...path]');
  if (root === 'admin') {
    const [, a, b, ...more] = all;
    if (a === undefined) return hit('admin-home', '/admin');
    if (more.length === 0 && b === undefined) {
      const flat: Record<string, string> = { login: 'admin-login', tickets: 'admin-tickets', payments: 'admin-payments', settings: 'admin-settings', newsletter: 'admin-newsletter', vendors: 'admin-vendors', door: 'door' };
      if (Object.hasOwn(flat, a)) return hit(flat[a], `/admin/${a}`);
    }
    if (a === 'vendors' && more.length === 0 && b !== undefined) {
      return b === 'applications' ? hit('admin-vendor-applications', '/admin/vendors/applications') : hit('admin-vendor', '/admin/vendors/[id]');
    }
    return hit('admin-other', '/admin/[...path]');
  }
  if (root === 'ticket-fixtures') return hit('ticket-fixture', all.length === 2 && all[1] === 'buy' ? '/ticket-fixtures/buy' : '/ticket-fixtures/[...path]');
  if (root === 'events-fixtures') return hit('events-fixture', all.length === 2 && all[1] === 'submit' ? '/events-fixtures/submit' : '/events-fixtures/[...path]');
  if (root === 'media-kit-fixtures') return hit('media-kit-fixture', all.length === 1 ? '/media-kit-fixtures' : '/media-kit-fixtures/[...path]');
  if (root === 'admin-fixtures') return hit('admin-fixture', all.length === 2 && !all[1].startsWith('[...') ? '/admin-fixtures/[route]' : '/admin-fixtures/[...path]');

  // NOS clean paths and /national-show/* are the same families; the prefix is kept in the output.
  const nos = root === 'national-show';
  const prefix = nos ? '/national-show' : '';
  const rawAll = parts;
  const raw = nos ? rawAll.slice(1) : rawAll;
  const segs = nos ? all.slice(1) : all;
  const out = (id: string, tail: string): RouteHit => hit(id, tail === '/' && prefix !== '' ? prefix : `${prefix}${tail}`);
  const [s0, s1, s2] = segs;

  if (segs.length === 0) return out('home', '/');
  if (s0 === 'tickets') {
    if (segs.length === 1) return out('tickets-hub', '/tickets');
    if (segs.length === 2) {
      if (s1 === 'confirmation') return out('ticket-confirmation', '/tickets/confirmation');
      if (s1 === 'cancelled') return out('ticket-cancelled', '/tickets/cancelled');
      if (s1 === 'recover') return out('ticket-recover', '/tickets/recover');
      return out('ticket-type', '/tickets/[slug]');
    }
    return out('ticket-flow', '/tickets/[slug]/[...rest]');
  }
  if (s0 === 'vendors') {
    if (segs.length === 1) return out('vendors-hub', '/vendors');
    const known: Record<string, string> = { apply: 'vendor-apply', register: 'vendor-register', payment: 'vendor-payment', photos: 'vendor-photos' };
    if (segs.length === 2 && Object.hasOwn(known, s1)) return out(known[s1], `/vendors/${s1}`);
    if (segs.length === 3 && s1 === 'payment' && s2 === 'status') return out('vendor-payment-status', '/vendors/payment/status');
    return out('vendors-other', '/vendors/[...rest]');
  }
  if (s0 === 'vsp') return segs.length === 1 ? out('vendor-payment-status', '/vsp') : out('vsp-other', '/vsp/[...slug]');
  if (s0 === 'events' && segs.length === 1) return out('events', '/events');
  if (s0 === 'events' && segs.length === 2) return s1 === 'submit' ? out('event-submit', '/events/submit') : out('event-page', '/events/[slug]');
  if (s0 === 'societies' && segs.length === 1) return out('societies', '/societies');
  if (s0 === 'societies' && segs.length === 2) return out('society-page', '/societies/[slug]');
  if (s0 === 'contact' && segs.length === 1) return out('contact', '/contact');
  if (s0 === 'members' && segs.length === 1) return out('members', '/members');
  if (s0 === 'media-kit' && segs.length === 1) return out('media-kit', '/media-kit');
  if (s0 === 'newsletter') return segs.length === 2 && s1 === 'unsubscribe' ? out('newsletter-unsubscribe', '/newsletter/unsubscribe') : out('newsletter-other', '/newsletter/[...rest]');
  // The (marketing) and (nos) catch-alls always call notFound(), so any path that is not one of the real static
  // content pages IS a 404. A 404 path is whatever the visitor typed (a name, a reference), so it never leaves the
  // browser: it becomes the not-found template, with no prefix, in every surface (collect hits, page_view, referrer).
  const key = segs.join('/');
  if (CONTENT_PAGES.includes(key)) return out('content-page', `/${raw.map(slugOr).join('/')}`);
  if (s0 === 'archive' && segs.length === 2) return out('content-page', /^20\d{2}$/.test(s1) ? `/archive/${s1}` : '/archive/[year]');
  return hit('not-found', '/[not-found]');
}

// The not-found page reports itself: a typed path (a name, a reference) is never a template.
export function notFoundLocation(origin: string): { location: string; title: string; id: string; staff: boolean } {
  const h = resolveRoute('/[not-found]');
  return { location: `${origin}${h.path}`, title: h.title, id: h.id, staff: h.staff };
}

export function sanitisePageLocation(origin: string, pathname: string): { location: string; title: string; id: string; staff: boolean } {
  const h = resolveRoute(pathname);
  return { location: `${origin}${h.path}`, title: h.title, id: h.id, staff: h.staff };
}

export function sanitiseReferrer(referrer: string, ownOrigins: readonly string[]): string {
  if (!referrer) return '';
  let u: URL;
  try {
    u = new URL(referrer);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (ownOrigins.includes(u.origin)) return `${u.origin}${resolveRoute(u.pathname).path}`;
  return `${u.origin}/`;
}

export function sanitiseOutboundUrl(url: string, ownOrigins: readonly string[] = []): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  if (u.protocol === 'mailto:' || u.protocol === 'tel:') return u.protocol;
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (/^\/api(\/|$)/i.test(u.pathname)) return '';
  void ownOrigins;
  return u.origin;
}

type Rule = (v: unknown) => boolean;
// One bounded numeric rule, shared with the collect guard. Money is 0 to 1,000,000 with at most 2 decimals, so a
// 10 or 11 digit phone-shaped number is never a price. Quantity is 1 to 99 (a ticket order never nears it; two digits).
export const MONEY_MAX = 1_000_000;
export const QTY_MAX = 99;
export const ENGAGEMENT_MAX_MS = 3_600_000;
export const isMoneyNumber = (v: number): boolean => Number.isFinite(v) && v >= 0 && v <= MONEY_MAX && Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
export const isMoneyText = (s: string): boolean => /^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(s) && isMoneyNumber(Number(s));
export const isQtyText = (s: string): boolean => /^[1-9]\d?$/.test(s) && Number(s) <= QTY_MAX;
// A canonical non-negative integer text inside [min, max], decided numerically, never by digit count.
export const intText = (s: string, min: number, max: number): boolean => /^(?:0|[1-9]\d{0,15})$/.test(s) && Number(s) >= min && Number(s) <= max;
export const isEngagementText = (s: string): boolean => intText(s, 1, ENGAGEMENT_MAX_MS);
const isMoney: Rule = (v) => typeof v === 'number' && isMoneyNumber(v);
const isInt: Rule = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= QTY_MAX;
const oneOf = (...a: string[]): Rule => (v) => typeof v === 'string' && a.includes(v);
const isOrigin: Rule = (v) => typeof v === 'string' && (v === 'mailto:' || v === 'tel:' || /^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(v));
// A closed enum, not a slug: ticket types are editor-made in the CMS, so a slug can be any word (a name). Every ticket type
// reports as 'ticket' and every vendor stand as 'stand'; price and quantity still tell the tiers apart.
export const ITEM_IDS: readonly string[] = ['ticket', 'stand'];
const itemRules: Record<string, Rule> = { item_id: oneOf(...ITEM_IDS), quantity: isInt, price: isMoney };
export const MAX_ITEMS = 10;
const isItems: Rule = (v) =>
  Array.isArray(v) &&
  v.length >= 1 &&
  v.length <= MAX_ITEMS &&
  v.every(
    (it) =>
      typeof it === 'object' &&
      it !== null &&
      !Array.isArray(it) &&
      'item_id' in it &&
      Object.entries(it).every(([k, val]) => Object.hasOwn(itemRules, k) && itemRules[k](val)),
  );

// The add_payment_info payment_type GA receives. It is an analytics dimension, never text a buyer sees, and it
// lives here so people-facing ticket code carries no gateway name (gateway-neutral-copy regression test).
export const GA_PAYMENT_TYPE = 'ozow';

export const EVENT_SCHEMA: Readonly<Record<string, Readonly<Record<string, Rule>>>> = {
  view_item_list: { item_list_id: oneOf('tickets', 'vendors') },
  view_item: { currency: oneOf('ZAR'), value: isMoney, items: isItems },
  begin_checkout: { currency: oneOf('ZAR'), value: isMoney, items: isItems },
  add_payment_info: { currency: oneOf('ZAR'), value: isMoney, payment_type: oneOf(GA_PAYMENT_TYPE), items: isItems },
  purchase: { currency: oneOf('ZAR'), value: isMoney, items: isItems },
  generate_lead: { form_id: oneOf('vendor_apply', 'vendor_register', 'event_submit', 'contact') },
  outbound_click: { link_origin: isOrigin },
  file_download: { file_extension: oneOf('pdf', 'docx', 'xlsx', 'zip', 'jpg', 'png') },
};

export const AUTOMATIC_EVENTS: readonly string[] = ['page_view', 'session_start', 'first_visit', 'user_engagement'];
// Staff surfaces (admin, door, studio, api) emit page_view and nothing else, not even GA's own automatic events.
export const STAFF_EVENTS: readonly string[] = ['page_view'];
export const ALLOWED_EVENTS: readonly string[] = [...AUTOMATIC_EVENTS, ...Object.keys(EVENT_SCHEMA)];

export function buildEvent(name: string, params: unknown): { name: string; params: Record<string, unknown> } | null {
  if (!Object.hasOwn(EVENT_SCHEMA, name)) return null;
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return null;
  const rules = EVENT_SCHEMA[name];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (!Object.hasOwn(rules, k) || !rules[k](v)) return null;
    out[k] = k === 'value' ? cents(v) : k === 'items' ? (v as Record<string, unknown>[]).map((it) => ({ ...it, ...(typeof it.price === 'number' ? { price: cents(it.price) } : {}) })) : v;
  }
  return { name, params: out };
}

// Every money value leaves the client as exactly what the guard's text rule accepts: rounded to 2 decimals, so a float
// artefact (150.00000000000003, 0.1 + 0.2) can never pass here and be dropped in the collect guard.
function cents(v: unknown): unknown {
  return typeof v === 'number' ? Math.round(v * 100) / 100 : v;
}

// A comp ticket is written as a paid order with amount 0 (lib/comp-tickets.ts), so a total that is not a positive
// finite number is never a purchase.
export function purchaseAllowed(facts: { paid?: unknown; realness?: unknown; testMode?: unknown; total?: unknown }): boolean {
  const total = facts.total;
  const positive = typeof total === 'number' && Number.isFinite(total) && total > 0;
  return facts.paid === true && facts.realness === 'real' && facts.testMode === false && positive;
}

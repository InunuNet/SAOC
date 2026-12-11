// Regression test (round-2 UX review U19/U20/G23, Brad 4 Dec 2026). The vendor stand payment page:
//  - opens its stand-size selection on the size stored on the vendor's submission
//    (single/double/triple -> 1/2/3), decided on the server; a missing or unmapped stored size
//    keeps the old default (no initial size passed, the form opens on Single Booth);
//  - shows each size's price, from the SAME pricing function the charge uses, the same
//    before and after the (former) early-bird cutoff, because no early-bird discount applies;
//  - shows a total for the selected size beside a Pay Now button that reuses the ticket
//    checkout's markup/classes;
//  - POSTs the size actually selected (the initiate route alone derives the charge from it).
// Real page, form and pricing modules, stubbed data layer and React state; no network.
//   node --test scripts/checks/regressions/vendor-payment-opens-on-registered-size.test.mjs
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PAGE_FILE = 'app/(nos)/national-show/vendors/payment/page.tsx';
const FORM_FILE = 'components/vendors/VendorStandPaymentForm.tsx';
const ROUTE_FILE = 'app/api/vendors/stand-payment/initiate/route.ts';
const noop = () => undefined;

const element = (type, props) => ({ type, props });
const jsxRuntime = { jsx: element, jsxs: element, Fragment: 'Fragment' };

function transpile(file) {
  return ts.transpileModule(readFileSync(path.join(ROOT, file), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
}

function runModule(file, stubs, extraGlobals = {}) {
  const loaded = { exports: {} };
  const resolve = (name) => {
    assert.ok(Object.hasOwn(stubs, name), `Unapproved module: ${name}`);
    return stubs[name];
  };
  vm.runInNewContext(
    transpile(file),
    {
      module: loaded, exports: loaded.exports, require: resolve, Promise, Object, Date, JSON,
      Math, Number, String, RegExp, console: { error: noop, log: noop, warn: noop },
      ...extraGlobals,
    },
    { filename: file },
  );
  return loaded.exports;
}

// The real pricing modules (pure), with their unrelated imports stubbed out.
function loadPricing(globals) {
  const checkout = runModule(
    'lib/checkout-reservation.ts',
    { '@/lib/registration': {} },
    globals,
  );
  const boothSizes = runModule('lib/vendor-stand-booth-sizes.ts', {}, globals);
  const pricing = runModule(
    'lib/vendor-stand-pricing.ts',
    { './checkout-reservation': checkout, './vendor-stand-booth-sizes': boothSizes },
    globals,
  );
  const quote = runModule('lib/vendor-stand-price-quote.ts', { './vendor-stand-pricing': pricing }, globals);
  const rand = runModule(
    'components/nos/cheapest-admission.ts',
    { '../../lib/checkout-reservation': checkout, '../../lib/demo-ticket-type': {} },
    globals,
  );
  return { pricing, quote, rand, formatRand: rand.formatRand };
}

// Round 1 F2/F4: the page and the route price the whole registered order (stand, tables, chairs)
// through lib/vendor-order-charge.ts. The module and its three imports are pure, so the test loads
// them for real and keeps proving that the route charges what the page rendered.
function loadOrderCharge(real, deployEnv) {
  const orderPricing = runModule('lib/vendor-order-pricing.ts', { './vendor-stand-pricing': real.pricing }, {});
  const paidSize = runModule('lib/vendor-stand-paid-size.ts', { '@/lib/deploy-env': deployEnv, '@/components/nos/cheapest-admission': real.rand }, {});
  return runModule(
    'lib/vendor-order-charge.ts',
    {
      './vendor-order-pricing': orderPricing,
      './vendor-stand-price-quote': real.quote,
      './vendor-stand-paid-size': paidSize,
      './vendor-stand-pricing': real.pricing,
    },
    {},
  );
}

// Values built inside the vm context have that realm's prototypes; deepEqual needs plain ones.
const plain = (value) => JSON.parse(JSON.stringify(value));

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    node.forEach((child) => findAll(child, predicate, found));
    return found;
  }
  if (predicate(node)) found.push(node);
  findAll(node.props?.children, predicate, found);
  return found;
}

function text(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  return text(node.props?.children);
}

// ---- server page -------------------------------------------------------------------------

// Show starts 23 Sept 2027 (SAST), so the derived cutoff is 25 June 2027 (90 days before),
// valid through 23:59:59 SAST on that day. The price is the same on both sides of it.
const SHOW_START = new Date('2027-09-23T08:00:00+02:00');
const LAST_EARLY_BIRD_INSTANT = '2027-06-25T21:59:59Z';
const FIRST_REGULAR_INSTANT = '2027-06-25T22:00:00Z';

function fixedClock(iso) {
  const fixed = new Date(iso).getTime();
  return class FixedDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(fixed);
      else super(...args);
    }
    static now() {
      return fixed;
    }
  };
}

async function renderPageLoose(submission, nowIso = '2026-12-04T10:00:00Z', showStart = SHOW_START) {
  const FormStub = () => undefined;
  const FixedDate = fixedClock(nowIso);
  const real = loadPricing({ Date: FixedDate });
  const docs = { vendorSubmissions: submission, vendorStandOrders: undefined };
  const pendingHold = {
    PENDING_NOTICE_BODY: 'pending body',
    PENDING_NOTICE_HEADING: 'pending heading',
    isPendingPaymentHoldActive: () => false,
  };
  // SEC-22: the page also checks the link record and an in-flight attempt; both real modules
  // (pure). The fixture submission has no link record (a pre-tracking link, accepted) and there
  // is no stand order, so neither changes what this test renders.
  const deployEnv = runModule('lib/deploy-env.ts', {}, { Date: FixedDate });
  const standing = runModule(
    'lib/stand-order-standing.ts',
    { '@/lib/deploy-env': deployEnv, '@/lib/payments/pending-hold': pendingHold },
    { Date: FixedDate },
  );
  const standLink = runModule('lib/vendor-stand-payment-link.ts', {}, { Date: FixedDate });
  const priceQuotesNow = runModule(
    'lib/vendor-stand-price-quotes-now.ts',
    {
      '@/lib/vendor-stand-pricing': real.pricing,
      '@/lib/vendor-stand-price-quote': real.quote,
      '@/lib/show-window-lookup': {
        resolveShowWindowLookup: async () => () => ({ startDate: showStart, endDate: showStart }),
      },
      '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'nos-2027' },
    },
    { Date: FixedDate },
  );
  const exportsOf = runModule(
    PAGE_FILE,
    {
      'react/jsx-runtime': jsxRuntime,
      '@/lib/secrets': { getSecret: () => 'secret' },
      'firebase-admin/firestore': {
        getFirestore: () => ({
          collection: (name) => ({
            doc: () => ({
              get: async () => ({ exists: docs[name] !== undefined, data: () => docs[name] }),
            }),
          }),
        }),
      },
      '@/lib/firebase-admin': { initAdmin: noop },
      '@/components/nos/NosHero': { NosHero: () => undefined },
      '@/components/vendors/VendorStandPaymentForm': { VendorStandPaymentForm: FormStub },
      '@/lib/vendor-submissions': { VENDOR_SUBMISSIONS_COLLECTION: 'vendorSubmissions' },
      '@/lib/vendor-stand-orders': { VENDOR_STAND_ORDERS_COLLECTION: 'vendorStandOrders' },
      '@/lib/vendor-stand-pricing': real.pricing,
      '@/lib/vendor-stand-price-quote': real.quote,
      '@/lib/vendor-stand-price-quotes-now': priceQuotesNow,
      '@/lib/vendor-order-charge': loadOrderCharge(real, deployEnv),
      '@/lib/show-window-lookup': {
        resolveShowWindowLookup: async () => () => ({ startDate: showStart, endDate: showStart }),
      },
      '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'nos-2027' },
      '@/lib/payments/pending-hold': pendingHold,
      '@/lib/vendor-stand-payment-token': {
        verifyVendorStandPaymentToken: () => ({ ok: true, vendorSubmissionId: 'sub-1', nonce: 'nonce-1' }),
      },
      '@/lib/vendor-stand-payment-link': standLink,
      '@/lib/stand-order-standing': standing,
      '@/lib/seo': { buildPageMetadata: (m) => m },
      '@/lib/ticketing-test-metadata': { withTicketingTestTitle: (m) => m },
      '@/app/(nos)/national-show/og-image': { nosOgImage: () => 'og' },
      '@/lib/site-hosts': { saocUrl: (p) => p },
      '@/components/ui/SiteLink': { SiteLink: () => undefined },
    },
    { Date: FixedDate },
  );
  const tree = await exportsOf.default({ searchParams: Promise.resolve({ token: 'tok' }) });
  const forms = findAll(tree, (node) => node.type === FormStub);
  return { forms, tree, real };
}

async function renderPage(submission, nowIso = '2026-12-04T10:00:00Z', showStart = SHOW_START) {
  const { forms, real } = await renderPageLoose(submission, nowIso, showStart);
  assert.equal(forms.length, 1, 'the payment form must render');
  return { props: forms[0].props, real };
}

const approved = (boothSize) => ({ status: 'approved', businessName: 'Fynbos Pottery', boothSize });

for (const [stored, expected] of [['single', 1], ['double', 2], ['triple', 3]]) {
  test(`registered "${stored}" opens the payment form on ${expected}`, async () => {
    const { props } = await renderPage(approved(stored));
    assert.equal(props.initialBoothSize, expected);
  });
}

test('unmapped stored sizes pass no initial size, so the form keeps Single Stand', async () => {
  const unmapped = [undefined, null, '', 'quad', 'TRIPLE', 4, 0, 2, 3, '3', 'triple '];
  for (const stored of unmapped) {
    const { props } = await renderPage(approved(stored));
    assert.equal(props.initialBoothSize, undefined, `stored ${JSON.stringify(stored)}`);
  }
});

test('the initial size comes only from the stored submission size, not boothCount', async () => {
  const { props } = await renderPage({ ...approved('double'), boothCount: 3 });
  assert.equal(props.initialBoothSize, 2);
});

test('today (well before the cutoff) every size is priced at the full amount, no early-bird', async () => {
  const { props } = await renderPage(approved('single'));
  assert.deepEqual(
    plain(props.prices.map((q) => [q.size, q.amount, q.regularAmount])),
    [[1, 3500, null], [2, 6500, null], [3, 9680, null]],
  );
});

test('no early-bird discount applies before the cutoff: the price is identical on both sides of it', async () => {
  const lastDay = (await renderPage(approved('single'), LAST_EARLY_BIRD_INSTANT)).props.prices;
  assert.deepEqual(plain(lastDay.map((q) => q.amount)), [3500, 6500, 9680]);
  assert.ok(lastDay.every((q) => q.regularAmount === null), 'no "was" price');
  const after = (await renderPage(approved('single'), FIRST_REGULAR_INSTANT)).props.prices;
  assert.deepEqual(plain(after.map((q) => q.amount)), [3500, 6500, 9680]);
  assert.ok(after.every((q) => q.regularAmount === null));
});

// (displayed amount vs real route charge: see the executed route tests below)

// ---- client form -------------------------------------------------------------------------

// Minimal stand-in for React state: re-renders the component after every setState. `respond`
// answers each POST (default: a gateway redirect); `hydrated` feeds the real useHydrated seam.
function mountForm(props, { hydrated = true, respond } = {}) {
  const posts = [];
  const states = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = initial;
      return [
        states[index],
        (next) => {
          states[index] = typeof next === 'function' ? next(states[index]) : next;
        },
      ];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = { current: initial };
      return states[index];
    },
  };
  const defaultRespond = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ processUrl: 'https://gateway.invalid', fields: {} }),
  });
  const fetchStub = (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url, body });
    return (respond ?? defaultRespond)(body);
  };
  const real = loadPricing({});
  const RedirectStub = () => undefined;
  const exportsOf = runModule(
    FORM_FILE,
    {
      'react/jsx-runtime': jsxRuntime,
      react,
      'lucide-react': { CircleAlert: () => undefined },
      '@/components/tickets/OzowSandboxTestModeBanner': { OzowSandboxTestModeBanner: () => undefined },
      '@/components/tickets/PayfastRedirectForm': { PayfastRedirectForm: RedirectStub },
      '@/components/tickets/TicketingTestPayNotice': { TicketingTestPayNotice: () => undefined },
      '@/components/nos/cheapest-admission': { formatRand: real.formatRand },
      '@/components/tickets/keepsake/parts': { ArrowIcon: () => undefined },
      '@/lib/vendor-stand-pricing': real.pricing,
      '@/lib/vendor-stand-price-quote': real.quote,
      '@/lib/vendor-stand-forfeiture-notice': { VENDOR_STAND_FORFEITURE_NOTICE: 'notice' },
      '@/lib/hooks/useHydrated': { useHydrated: () => hydrated },
    },
    { fetch: fetchStub },
  );
  const render = () => {
    cursor = 0;
    return exportsOf.VendorStandPaymentForm({ token: 'tok', businessName: 'Fynbos', ...props });
  };
  return { render, posts, RedirectStub };
}

const REGULAR_QUOTES = [
  { size: 1, amount: 3500, amountCents: 350000, regularAmount: null },
  { size: 2, amount: 6500, amountCents: 650000, regularAmount: null },
  { size: 3, amount: 9680, amountCents: 968000, regularAmount: null },
];

const radios = (tree) => findAll(tree, (n) => n.type === 'input' && n.props?.type === 'radio');
const checkedSizes = (tree) => radios(tree).filter((r) => r.props.checked).map((r) => r.props.value);
const rowPrices = (tree) =>
  findAll(tree, (n) => n.type === 'strong' && n.props?.['data-stand-price'] !== undefined).map(text);
const totalOf = (tree) => {
  const [block] = findAll(tree, (n) => n.props?.['data-catalogue-total'] !== undefined);
  const [live] = findAll(block, (n) => n.type === 'p');
  return live ? { text: text(live), live: live.props['aria-live'] } : null;
};
const submitOf = (tree) => findAll(tree, (n) => n.type === 'button' && n.props?.type === 'submit')[0];

test('the form opens on the size it is given, and on 1 when given none', () => {
  for (const [initialBoothSize, expected] of [[1, 1], [2, 2], [3, 3], [undefined, 1]]) {
    const { render } = mountForm({ initialBoothSize });
    assert.deepEqual(checkedSizes(render()), [expected]);
  }
});

test('each size row shows the server-supplied amount, with no early-bird or "was" price', () => {
  const regular = mountForm({ prices: REGULAR_QUOTES }).render();
  assert.deepEqual(rowPrices(regular), ['R3,500', 'R6,500', 'R9,680']);
  assert.ok(findAll(regular, (n) => n.type === 'label').every((l) => !text(l).includes('Early-bird')));
});

test('the old single price line is gone', () => {
  const html = text(mountForm({ prices: REGULAR_QUOTES }).render());
  assert.ok(!html.includes('exact rate confirmed at payment'));
  assert.ok(!html.includes('Price: R'));
});

test('Pay Now uses the ticket checkout button and total markup, and the total is announced politely', () => {
  const tree = mountForm({ prices: REGULAR_QUOTES, initialBoothSize: 3 }).render();
  const submit = submitOf(tree);
  assert.equal(submit.props.className, 'nk-btn nk-cta');
  assert.ok(text(submit).includes('Pay Now'));
  const [block] = findAll(tree, (n) => n.props?.['data-catalogue-total'] !== undefined);
  assert.equal(block.props.className, 'nk-checkout-total');
  assert.deepEqual(totalOf(tree), { text: 'Total R9,680', live: 'polite' });
});

test('the total follows the selected size', () => {
  const { render } = mountForm({ prices: REGULAR_QUOTES, initialBoothSize: 3 });
  const first = render();
  assert.equal(totalOf(first).text, 'Total R9,680');
  radios(first).find((r) => r.props.value === 2).props.onChange();
  assert.equal(totalOf(render()).text, 'Total R6,500');
  radios(first).find((r) => r.props.value === 1).props.onChange();
  assert.equal(totalOf(render()).text, 'Total R3,500');
});

test('with no resolvable prices no amount is shown or guessed, and Pay Now remains', () => {
  for (const prices of [null, undefined]) {
    const tree = mountForm({ prices }).render();
    assert.deepEqual(rowPrices(tree), []);
    assert.equal(totalOf(tree), null);
    assert.ok(text(submitOf(tree)).includes('Pay Now'));
  }
});

test('a vendor who changes the size POSTs the size they picked, not the initial one', async () => {
  const { render, posts } = mountForm({ initialBoothSize: 3, prices: REGULAR_QUOTES });
  const first = render();
  assert.deepEqual(checkedSizes(first), [3]);
  radios(first).find((r) => r.props.value === 1).props.onChange();
  const afterChange = render();
  assert.deepEqual(checkedSizes(afterChange), [1]);
  const [form] = findAll(afterChange, (node) => node.type === 'form');
  form.props.onSubmit({ preventDefault: noop });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { token: 'tok', boothSize: 1, expectedAmountCents: 350000 });
});

test('leaving the preselected size alone POSTs that size', async () => {
  const { render, posts } = mountForm({ initialBoothSize: 3 });
  const [form] = findAll(render(), (node) => node.type === 'form');
  form.props.onSubmit({ preventDefault: noop });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(posts[0].body, { token: 'tok', boothSize: 3 });  // no prices -> no expected amount
});

// ---- real initiate route -----------------------------------------------------------------
// The real route handler, real pricing/quote/ozow-amount modules and real clock-dependent
// cutoff rule. Only the outermost dependencies are stubbed: Firestore (in memory, every write
// recorded), the payment provider (every hand-off recorded), the show window, the token check,
// the rate limiter, and the clock.

const SUBMISSION_ID = 'sub-1';

// Round 1 F2/F4: the route prices the size STORED on the submission and ignores the body's size
// for a registered one, so each fixture stores the size under test.
const STORED_SIZE_NAME = { 1: 'single', 2: 'double', 3: 'triple' };

function loadRoute({ nowIso, testMode = false, showStart = SHOW_START, storedSize = 1, stored = null }) {
  const FixedDate = fixedClock(nowIso);
  const real = loadPricing({ Date: FixedDate });
  const sandbox = runModule('lib/ozow-sandbox-test-mode-shared.ts', {}, {});
  const orders = runModule('lib/vendor-stand-orders.ts', {}, {});
  const returns = runModule('lib/vendor-stand-return.ts', {}, {});
  const limits = runModule('lib/payments/gateway-field-limits.ts', {}, {});
  const writes = [];
  const handoffs = [];
  const snapshot = (collection) => ({
    exists: collection === 'vendorSubmissions',
    data: () =>
      collection === 'vendorSubmissions' ? (stored ?? approved(STORED_SIZE_NAME[storedSize])) : undefined,
  });
  const db = {
    collection: (name) => ({ doc: (id) => ({ name, id, get: async () => snapshot(name) }) }),
    runTransaction: async (work) =>
      work({
        get: async (ref) => snapshot(ref.name),
        set: (ref, data) => writes.push({ collection: ref.name, id: ref.id, data }),
      }),
  };
  const provider = {
    readiness: () => ({ ready: true }),
    initiate: async (args) => {
      handoffs.push(args);
      return { ok: true, processUrl: 'https://gateway.invalid/pay', fields: { reference: args.reference } };
    },
  };
  const deployEnv = runModule('lib/deploy-env.ts', {});
  const pendingHold = {
    PENDING_NOTICE_BODY: 'pending body',
    PENDING_PAYMENT_HOLD_MINUTES: 4320,
    isPendingPaymentHoldActive: () => false,
  };
  // SEC-22: the route checks the link record and carries a re-initiated order's attempts
  // forward; both are the real modules. With no stand order yet, nothing is carried.
  const standLink = runModule('lib/vendor-stand-payment-link.ts', {}, {});
  const attempts = runModule(
    'lib/vendor-stand-attempts.ts',
    {
      'node:crypto': nodeCrypto,
      '@/lib/deploy-env': deployEnv,
      '@/lib/payments/pending-hold': pendingHold,
      '@/lib/vendor-stand-order-amount': runModule('lib/vendor-stand-order-amount.ts', {}, {}),
    },
    {},
  );
  const exportsOf = runModule(
    ROUTE_FILE,
    {
      '@/lib/secrets': { getSecret: () => 'secret' },
      // Reads the request headers to decide which environment a record belongs to; stubbed as the
      // environment under test, to which every fixture record belongs.
      '@/lib/admin-record-env': { formRecordVisibleToRequest: () => true },
      'node:crypto': { randomBytes: () => ({ toString: () => '0123456789abcdef' }) },
      'next/server': {
        NextRequest: class {},
        NextResponse: {
          json: (body, init) => ({ status: init?.status ?? 200, json: async () => plain(body) }),
        },
      },
      '@/lib/request-guards': {
        readJsonBodyWithinLimit: async (request) => ({ ok: true, value: await request.json() }),
      },
      '@/lib/client-ip': { rateLimitKeyFromHeaders: () => 'ip', rateLimitKeyOrUnknown: () => 'ip' },
      '@/lib/newsletter-rate-limit': { consumeRateLimit: () => ({ allowed: true }) },
      '@/lib/newsletter-rate-store': { createAttemptStore: noop, scopeAttemptsToRequest: noop },
      // live-beta-split F4: the real (pure, import-free) mode rules; the request is served from the beta host.
      '@/lib/deploy-env': deployEnv,
      // The launch flag is read inside request-deploy-env (not in the route); it is unset here, and the beta host is sandbox regardless.
      '@/lib/request-deploy-env': {
        requestHostContext: async () => ({ env: 'beta' }),
        currentPaymentMode: (env) => deployEnv.paymentModeFor(env, undefined),
      },
      'firebase-admin/firestore': { getFirestore: () => db, Timestamp: { now: () => 'ts' } },
      '@/lib/firebase-admin': { initAdmin: noop },
      '@/lib/vendor-submissions': { VENDOR_SUBMISSIONS_COLLECTION: 'vendorSubmissions' },
      '@/lib/vendor-stand-orders': orders,
      '@/lib/vendor-stand-pricing': real.pricing,
      '@/lib/vendor-order-charge': loadOrderCharge(real, deployEnv),
      '@/lib/vendor-stand-price-quote': real.quote,
      '@/lib/vendor-stand-payment-token': {
        verifyVendorStandPaymentToken: () => ({ ok: true, vendorSubmissionId: SUBMISSION_ID, nonce: 'nonce-1' }),
      },
      '@/lib/vendor-stand-payment-link': standLink,
      '@/lib/vendor-stand-attempts': attempts,
      '@/lib/payments': { resolveProvider: () => provider },
      '@/lib/payments/pending-hold': pendingHold,
      // live-beta-split F4: the real (pure) stand-order decision, over the real deploy-env rules.
      '@/lib/stand-order-standing': runModule('lib/stand-order-standing.ts', {
        '@/lib/deploy-env': deployEnv,
        '@/lib/payments/pending-hold': pendingHold,
      }),
      '@/lib/payments/gateway-field-limits': limits,
      '@/lib/vendor-stand-return': returns,
      '@/lib/payments/active-gateway': { resolveGatewayForMode: async () => 'ozow' },
      '@/lib/ozow-sandbox-test-mode': {
        ...sandbox,
        isOzowSandboxTestModeEnabled: async () => testMode,
      },
      '@/lib/show-window-lookup': {
        resolveShowWindowLookup: async () => () => ({ startDate: showStart, endDate: showStart }),
      },
      '@/lib/site-hosts': {
        nosOrigin: () => 'https://nos.example',
        nosUrl: (p) => `https://nos.example${p}`,
      },
      '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'nos-2027' },
    },
    { Date: FixedDate },
  );
  const post = async (body) =>
    exportsOf.POST({ headers: {}, json: async () => ({ token: 'tok', ...body }) });
  return { post, writes, handoffs };
}

// The quotes the page rendered at `nowIso` (the real page module, as in the page tests above).
async function pageQuotes(nowIso, showStart = SHOW_START) {
  return plain((await renderPage(approved('single'), nowIso, showStart)).props.prices);
}

const INSTANTS = [
  ['today (well before the cutoff)', '2026-12-04T10:00:00Z'],
  ['the last early-bird second', LAST_EARLY_BIRD_INSTANT],
  ['the first regular second', FIRST_REGULAR_INSTANT],
];

test('the real route charges exactly what the page rendered, every size, both sides of the cutoff', async () => {
  for (const [label, nowIso] of INSTANTS) {
    const quotes = await pageQuotes(nowIso);
    for (const quote of quotes) {
      const { post, writes, handoffs } = loadRoute({ nowIso, storedSize: quote.size });
      const res = await post({ boothSize: quote.size, expectedAmountCents: quote.amountCents });
      const body = await res.json();
      assert.equal(res.status, 200, `${label}, size ${quote.size}`);
      assert.equal(body.amount, quote.amount.toFixed(2), `${label}, size ${quote.size}`);
      assert.equal(writes.length, 1);
      assert.equal(writes[0].data.amount, quote.amount);
      assert.equal(handoffs.length, 1);
      assert.equal(handoffs[0].amountFormatted, quote.amount.toFixed(2));
    }
  }
});

test('page open across the cutoff: the amount is unchanged, so it is accepted (no early-bird step)', async () => {
  const shown = await pageQuotes(LAST_EARLY_BIRD_INSTANT);
  for (const quote of shown) {
    const { post, writes } = loadRoute({ nowIso: FIRST_REGULAR_INSTANT, storedSize: quote.size });
    const res = await post({ boothSize: quote.size, expectedAmountCents: quote.amountCents });
    assert.equal(res.status, 200, `size ${quote.size}`);
    assert.equal(writes.length, 1);
  }
});

// A stale quote: what a page rendered under an earlier price would have shown (R1,000 lower).
const STALE_QUOTE_DROP_CENTS = 100000;
const staleQuotes = (quotes) =>
  quotes.map((q) => ({
    ...q,
    amount: q.amount - STALE_QUOTE_DROP_CENTS / 100,
    amountCents: q.amountCents - STALE_QUOTE_DROP_CENTS,
  }));

test('a stale amount is refused, nothing is written or handed to the gateway', async () => {
  const shown = staleQuotes(await pageQuotes(LAST_EARLY_BIRD_INSTANT));
  for (const quote of shown) {
    const { post, writes, handoffs } = loadRoute({ nowIso: FIRST_REGULAR_INSTANT, storedSize: quote.size });
    const res = await post({ boothSize: quote.size, expectedAmountCents: quote.amountCents });
    const body = await res.json();
    assert.equal(res.status, 409, `size ${quote.size}`);
    assert.equal(body.code, 'stand-price-changed');
    assert.equal(body.processUrl, undefined);
    assert.equal(writes.length, 0, 'no stand order / attempt id written');
    assert.equal(handoffs.length, 0, 'no gateway hand-off');
    assert.deepEqual(body.quotes.map((q) => q.amount), [3500, 6500, 9680]);
    assert.deepEqual(body.quotes.map((q) => q.amountCents), [350000, 650000, 968000]);
  }
});

test('a request without a usable expectedAmountCents is refused the same way (no legacy path)', async () => {
  for (const expectedAmountCents of [undefined, null, '350000', 350000.5, -1, 0, NaN, {}, [350000]]) {
    const { post, writes, handoffs } = loadRoute({ nowIso: '2026-12-04T10:00:00Z' });
    const res = await post(
      expectedAmountCents === undefined ? { boothSize: 1 } : { boothSize: 1, expectedAmountCents },
    );
    assert.equal(res.status, 409, JSON.stringify(expectedAmountCents));
    assert.equal((await res.json()).code, 'stand-price-changed');
    assert.equal(writes.length + handoffs.length, 0);
  }
});

test('an expected amount for a different size than the one submitted is refused', async () => {
  const { post, writes } = loadRoute({ nowIso: '2026-12-04T10:00:00Z', storedSize: 3 });
  const res = await post({ boothSize: 3, expectedAmountCents: 350000 });
  assert.equal(res.status, 409);
  assert.equal(writes.length, 0);
});

test('the R0.01 test-charge setting neither causes nor hides a mismatch', async () => {
  const nowIso = '2026-12-04T10:00:00Z';
  const [single] = await pageQuotes(nowIso);
  const ok = loadRoute({ nowIso, testMode: true });
  const res = await ok.post({ boothSize: 1, expectedAmountCents: single.amountCents });
  const body = await res.json();
  assert.equal(res.status, 200, 'the displayed price matches the server quote even with the setting on');
  assert.equal(body.amount, '3500.00', 'the response keeps the real amount');
  assert.equal(ok.handoffs[0].amountFormatted, '0.01', 'only the gateway hand-off is substituted');
  assert.equal(ok.writes[0].data.amount, 3500);
  assert.notEqual(ok.writes[0].data.expectedGatewayAmount, null);

  const bad = loadRoute({ nowIso, testMode: true });
  const refused = await bad.post({ boothSize: 1, expectedAmountCents: 1 });
  assert.equal(refused.status, 409, 'the substituted R0.01 is not an accepted expected amount');
  assert.equal(bad.writes.length + bad.handoffs.length, 0);
});

test('end to end with a stale quote: the form shows the current amounts, does not redirect, and a second press pays them', async () => {
  const shown = staleQuotes(await pageQuotes(LAST_EARLY_BIRD_INSTANT));
  const route = loadRoute({ nowIso: FIRST_REGULAR_INSTANT, storedSize: 2 });
  const respond = async (body) => {
    const res = await route.post(body);
    return { ok: res.status < 400, status: res.status, json: () => res.json() };
  };
  const { render, posts, RedirectStub } = mountForm({ prices: shown, initialBoothSize: 2 }, { respond });
  assert.equal(totalOf(render()).text, 'Total R5,500');

  const [form] = findAll(render(), (n) => n.type === 'form');
  form.props.onSubmit({ preventDefault: noop });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(posts[0].body, { token: 'tok', boothSize: 2, expectedAmountCents: 550000 });
  const refreshed = render();
  assert.equal(findAll(refreshed, (n) => n.type === RedirectStub).length, 0, 'no redirect on a price change');
  assert.equal(route.writes.length + route.handoffs.length, 0, 'nothing was created');
  assert.deepEqual(rowPrices(refreshed), ['R3,500', 'R6,500', 'R9,680']);
  assert.deepEqual(totalOf(refreshed), { text: 'Total R6,500', live: 'polite' });
  assert.equal(submitOf(refreshed).props.disabled, false, 'Pay Now is available again');
  assert.deepEqual(findAll(refreshed, (n) => n.props?.role === 'alert'), [], 'no error banner');

  const [again] = findAll(refreshed, (n) => n.type === 'form');
  again.props.onSubmit({ preventDefault: noop });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(posts[1].body, { token: 'tok', boothSize: 2, expectedAmountCents: 650000 });
  assert.equal(route.writes.length, 1);
  assert.equal(route.writes[0].data.amount, 6500, 'the second press pays the amount now shown');
  assert.equal(findAll(render(), (n) => n.type === RedirectStub).length, 1, 'then it redirects');
});

test('the price-changed sentence is shown once the price has changed (10 Dec usability, P1-9)', async () => {
  const shown = staleQuotes(await pageQuotes(LAST_EARLY_BIRD_INSTANT));
  const route = loadRoute({ nowIso: FIRST_REGULAR_INSTANT });
  const respond = async (body) => {
    const res = await route.post(body);
    return { ok: false, status: res.status, json: () => res.json() };
  };
  const { render } = mountForm({ prices: shown }, { respond });
  const [form] = findAll(render(), (n) => n.type === 'form');
  form.props.onSubmit({ preventDefault: noop });
  await new Promise((resolve) => setImmediate(resolve));
  const notices = findAll(render(), (n) => n.props?.role === 'status');
  assert.equal(notices.length, 1);
  assert.equal(
    notices[0].props.children,
    'The price for your stand has changed since you opened this page. Please check the new total before you pay.',
  );
});

// ---- form: hydration and double submit -----------------------------------------------------

test('not hydrated: Pay Now and the size radios are disabled', () => {
  const tree = mountForm({ prices: REGULAR_QUOTES }, { hydrated: false }).render();
  assert.equal(submitOf(tree).props.disabled, true);
  assert.ok(radios(tree).every((r) => r.props.disabled === true));
  const hydrated = mountForm({ prices: REGULAR_QUOTES }).render();
  assert.equal(submitOf(hydrated).props.disabled, false);
});

test('two submit events in the same tick make exactly one POST', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const respond = async () => {
    await gate;
    return { ok: true, status: 200, json: async () => ({ processUrl: 'https://gateway.invalid', fields: {} }) };
  };
  const { render, posts } = mountForm({ prices: REGULAR_QUOTES }, { respond });
  const [form] = findAll(render(), (n) => n.type === 'form');
  form.props.onSubmit({ preventDefault: noop });
  form.props.onSubmit({ preventDefault: noop });
  assert.equal(posts.length, 1, 'the second event must not POST, even before any re-render');
  const pending = submitOf(render());
  assert.equal(pending.props.disabled, true);
  assert.ok(text(pending).includes('Starting payment'));
  release();
  await new Promise((resolve) => setImmediate(resolve));
  form.props.onSubmit({ preventDefault: noop });
  assert.equal(posts.length, 1, 'after a successful hand-off no further POST is possible');
});

test('after a failed attempt the guard is released and Pay Now can be pressed again', async () => {
  const respond = async () => ({ ok: false, status: 500, json: async () => ({ error: 'nope' }) });
  const { render, posts } = mountForm({ prices: REGULAR_QUOTES }, { respond });
  const [form] = findAll(render(), (n) => n.type === 'form');
  form.props.onSubmit({ preventDefault: noop });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(submitOf(render()).props.disabled, false);
  const [again] = findAll(render(), (n) => n.type === 'form');
  again.props.onSubmit({ preventDefault: noop });
  assert.equal(posts.length, 2);
});

// ---- cut-off day: the show's SAST calendar day minus 90 days, through the end of that day ------
// Every start shape the show window can hold (an instant, whatever offset it was stored with)
// must give 25 June 2027 SAST for a 23 September 2027 SAST start. Early-bird holds through
// 25 June 23:59:59 SAST and the regular price starts at 26 June 00:00:00 SAST.

const START_SHAPES = [
  ['date-only 2027-09-23 (read as 00:00Z)', '2027-09-23'],
  ['2027-09-23T00:00:00+02:00', '2027-09-23T00:00:00+02:00'],
  ['2027-09-22T22:00:00Z', '2027-09-22T22:00:00Z'],
  ['daytime 2027-09-23T09:00:00+02:00', '2027-09-23T09:00:00+02:00'],
];

test('the cut-off is 25 June 2027 SAST for every show start shape', () => {
  const { pricing } = loadPricing({});
  for (const [label, start] of START_SHAPES) {
    assert.equal(
      pricing.deriveVendorStandEarlyBirdCutoffIso(new Date(start)),
      '2027-06-25T00:00:00+02:00',
      label,
    );
  }
});

const PRICE_CENTS = { 1: 350000, 2: 650000, 3: 968000 };

test('page quote and route charge agree, at the table price, on both sides of the boundary, for every start shape', async () => {
  for (const [label, start] of START_SHAPES) {
    const showStart = new Date(start);
    for (const nowIso of [
      '2027-06-25T09:59:59Z',
      '2027-06-25T21:59:59Z',
      '2027-06-25T22:00:00Z',
      '2027-06-24T09:00:00Z',
    ]) {
      const quotes = await pageQuotes(nowIso, showStart);
      for (const quote of quotes) {
        const want = PRICE_CENTS[quote.size];
        const where = `${label} at ${nowIso} size ${quote.size}`;
        assert.equal(quote.amountCents, want, `page: ${where}`);
        const { post } = loadRoute({ nowIso, showStart, storedSize: quote.size });
        const res = await post({ boothSize: quote.size, expectedAmountCents: quote.amountCents });
        assert.equal(res.status, 200, `route: ${where}`);
        assert.equal((await res.json()).amount, (want / 100).toFixed(2), `route: ${where}`);
      }
    }
  }
});

test('noon SAST on 25 June charges the single stand price, R3,500, with no discount', async () => {
  const showStart = new Date('2027-09-23T00:00:00+02:00');
  const [single] = await pageQuotes('2027-06-25T10:00:00Z', showStart);
  assert.equal(single.amount, 3500);
});

// ---- legacy record with no stored size but stored tables and chairs (Grok QA r1, #400) --------
const SIZELESS_WITH_EXTRAS = { status: 'approved', businessName: 'Legacy Co', boothCount: 4, tableCount: 2, chairCount: 4 };
const DOUBLE_WITH_EXTRAS_CENTS = 762000; // R6,500 stand + 2 tables at R400 + 4 chairs at R80

test('a sizeless record with extras: the page quotes every size with the stored extras included', async () => {
  const { props } = await renderPage(SIZELESS_WITH_EXTRAS);
  assert.equal(props.order, null);
  assert.deepEqual(plain(props.orderBySize[2].totalCents), DOUBLE_WITH_EXTRAS_CENTS);
  assert.deepEqual(
    [1, 2, 3].map((size) => plain(props.orderBySize[size].totalCents)),
    [350000 + 112000, 650000 + 112000, 968000 + 112000],
  );
});

test('a sizeless record choosing Double posts the server total and the real route accepts it', async () => {
  const { props } = await renderPage(SIZELESS_WITH_EXTRAS);
  const { render, posts } = mountForm({
    initialBoothSize: undefined,
    prices: props.prices,
    orderBySize: props.orderBySize,
  });
  radios(render()).find((r) => r.props.value === 2).props.onChange();
  const [form] = findAll(render(), (node) => node.type === 'form');
  form.props.onSubmit({ preventDefault: noop });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(posts[0].body, { token: 'tok', boothSize: 2, expectedAmountCents: DOUBLE_WITH_EXTRAS_CENTS });
  const { post, writes, handoffs } = loadRoute({ nowIso: '2026-12-04T10:00:00Z', stored: SIZELESS_WITH_EXTRAS });
  const res = await post(posts[0].body);
  assert.equal(res.status, 200);
  assert.equal(writes.length, 1);
  assert.equal(handoffs.length, 1);
});

test('a 409 that carries the order is always applied, so a second Pay Now succeeds', async () => {
  const { props } = await renderPage(SIZELESS_WITH_EXTRAS);
  const stale = { ...props.orderBySize, 2: { ...props.orderBySize[2], totalCents: DOUBLE_WITH_EXTRAS_CENTS - 8000 } };
  const { post } = loadRoute({ nowIso: '2026-12-04T10:00:00Z', stored: SIZELESS_WITH_EXTRAS });
  // The mounted form posts to the real route; the route's own answer goes back to the form.
  const respond = async (body) => {
    const res = await post(body);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.json() };
  };
  const { render, posts } = mountForm(
    { initialBoothSize: 2, prices: props.prices, orderBySize: stale },
    { respond },
  );
  const submit = async () => {
    const [form] = findAll(render(), (node) => node.type === 'form');
    form.props.onSubmit({ preventDefault: noop });
    await new Promise((resolve) => setImmediate(resolve));
  };
  await submit();
  assert.equal(posts[0].body.expectedAmountCents, stale[2].totalCents);
  await submit();
  assert.equal(posts[1].body.expectedAmountCents, DOUBLE_WITH_EXTRAS_CENTS, 'the 409 order was not applied');
});

test('unchargeable stored counts show the contact message and no payment form', async () => {
  for (const extras of [{ tableCount: 51 }, { chairCount: 1.5 }, { tableCount: -1 }, { chairCount: '2' }]) {
    for (const size of [undefined, 'double']) {
      const submission = { status: 'approved', businessName: 'Bad Counts', boothSize: size, ...extras };
      const { forms, tree } = await renderPageLoose(submission);
      assert.equal(forms.length, 0, `form rendered for ${JSON.stringify(extras)} size ${size}`);
      assert.ok(JSON.stringify(tree).includes('Please contact SAOC about your stand order.'));
      assert.ok(!JSON.stringify(tree).includes('Pay Now'));
    }
  }
});

test('the payment page heading is the golden UI word', async () => {
  const { tree } = await renderPageLoose(approved('single'));
  assert.ok(JSON.stringify(tree).includes('Complete payment for the 2027 National Orchid Show.'));
  assert.ok(!JSON.stringify(tree).includes('for your stand at the 2027'));
});

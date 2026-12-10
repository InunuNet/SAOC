// Gate check for vendor-register-round1.
// Usage (from the repo root of the worktree under test; tsx reads tsconfig paths from the cwd):
//   pnpm exec tsx scripts/checks/vendor-register-round1/checks/check-round1.mts --check <name> [--feature Fn] [--root <repo>]
// Checks: pricing | charge | payment-form | initiate | autolink | apply | steps | copy | form |
//         logistics | uploads | csv | retired
// Starts no server, no build, no network. Firestore, Storage and mail are never touched: every
// behavioural check drives a pure module or a component with injected fakes.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const CHECK = flag('--check') ?? '';
const FEATURE = Number((flag('--feature') ?? 'F8').replace(/^F/, ''));
const ROOT = flag('--root') ?? process.cwd();
const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDENS = join(HERE, '..', 'goldens');
const req = createRequire(join(ROOT, 'package.json'));

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- repo module shapes are what this check verifies
type AnyModule = any;
const load = async (rel: string): Promise<AnyModule> => {
  const abs = join(ROOT, rel);
  assert.ok(existsSync(abs), `missing module ${rel}`);
  return import(pathToFileURL(abs).href);
};
const loadPkg = async (name: string): Promise<AnyModule> => import(pathToFileURL(req.resolve(name)).href);
const golden = (name: string): AnyModule => JSON.parse(readFileSync(join(GOLDENS, name), 'utf8'));
const src = (rel: string): string => {
  const abs = join(ROOT, rel);
  assert.ok(existsSync(abs), `missing file ${rel}`);
  return readFileSync(abs, 'utf8');
};
const squash = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
const errKey = (raw: string): string => raw.split(' ')[0].replace(/\[\d+\]$/, '');

const PRICING = golden('pricing.golden.json');
const PAGES = golden('page-field-map.golden.json');
const COPY = golden('copy-blocks.golden.json');
const LOGI = golden('logistics.golden.json');
const UPLOADS = golden('uploads.golden.json');
const AUTO = golden('auto-payment-link.golden.json');
const CSV = golden('csv-columns.golden.json');
const APPLY = golden('apply-stand-size.golden.json');

const NOW = new Date('2026-12-09T10:00:00+02:00');
const SHOW_START = new Date('2027-09-23T00:00:00+02:00');

async function serverQuotes(): Promise<AnyModule> {
  const pricing = await load('lib/vendor-stand-pricing.ts');
  const quote = await load('lib/vendor-stand-price-quote.ts');
  const cutoff = pricing.deriveVendorStandEarlyBirdCutoffIso(SHOW_START);
  const quotes = quote.buildVendorStandPriceQuotes(NOW, cutoff);
  assert.ok(Array.isArray(quotes) && quotes.length === 3, 'server quotes did not resolve');
  return { quotes, cutoff };
}

const BASE_SUBMISSION = {
  businessName: 'Cape Orchids',
  contactPersonName: 'Jo Grower',
  contactCellPhone: '+27821234567',
  contactEmail: 'jo@example.com',
  productDescription: 'Cattleya hybrids',
  physicalAddress: '1 Orchid Road, Stellenbosch',
  emergencyContactName: 'Sam Grower',
  emergencyContactCellPhone: '+27831234567',
  vendorCategory: ['orchids'],
  boothSize: 'single',
  powerRequired: false,
  staffCount: 2,
  bringsGasEquipment: false,
  paymentMethodsAccepted: [],
  wasteTypes: [],
  termsAccepted: true,
  signatureFullName: 'Jo Grower',
  storageRiskAcknowledged: false,
  tradingNameSameAsBusiness: false,
  postalAddressSameAsPhysical: false,
};

// ---------------------------------------------------------------- pricing (F1)
async function checkPricing(): Promise<void> {
  const op = await load('lib/vendor-order-pricing.ts');
  const c = PRICING.constants;
  assert.equal(op.VENDOR_TABLE_PRICE_ZAR_CENTS, c.VENDOR_TABLE_PRICE_ZAR_CENTS, 'table price');
  assert.equal(op.VENDOR_CHAIR_PRICE_ZAR_CENTS, c.VENDOR_CHAIR_PRICE_ZAR_CENTS, 'chair price');
  assert.equal(op.VENDOR_EXTRA_ITEM_MAX_COUNT, c.VENDOR_EXTRA_ITEM_MAX_COUNT, 'extra item cap');
  assert.equal(typeof op.priceVendorOrder, 'function', 'priceVendorOrder missing');
  const caps = await load('lib/vendor-stand-extras-caps.ts');
  assert.deepEqual(caps.VENDOR_STAND_EXTRAS_CAPS, c.VENDOR_STAND_EXTRAS_CAPS, 'tables and chairs caps by size');

  const { quotes } = await serverQuotes();
  for (const [size, cents] of Object.entries(PRICING.standPriceCentsBySize)) {
    const q = quotes.find((x: AnyModule) => x.size === Number(size));
    assert.equal(q?.amountCents, cents, `server stand price for size ${size}`);
    assert.equal(q?.regularAmount, null, `size ${size} still carries an early-bird regular price`);
  }

  const summary = await load('lib/vendor-order-summary.ts');
  const { formatRand } = await load('components/nos/cheapest-admission.ts');
  for (const k of PRICING.summaryCases) {
    const got = summary.buildVendorOrderSummary(k.state, k.standPricesNull ? null : quotes);
    const lines = got.lines.map((l: AnyModule) => ({
      key: l.key, quantity: l.quantity, unitAmountCents: l.unitAmountCents, lineAmountCents: l.lineAmountCents,
    }));
    assert.deepEqual(lines, k.lines, `${k.id} lines`);
    assert.equal(got.totalCents, k.totalCents, `${k.id} total`);
    if (k.totalDisplay) assert.equal(formatRand(got.totalCents / 100), k.totalDisplay, `${k.id} display`);
  }

  // Arbitrary stand quotes flow through untouched: nothing in the summary knows a stand price.
  const fake = [1, 2, 3].map((size) => ({ size, amount: 1111 * size, amountCents: 111100 * size, regularAmount: null }));
  const odd = summary.buildVendorOrderSummary({ boothSize: 'triple', tableCount: '1', chairCount: '1' }, fake);
  assert.equal(odd.totalCents, 333300 + c.VENDOR_TABLE_PRICE_ZAR_CENTS + c.VENDOR_CHAIR_PRICE_ZAR_CENTS, 'summary ignored the quote it was given');

  // The summary component no longer carries the old "rate to be confirmed" sentence for tables and chairs.
  const comp = src('components/vendors/VendorOrderSummary.tsx');
  assert.ok(!/rate is to be confirmed/.test(comp), 'VendorOrderSummary still says the table/chair rate is to be confirmed');

  // Server and client caps.
  const subs = await load('lib/vendor-submissions.ts');
  for (const a of PRICING.serverValidation.accept) {
    const r = subs.validateVendorSubmissionInput({ ...BASE_SUBMISSION, ...a });
    assert.ok(r.valid, `server refused ${JSON.stringify(a)}: ${r.errors.join('|')}`);
  }
  for (const bad of PRICING.serverValidation.reject) {
    const r = subs.validateVendorSubmissionInput({ ...BASE_SUBMISSION, ...bad });
    const key = Object.keys(bad)[0];
    assert.ok(!r.valid && r.errors.some((e: string) => errKey(e) === key), `server accepted ${JSON.stringify(bad)}`);
  }
  const clientV = await load('lib/vendor-register-form-validation.ts');
  const { INITIAL_STATE } = await load('lib/vendor-register-form-initial-state.ts');
  const over = clientV.validateVendorRegisterFormClientSide({ ...INITIAL_STATE, boothSize: 'single', tableCount: '3' });
  assert.ok(over.some((e: string) => errKey(e) === 'tableCount'), 'client accepted 3 tables on a single stand');
  const atCap = clientV.validateVendorRegisterFormClientSide({
    ...INITIAL_STATE,
    boothSize: 'triple',
    tableCount: '4',
    chairCount: '12',
  });
  assert.ok(!atCap.some((e: string) => ['tableCount', 'chairCount'].includes(errKey(e))), 'client refused the Triple caps');
  console.log('PASS pricing');
}

// ---------------------------------------------------------------- charge (F1)
async function checkCharge(): Promise<void> {
  const charge = await load('lib/vendor-order-charge.ts');
  const { cutoff } = await serverQuotes();
  for (const k of PRICING.chargeCases.cases) {
    const got = charge.resolveVendorOrderCharge({
      submission: k.submission,
      requestedBoothSize: k.requestedBoothSize,
      now: NOW,
      cutoffIso: 'cutoffIso' in k ? k.cutoffIso : cutoff,
    });
    assert.equal(got.ok, k.expect.ok, `${k.id} ok`);
    if (!k.expect.ok) {
      assert.equal(got.reason, k.expect.reason, `${k.id} reason`);
      continue;
    }
    for (const field of ['boothSize', 'sizeSource', 'tableCount', 'chairCount', 'totalCents', 'amount']) {
      assert.equal(got[field], k.expect[field], `${k.id} ${field}`);
    }
    const sum = got.lines.reduce((t: number, l: AnyModule) => t + l.lineAmountCents, 0);
    assert.equal(sum, got.totalCents, `${k.id} lines do not add up to the total`);
    assert.equal(got.lines[0].key, 'stand', `${k.id} stand line first`);
  }
  console.log('PASS charge');
}

// ---------------------------------------------------------------- initiate (F1, structural)
async function checkInitiate(): Promise<void> {
  const route = src('app/api/vendors/stand-payment/initiate/route.ts');
  assert.ok(/resolveVendorOrderCharge\(/.test(route), 'initiate does not price through resolveVendorOrderCharge');
  assert.ok(!/resolveVendorStandPrice\(/.test(route), 'initiate still prices the stand alone with resolveVendorStandPrice');
  const setAt = route.indexOf('transaction.set(standOrderRef');
  assert.ok(setAt > 0, 'stand order write not found');
  const setBlock = route.slice(setAt, route.indexOf('});', setAt));
  for (const key of ['tableCount', 'chairCount', 'lines', 'amount', 'boothSize']) {
    assert.ok(new RegExp(`\\b${key}\\b`).test(setBlock), `stand order write lacks ${key}`);
  }
  const page = src('app/(nos)/national-show/vendors/payment/page.tsx');
  assert.ok(/resolveVendorOrderCharge\(/.test(page), 'payment page does not show the charged order');
  console.log('PASS initiate');
}

// ---------------------------------------------------------------- DOM harness
async function dom(): Promise<AnyModule> {
  const { JSDOM } = await loadPkg('jsdom');
  const jsdom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = jsdom.window;
  g.document = jsdom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: jsdom.window.navigator, configurable: true });
  g.IS_REACT_ACT_ENVIRONMENT = true;
  jsdom.window.HTMLElement.prototype.scrollIntoView = () => {};
  jsdom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as AnyModule;
  (globalThis as AnyModule).URL.createObjectURL ??= () => 'blob:check';
  (globalThis as AnyModule).URL.revokeObjectURL ??= () => {};
  const React = await loadPkg('react');
  const { createRoot } = await loadPkg('react-dom/client');
  const win = jsdom.window;
  const doc = win.document;
  const fetchCalls: AnyModule[] = [];
  let reply: AnyModule = { status: 500, body: { error: 'stop' } };
  g.fetch = async (url: unknown, init: AnyModule) => {
    fetchCalls.push({ url, init });
    return { status: reply.status, ok: reply.status >= 200 && reply.status < 300, json: async () => reply.body };
  };
  let root: AnyModule = null;
  const h = {
    win, doc, React, fetchCalls,
    setReply(r: AnyModule) { reply = r; },
    async render(component: AnyModule, props: AnyModule) {
      if (root) { const r = root; root = null; await React.act(async () => { r.unmount(); }); }
      root = createRoot(doc.getElementById('root'));
      await React.act(async () => { root.render(React.createElement(component, props)); });
      await React.act(async () => { await Promise.resolve(); });
    },
    byId(id: string): AnyModule {
      const el = doc.getElementById(id);
      assert.ok(el, `no element #${id}`);
      return el;
    },
    async click(el: AnyModule) {
      await React.act(async () => { el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
    },
    async type(el: AnyModule, text: string) {
      const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      await React.act(async () => { setter!.call(el, text); el.dispatchEvent(new win.Event('input', { bubbles: true })); });
    },
    async choose(el: AnyModule, value: string) {
      const setter = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value')?.set;
      await React.act(async () => { setter!.call(el, value); el.dispatchEvent(new win.Event('change', { bubbles: true })); });
    },
    async submit(form: AnyModule) {
      await React.act(async () => { form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true })); });
      await React.act(async () => { await Promise.resolve(); });
    },
    buttonByText(text: string): AnyModule {
      const b = [...doc.querySelectorAll('button')].find((x: AnyModule) => squash(x.textContent) === text);
      assert.ok(b, `no button "${text}"`);
      return b;
    },
  };
  return h;
}

async function staticMarkup(component: AnyModule, props: AnyModule): Promise<AnyModule> {
  const React = await loadPkg('react');
  const { renderToStaticMarkup } = await loadPkg('react-dom/server');
  const { JSDOM } = await loadPkg('jsdom');
  const html = renderToStaticMarkup(React.createElement(component, props));
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window.document;
}

// ---------------------------------------------------------------- payment-form (F1)
async function checkPaymentForm(): Promise<void> {
  const { quotes, cutoff } = await serverQuotes();
  const charge = await load('lib/vendor-order-charge.ts');
  const { formatRand } = await load('components/nos/cheapest-admission.ts');
  const order = charge.resolveVendorOrderCharge({
    submission: { boothSize: 'double', tableCount: 2, chairCount: 4 }, requestedBoothSize: null, now: NOW, cutoffIso: cutoff,
  });
  assert.ok(order.ok, 'charge for the S1 order failed');
  const h = await dom();
  const { VendorStandPaymentForm } = await load('components/vendors/VendorStandPaymentForm.tsx');
  await h.render(VendorStandPaymentForm, {
    token: 't', businessName: 'Cape Orchids', prices: quotes, order: { lines: order.lines, totalCents: order.totalCents },
  });
  const text = squash(h.doc.body.textContent);
  assert.equal(h.doc.querySelectorAll('input[type="radio"]').length, 0, 'a registered order still offers size radios');
  for (const needle of [formatRand(7620), formatRand(400), formatRand(80), 'Tables', 'Chairs']) {
    assert.ok(text.includes(needle), `payment form lacks "${needle}"`);
  }
  await h.submit(h.doc.querySelector('form'));
  const posted = h.fetchCalls.find((c: AnyModule) => String(c.url).includes('/api/vendors/stand-payment/initiate'));
  assert.ok(posted, 'Pay Now did not post to initiate');
  const body = JSON.parse(posted.init.body);
  assert.equal(body.expectedAmountCents, 762000, 'posted expected amount is not the displayed total');
  assert.ok(!('boothSize' in body), 'a registered order posted a boothSize');

  await h.render(VendorStandPaymentForm, { token: 't', businessName: 'Legacy', prices: quotes, order: null });
  assert.equal(h.doc.querySelectorAll('input[type="radio"]').length, 3, 'legacy record without a size lost its size choice');

  // A sizeless record that still stores tables and chairs: every size is quoted with the extras, and
  // choosing Double posts exactly the server total (R6500 + 2 x R400 + 4 x R80 = R7620), never the stand alone.
  const sizeless = { boothCount: 4, tableCount: 2, chairCount: 4 };
  const bySize = charge.resolveVendorOrdersBySize({ submission: sizeless, now: NOW, cutoffIso: cutoff });
  assert.ok(bySize, 'a sizeless record with valid extras has no per-size orders');
  const serverDouble = charge.resolveVendorOrderCharge({ submission: sizeless, requestedBoothSize: 2, now: NOW, cutoffIso: cutoff });
  assert.ok(serverDouble.ok && serverDouble.totalCents === bySize[2].totalCents, 'page quote differs from the server total');
  await h.render(VendorStandPaymentForm, { token: 't', businessName: 'Legacy', prices: quotes, order: null, orderBySize: bySize });
  const doubleRadio = [...h.doc.querySelectorAll('input[type="radio"]')].find((r: AnyModule) => r.value === '2');
  assert.ok(doubleRadio, 'no Double radio');
  await h.click(doubleRadio);
  assert.ok(squash(h.doc.body.textContent).includes(formatRand(7620)), 'the total does not include the stored extras');
  h.fetchCalls.length = 0;
  await h.submit(h.doc.querySelector('form'));
  const legacyBody = JSON.parse(h.fetchCalls[0].init.body);
  assert.equal(legacyBody.boothSize, 2);
  assert.equal(legacyBody.expectedAmountCents, 762000, 'sizeless Double posted the stand-only amount');

  // A 409 carrying the order is applied, so the next Pay Now posts the corrected total.
  await h.render(VendorStandPaymentForm, {
    token: 't', businessName: 'Legacy', prices: quotes, order: null,
    orderBySize: { ...bySize, 2: { ...bySize[2], totalCents: 650000 } },
  });
  await h.click([...h.doc.querySelectorAll('input[type="radio"]')].find((r: AnyModule) => r.value === '2'));
  h.fetchCalls.length = 0;
  h.setReply({ status: 409, body: { code: 'stand-price-changed', order: { lines: bySize[2].lines, totalCents: 762000 }, quotes } });
  await h.submit(h.doc.querySelector('form'));
  await h.submit(h.doc.querySelector('form'));
  assert.equal(JSON.parse(h.fetchCalls[0].init.body).expectedAmountCents, 650000);
  assert.equal(JSON.parse(h.fetchCalls[1].init.body).expectedAmountCents, 762000, '409 order was not applied');

  // Unchargeable stored counts never reach a form: the charge refuses them with or without a size.
  for (const bad of [{ tableCount: 51 }, { chairCount: 1.5 }, { boothSize: 'double', tableCount: 51 }]) {
    const refused = charge.resolveVendorOrderCharge({ submission: bad, requestedBoothSize: null, now: NOW, cutoffIso: cutoff });
    assert.ok(!refused.ok && refused.reason === 'order-invalid', `counts ${JSON.stringify(bad)} were not refused`);
  }
  console.log('PASS payment-form');
}

// ---------------------------------------------------------------- autolink (F2)
function autoDeps(overrides: AnyModule = {}): AnyModule {
  const log: string[] = [];
  const written: AnyModule[] = [];
  const calls: Record<string, number> = {};
  const count = (name: string) => { calls[name] = (calls[name] ?? 0) + 1; log.push(name); };
  const record = { nonce: 'n'.repeat(32), issuedAt: NOW, expiresAt: new Date('2027-12-01T00:00:00Z'), issuedBy: null, revokedAt: null, revokedBy: null };
  const emailErrors: unknown[] = [];
  const deps: AnyModule = {
    now: NOW,
    rateLimitKey: 'k',
    getPriorAttempts: () => [],
    recordAttempt: () => {},
    allocateSubmissionId: () => { count('allocateSubmissionId'); return 'Sub0000000000000000A'; },
    issuePaymentLink: async () => { count('issuePaymentLink'); return { record, paymentUrl: 'https://nos.example/pay?token=x' }; },
    write: async (id: string, doc: AnyModule) => { count('write'); written.push({ id, doc }); },
    sendConfirmationEmail: async () => { count('sendConfirmationEmail'); },
    sendPaymentLinkEmail: async () => { count('sendPaymentLinkEmail'); },
    markPaymentLinkEmailFailed: async () => { count('markPaymentLinkEmailFailed'); },
    sendAdminNotice: async () => { count('sendAdminNotice'); },
    attachMarketingAssets: async () => { count('attachMarketingAssets'); return { ok: true, patch: {}, promotedPaths: [] }; },
    onEmailError: (e: unknown) => { emailErrors.push(e); },
  };
  for (const [k, v] of Object.entries(overrides)) {
    const original = deps[k];
    deps[k] = (...args: unknown[]) => { if (typeof v === 'function') { count(k); return (v as AnyModule)(...args); } return original(...args); };
  }
  return { deps, log, written, calls, record, emailErrors };
}

async function checkAutolink(): Promise<void> {
  const { handleVendorRegistration } = await load('lib/vendor-registration-handler.ts');
  const n = (c: Record<string, number>, k: string) => c[k] ?? 0;

  let t = autoDeps();
  let res = await handleVendorRegistration({ ...BASE_SUBMISSION }, t.deps);
  assert.equal(res.status, 201, 'L1 status');
  assert.deepEqual(
    Object.keys(res.body).sort(),
    ['id', 'paymentLinkEmailed', 'paymentUrl', 'success'],
    'L1 response leaks more than {success,id,paymentUrl,paymentLinkEmailed}',
  );
  assert.equal(typeof res.body.paymentLinkEmailed, 'boolean', 'L1 paymentLinkEmailed is a boolean');
  assert.equal(res.body.id, 'Sub0000000000000000A', 'L1 id is not the allocated id');
  assert.equal(t.written.length, 1, 'L1 writes');
  assert.equal(t.written[0].id, 'Sub0000000000000000A', 'L1 wrote under another id');
  const doc = t.written[0].doc;
  assert.equal(doc.status, 'approved', 'L1 status not approved');
  assert.equal(doc.approvalSource, 'automatic-on-submit', 'L1 approvalSource');
  assert.ok(doc.approvedAt instanceof Date && doc.approvedAt.getTime() === NOW.getTime(), 'L1 approvedAt');
  assert.deepEqual(doc.standPaymentLink, t.record, 'L1 link record not in the create write');
  const order = t.log.filter((x) => x !== 'attachMarketingAssets');
  assert.deepEqual(order, ['allocateSubmissionId', 'issuePaymentLink', 'write', 'sendConfirmationEmail', 'sendPaymentLinkEmail', 'sendAdminNotice'], 'L1 order');
  for (const v of Object.values(doc)) assert.notEqual(v, undefined, 'L1 undefined own-property in the written doc');

  t = autoDeps({ sendPaymentLinkEmail: async () => { throw new Error('mail down'); } });
  res = await handleVendorRegistration({ ...BASE_SUBMISSION }, t.deps);
  assert.equal(res.status, 201, 'L2 status');
  assert.equal(n(t.calls, 'markPaymentLinkEmailFailed'), 1, 'L2 not marked failed');
  assert.equal(n(t.calls, 'sendAdminNotice'), 1, 'L2 admin notice skipped');
  assert.ok(t.emailErrors.length >= 1, 'L2 onEmailError not called');

  t = autoDeps({ issuePaymentLink: async () => null });
  res = await handleVendorRegistration({ ...BASE_SUBMISSION }, t.deps);
  assert.equal(res.status, 201, 'L3 status');
  assert.equal(t.written[0].doc.standPaymentLink, null, 'L3 link record');
  assert.equal(n(t.calls, 'sendPaymentLinkEmail'), 0, 'L3 emailed without a link');
  assert.equal(n(t.calls, 'markPaymentLinkEmailFailed'), 1, 'L3 not marked failed');

  t = autoDeps({ issuePaymentLink: async () => { throw new Error('mint'); } });
  res = await handleVendorRegistration({ ...BASE_SUBMISSION }, t.deps);
  assert.equal(res.status, 201, 'L4 status');
  assert.equal(t.written[0].doc.standPaymentLink, null, 'L4 link record');
  assert.equal(n(t.calls, 'markPaymentLinkEmailFailed'), 1, 'L4 not marked failed');

  t = autoDeps({ write: async () => { throw new Error('firestore'); } });
  res = await handleVendorRegistration({ ...BASE_SUBMISSION }, t.deps);
  assert.equal(res.status, 500, 'L5 status');
  for (const k of ['sendConfirmationEmail', 'sendPaymentLinkEmail', 'markPaymentLinkEmailFailed', 'sendAdminNotice']) {
    assert.equal(n(t.calls, k), 0, `L5 ${k} ran after a failed write`);
  }

  t = autoDeps();
  res = await handleVendorRegistration({ ...BASE_SUBMISSION, businessName: '' }, t.deps);
  assert.equal(res.status, 400, 'L6 status');
  for (const k of ['allocateSubmissionId', 'issuePaymentLink', 'write', 'sendPaymentLinkEmail']) {
    assert.equal(n(t.calls, k), 0, `L6 ${k} ran for invalid input`);
  }

  t = autoDeps({
    sendPaymentLinkEmail: async () => { throw new Error('mail'); },
    markPaymentLinkEmailFailed: async () => { throw new Error('firestore'); },
  });
  res = await handleVendorRegistration({ ...BASE_SUBMISSION }, t.deps);
  assert.equal(res.status, 201, 'L7 status');
  assert.equal(n(t.calls, 'sendAdminNotice'), 1, 'L7 admin notice skipped');

  t = autoDeps();
  res = await handleVendorRegistration({
    ...BASE_SUBMISSION, status: 'rejected', approvalSource: 'x', approvedAt: '2020-01-01', standPaymentLink: { nonce: 'evil', revokedAt: null },
  }, t.deps);
  assert.equal(res.status, 201, 'L8 status');
  assert.equal(t.written[0].doc.status, 'approved', 'L8 body set the status');
  assert.equal(t.written[0].doc.approvalSource, 'automatic-on-submit', 'L8 body set approvalSource');
  assert.deepEqual(t.written[0].doc.standPaymentLink, t.record, 'L8 body set the link record');

  const subs = await load('lib/vendor-submissions.ts');
  const built = subs.buildVendorSubmission({ ...BASE_SUBMISSION, status: 'rejected' }, NOW);
  assert.equal(built.status, 'approved', 'buildVendorSubmission status');
  assert.equal(built.status, AUTO.storedStatus.status, 'buildVendorSubmission status vs golden');
  assert.equal(built.approvalSource, 'automatic-on-submit', 'buildVendorSubmission approvalSource');

  const resend = src('app/api/admin/vendors/[id]/resend-payment-link/route.ts');
  assert.ok(/standPaymentLinkEmailFailedAt\s*:\s*null/.test(resend), 'resend does not clear standPaymentLinkEmailFailedAt');
  const route = src('app/api/vendors/register/route.ts');
  assert.ok(/\.create\(/.test(route) && !/\.add\(/.test(route), 'register route must create under the allocated id, not add()');
  console.log('PASS autolink');
}

// ---------------------------------------------------------------- apply (F3)
async function checkApply(): Promise<void> {
  const { quotes } = await serverQuotes();
  const { VendorApplyForm } = await load('components/vendors/VendorApplyForm.tsx');
  const { formatRand } = await load('components/nos/cheapest-admission.ts');
  for (const withPrices of [true, false]) {
    const doc = await staticMarkup(VendorApplyForm, { standPrices: withPrices ? quotes : null });
    const group = doc.getElementById(APPLY.control.groupId);
    assert.ok(group && group.tagName === 'FIELDSET', 'no stand size fieldset');
    assert.equal(squash(group.querySelector('legend')?.textContent), APPLY.control.legend, 'legend');
    for (const opt of APPLY.control.options) {
      const input = doc.getElementById(opt.inputId);
      assert.ok(input && input.getAttribute('type') === 'radio', `no radio ${opt.inputId}`);
      assert.equal(input.getAttribute('value'), opt.value, `${opt.inputId} value`);
      assert.ok(squash(input.closest('label')?.textContent).includes(opt.label), `${opt.inputId} label`);
      assert.ok(!input.hasAttribute('checked'), `${opt.inputId} pre-selected`);
    }
    const tags = [...group.querySelectorAll('[data-stand-price]')].map((e: AnyModule) => squash(e.textContent));
    const want = withPrices ? [3500, 6500, 9680].map((r) => formatRand(r)) : [];
    assert.deepEqual(tags, want, `price tags (prices ${withPrices})`);
    assert.equal(doc.querySelectorAll('input[type="number"][name="indicativeBoothCount"], input#vendor-register-indicativeBoothCount').length, 0, 'the number box is still there');
    assert.ok(!squash(doc.body.textContent).includes('Indicative number of stands'), 'old label still rendered');
  }
  const v = await load('lib/vendor-apply-form-validation.ts');
  const base = { businessName: 'Orchid Co', tradingName: '', contactPersonName: 'A Person', contactEmail: 'a@example.test', contactCellPhone: '+27821234567', vendorCategory: ['orchids'] };
  for (const good of ['1', '2', '3']) {
    const e = v.validateVendorApplyFormClientSide({ ...base, indicativeBoothCount: good });
    assert.ok(!e.some((x: string) => errKey(x) === 'indicativeBoothCount'), `refused ${good}`);
  }
  const empty = v.validateVendorApplyFormClientSide({ ...base, indicativeBoothCount: '' });
  assert.ok(empty.some((x: string) => errKey(x) === 'indicativeBoothCount'), 'accepted no stand size');
  const page = src('app/(nos)/national-show/vendors/apply/page.tsx');
  assert.ok(/resolveVendorStandPriceQuotes\(/.test(page) && /standPrices=/.test(page), 'apply page does not pass server prices');
  console.log('PASS apply');
}

// ---------------------------------------------------------------- steps (F4, F5, F6)
function expectedKeysByPage(feature: number): Map<string, string[]> {
  const life = PAGES.keyLifecycle;
  const fnum = (f: string | undefined) => (f ? Number(f.replace(/^F/, '')) : null);
  const keep = (key: string): boolean => {
    const l = life[key];
    if (!l) return true;
    const intro = fnum(l.introducedBy);
    const retired = fnum(l.retiredBy);
    if (intro !== null && intro > feature) return false;
    if (retired !== null && retired <= feature) return false;
    return true;
  };
  const out = new Map<string, string[]>();
  for (const page of PAGES.pages) {
    out.set(page.id, page.sections.flatMap((s: AnyModule) => s.fieldKeys ?? []).filter(keep));
  }
  return out;
}

async function checkSteps(): Promise<void> {
  const steps = await load('lib/vendor-register-steps.ts');
  const { INITIAL_STATE } = await load('lib/vendor-register-form-initial-state.ts');
  const defs = steps.VENDOR_REGISTER_STEPS;
  const expected = expectedKeysByPage(FEATURE);
  assert.equal(defs.length, PAGES.stepCount, 'page count');
  PAGES.pages.forEach((p: AnyModule, i: number) => {
    assert.equal(defs[i].id, p.id, `page ${i} id`);
    assert.equal(defs[i].title, p.title, `page ${i} title`);
    assert.deepEqual([...defs[i].fieldKeys].sort(), [...expected.get(p.id)!].sort(), `page ${p.id} keys (feature F${FEATURE})`);
  });
  const all = defs.flatMap((d: AnyModule) => [...d.fieldKeys]);
  assert.equal(new Set(all).size, all.length, 'a key sits on two pages');
  assert.deepEqual([...all].sort(), Object.keys(INITIAL_STATE).sort(), 'pages do not cover INITIAL_STATE exactly');
  const idOf = (pageId: string) => PAGES.pages.findIndex((p: AnyModule) => p.id === pageId);
  const maps = [PAGES.errorKeyToPage, ...(FEATURE >= 5 ? [PAGES.errorKeyToPageFromF5] : []), ...(FEATURE >= 6 ? [PAGES.errorKeyToPageFromF6] : [])];
  for (const m of maps) {
    for (const [key, page] of Object.entries(m)) {
      assert.equal(steps.stepIndexOfErrorKey(key), idOf(page as string), `error key ${key} -> ${page}`);
    }
  }
  // Draft v2 and the v1 step reset.
  const draft = await load('lib/vendor-register-draft.ts');
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
  draft.saveVendorRegisterDraft(storage, 'k1', { step: 12, state: { ...INITIAL_STATE, businessName: 'A', termsAccepted: true } });
  const savedKey = [...store.keys()][0];
  assert.equal(JSON.parse(store.get(savedKey)!).v, PAGES.draft.version, 'draft version');
  const back = draft.loadVendorRegisterDraft(storage, 'k1');
  assert.equal(back.step, 12, 'draft step 12 lost');
  assert.equal(back.state.termsAccepted, false, 'terms acceptance restored');
  store.set(savedKey, JSON.stringify({ v: 1, step: 3, state: { businessName: 'Old' } }));
  const v1 = draft.loadVendorRegisterDraft(storage, 'k1');
  assert.ok(v1, 'a v1 draft was dropped instead of kept');
  assert.equal(v1.step, 0, 'a v1 draft kept its old step index');
  assert.equal(v1.state.businessName, 'Old', 'a v1 draft lost its fields');
  store.set(savedKey, JSON.stringify({ v: 3, savedAt: Date.now(), step: 4, state: { businessName: 'Seven', physicalAddress: 'Somewhere' } }));
  const v3 = draft.loadVendorRegisterDraft(storage, 'k1');
  assert.ok(v3, 'a v3 draft was dropped instead of migrated');
  assert.equal(v3.step, 0, 'a v3 draft kept its old step index');
  assert.equal(v3.state.businessName, 'Seven', 'a v3 draft lost businessName');
  assert.equal(v3.state.physicalAddressParts.street, 'Somewhere', 'a v3 draft lost its address (legacy text goes into Street)');
  console.log(`PASS steps (F${FEATURE})`);
}

// ---------------------------------------------------------------- copy (F4)
function following(el: AnyModule, n: number): AnyModule[] {
  const out: AnyModule[] = [];
  let cur = el.nextElementSibling;
  while (cur && out.length < n) { out.push(cur); cur = cur.nextElementSibling; }
  return out;
}
const before = (a: AnyModule, b: AnyModule): boolean => Boolean(a.compareDocumentPosition(b) & 4);

async function panelsDoc(stateOverrides: AnyModule = {}): Promise<AnyModule> {
  const { quotes } = await serverQuotes();
  const { INITIAL_STATE } = await load('lib/vendor-register-form-initial-state.ts');
  const summaryMod = await load('lib/vendor-order-summary.ts');
  const { VendorRegisterStepPanels } = await load('components/vendors/VendorRegisterStepPanels.tsx');
  const state = { ...INITIAL_STATE, vendorCategory: ['food-beverage-retailer'], powerRequired: 'false', ...stateOverrides };
  return staticMarkup(VendorRegisterStepPanels, {
    state, onFieldChange: () => {}, disabled: false, standPrices: quotes,
    summary: summaryMod.buildVendorOrderSummary(state, quotes), currentIndex: 0, banner: null,
  });
}

async function checkCopy(): Promise<void> {
  const doc = await panelsDoc();
  const panel = (id: string) => {
    const p = doc.getElementById(`vendor-register-step-${id}`);
    assert.ok(p, `no panel ${id}`);
    return p;
  };
  const h3 = (pageId: string, text: string) => {
    const found = [...panel(pageId).querySelectorAll('h3')].filter((e: AnyModule) => squash(e.textContent) === text);
    assert.equal(found.length, 1, `page ${pageId}: expected one h3 "${text}", found ${found.length}`);
    return found[0];
  };

  // Section headings, notes first, and heading order per page.
  for (const page of PAGES.pages) {
    const headings = page.sections.map((s: AnyModule) => s.heading).filter((x: string | null) => x);
    const els = headings.map((t: string) => h3(page.id, t));
    for (let i = 1; i < els.length; i++) assert.ok(before(els[i - 1], els[i]), `page ${page.id}: "${headings[i - 1]}" not before "${headings[i]}"`);
  }
  for (const s of COPY.sections) {
    if (!s.heading || s.note.length === 0) continue;
    const head = h3(s.page, s.heading);
    const next = following(head, s.note.length);
    s.note.forEach((para: string, i: number) => {
      assert.ok(next[i] && next[i].tagName === 'P', `${s.id}: element ${i + 1} after the heading is not a paragraph`);
      assert.equal(squash(next[i].textContent), para, `${s.id}: note paragraph ${i + 1}`);
    });
  }
  const storageHead = h3('logistics', 'Storage & security');
  assert.ok(storageHead.nextElementSibling?.querySelector('#vendor-register-storageRiskAcknowledged') || storageHead.nextElementSibling?.id === 'vendor-register-storageRiskAcknowledged', 'storage checkbox is not first under its heading');
  for (const stale of ['the rate is to be confirmed', 'delivery and collection time slots will be allocated a week before the set-up day']) {
    assert.ok(!squash(doc.body.textContent).includes(stale), `stale copy still rendered: "${stale}"`);
  }

  // Agreement intro at the top of page 1.
  const intro = COPY.agreementIntro;
  const box = panel('start').querySelector('[data-vendor-agreement-intro]');
  assert.ok(box, 'no agreement intro box');
  const introHead = box.previousElementSibling;
  assert.equal(squash(introHead?.textContent), intro.heading, 'intro heading');
  assert.deepEqual([...box.querySelectorAll('p')].map((p: AnyModule) => squash(p.textContent)), intro.paragraphs, 'intro paragraphs');
  assert.ok(!/overflow-y-auto|max-h-/.test(box.className), 'her intro is hidden in a scroll box');
  assert.ok(!box.hasAttribute('tabindex'), 'intro box is a tab stop');

  // Review page: declaration, terms box, I agree, signature, order summary, in that order.
  const review = panel('agree');
  const terms = review.querySelector('[data-vendor-terms-box]');
  assert.ok(terms, 'no terms box');
  assert.equal(terms.getAttribute('role'), 'region', 'terms box role');
  assert.equal(terms.getAttribute('tabindex'), '0', 'terms box not focusable');
  assert.equal(squash(doc.getElementById(terms.getAttribute('aria-labelledby'))?.textContent), 'Terms and conditions', 'terms box label');
  assert.ok(/overflow-y-auto/.test(terms.className) && /max-h-/.test(terms.className), 'terms box is not a bounded scroll box');
  const termsText = squash(terms.textContent);
  for (const needle of ['Registration and Consent.', 'Cancellation and Refunds.', 'Cancellations received within 90 days of the show will not qualify for a refund.', 'Acceptance of Terms.']) {
    assert.ok(termsText.includes(needle), `terms box lacks "${needle}"`);
  }
  const agree = review.querySelector('#vendor-register-termsAccepted');
  assert.ok(agree && !agree.hasAttribute('disabled'), 'I agree checkbox missing or disabled');
  const sig = review.querySelector('#vendor-register-signatureFullName');
  const summary = review.querySelector('[data-vendor-order-summary]');
  assert.ok(sig && summary, 'signature or order summary missing');
  const decl = h3('agree', 'Vendor declaration');
  assert.ok(before(decl, terms) && before(terms, agree) && before(agree, sig) && before(sig, summary), 'review page order is not declaration, terms box, I agree, signature, order summary');
  const vendorSrc = ['VendorRegisterStepPanels.tsx', 'VendorDeclarationFieldset.tsx', 'VendorTermsFieldset.tsx']
    .map((f) => (existsSync(join(ROOT, 'components/vendors', f)) ? src(`components/vendors/${f}`) : '')).join('\n');
  assert.ok(!/onScroll|scrollTop|scrollHeight/.test(vendorSrc), 'scroll tracking found near the terms');

  // Prices at the options.
  const { formatRand } = await load('components/nos/cheapest-admission.ts');
  const sizeTags = [...doc.querySelectorAll('#vendor-register-boothSize [data-stand-price]')].map((e: AnyModule) => squash(e.textContent));
  assert.deepEqual(sizeTags, [3500, 6500, 9680].map((r) => formatRand(r)), 'stand size prices');
  assert.equal(squash(doc.getElementById('vendor-register-tableCount-hint')?.textContent), PRICING.inlinePriceHints.tableCount, 'table price hint');
  assert.equal(squash(doc.getElementById('vendor-register-chairCount-hint')?.textContent), PRICING.inlinePriceHints.chairCount, 'chair price hint');
  console.log('PASS copy');
}

// ---------------------------------------------------------------- form (F4)
async function checkForm(): Promise<void> {
  const { quotes } = await serverQuotes();
  const { formatRand } = await load('components/nos/cheapest-admission.ts');
  const { VendorRegisterForm } = await load('components/vendors/VendorRegisterForm.tsx');
  const h = await dom();
  await h.render(VendorRegisterForm, { draftKey: 'k0000000000000001', standPrices: quotes, initialBoothSize: 'double' });
  const progress = h.doc.querySelector('[data-vendor-register-progress]');
  assert.ok(squash(progress?.textContent).includes('Before you start'), 'the form does not open on Before you start');
  assert.ok(h.doc.getElementById('vendor-register-next'), 'no Start button');
  await h.click(h.byId('vendor-register-next'));
  const progress2 = h.doc.querySelector('[data-vendor-register-progress]');
  assert.ok(squash(progress2?.textContent).includes('Step 1 of 11'), 'progress is not "Step 1 of 11"');
  assert.equal(progress2.querySelectorAll('li').length, 11, 'progress does not list 11 steps without Food');
  assert.ok(h.byId('vendor-register-boothSize-double').checked, 'boothSize did not open on the application choice');
  assert.equal(h.byId('vendor-register-tableCount').tagName, 'SELECT', 'tableCount is not a drop-down');
  await h.choose(h.byId('vendor-register-tableCount'), '2');
  await h.choose(h.byId('vendor-register-chairCount'), '4');
  const bar = h.doc.querySelector('[data-vendor-order-summary]');
  assert.ok(bar && squash(bar.textContent).includes(formatRand(7620)), 'the running total is not R7620 for double + 2 tables + 4 chairs');

  // A v1 draft from the old four-step form opens on page 1 with its fields.
  const key = 'k0000000000000002';
  h.win.localStorage.setItem(`saoc:vendor-register-draft:${key}`, JSON.stringify({ v: 1, step: 3, state: { businessName: 'Kept Name' } }));
  await h.render(VendorRegisterForm, { draftKey: key, standPrices: quotes });
  assert.ok(!h.byId('vendor-register-step-start').hasAttribute('hidden'), 'a v1 draft did not reopen on Before you start');
  assert.equal(h.byId('vendor-register-businessName').value, 'Kept Name', 'a v1 draft lost its fields');
  console.log('PASS form');
}

// ---------------------------------------------------------------- logistics (F5)
async function checkLogistics(): Promise<void> {
  const setup = await load('lib/vendor-setup-slots.ts');
  const veh = await load('lib/vendor-vehicles.ts');
  const subs = await load('lib/vendor-submissions.ts');
  const clientV = await load('lib/vendor-register-form-validation.ts');
  const payloadMod = await load('lib/vendor-register-form-payload.ts');
  const { INITIAL_STATE } = await load('lib/vendor-register-form-initial-state.ts');

  assert.deepEqual(setup.VENDOR_SETUP_DAYS.map((d: AnyModule) => ({ value: d.value, label: d.label, slots: [...d.slots] })), LOGI.setup.days, 'set-up days and slots');
  for (const [slot, label] of Object.entries(LOGI.setup.slotLabelExamples)) assert.equal(setup.setupSlotLabel(slot), label, `slot label ${slot}`);
  for (const ok of LOGI.setup.validation.valid) {
    const r = subs.validateVendorSubmissionInput({ ...BASE_SUBMISSION, ...ok });
    assert.ok(r.valid, `server refused ${JSON.stringify(ok)}: ${r.errors.join('|')}`);
    const c = clientV.validateVendorRegisterFormClientSide({ ...INITIAL_STATE, setupDay: ok.setupDay ?? '', setupSlot: ok.setupSlot ?? '' });
    assert.ok(!c.some((e: string) => ['setupDay', 'setupSlot'].includes(errKey(e))), `client refused ${JSON.stringify(ok)}`);
  }
  for (const bad of LOGI.setup.validation.invalid) {
    const r = subs.validateVendorSubmissionInput({ ...BASE_SUBMISSION, ...bad.input });
    assert.ok(r.errors.some((e: string) => errKey(e) === bad.errorKey), `server accepted ${JSON.stringify(bad.input)}`);
    const c = clientV.validateVendorRegisterFormClientSide({ ...INITIAL_STATE, setupDay: bad.input.setupDay ?? '', setupSlot: bad.input.setupSlot ?? '' });
    assert.ok(c.some((e: string) => errKey(e) === bad.errorKey), `client accepted ${JSON.stringify(bad.input)}`);
  }

  assert.deepEqual(veh.VENDOR_VEHICLE_TYPE_OPTIONS.map((o: AnyModule) => ({ value: o.value, label: o.label })), LOGI.vehicles.typeOptions, 'vehicle types');
  assert.equal(veh.VENDOR_VEHICLE_MAX_ROWS, LOGI.vehicles.maxRows, 'max rows');
  const row = { registrationNumber: 'CA 1', vehicleType: 'car' };
  for (const ok of LOGI.vehicles.validation.valid) {
    const r = subs.validateVendorSubmissionInput({ ...BASE_SUBMISSION, ...ok });
    assert.ok(r.valid, `server refused ${JSON.stringify(ok)}: ${r.errors.join('|')}`);
  }
  for (const bad of LOGI.vehicles.validation.invalid) {
    const input = bad.input.vehicles === 'ELEVEN_ROWS' ? { vehicles: Array.from({ length: 11 }, () => row) } : bad.input;
    const r = subs.validateVendorSubmissionInput({ ...BASE_SUBMISSION, ...input });
    assert.ok(r.errors.some((e: string) => errKey(e) === bad.errorKey), `server accepted ${JSON.stringify(bad.input).slice(0, 80)} (want ${bad.errorKey})`);
    if (Array.isArray(input.vehicles)) {
      const rows = input.vehicles.map((x: AnyModule) => ({ registrationNumber: x.registrationNumber ?? '', vehicleType: x.vehicleType ?? '', vehicleTypeOther: x.vehicleTypeOther ?? '' }));
      const c = clientV.validateVendorRegisterFormClientSide({ ...INITIAL_STATE, vehicles: rows });
      assert.ok(c.some((e: string) => errKey(e) === bad.errorKey), `client accepted vehicles ${JSON.stringify(rows).slice(0, 80)} (want ${bad.errorKey})`);
    }
  }
  for (const k of LOGI.vehicles.payload.cases) {
    const p = payloadMod.buildVendorRegistrationPayload({ ...INITIAL_STATE, vehicles: k.rows });
    assert.deepEqual(p.vehicles ?? null, k.payload, `payload for ${JSON.stringify(k.rows).slice(0, 60)}`);
  }
  for (const gone of ['carRegistrationNumber', 'trailerRegistrationNumber', 'otherVehicleDescription', 'loadInSlot']) {
    assert.ok(!(gone in INITIAL_STATE), `${gone} is still form state`);
  }
  const built = subs.buildVendorSubmission({ ...BASE_SUBMISSION, vehicles: [{ registrationNumber: ' CA 1 ', vehicleType: 'car', vehicleTypeOther: 'x' }, { registrationNumber: 'GP 1', vehicleType: 'other', vehicleTypeOther: 'Horsebox' }], setupDay: '2027-09-22', setupSlot: '10:00' }, NOW);
  assert.deepEqual(built.vehicles, [
    { registrationNumber: 'CA 1', vehicleType: 'car', vehicleTypeOther: null },
    { registrationNumber: 'GP 1', vehicleType: 'other', vehicleTypeOther: 'Horsebox' },
  ], 'stored vehicle rows');
  assert.equal(built.setupDay, '2027-09-22', 'stored setupDay');
  assert.equal(built.setupSlot, '10:00', 'stored setupSlot');
  for (const k of LOGI.vehicles.legacyDisplay.cases) assert.deepEqual(veh.vehiclesForDisplay(k.submission), k.rows, `legacy display ${JSON.stringify(k.submission).slice(0, 60)}`);
  for (const k of LOGI.vehicles.legacyDisplay.formatCases) assert.equal(veh.formatVehicleForDisplay(k.row), k.text, `format ${k.text}`);
  const detail = src('components/admin/VendorSubmissionDetail.tsx');
  assert.ok(/vehiclesForDisplay\(/.test(detail), 'admin detail does not show vehicles through vehiclesForDisplay');

  // Rendered Logistics page.
  const { quotes } = await serverQuotes();
  const { VendorRegisterForm } = await load('components/vendors/VendorRegisterForm.tsx');
  const h = await dom();
  await h.render(VendorRegisterForm, { draftKey: '', standPrices: quotes });
  const day = h.byId('vendor-register-setupDay');
  const slotRadios = (): AnyModule[] => [...h.doc.querySelectorAll('input[type="radio"][name="setupSlot"]')];
  assert.equal(day.tagName, 'SELECT', 'setupDay is not a select');
  assert.equal(h.byId('vendor-register-setupSlot').tagName, 'FIELDSET', 'setupSlot is not a radio group');
  assert.equal(slotRadios().length, 0, 'slot chips shown before a day is chosen');
  await h.choose(day, '2027-09-21');
  assert.equal(slotRadios().length, 7, 'Tuesday does not offer 7 slots');
  await h.click(h.byId('vendor-register-setupSlot-15:00'));
  assert.ok(h.byId('vendor-register-setupSlot-15:00').checked, 'the 15:00 chip did not select');
  await h.choose(day, '2027-09-23');
  assert.equal(slotRadios().length, 3, 'Thursday does not offer 3 slots');
  assert.ok(!slotRadios().some((r: AnyModule) => r.checked), 'a 15:00 slot survived the change to Thursday');
  assert.ok(h.doc.getElementById('vendor-register-vehicles-0-registrationNumber'), 'no first vehicle row');
  assert.equal(h.doc.getElementById('vendor-register-vehicles-1-registrationNumber'), null, 'more than one row at first');
  await h.click(h.buttonByText(LOGI.vehicles.ui.addButton));
  assert.ok(h.doc.getElementById('vendor-register-vehicles-1-registrationNumber'), 'Add another vehicle did not add a row');
  assert.equal(h.doc.getElementById('vendor-register-vehicles-0-vehicleTypeOther'), null, 'description shown before Other is chosen');
  await h.choose(h.byId('vendor-register-vehicles-0-vehicleType'), 'other');
  assert.ok(h.doc.getElementById('vendor-register-vehicles-0-vehicleTypeOther'), 'description not shown for Other');
  console.log('PASS logistics');
}

// ---------------------------------------------------------------- uploads (F6)
async function checkUploads(): Promise<void> {
  const m = await load('lib/vendor-staged-marketing-assets.ts');
  for (const k of UPLOADS.pureModule.planCases) {
    const got = m.planStagedMarketingAsset(k.input);
    assert.equal(got.ok, k.expect.ok, `plan ${JSON.stringify(k.input).slice(0, 70)}`);
    if (k.expect.ok) {
      assert.equal(got.ref, k.expect.ref, 'plan ref');
      assert.equal(got.stagingPath, k.expect.stagingPath, 'plan staging path');
    }
  }
  for (const k of UPLOADS.pureModule.parseCases) {
    const got = m.parseMarketingAssetRefs(k.raw);
    assert.equal(got.ok, k.expect.ok, `parse ${JSON.stringify(k.raw)}`);
    if (k.expect.ok) assert.deepEqual(got.refs, k.expect.refs, `parse refs ${JSON.stringify(k.raw)}`);
  }
  const listing = await load('lib/vendor-listing.ts');
  for (const k of UPLOADS.pureModule.promotedCases) {
    const path = m.promotedPathFor(k.submissionId, k.ref);
    assert.equal(path, k.path, 'promoted path');
    assert.equal(listing.ownedLogoPath(k.submissionId, path) === path, k.ownedLogoPathAccepts, 'listing refuses the promoted logo');
  }

  const { handleVendorRegistration } = await load('lib/vendor-registration-handler.ts');
  const ref = 'logo.0123456789abcdef0123456789abcdef.png';
  let t = autoDeps({
    attachMarketingAssets: async (_id: string, refs: AnyModule) => {
      assert.deepEqual(refs, { logo: ref }, 'attach got other refs');
      return { ok: true, patch: { logoPath: `vendor-marketing/Sub0000000000000000A/${ref}`, logoUploadedAt: NOW }, promotedPaths: [] };
    },
  });
  let res = await handleVendorRegistration({ ...BASE_SUBMISSION, marketingAssets: { logo: ref } }, t.deps);
  assert.equal(res.status, 201, 'attach happy path status');
  assert.equal(t.written[0].doc.logoPath, `vendor-marketing/Sub0000000000000000A/${ref}`, 'logoPath not in the create write');
  assert.ok(t.log.indexOf('attachMarketingAssets') < t.log.indexOf('write'), 'assets attached after the write');

  t = autoDeps({ attachMarketingAssets: async () => ({ ok: false, error: 'marketingAssets logo upload is no longer available' }) });
  res = await handleVendorRegistration({ ...BASE_SUBMISSION, marketingAssets: { logo: ref } }, t.deps);
  assert.equal(res.status, 400, 'missing staged object did not refuse');
  assert.equal(t.written.length, 0, 'wrote a submission with a missing upload');
  assert.ok((res.body.fieldErrors ?? []).some((e: string) => errKey(e) === 'marketingAssets'), 'error not keyed marketingAssets');

  t = autoDeps();
  res = await handleVendorRegistration({ ...BASE_SUBMISSION, marketingAssets: { logo: '../x/logo.png' } }, t.deps);
  assert.equal(res.status, 400, 'a path-shaped ref was accepted');
  assert.equal(t.calls.attachMarketingAssets ?? 0, 0, 'attach ran for an invalid ref');

  const success = src('components/vendors/VendorRegisterSuccess.tsx');
  assert.ok(!/VendorMarketingUploadField|resumeToken/.test(success), 'the success screen still offers uploads');
  const registerRoute = src('app/api/vendors/register/route.ts');
  assert.ok(!/withRegistrationUploadToken/.test(registerRoute), 'register 201 still carries an upload token');
  const staging = src('app/api/vendors/register/marketing-asset/route.ts');
  const iLimit = staging.indexOf('consumeDurableRateLimit');
  const iBody = staging.indexOf('readJsonBodyWithinLimit');
  assert.ok(iLimit > 0 && iBody > iLimit, 'staging route reads the body before the durable rate limit');
  assert.ok(/verifyVendorRegistrationToken/.test(staging), 'staging route does not verify the registration session');
  assert.ok(/ifGenerationMatch/.test(staging) || /createObject/.test(staging), 'staging write is not create-only');
  console.log('PASS uploads');
}

// ---------------------------------------------------------------- csv (F7)
function rawCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      cell += ch;
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      }
      continue;
    }
    if (ch === '"') { quoted = true; cell += ch; continue; }
    if (ch === ',') { row.push(cell); cell = ''; continue; }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

async function checkCsv(): Promise<void> {
  const m = await load('lib/vendor-submissions-csv.ts');
  const rows = CSV.sampleCases.map((k: AnyModule) => k.row);
  const text = m.buildVendorSubmissionsCsv(rows);
  assert.ok(text.startsWith('﻿'), 'no byte order mark');
  const parsed = rawCsvRows(text.slice(1));
  assert.equal(parsed[0].join(','), CSV.headerLine, 'header line');
  const header = parsed[0];
  CSV.sampleCases.forEach((k: AnyModule, i: number) => {
    const cells = parsed[i + 1];
    assert.equal(cells.length, header.length, `${k.id} column count`);
    for (const [col, want] of Object.entries(k.expectCells)) {
      assert.equal(cells[header.indexOf(col)], want, `${k.id} ${col}`);
    }
  });
  const calls: string[] = [];
  const session = (ok: boolean, reason = 'no-session') => async () => (ok ? { ok: true, decodedToken: { email: 'a@b.c' } } : { ok: false, reason });
  let r = await m.handleVendorSubmissionsExport({ getSession: session(false), hasCapabilities: async () => true, loadRows: async () => { calls.push('load'); return rows; } });
  assert.equal(r.status, 401, 'no session not 401');
  assert.match(String(r.headers['Cache-Control'] ?? r.headers['cache-control']), /no-store/, '401 cacheable');
  r = await m.handleVendorSubmissionsExport({ getSession: session(true), hasCapabilities: async () => false, loadRows: async () => { calls.push('load'); return rows; } });
  assert.equal(r.status, 403, 'missing capability not 403');
  assert.equal(calls.length, 0, 'rows loaded for a refused export');
  r = await m.handleVendorSubmissionsExport({ getSession: session(true), hasCapabilities: async () => true, loadRows: async () => rows });
  assert.equal(r.status, 200, 'export status');
  assert.match(String(r.headers['Content-Disposition'] ?? r.headers['content-disposition']), /vendor-registrations\.csv/, 'filename');
  const route = src('app/api/admin/vendors/export-csv/route.ts');
  for (const cap of ['review-vendor-applications', 'export-buyer-data']) assert.ok(route.includes(cap), `route does not require ${cap}`);
  console.log('PASS csv');
}

// ---------------------------------------------------------------- retired (F8)
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

async function checkRetired(): Promise<void> {
  const gone = [
    'app/(nos)/national-show/vendors/photos/page.tsx',
    'app/api/vendors/[id]/marketing-asset/route.ts',
    'app/api/vendors/[id]/proof-of-payment/route.ts',
    'app/api/admin/vendors/[id]/resend-photo-link/route.ts',
    'lib/vendor-photo-resume-token.ts',
    'lib/vendor-photo-resume-link.ts',
    'components/vendors/VendorPhotoResumeUploads.tsx',
  ];
  for (const f of gone) assert.ok(!existsSync(join(ROOT, f)), `${f} still exists`);
  const needles = ['vendor-photo-resume', 'resend-photo-link', 'VendorPhotoResumeUploads', 'VendorPhotoLinkControl', 'withRegistrationUploadToken', 'photoUploadUrl', '/national-show/vendors/photos'];
  const hits: string[] = [];
  for (const dir of ['app', 'lib', 'components', 'emails']) {
    for (const file of walk(join(ROOT, dir))) {
      const text = readFileSync(file, 'utf8');
      for (const n of needles) if (text.includes(n)) hits.push(`${file.slice(ROOT.length + 1)}: ${n}`);
      if (dir === 'app' && /\/proof-of-payment/.test(text)) hits.push(`${file.slice(ROOT.length + 1)}: /proof-of-payment`);
    }
  }
  assert.deepEqual(hits, [], `retired flow still referenced:\n${hits.join('\n')}`);
  console.log('PASS retired');
}

const CHECKS: Record<string, () => Promise<void>> = {
  pricing: checkPricing,
  charge: checkCharge,
  initiate: checkInitiate,
  'payment-form': checkPaymentForm,
  autolink: checkAutolink,
  apply: checkApply,
  steps: checkSteps,
  copy: checkCopy,
  form: checkForm,
  logistics: checkLogistics,
  uploads: checkUploads,
  csv: checkCsv,
  retired: checkRetired,
};

const run = CHECKS[CHECK];
if (!run) {
  console.error(`unknown --check "${CHECK}"; one of: ${Object.keys(CHECKS).join(', ')}`);
  process.exit(2);
}
run().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(`FAIL ${CHECK}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);

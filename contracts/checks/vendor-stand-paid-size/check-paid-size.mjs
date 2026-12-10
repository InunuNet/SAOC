#!/usr/bin/env node
// Paid versus registered booth size (admin display only). Behavioural: the pure helper decides
// match, mismatch up/down, legacy boothCount, missing fields and unpaid orders. Rendered: the real
// VendorReviewTable and VendorSubmissionDetail are rendered with react-dom/server and each marker
// placement (desktop table cell, mobile card, drawer Stand section, drawer Payment section) and each
// detail row is asserted separately. Pages: the REAL default exports of both admin vendor pages run
// against a fake Firestore (Module._load stubs in stub-boundaries.cjs replace only the I/O boundaries)
// and the rendered output is asserted for paid mismatch, match, other-environment orders and the
// wrong vendor id. Static: no file reads expectedGatewayAmount. Any network or unstubbed Firestore
// access fails the check; no live data.
//
// Run as: pnpm exec tsx contracts/checks/vendor-stand-paid-size/check-paid-size.mjs

import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';

import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime.js';
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime.js';

import { VendorReviewTable } from '../../../components/admin/VendorReviewTable.tsx';
import { VendorSubmissionDetail } from '../../../components/admin/VendorSubmissionDetail.tsx';

const failures = [];
const expect = (cond, msg) => { if (!cond) failures.push(msg); };
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1');
const read = (rel) => {
  if (!existsSync(rel)) { failures.push(`missing file: ${rel}`); return ''; }
  return strip(readFileSync(rel, 'utf8'));
};

const {
  buildSizeMismatchMap,
  compareStandSize,
  hasPaidSizeMismatch,
  loadStandPaidSizeView,
  readStandOrderSizeFacts,
} = await import(
  '../../../lib/vendor-stand-paid-size.ts'
);

// Tripwire: the check must never reach a network. Installed before any page code is imported.
const tripwire = (what) => () => { throw new Error(`network access attempted in the paid-size check: ${what}`); };
globalThis.fetch = tripwire('fetch');
http.request = tripwire('http.request');
http.get = tripwire('http.get');
https.request = tripwire('https.request');
https.get = tripwire('https.get');
net.connect = tripwire('net.connect');
net.createConnection = tripwire('net.createConnection');
createRequire(import.meta.url)('./stub-boundaries.cjs');

const order = (status, boothSize, amount = 1500) =>
  readStandOrderSizeFacts({ status, boothSize, amount, expectedGatewayAmount: 0.01 });

// Match.
let r = compareStandSize({ boothSize: 'double' }, order('paid', 2));
expect(r.mismatch === null && r.notice === null, 'match must not flag a mismatch.');
expect(r.amountText === 'R1,500.00', `paid amount must come from order.amount, got ${r.amountText}.`);
// Mismatch up and down.
r = compareStandSize({ boothSize: 'double' }, order('paid', 3));
expect(r.mismatch === 'up' && /triple stand; registered as double/.test(r.notice ?? ''), 'paid triple vs double must flag up with a notice.');
expect(hasPaidSizeMismatch({ boothSize: 'double' }, order('paid', 3)) === true, 'list helper must flag up.');
r = compareStandSize({ boothSize: 'triple' }, order('paid', 1));
expect(r.mismatch === 'down', 'paid single vs triple must flag down.');
// Legacy boothCount.
expect(compareStandSize({ boothCount: 2 }, order('paid', 3)).mismatch === 'up', 'legacy boothCount must be compared.');
expect(compareStandSize({ boothCount: 3 }, order('paid', 3)).mismatch === null, 'legacy boothCount match must be clean.');
// Missing fields: never a false mismatch.
expect(compareStandSize({}, order('paid', 2)).mismatch === null, 'no registered size must not mismatch.');
expect(compareStandSize({ boothSize: 'double' }, order('paid', undefined)).mismatch === null, 'order without boothSize must not mismatch.');
expect(compareStandSize({ boothSize: 'double' }, null).sizeLabel === null, 'no order shows nothing.');
// Unpaid order: selected size with status, no amount, no mismatch.
r = compareStandSize({ boothSize: 'double' }, order('pending', 3));
expect(r.mismatch === null && r.amountText === null && /pending/.test(r.statusNote ?? ''), 'unpaid order shows selected size and status, no amount, no mismatch.');
// Amount is independent of the size.
r = compareStandSize({ boothSize: 'double' }, order('paid', undefined, 1500));
expect(r.amountText === 'R1,500.00' && r.sizeLabel === null && r.mismatch === null, 'paid order with an amount and no size must still show the amount.');
r = compareStandSize({ boothSize: 'double' }, order('paid', 3, null));
expect(r.amountText === null && r.sizeKey === 'triple' && r.mismatch === 'up', 'paid order with a size and no amount shows the size only.');

// Loader behaviour: the lib functions the pages delegate to, driven by a fake reader.
const reader = (docs) => async (id) => docs[id];
const PAID_TRIPLE = { status: 'paid', boothSize: 3, amount: 1500, issuedInTestMode: false };
let view = await loadStandPaidSizeView(reader({ v1: PAID_TRIPLE }), 'v1', 'live');
expect(view !== null && view.status === 'paid' && view.boothCount === 3 && view.amount === 1500, 'loader must return the facts of a visible paid order.');
expect((await loadStandPaidSizeView(reader({}), 'v1', 'live')) === null, 'loader must return null when no order exists.');
expect((await loadStandPaidSizeView(reader({ v1: { ...PAID_TRIPLE, issuedInTestMode: true } }), 'v1', 'live')) === null, 'loader must hide an order of the other environment.');
let asked = null;
await loadStandPaidSizeView(async (id) => { asked = id; return undefined; }, 'v9', 'live');
expect(asked === 'v9', 'loader must read the order of the requested submission.');
const facts = (status, boothSize) => readStandOrderSizeFacts({ status, boothSize, amount: 1 });
const subs = [
  { id: 'a', boothSize: 'double' },
  { id: 'b', boothSize: 'triple' },
  { id: 'c', boothSize: 'double' },
  { id: 'd', boothSize: 'double' },
];
const map = buildSizeMismatchMap(subs, { a: facts('paid', 3), b: facts('paid', 3), c: facts('pending', 3) });
expect(map.a === true, 'paid mismatch must be flagged in the list map.');
expect(map.b === undefined, 'a matching vendor must not be flagged.');
expect(map.c === undefined, 'an unpaid order must not be flagged.');
expect(map.d === undefined, 'a vendor without an order must not be flagged.');
expect(Object.keys(map).length === 1, 'only the mismatching vendor may be flagged.');

// Rendered components.
const inertRouter = { push() {}, replace() {}, refresh() {}, prefetch() {}, back() {}, forward() {}, hmrRefresh() {} };
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const MARKER = 'Stand size differs';
const count = (hay, needle) => hay.split(needle).length - 1;
const SUBMISSION = {
  id: 'v1', businessName: 'Fynbos Pottery', contactPersonName: 'Jane', contactEmail: 'j@example.com',
  contactCellPhone: '0821234567', status: 'approved', boothSize: 'double', vendorCategory: ['pottery-ceramics'],
  submittedAt: new Date('2027-01-01T00:00:00Z'),
};
function renderTable(mismatch, open) {
  return renderToStaticMarkup(
    React.createElement(AppRouterContext.Provider, { value: inertRouter },
      React.createElement(PathnameContext.Provider, { value: '/admin/vendors' },
        React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams(open ? { view: 'v1' } : {}) },
          React.createElement(VendorReviewTable, {
            submissions: [SUBMISSION],
            standPaymentStatusById: { v1: 'paid' },
            sizeMismatchById: mismatch ? { v1: true } : {},
          })))));
}
function renderDetail(orderDoc) {
  return renderToStaticMarkup(
    React.createElement(VendorSubmissionDetail, {
      submission: SUBMISSION,
      standOrderStatus: orderDoc ? orderDoc.status : null,
      standOrderSize: orderDoc ?? null,
      application: null,
      standPayment: { link: { state: 'none', issuedAt: null, expiresAt: null, revokedAt: null }, settledFromEarlierAttempt: false, exceptions: [], overflowCount: 0 },
    }));
}

// List closed: desktop table cell and mobile card, each separately.
const closed = renderTable(true, false);
const tableStart = closed.indexOf('<table');
const tableEnd = closed.indexOf('</table>');
const tableHtml = closed.slice(tableStart, tableEnd);
const outsideTable = closed.slice(tableEnd);
expect(tableStart >= 0 && count(tableHtml, MARKER) === 1, 'desktop table cell must render the marker exactly once.');
expect(text(outsideTable).includes('Stand payment Paid · ' + MARKER), 'mobile card must render "Paid · Stand size differs".');
expect(count(text(closed), MARKER) === 2, 'closed list must show the marker in the table and the card only.');
// List open: the drawer Stand section and Payment section, each separately.
const opened = renderTable(true, true);
const drawerStart = opened.indexOf('role="dialog"');
const drawer = drawerStart >= 0 ? opened.slice(drawerStart) : '';
const standSection = drawer.slice(drawer.indexOf('Stand size</dt>'), drawer.indexOf('Stand number'));
const paymentSection = drawer.slice(drawer.indexOf('Stand payment</dt>'), drawer.indexOf('Office payment'));
expect(drawer.length > 0 && count(standSection, MARKER) === 1, 'drawer Stand section must render the marker beside the stand size.');
expect(drawer.length > 0 && count(paymentSection, MARKER) === 1, 'drawer Payment section must render the marker beside the stand payment status.');
// No mismatch: no marker anywhere.
expect(count(text(renderTable(false, true)), MARKER) === 0, 'no mismatch must render no marker anywhere.');

// Detail: sizes use the registration form labels; the amount shows with or without a size.
let d = text(renderDetail(order('paid', 3)));
expect(d.includes('Stand size paid 3 Stands (Triple) — 7m x 3m') && d.includes('Amount paid R1,500.00') && /Check Paid for a triple stand/.test(d), 'detail must show the paid size by its label, the real amount and the notice.');
expect(!d.includes('0.01'), 'detail must not show the gateway amount.');
d = text(renderDetail(order('pending', 3)));
expect(d.includes('Stand size selected 3 Stands (Triple) — 7m x 3m (stand payment pending)') && !d.includes('Amount paid'), 'unpaid detail must show the labelled size with a pending note and no amount.');
d = text(renderDetail(order('paid', undefined, 1500)));
expect(d.includes('Amount paid R1,500.00') && !d.includes('Stand size paid'), 'paid order without a size must still show the amount.');
d = text(renderDetail(null));
expect(!d.includes('Amount paid') && !d.includes('Stand size paid') && !d.includes('Stand size selected'), 'no order must add no rows.');

// Real pages against a fake Firestore.
const AdminDetailPage = (await import('../../../app/admin/(shell)/vendors/[id]/page.tsx')).default;
const AdminListPage = (await import('../../../app/admin/(shell)/vendors/page.tsx')).default;

const rawSubmission = (name, boothSize, deployEnv = 'live') => ({
  businessName: name, contactPersonName: 'Jane', contactEmail: 'j@example.com',
  contactCellPhone: '0821234567', status: 'approved', boothSize, vendorCategory: ['pottery-ceramics'],
  submittedAt: new Date('2027-01-01T00:00:00Z'), deployEnv,
});
const rawOrder = (over) => ({ status: 'paid', boothSize: 3, amount: 1500, expectedGatewayAmount: 0.01, issuedInTestMode: false, ...over });

async function runPage(page, props, env, submissions, orders) {
  globalThis.__standPageFixture = {
    env,
    reads: [],
    collections: { vendorSubmissions: submissions, vendorStandOrders: orders },
  };
  const element = await page(props);
  const html = renderToStaticMarkup(
    React.createElement(AppRouterContext.Provider, { value: inertRouter },
      React.createElement(PathnameContext.Provider, { value: '/admin/vendors' },
        React.createElement(SearchParamsContext.Provider, { value: new URLSearchParams() }, element))));
  return { element, html, reads: globalThis.__standPageFixture.reads };
}
const detailPage = (id, env, submissions, orders) =>
  runPage(AdminDetailPage, { params: Promise.resolve({ id }) }, env, submissions, orders);
const findElement = (node, type) => {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) return node.map((n) => findElement(n, type)).find(Boolean) ?? null;
  if (node.type === type) return node;
  return findElement(node.props?.children, type);
};
const DETAIL_SUBS = { v1: rawSubmission('Fynbos Pottery', 'double'), v2: rawSubmission('Karoo Clay', 'single') };
const OTHER_ORDER = 'Stand size paid';

// Detail: paid mismatch shows the paid size, the real amount and the notice, from the real page.
let page = await detailPage('v1', 'live', DETAIL_SUBS, { v1: rawOrder({ boothSize: 3 }) });
d = text(page.html);
expect(findElement(page.element, VendorSubmissionDetail) !== null, 'detail page must render VendorSubmissionDetail.');
expect(d.includes('Stand size paid 3 Stands (Triple) — 7m x 3m') && d.includes('Amount paid R1,500.00') && /Check Paid for a triple stand/.test(d), 'detail page: a paid mismatch must show the paid size, the real amount and the notice.');
expect(!d.includes('0.01'), 'detail page must not show the gateway amount.');
expect(page.reads.join() === 'vendorSubmissions/v1,vendorStandOrders/v1', `detail page must read exactly the submission and its order, read: ${page.reads.join()}.`);
// Detail: a match shows the size and amount and no notice.
page = await detailPage('v1', 'live', DETAIL_SUBS, { v1: rawOrder({ boothSize: 2 }) });
d = text(page.html);
expect(d.includes('Stand size paid 2 Stands (Double)') && d.includes('Amount paid R1,500.00') && !/Check Paid for a/.test(d), 'detail page: a matching order must show no mismatch notice.');
// Detail: an unpaid order shows the selected size and no amount.
page = await detailPage('v1', 'live', DETAIL_SUBS, { v1: rawOrder({ status: 'pending', boothSize: 3 }) });
d = text(page.html);
expect(d.includes('Stand size selected 3 Stands (Triple) — 7m x 3m (stand payment pending)') && !d.includes('Amount paid') && !/Check Paid for a/.test(d), 'detail page: an unpaid order must show the selected size, no amount, no notice.');
// Detail: environment filter, both directions.
page = await detailPage('v1', 'live', DETAIL_SUBS, { v1: rawOrder({ issuedInTestMode: true }) });
expect(!text(page.html).includes(OTHER_ORDER) && !text(page.html).includes('Amount paid'), 'detail page: a beta order must not show on live.');
page = await detailPage('v1', 'beta', { v1: rawSubmission('Fynbos Pottery', 'double', 'beta') }, { v1: rawOrder({ issuedInTestMode: false }) });
expect(!text(page.html).includes(OTHER_ORDER) && !text(page.html).includes('Amount paid'), 'detail page: a live order must not show on beta.');
page = await detailPage('v1', 'beta', { v1: rawSubmission('Fynbos Pottery', 'double', 'beta') }, { v1: rawOrder({ issuedInTestMode: true }) });
expect(text(page.html).includes('Amount paid R1,500.00'), 'detail page: a beta order must show on beta.');
// Detail: another vendor's order never shows; the right vendor's does.
page = await detailPage('v1', 'live', DETAIL_SUBS, { v2: rawOrder({ boothSize: 3 }) });
expect(!text(page.html).includes(OTHER_ORDER) && !text(page.html).includes('Amount paid'), "detail page: another vendor's order must not show.");
page = await detailPage('v2', 'live', DETAIL_SUBS, { v1: rawOrder({ boothSize: 1, amount: 700 }), v2: rawOrder({ boothSize: 3, amount: 2100 }) });
d = text(page.html);
expect(d.includes('Amount paid R2,100.00') && !d.includes('R700.00'), 'detail page: each vendor must see only their own order.');
// Detail: a registration of the other environment is not found.
let notFound = null;
try { await detailPage('v1', 'live', { v1: rawSubmission('Fynbos Pottery', 'double', 'beta') }, {}); } catch (error) { notFound = error; }
expect(notFound !== null && String(notFound.digest ?? '').includes('404'), 'detail page: a beta registration must be not found on live.');

// List: mismatch marker only for a paid, differing order of this environment.
const LIST_SUBS = {
  a: rawSubmission('Vendor A', 'double'),
  b: rawSubmission('Vendor B', 'triple'),
  c: rawSubmission('Vendor C', 'double'),
  d: rawSubmission('Vendor D', 'double'),
  e: rawSubmission('Vendor E', 'double'),
};
const LIST_ORDERS = {
  a: rawOrder({ boothSize: 3 }),
  b: rawOrder({ boothSize: 3 }),
  c: rawOrder({ status: 'pending', boothSize: 3 }),
  e: rawOrder({ boothSize: 3, issuedInTestMode: true }),
};
const rowsOf = (html) => html.slice(html.indexOf('<tbody'), html.indexOf('</tbody>')).split('</tr>');
const rowOf = (html, name) => rowsOf(html).find((row) => row.includes(name)) ?? '';
const flaggedIds = (result) => Object.keys(findElement(result.element, VendorReviewTable)?.props.sizeMismatchById ?? {}).join();
let list = await runPage(AdminListPage, undefined, 'live', LIST_SUBS, LIST_ORDERS);
expect(findElement(list.element, VendorReviewTable) !== null, 'list page must render VendorReviewTable.');
expect(flaggedIds(list) === 'a', `list page: only vendor A may be flagged, got ${flaggedIds(list)}.`);
for (const [name, flagged] of [['Vendor A', true], ['Vendor B', false], ['Vendor C', false], ['Vendor D', false], ['Vendor E', false]]) {
  expect(count(rowOf(list.html, name), MARKER) === (flagged ? 1 : 0), `list page: ${name} table row must ${flagged ? '' : 'not '}carry the marker.`);
}
expect(count(text(list.html), MARKER) === 2, 'list page: the marker must appear once in the table and once in the mobile card, for one vendor.');
const betaSubs = Object.fromEntries(Object.entries(LIST_SUBS).map(([id, v]) => [id, { ...v, deployEnv: 'beta' }]));
list = await runPage(AdminListPage, undefined, 'beta', betaSubs, LIST_ORDERS);
expect(flaggedIds(list) === 'e', `list page: on beta only the beta order may flag, got ${flaggedIds(list)}.`);

// Static: nothing reads the gateway amount.
const helper = read('lib/vendor-stand-paid-size.ts');
const detailPageSrc = read('app/admin/(shell)/vendors/[id]/page.tsx');
const listPageSrc = read('app/admin/(shell)/vendors/page.tsx');
const detail = read('components/admin/VendorSubmissionDetail.tsx');
const table = read('components/admin/VendorReviewTable.tsx');
expect(/compareStandSize\(/.test(detail), 'detail component must use compareStandSize.');
for (const [name, src] of [['helper', helper], ['detail page', detailPageSrc], ['list page', listPageSrc], ['detail component', detail], ['table', table]]) {
  expect(!/expectedGatewayAmount/.test(src), `${name} must not read expectedGatewayAmount.`);
}

if (failures.length) {
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
}
console.log('vendor-stand-paid-size: all assertions passed');

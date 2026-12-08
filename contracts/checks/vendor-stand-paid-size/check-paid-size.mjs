#!/usr/bin/env node
// Paid versus registered booth size (admin display only). Behavioural: the pure helper decides
// match, mismatch up/down, legacy boothCount, missing fields and unpaid orders. Rendered: the real
// VendorReviewTable and VendorSubmissionDetail are rendered with react-dom/server and each marker
// placement (desktop table cell, mobile card, drawer Stand section, drawer Payment section) and each
// detail row is asserted separately. Static: the admin pages pass the helper's output, and no file
// reads expectedGatewayAmount. No network, no Firestore, no live data.
//
// Run as: pnpm exec tsx contracts/checks/vendor-stand-paid-size/check-paid-size.mjs

import { existsSync, readFileSync } from 'node:fs';

import ts from 'typescript';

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

// Page wiring via the TypeScript compiler API: the named JSX attribute on the named component must
// be the call expression of the named lib function (through `await`/parentheses only), and that
// function must be imported from the lib module. A literal, a conditional or a local helper fails.
function pageProp(rel, component, attribute, fn) {
  if (!existsSync(rel)) { failures.push(`missing file: ${rel}`); return false; }
  const sf = ts.createSourceFile(rel, readFileSync(rel, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let imported = false;
  let wired = false;
  const unwrap = (node) => (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node);
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === LIB_SPECIFIER) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named) && named.elements.some((e) => e.name.text === fn && (e.propertyName ?? e.name).text === fn)) imported = true;
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (node.tagName.getText(sf) === component) {
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || attr.name.getText(sf) !== attribute) continue;
          const init = attr.initializer;
          if (!init || !ts.isJsxExpression(init) || !init.expression) continue;
          const expr = unwrap(init.expression);
          if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === fn) wired = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return imported && wired;
}

const order = (status, boothSize, amount = 1500) =>
  readStandOrderSizeFacts({ status, boothSize, amount, expectedGatewayAmount: 0.01 });

// Match.
let r = compareStandSize({ boothSize: 'double' }, order('paid', 2));
expect(r.mismatch === null && r.notice === null, 'match must not flag a mismatch.');
expect(r.amountText === 'R1500.00', `paid amount must come from order.amount, got ${r.amountText}.`);
// Mismatch up and down.
r = compareStandSize({ boothSize: 'double' }, order('paid', 3));
expect(r.mismatch === 'up' && /triple booth; registered as double/.test(r.notice ?? ''), 'paid triple vs double must flag up with a notice.');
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
expect(r.amountText === 'R1500.00' && r.sizeLabel === null && r.mismatch === null, 'paid order with an amount and no size must still show the amount.');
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
const MARKER = 'Booth size differs';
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
expect(text(outsideTable).includes('Stand payment Paid · ' + MARKER), 'mobile card must render "Paid · Booth size differs".');
expect(count(text(closed), MARKER) === 2, 'closed list must show the marker in the table and the card only.');
// List open: the drawer Stand section and Payment section, each separately.
const opened = renderTable(true, true);
const drawerStart = opened.indexOf('role="dialog"');
const drawer = drawerStart >= 0 ? opened.slice(drawerStart) : '';
const standSection = drawer.slice(drawer.indexOf('Booth size</dt>'), drawer.indexOf('Booth number'));
const paymentSection = drawer.slice(drawer.indexOf('Stand payment</dt>'), drawer.indexOf('Office payment'));
expect(drawer.length > 0 && count(standSection, MARKER) === 1, 'drawer Stand section must render the marker beside the booth size.');
expect(drawer.length > 0 && count(paymentSection, MARKER) === 1, 'drawer Payment section must render the marker beside the stand payment status.');
// No mismatch: no marker anywhere.
expect(count(text(renderTable(false, true)), MARKER) === 0, 'no mismatch must render no marker anywhere.');

// Detail: sizes use the registration form labels; the amount shows with or without a size.
let d = text(renderDetail(order('paid', 3)));
expect(d.includes('Booth size paid 3 Booths (Triple) — 7m x 3m') && d.includes('Amount paid R1500.00') && /Check Paid for a triple booth/.test(d), 'detail must show the paid size by its label, the real amount and the notice.');
expect(!d.includes('0.01'), 'detail must not show the gateway amount.');
d = text(renderDetail(order('pending', 3)));
expect(d.includes('Booth size selected 3 Booths (Triple) — 7m x 3m (stand payment pending)') && !d.includes('Amount paid'), 'unpaid detail must show the labelled size with a pending note and no amount.');
d = text(renderDetail(order('paid', undefined, 1500)));
expect(d.includes('Amount paid R1500.00') && !d.includes('Booth size paid'), 'paid order without a size must still show the amount.');
d = text(renderDetail(null));
expect(!d.includes('Amount paid') && !d.includes('Booth size paid') && !d.includes('Booth size selected'), 'no order must add no rows.');

// Static wiring.
const helper = read('lib/vendor-stand-paid-size.ts');
const detailPageRel = 'app/admin/(shell)/vendors/[id]/page.tsx';
const listPageRel = 'app/admin/(shell)/vendors/page.tsx';
const detailPage = read(detailPageRel);
const listPage = read(listPageRel);
const detail = read('components/admin/VendorSubmissionDetail.tsx');
const table = read('components/admin/VendorReviewTable.tsx');
const LIB_SPECIFIER = '@/lib/vendor-stand-paid-size';
expect(
  pageProp(detailPageRel, 'VendorSubmissionDetail', 'standOrderSize', 'loadStandPaidSizeView'),
  'detail page must pass standOrderSize={await loadStandPaidSizeView(...)} imported from the lib.',
);
expect(
  pageProp(listPageRel, 'VendorReviewTable', 'sizeMismatchById', 'buildSizeMismatchMap'),
  'list page must pass sizeMismatchById={buildSizeMismatchMap(...)} imported from the lib.',
);
expect(/compareStandSize\(/.test(detail), 'detail component must use compareStandSize.');
for (const [name, src] of [['helper', helper], ['detail page', detailPage], ['list page', listPage], ['detail component', detail], ['table', table]]) {
  expect(!/expectedGatewayAmount/.test(src), `${name} must not read expectedGatewayAmount.`);
}

if (failures.length) {
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
}
console.log('vendor-stand-paid-size: all assertions passed');

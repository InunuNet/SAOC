import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import ts from 'typescript';

import type { DocumentReference, Firestore } from 'firebase-admin/firestore';

import { commitReviewTransition } from './admin-review-transaction';
import { decideVendorApplicationTransition } from './vendor-application-review';

type Doc = { status: string } & Record<string, unknown>;

/** In-memory db whose transactions run one at a time, like Firestore's retry-on-contention. */
function fakeDb(doc: Doc | null): { db: Firestore; ref: DocumentReference; current: () => Doc | null } {
  let stored = doc;
  const fake = {
    async runTransaction<T>(work: (transaction: unknown) => Promise<T>): Promise<T> {
      return work({
        async get() {
          return { exists: stored !== null, data: () => (stored ? { ...stored } : undefined) };
        },
        update(_ref: unknown, patch: object) {
          stored = { ...(stored as Doc), ...patch };
        },
      });
    },
  };
  // Cast: the fake implements only the two members commitReviewTransition calls.
  return { db: fake as unknown as Firestore, ref: {} as DocumentReference, current: () => stored };
}

const approve = (data: Record<string, unknown>) =>
  decideVendorApplicationTransition({
    currentStatus: data.status as 'pending',
    action: 'approve',
    reviewerEmail: 'a@saoc.test',
    now: new Date('2027-01-01T00:00:00Z'),
  });

test('the second of two approvals is refused and writes nothing', async () => {
  const { db, ref, current } = fakeDb({ status: 'pending' });
  const first = await commitReviewTransition(db, ref, approve);
  const second = await commitReviewTransition(db, ref, approve);
  assert.equal(first.kind, 'committed');
  assert.equal(second.kind, 'refused');
  assert.equal(current()?.status, 'approved');
});

test('a missing document is reported, not written', async () => {
  const { db, ref } = fakeDb(null);
  const outcome = await commitReviewTransition(db, ref, approve);
  assert.equal(outcome.kind, 'not-found');
});

const ALLOWED_DIRECT_KEYS = ['standPaymentLink'];
const WRITE_METHODS = new Set(['update', 'set', 'create', 'delete']);
/** `.set` and `.delete` on these receivers are Headers, cookies or URLSearchParams, not Firestore. */
const NON_FIRESTORE_RECEIVER = /(headers|cookies|searchparams)$/i;

function calleeMethod(callee: ts.Expression): string | null {
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
    return callee.argumentExpression.text;
  }
  return null;
}

/** Last name of the receiver: `request.headers` and `headers` both give `headers`. */
function receiverName(callee: ts.Expression): string | null {
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return null;
  const receiver = callee.expression;
  if (ts.isIdentifier(receiver)) return receiver.text;
  if (ts.isPropertyAccessExpression(receiver)) return receiver.name.text;
  if (ts.isCallExpression(receiver)) return receiverName(receiver.expression);
  return null;
}

function isNonFirestoreReceiver(method: string, callee: ts.Expression): boolean {
  if (method !== 'set' && method !== 'delete') return false;
  const name = receiverName(callee);
  return name !== null && NON_FIRESTORE_RECEIVER.test(name);
}

/** True only for an options literal made of plain keys, with `merge: true` among them. */
function hasMergeTrue(options: ts.Expression | undefined): boolean {
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return false;
  if (typeof literalKeys(options) === 'string') return false;
  return options.properties.some(
    (property) =>
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
      property.name.text === 'merge' &&
      property.initializer.kind === ts.SyntaxKind.TrueKeyword,
  );
}

function insideCommitHelper(node: ts.Node): boolean {
  for (let up: ts.Node | undefined = node.parent; up; up = up.parent) {
    if (ts.isFunctionDeclaration(up) && up.name?.text === 'commitReviewTransition') return true;
  }
  return false;
}

/** Keys of an object literal, or a reason string when the literal is not a plain list of keys. */
function literalKeys(literal: ts.ObjectLiteralExpression): string[] | string {
  const keys: string[] = [];
  for (const property of literal.properties) {
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) {
      return 'spread or method in the object';
    }
    const name = property.name;
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) keys.push(name.text);
    else return 'computed or non-literal key';
  }
  return keys;
}

/**
 * Parses the route with the TypeScript compiler and returns one problem string for every call to
 * `.update(...)`, `.set(...)`, `.create(...)` or `.delete(...)` (any receiver, any position,
 * `return`, `await`, chained, `tx.`, `batch.`, `db.collection().doc().update`) that is not the one
 * allowed write. The data argument must be an object literal, with no spread and no computed key,
 * whose keys are exactly ['standPaymentLink']. A `set` must also end with `{ merge: true }`, so it
 * can never replace the whole document. `delete` is never allowed. `.set` and `.delete` on a
 * receiver whose name ends in headers, cookies or searchParams are not Firestore and are skipped.
 * Comments, escaped quotes and line breaks cannot confuse it.
 *
 * Accepted limits (a syntax check cannot follow data across modules): a write made by an imported
 * helper, or through an alias such as `const write = ref.update.bind(ref)` or
 * `const { update } = ref`, is not seen. Both review routes are small and reviewed by hand for
 * those; this guard stops the direct, in-file regressions.
 */
function directWriteProblems(source: string): string[] {
  const file = ts.createSourceFile('route.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const problems: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const method = calleeMethod(node.expression);
      if (
        method !== null &&
        WRITE_METHODS.has(method) &&
        !isNonFirestoreReceiver(method, node.expression) &&
        !insideCommitHelper(node)
      ) {
        const where = `${method}() at line ${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        problems.push(...callProblems(method, node, where));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return problems;
}

function callProblems(method: string, node: ts.CallExpression, where: string): string[] {
  const args = node.arguments;
  if (method === 'delete') return [`${where}: delete is not allowed`];
  if (args.some((argument) => ts.isSpreadElement(argument))) return [`${where}: spread argument`];
  if (method === 'set' && !hasMergeTrue(args[args.length - 1])) {
    return [`${where}: set without { merge: true }`];
  }
  const data = method === 'set' ? args[args.length - 2] : args[args.length - 1];
  if (data === undefined || !ts.isObjectLiteralExpression(data)) {
    return [`${where}: argument is not an object literal`];
  }
  const keys = literalKeys(data);
  if (typeof keys === 'string') return [`${where}: ${keys}`];
  if (keys.join(',') !== ALLOWED_DIRECT_KEYS.join(',')) return [`${where}: writes [${keys.join(', ')}]`];
  return [];
}

test('the write-call guard rejects every way of writing the decision directly', () => {
  const bad: Record<string, string> = {
    'comment hides a key': "async function f(){ await ref.update({ standPaymentLink: l, // d\n status: 'approved' }); }",
    'block comment': "async function f(){ await ref.update({ standPaymentLink: l, /* d */ status: 'a' }); }",
    'escaped quote': "async function f(){ await ref.update({ standPaymentLink: \"a\\\"}\", status: 'a' }); }",
    'computed key': "async function f(){ await ref.update({ standPaymentLink: l, ['status']: 'a' }); }",
    'computed identifier key': "async function f(){ await ref.update({ standPaymentLink: l, [K]: 'a' }); }",
    'spread': "async function f(){ await ref.update({ standPaymentLink: l, ...patch }); }",
    'return ref.update': "async function f(){ return ref.update({ status: 'a' }); }",
    'line break before .update': "async function f(){ await ref\n  .update({ status: 'a' }); }",
    'ref.set': "async function f(){ await ref.set({ status: 'a' }); }",
    'set without merge': "async function f(){ await ref.set({ standPaymentLink: l }); }",
    'set merge true then spread': "async function f(){ await ref.set({ standPaymentLink: l }, { merge: true, ...options }); }",
    'set spread then merge true': "async function f(){ await ref.set({ standPaymentLink: l }, { ...options, merge: true }); }",
    'set computed key in options': "async function f(){ await ref.set({ standPaymentLink: l }, { merge: true, [k]: false }); }",
    'set merge false': "async function f(){ await ref.set({ standPaymentLink: l }, { merge: false }); }",
    'set merge wrong data': "async function f(){ await ref.set({ status: 'a' }, { merge: true }); }",
    'tx.set merge wrong data': "async function f(){ tx.set(ref, { status: 'a' }, { merge: true }); }",
    'create': "async function f(){ await ref.create({ status: 'a' }); }",
    'create allowed key still refused when wrong': "async function f(){ await ref.create({ other: 1 }); }",
    'delete': "async function f(){ await ref.delete(); }",
    'tx.delete': "async function f(){ tx.delete(ref); }",
    'headers lookalike receiver': "async function f(){ await myheaders2.set({ status: 'a' }, { merge: true }); }",
    'tx.update': "async function f(){ tx.update(ref, { status: 'a' }); }",
    'batch.update': "async function f(){ batch.update(ref, { status: 'a' }); }",
    'chained doc update': "async function f(){ await db.collection('x').doc(id).update({ status: 'a' }); }",
    'element access': "async function f(){ await ref['update']({ status: 'a' }); }",
    'variable argument': "async function f(){ await ref.update(patch); }",
    'spread arguments': "async function f(){ await ref.update(...args); }",
    'field path form': "async function f(){ await ref.update('status', 'a'); }",
    'wrong single key': "async function f(){ await ref.update({ status: 'a' }); }",
  };
  for (const [label, source] of Object.entries(bad)) {
    assert.notDeepEqual(directWriteProblems(source), [], label);
  }
  const good = "async function f(){ await ref.update({ standPaymentLink: l }); await ref.update({ 'standPaymentLink': l, }); }";
  assert.deepEqual(directWriteProblems(good), []);
  const goodMergeSet =
    'async function f(){ await ref.set({ standPaymentLink: l }, { merge: true }); tx.set(ref, { standPaymentLink: l }, { merge: true }); }';
  assert.deepEqual(directWriteProblems(goodMergeSet), []);
});

test('the write-call guard ignores set and delete on headers, cookies and searchParams', () => {
  const benign = `
    function f(request, response, url){
      response.headers.set('Cache-Control', 'no-store');
      headers.set('x', 'y');
      request.nextUrl.searchParams.delete('page');
      url.searchParams.set('a', 'b');
      response.cookies.set('session', token);
      cookies.delete('session');
    }`;
  assert.deepEqual(directWriteProblems(benign), []);
  const stillCaught = "async function f(){ await response.headers.update({ status: 'a' }); }";
  assert.notDeepEqual(directWriteProblems(stillCaught), []);
});

test('both review routes commit through the transaction helper', () => {
  const routes = [
    'app/api/admin/vendors/applications/[id]/review/route.ts',
    'app/api/admin/vendors/[id]/review/route.ts',
  ];
  for (const route of routes) {
    const source = readFileSync(path.join(process.cwd(), route), 'utf8');
    assert.ok(source.includes('commitReviewTransition('), `${route} must use the helper`);
    // The review decision itself must only be written inside the helper. The one direct write
    // allowed is the stand-payment link record written before its email (SEC-22, #379 a30be4556).
    assert.deepEqual(directWriteProblems(source), [], `${route}: direct writes other than standPaymentLink`);
  }
});

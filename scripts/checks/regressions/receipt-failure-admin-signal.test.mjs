// Regression test: a failed buyer receipt is never silent (launch-readiness-dec7, M2-F4).
//  (a) failed receipt -> the admin ticket-sale notice subject and body carry the marker;
//  (b) sent receipt  -> the admin notice is unchanged (same subject, same props, same body);
//  (c) the resend script's dry run sends nothing; --apply refuses a non-paid order, sends once for a
//      paid one and records the outcome; the buyer address is always masked.
// Real source files are transpiled in memory; the mailer, Firestore and the shell components are
// stubbed, so no email is sent and no network, SDK or secret is touched.
//   node scripts/checks/regressions/receipt-failure-admin-signal.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MARKER_SUBJECT = '[Receipt not confirmed] ';
const MARKER_BODY =
  "The buyer's confirmation email could not be confirmed as sent. Check with the buyer before resending with scripts/ops/resend-receipt.mts.";
const BASE_SUBJECT = 'Ticket payment received — SAOC';

function loadTs(relPath, stubs) {
  const code = ts.transpileModule(readFileSync(path.join(ROOT, relPath), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const require = (name) => {
    if (Object.hasOwn(stubs, name)) return stubs[name];
    return assert.fail(`Unapproved module: ${name} (from ${relPath})`);
  };
  vm.runInNewContext(
    code,
    { module: mod, exports: mod.exports, require, React: stubs.react, process: { argv: [], env: {} }, Promise, Object, Array, String, Number },
    { filename: relPath, timeout: 5000 },
  );
  return mod.exports;
}

// ---- admin notice ------------------------------------------------------------------------

const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() });
const shell = (name) => (props) => h(name, props, props.children);
const SHELL_STUBS = {
  react: { createElement: h },
  './_shared/EmailShell': {
    __esModule: true,
    default: shell('EmailShell'),
    ShellButton: shell('ShellButton'),
    ShellDetailRow: shell('ShellDetailRow'),
    ShellHeading: shell('ShellHeading'),
    ShellText: shell('ShellText'),
  },
};

function textOf(node) {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node.type === 'function') return textOf(node.type({ ...node.props, children: node.children }));
  return textOf(node.children);
}

function renderBody(props) {
  const template = loadTs('emails/TicketSaleAdminNotice.tsx', SHELL_STUBS).default;
  return textOf(template(props)).replace(/\s+/g, ' ');
}

async function sendNotice(input) {
  const sends = [];
  const { sendTicketSaleAdminNotice } = loadTs('lib/ticket-sale-admin-notice.ts', {
    react: { createElement: (component, props) => ({ component, props }) },
    '@/lib/email': { sendEmail: async () => {}, FORMS_FROM_ADDRESS: 'forms' },
    '@/lib/admin-recipients': {
      resolveAdminNoticeRecipients: () => ['admin@example.com'],
      sendToAllRecipients: async (recipients, fn) => {
        for (const to of recipients) await fn(to);
      },
    },
    '@/emails/TicketSaleAdminNotice': { __esModule: true, default: () => null },
  });
  await sendTicketSaleAdminNotice(input, { mailer: { send: async (args) => void sends.push(args) } });
  assert.equal(sends.length, 1);
  return sends[0];
}

const BASE_INPUT = {
  orderReference: 'SAOC-2027-ABC',
  buyerName: 'Pat',
  buyerEmail: 'pat@example.com',
  positions: [{ ticketType: 'adult', chosenDay: null }],
  total: 100,
  adminUrl: 'https://example.com/admin/tickets',
};
const BASE_PROPS = {
  orderReference: 'SAOC-2027-ABC',
  buyerName: 'Pat',
  buyerEmail: 'pat@example.com',
  lines: [{ product: 'adult', quantity: 1, days: [] }],
  total: 100,
  adminUrl: 'https://example.com/admin/tickets',
};

test('failed receipt: the admin notice subject and body carry the marker', async () => {
  const mail = await sendNotice({ ...BASE_INPUT, receiptFailed: true });
  assert.equal(mail.subject, `${MARKER_SUBJECT}${BASE_SUBJECT}`);
  assert.equal(mail.react.props.receiptFailed, true);
  assert.ok(renderBody({ ...BASE_PROPS, receiptFailed: true }).includes(MARKER_BODY));
});

test('sent receipt: the admin notice is unchanged', async () => {
  for (const input of [BASE_INPUT, { ...BASE_INPUT, receiptFailed: false }]) {
    const mail = await sendNotice(input);
    assert.equal(mail.subject, BASE_SUBJECT);
    assert.deepEqual(Object.keys(mail.react.props).sort(), Object.keys(BASE_PROPS).sort());
  }
  const plain = renderBody(BASE_PROPS);
  assert.equal(plain, renderBody({ ...BASE_PROPS, receiptFailed: false }));
  assert.ok(!plain.includes('could not be confirmed'));
});

test('the payment handler passes the receipt outcome to the admin notice', () => {
  const source = readFileSync(path.join(ROOT, 'lib/tickets-notification.ts'), 'utf8');
  // Re-pinned (F5): the call now spans a `${...}` template (the order environment's origin), so the
  // old `[^}]*` stopped before `receiptFailed`. Same property: the call's last property is
  // `receiptFailed` and the call carries the order's environment. Mutation: delete the
  // `receiptFailed,` line and this fails.
  assert.match(source, /sendTicketSaleAdminNotice\(\{\s*env: orderEnv,[^]*?\n\s*adminUrl:[^\n]*\n\s*receiptFailed,\s*\}\)/);
  assert.ok(
    source.indexOf('receiptFailed = true') < source.indexOf('sendTicketSaleAdminNotice({'),
    'the flag is set by the receipt send, which runs before the notice',
  );
});

// ---- resend script -----------------------------------------------------------------------

// The script shares its decision core with the admin route (lib/ticket-resend.ts); load the real one.
const ticketResend = loadTs('lib/ticket-resend.ts', {
  'node:crypto': await import('node:crypto'),
  '@/lib/safe-log': { safeErrorType: (error) => (error instanceof Error ? error.name : 'unknown') },
});

const resend = loadTs('scripts/ops/resend-receipt.mts', {
  '../../lib/ticket-resend.ts': ticketResend,
  'node:fs': {},
  'node:path': path,
  'node:util': { parseArgs: (await import('node:util')).parseArgs },
});

function harness(orderOverrides = {}, { sendFails = false, missing = false } = {}) {
  const log = { lines: [], sent: [], recorded: [], loads: [] };
  const order = {
    orderId: 'order-1',
    status: 'paid',
    notProvablyReal: false,
    reference: 'SAOC-2027-ABC',
    complimentary: false,
    amount: 150,
    buyerEmail: 'buyer@example.com',
    buyerName: 'Pat Buyer',
    recoveryToken: 'tok',
    receiptStatus: 'failed',
    positions: [
      { bookingRef: 'REF1', attendeeName: 'Pat', ticketType: 'adult', chosenDay: '2027-09-23' },
      { bookingRef: 'REF2', attendeeName: 'Sam', ticketType: 'adult', chosenDay: null },
    ],
    ...orderOverrides,
  };
  const deps = {
    say: (line) => log.lines.push(line),
    loadOrder: async (ref) => {
      log.loads.push(ref);
      return missing ? null : order;
    },
    emailFields: () => ({ amountPaid: 'R150.00', paymentStatus: 'Paid' }),
    send: async (input) => {
      if (sendFails) throw new TypeError('boom buyer@example.com');
      log.sent.push(input);
    },
    record: async (input) => void log.recorded.push(input),
  };
  return { log, deps };
}

test('resend dry run sends and writes nothing, and masks the buyer address', async () => {
  const { log, deps } = harness();
  assert.equal(await resend.run(['--ref', 'REF1'], deps), 0);
  assert.equal(log.sent.length, 0);
  assert.equal(log.recorded.length, 0);
  const out = log.lines.join('\n');
  assert.ok(out.includes('SAOC-2027-ABC') && out.includes('b***@example.com'));
  assert.ok(out.includes('receiptEmail status: failed') && out.includes('tickets: 2'));
  assert.ok(!out.includes('buyer@example.com') && !out.includes('tok'));
});

test('resend --apply refuses an order that is not paid', async () => {
  for (const status of ['reserved', 'cancelled', 'refunded', '']) {
    const { log, deps } = harness({ status });
    assert.equal(await resend.run(['--ref', 'REF1', '--apply'], deps), 3, status);
    assert.equal(log.sent.length, 0);
    assert.equal(log.recorded.length, 0);
  }
});

test('resend --apply refuses a paid order that is not provably real', async () => {
  const { log, deps } = harness({ notProvablyReal: true });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], deps), 3);
  assert.equal(log.sent.length + log.recorded.length, 0);
});

test('resend --apply on a paid order sends once with the handler arguments and records sent', async () => {
  const { log, deps } = harness();
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], deps), 0);
  assert.equal(log.sent.length, 1);
  assert.equal(log.sent[0].positions.map((p) => p.bookingRef).join(','), 'REF1,REF2');
  assert.equal(log.sent[0].orderReference, 'SAOC-2027-ABC');
  assert.equal(log.sent[0].buyerEmail, 'buyer@example.com');
  assert.equal(JSON.stringify(log.recorded), JSON.stringify([{ orderId: 'order-1', failed: false }]));
});

test('resend: an already-sent receipt is flagged in the dry run and refused without --force', async () => {
  const dry = harness({ receiptStatus: 'sent' });
  assert.equal(await resend.run(['--ref', 'REF1'], dry.deps), 0);
  assert.ok(dry.log.lines.join('\n').includes('already sent; add --force to send again'));
  assert.equal(dry.log.sent.length, 0);
  const refused = harness({ receiptStatus: 'sent' });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], refused.deps), 4);
  assert.equal(refused.log.sent.length + refused.log.recorded.length, 0);
  const forced = harness({ receiptStatus: 'sent' });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply', '--force'], forced.deps), 0);
  assert.equal(forced.log.sent.length, 1);
  const failed = harness({ receiptStatus: 'failed' });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], failed.deps), 0);
});

test('resend --apply records a failed send and never prints the error message', async () => {
  const { log, deps } = harness({}, { sendFails: true });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], deps), 1);
  assert.equal(log.recorded.length, 1);
  assert.equal(log.recorded[0].failed, true);
  const hostile = harness({}, { sendFails: true });
  hostile.deps.send = async () => {
    throw Object.assign(new Error('x'), { name: 'buyer@example.com' });
  };
  await resend.run(['--ref', 'REF1', '--apply'], hostile.deps);
  assert.ok(!hostile.log.lines.slice(5).join('\n').includes('buyer@example.com'));
  assert.ok(!log.lines.join('\n').includes('boom'));
});

test('resend needs --ref, and an unknown booking reference sends nothing', async () => {
  for (const argv of [[], ['--apply'], ['--ref', 'X', '--bogus']]) {
    const { log, deps } = harness();
    assert.equal(await resend.run(argv, deps), 2, JSON.stringify(argv));
    assert.equal(log.loads.length, 0);
  }
  const { log, deps } = harness({}, { missing: true });
  assert.equal(await resend.run(['--ref', 'NOPE', '--apply'], deps), 2);
  assert.equal(log.sent.length, 0);
});

test('maskEmail keeps only the first character and the domain', () => {
  assert.equal(resend.maskEmail('buyer@example.com'), 'b***@example.com');
  assert.equal(resend.maskEmail('nonsense'), '***');
});

// ---- comps -------------------------------------------------------------------------------

const FIELD_BUILDERS = {
  comp: (day) => ({ complimentary: true, visitDate: day }),
  paid: (amount, day) => ({ amountPaid: `R${amount.toFixed(2)}`, paymentStatus: 'Paid', visitDate: day }),
};

test('resend: a comp prints the complimentary line, never an amount or Paid', () => {
  const fields = resend.selectEmailFields(
    { complimentary: true, amount: 0, positions: [{ chosenDay: '2027-09-24' }] },
    FIELD_BUILDERS,
  );
  assert.equal(fields.complimentary, true);
  assert.equal(fields.amountPaid, undefined);
  assert.equal(fields.paymentStatus, undefined);
  assert.equal(fields.visitDate, '2027-09-24');
  const sale = resend.selectEmailFields(
    { complimentary: false, amount: 150, positions: [{ chosenDay: null }] },
    FIELD_BUILDERS,
  );
  assert.equal(sale.paymentStatus, 'Paid');
});

test('resend: a live comp is sent with the complimentary fields; a beta comp is refused like a beta sale', async () => {
  const live = harness({ complimentary: true, amount: 0 });
  live.deps.emailFields = (order) => resend.selectEmailFields(order, FIELD_BUILDERS);
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], live.deps), 0);
  assert.equal(live.log.sent[0].complimentary, true);
  assert.equal(live.log.sent[0].amountPaid, undefined);
  const beta = harness({ complimentary: true, amount: 0, notProvablyReal: true });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], beta.deps), 3);
  assert.equal(beta.log.sent.length, 0);
});

test('resend: a timed_out receipt is refused without --force and sent with it', async () => {
  const dry = harness({ receiptStatus: 'timed_out' });
  assert.equal(await resend.run(['--ref', 'REF1'], dry.deps), 0);
  assert.ok(dry.log.lines.join('\n').includes('may still have delivered'));
  const refused = harness({ receiptStatus: 'timed_out' });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], refused.deps), 4);
  assert.equal(refused.log.sent.length + refused.log.recorded.length, 0);
  const forced = harness({ receiptStatus: 'timed_out' });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply', '--force'], forced.deps), 0);
  assert.equal(forced.log.sent.length, 1);
});

test('resend: a live Day Pass comp carries its chosenDay to the mailer; a paid resend is unchanged', async () => {
  const day = '2027-09-24';
  const positions = [{ bookingRef: 'REF1', attendeeName: 'Pat', ticketType: 'day-visitor', chosenDay: day }];
  const comp = harness({ complimentary: true, amount: 0, positions });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], comp.deps), 0);
  assert.equal(comp.log.sent[0].positions[0].chosenDay, day);
  const paid = harness({ positions });
  assert.equal(await resend.run(['--ref', 'REF1', '--apply'], paid.deps), 0);
  assert.equal('chosenDay' in paid.log.sent[0].positions[0], false);
});

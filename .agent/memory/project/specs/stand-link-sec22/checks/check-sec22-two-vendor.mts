// SEC-22 QA r3 (PR #379): renders the REAL VendorReviewTable in jsdom (no browser, no server, no
// network) and drives the two-vendor sequence Codex reproduced. Vendor A's "Get new payment link"
// is held in flight; vendor B's link action starts and completes; back on A, "Disable payment
// link" must stay disabled, a click must send nothing and show no failure. When A's request
// finishes, A's revoke works normally.
//
//   npx tsx .agent/memory/project/specs/stand-link-sec22/checks/check-sec22-two-vendor.mts
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/admin/vendors',
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.self = dom.window;
g.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
g.HTMLElement = dom.window.HTMLElement;
g.IS_REACT_ACT_ENVIRONMENT = true;
// DetailDrawer escapes the row id with CSS.escape; jsdom has no CSS global. Ids here are plain.
g.CSS = { escape: (value: string) => value };
// DetailDrawer reads the viewport; jsdom has no matchMedia.
dom.window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
})) as unknown as typeof dom.window.matchMedia;

/** Every request the table sends. A resend for vendor A is held until the test releases it. */
const requests: string[] = [];
let releaseResendA: () => void = () => undefined;
g.fetch = (input: string) => {
  requests.push(input);
  const body = input.includes('/resend-payment-link')
    ? { success: true, paymentUrl: `https://nos.example/pay?token=${input.includes('/sub-a/') ? 'A' : 'B'}` }
    : { success: true };
  const respond = () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (input === '/api/admin/vendors/sub-a/resend-payment-link') {
    return new Promise((resolve) => {
      releaseResendA = () => resolve(respond());
    });
  }
  return Promise.resolve(respond());
};

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { act } = React;
const navigationContexts = (await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js')) as unknown as {
  SearchParamsContext: React.Context<URLSearchParams | null>;
  PathnameContext: React.Context<string | null>;
};
const { VendorReviewTable } = await import('../../../../../../components/admin/VendorReviewTable');

const failures: string[] = [];
function check(condition: boolean, label: string): void {
  if (!condition) failures.push(label);
}

function vendor(id: string, businessName: string) {
  return {
    id,
    status: 'approved',
    businessName,
    contactPersonName: `${businessName} Contact`,
    contactEmail: `${id}@vendor.example`,
    contactCellPhone: '000',
    vendorCategory: [],
    submittedAt: new Date('2026-11-01T08:00:00Z'),
  };
}
const submissions = [vendor('sub-a', 'Vendor A'), vendor('sub-b', 'Vendor B')] as never;

const root = createRoot(document.getElementById('root') as HTMLElement);
async function view(id: string): Promise<void> {
  await act(async () => {
    root.render(
      React.createElement(
        navigationContexts.PathnameContext.Provider,
        { value: '/admin/vendors' },
        React.createElement(
          navigationContexts.SearchParamsContext.Provider,
          { value: new URLSearchParams({ view: id }) },
          React.createElement(VendorReviewTable, { submissions }),
        ),
      ),
    );
  });
}

function button(label: string): HTMLButtonElement | null {
  const all = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[];
  return all.find((b) => b.textContent?.trim() === label) ?? null;
}
/** The link control's button, found by its visible label in any of its three states. */
const LINK_BUTTON_LABELS = ['Get new payment link', 'Copy payment link', 'Generating…'];
function linkButton(): HTMLButtonElement | null {
  const all = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[];
  return all.find((b) => LINK_BUTTON_LABELS.includes(b.textContent?.trim() ?? '')) ?? null;
}
async function click(element: HTMLElement | null): Promise<void> {
  await act(async () => {
    element?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
}
const revokes = () => requests.filter((r) => r.endsWith('/revoke-payment-link'));
const failureShown = () =>
  Array.from(document.querySelectorAll('[role="alert"]')).some((n) => n.textContent?.trim() !== '');

// 1. Vendor A: "Get new payment link" starts and is held in flight.
await view('sub-a');
await click(linkButton());
check(requests.includes('/api/admin/vendors/sub-a/resend-payment-link'), 'setup: A\'s resend was sent');

// 2. Vendor B: its own link action starts and completes while A's is still in flight.
await view('sub-b');
check(linkButton()?.disabled === false, 'B\'s link control is not blocked by A\'s action');
await click(linkButton());
check(requests.includes('/api/admin/vendors/sub-b/resend-payment-link'), 'setup: B\'s resend was sent and completed');

// 3. Back on A: A's request is still in flight, so revoke must stay disabled and send nothing.
await view('sub-a');
const opener = button('Disable payment link');
check(opener !== null, 'A\'s Disable payment link control is shown');
check(opener?.disabled === true, 'A\'s Disable payment link must stay disabled while A\'s resend is in flight');
check(linkButton()?.disabled === true, 'A\'s Get new payment link must stay disabled while A\'s resend is in flight');
await click(opener);
await click(button('Disable link'));
check(revokes().length === 0, `no revoke may be sent while A's resend is in flight, sent ${revokes().length}`);
check(!failureShown(), 'a refused or blocked revoke must never show a failure message');

// 4. A's resend finishes: A's revoke works and is sent exactly once.
await act(async () => {
  releaseResendA();
});
await view('sub-a');
check(button('Disable payment link')?.disabled === false, 'A\'s Disable payment link is enabled once A\'s resend has finished');
await click(button('Disable payment link'));
await click(button('Disable link'));
check(revokes().length === 1, `A's revoke is sent once after A's resend finished, sent ${revokes().length}`);
check(document.body.textContent?.includes('Payment link disabled.') === true, 'A\'s revoke reports success');
check(!failureShown(), 'no failure is shown after a successful revoke');

await act(async () => {
  root.unmount();
});

// 5. The control itself: when the table's guard refuses (onRevoke resolves null, nothing sent), the
//    confirm step stays open with no failure message and no success message.
const { VendorPaymentLinkRevokeControl } = await import(
  '../../../../../../components/admin/VendorPaymentLinkRevokeControl'
);
const controlRoot = createRoot(document.getElementById('root') as HTMLElement);
let refusedCalls = 0;
await act(async () => {
  controlRoot.render(
    React.createElement(VendorPaymentLinkRevokeControl, {
      disabled: false,
      onRevoke: async () => {
        refusedCalls += 1;
        return null;
      },
    }),
  );
});
await click(button('Disable payment link'));
await click(button('Disable link'));
check(refusedCalls === 1, `the control asked the table once, asked ${refusedCalls}`);
check(!failureShown(), 'a guard refusal (null) must not show a failure message');
check(document.body.textContent?.includes('Payment link disabled.') !== true, 'a guard refusal must not claim success');
check(button('Disable link') !== null, 'after a refusal the confirm step stays open for a later try');
await act(async () => {
  controlRoot.unmount();
});

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} failure(s).`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('PASS: two-vendor link actions stay per vendor; a blocked revoke sends nothing and shows no failure');
process.exit(0);

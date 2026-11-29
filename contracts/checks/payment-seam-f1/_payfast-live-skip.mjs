// Go-live helper. These PayFast adapter checks pin the SANDBOX hand-off (form fields, signature, credential
// guards). Once PAYFAST_SANDBOX_MODE is false the adapter has no live path and refuses every initiate (see
// contracts/checks/payments-go-live/go-live-flip.test.mjs for that behaviour), so the pinned sandbox shape is
// unreachable and the check exits 0 with a SKIP line. It runs normally again if the flag is ever true.
import { readFileSync } from 'node:fs';

const LEAF = new URL('../../../lib/payments/sandbox-mode.ts', import.meta.url);

export function skipWhenPayfastLive(name) {
  const flag = readFileSync(LEAF, 'utf8').match(/^export const PAYFAST_SANDBOX_MODE = (true|false);$/m);
  if (!flag) throw new Error('PAYFAST_SANDBOX_MODE literal not found in lib/payments/sandbox-mode.ts');
  if (flag[1] === 'false') {
    console.log(`SKIP ${name}: PAYFAST_SANDBOX_MODE is false (live); PayFast has no live path to pin.`);
    process.exit(0);
  }
}

export function payfastIsLive() {
  const flag = readFileSync(LEAF, 'utf8').match(/^export const PAYFAST_SANDBOX_MODE = (true|false);$/m);
  if (!flag) throw new Error('PAYFAST_SANDBOX_MODE literal not found in lib/payments/sandbox-mode.ts');
  return flag[1] === 'false';
}

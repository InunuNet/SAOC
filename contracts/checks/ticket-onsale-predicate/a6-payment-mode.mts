// A6 behavioural half: paymentModeFor() refuses live unless the flag is exactly 'true'.
import { paymentModeFor } from '../../../lib/deploy-env.ts';

const bad = [undefined, '', 'false', 'TRUE', '1', 'yes'].filter((f) => paymentModeFor('live', f) === 'live');
const ok =
  paymentModeFor('live', 'true') === 'live' &&
  paymentModeFor('beta', 'true') === 'sandbox' &&
  paymentModeFor('unknown', 'true') === 'off';
if (bad.length !== 0 || !ok) {
  console.log('BAD ' + JSON.stringify(bad));
  process.exit(1);
}
console.log('OK');

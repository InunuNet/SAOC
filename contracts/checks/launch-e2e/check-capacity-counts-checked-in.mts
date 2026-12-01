// Launch-day E2E regression (29 Nov 2026): a ticket scanned in at the door ('checked-in') must
// still count against capacity. Before the fix, lib/data/tickets.ts counted only 'reserved' and
// 'paid', so every door scan handed its seat back to the next buyer and a sold-out type reopened.
//
// Behavioural, against the Firestore EMULATOR only (refuses to run without it):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8185 GCLOUD_PROJECT=demo-saoc-e2e \
//     tsx --tsconfig tsconfig.json contracts/checks/launch-e2e/check-capacity-counts-checked-in.mts
// The Admin SDK credential is a throwaway key generated here; the emulator never checks it.
import { generateKeyPairSync, randomUUID } from 'node:crypto';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const project = process.env.GCLOUD_PROJECT;
if (!emulator || !project?.startsWith('demo-')) {
  console.error('FAIL: needs FIRESTORE_EMULATOR_HOST and a demo- GCLOUD_PROJECT (emulator only)');
  process.exit(1);
}
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.FIREBASE_ADMIN_PROJECT_ID = project;
process.env.FIREBASE_ADMIN_CLIENT_EMAIL = `check@${project}.iam.gserviceaccount.com`;
process.env.FIREBASE_ADMIN_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const { getFirestore, Timestamp } = await import('firebase-admin/firestore');
const { initAdmin } = await import('../../../lib/firebase-admin.ts');
const { getSoldCountsByTicketType, getSoldCountsByTicketTypeAndDay } = await import(
  '../../../lib/data/tickets.ts'
);

const showId = `check-${randomUUID()}`;
const db = getFirestore(initAdmin());
const future = Timestamp.fromMillis(Date.now() + 30 * 60 * 1000);
const past = Timestamp.fromMillis(Date.now() - 60 * 1000);
// Real positions keep their reservation's expiresAt, long lapsed, after payment and check-in.
const lapsed = Timestamp.fromMillis(Date.now() - 3 * 24 * 60 * 60 * 1000);
const seed = [
  { ticketType: 'vip', status: 'paid', expiresAt: lapsed },
  { ticketType: 'vip', status: 'checked-in', expiresAt: lapsed },
  { ticketType: 'vip', status: 'reserved', expiresAt: future },
  { ticketType: 'vip', status: 'reserved', expiresAt: past },
  { ticketType: 'vip', status: 'refunded', expiresAt: lapsed },
  { ticketType: 'vip', status: 'cancelled', expiresAt: lapsed },
  { ticketType: 'day-visitor', status: 'checked-in', chosenDay: '2027-09-24', expiresAt: lapsed },
  { ticketType: 'day-visitor', status: 'paid', chosenDay: '2027-09-24', expiresAt: lapsed },
];
await Promise.all(seed.map((data) => db.collection('tickets').add({ showId, ...data })));

const plain = await getSoldCountsByTicketType(showId);
const byDay = await getSoldCountsByTicketTypeAndDay(showId, new Set(['day-visitor']));
const failures: string[] = [];
// paid + checked-in + live hold = 3; the expired hold, refund and cancellation release their seats.
if (plain['vip'] !== 3) failures.push(`vip counted ${plain['vip']}, expected 3 (paid + checked-in + live hold)`);
if (plain['day-visitor'] !== 2) failures.push(`day-visitor counted ${plain['day-visitor']}, expected 2`);
if (byDay['day-visitor::2027-09-24'] !== 2) {
  failures.push(`day-visitor::2027-09-24 counted ${byDay['day-visitor::2027-09-24']}, expected 2`);
}
if (failures.length > 0) {
  console.error('FAIL: check-capacity-counts-checked-in');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('PASS: checked-in tickets keep their seat in both capacity counters');
process.exit(0);

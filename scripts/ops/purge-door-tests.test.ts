import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/ops/purge-door-tests.mts');
const WORK = path.join(ROOT, '.tmp/sandbox/door-purge-test');
const T0 = '2027-06-10T10:00:00.000Z';
const GATE_FAIL = 3;
const USAGE = 2;

const SNAPSHOT = {
  now: T0,
  projectId: 'fixture',
  collections: {
    doorTestTickets: {
      a: { env: 'beta', bookingRef: 'TEST-2027-ABCDEFGHJKMN' },
      b: { env: 'beta', bookingRef: 'TEST-2027-BCDEFGHJKMNP' },
      live1: { env: 'live', bookingRef: 'TEST-2027-CDEFGHJKMNPQ' },
      real: { env: 'beta', bookingRef: 'SAOC-2027-ABCDEFGHJKMN' },
    },
    doorTestAttempts: { x: { env: 'beta', bookingRef: 'TEST-2027-ABCDEFGHJKMN' } },
    checkinTestingLog: { keep: { env: 'beta' } },
    tickets: { t1: { env: 'beta', bookingRef: 'SAOC-2027-ZZZZZZZZZZZZ' } },
  },
};

function run(args: string[], confirm?: string) {
  const env = { ...process.env };
  delete env.PURGE_CONFIRM;
  if (confirm !== undefined) env.PURGE_CONFIRM = confirm;
  return spawnSync('pnpm', ['exec', 'tsx', SCRIPT, ...args], { cwd: ROOT, env, encoding: 'utf8' });
}

function prepare(): string {
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });
  const fixture = path.join(WORK, 'snapshot.json');
  fs.writeFileSync(fixture, JSON.stringify(SNAPSHOT));
  return fixture;
}

function dry(fixture: string, env = 'beta') {
  const res = run(['--env', env, '--fixture', fixture, '--out-dir', '.tmp/sandbox/door-purge-test/out']);
  const manifestLine = res.stdout.split('\n').find((line) => line.startsWith('manifest: '));
  const tokenLine = res.stdout.split('\n').find((line) => line.startsWith('confirm token: '));
  return {
    res,
    manifest: manifestLine ? manifestLine.slice('manifest: '.length) : '',
    token: tokenLine ? tokenLine.slice('confirm token: '.length) : '',
  };
}

test('PG1: a dry run deletes nothing and selects only that environment test documents', () => {
  const fixture = prepare();
  const { res, manifest } = dry(fixture);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /would delete: 3/);
  const stored = JSON.parse(fs.readFileSync(path.join(ROOT, manifest), 'utf8'));
  const refs = stored.selection.delete.map((d: { collection: string; id: string }) => `${d.collection}/${d.id}`).sort();
  assert.deepEqual(refs, ['doorTestAttempts/x', 'doorTestTickets/a', 'doorTestTickets/b']);
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture, 'utf8')), SNAPSHOT);
});

test('PG2: apply needs the manifest, and a wrong token is a gate failure', () => {
  const fixture = prepare();
  const { manifest } = dry(fixture);
  const args = ['--env', 'beta', '--fixture', fixture, '--apply', '--now', T0, '--out-dir', '.tmp/sandbox/door-purge-test/out'];
  assert.equal(run(['--env', 'beta', '--fixture', fixture, '--apply']).status, USAGE);
  assert.equal(run([...args, '--manifest', manifest], 'wrong').status, GATE_FAIL);
  assert.equal(run([...args, '--manifest', manifest]).status, GATE_FAIL);
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture, 'utf8')), SNAPSHOT);
});

test('PG3: a manifest older than an hour, or for another env, is a gate failure', () => {
  const fixture = prepare();
  const { manifest, token } = dry(fixture);
  const out = ['--out-dir', '.tmp/sandbox/door-purge-test/out'];
  const late = run(['--env', 'beta', '--fixture', fixture, '--apply', '--now', '2027-06-10T11:00:01.000Z', '--manifest', manifest, ...out], token);
  assert.equal(late.status, GATE_FAIL);
  const other = run(['--env', 'live', '--fixture', fixture, '--apply', '--now', T0, '--manifest', manifest, ...out], token);
  assert.equal(other.status, GATE_FAIL);
});

test('PG4: a valid apply deletes only the selected test documents and keeps the audit log and real data', () => {
  const fixture = prepare();
  const { manifest, token } = dry(fixture);
  const after = path.join(ROOT, '.tmp/sandbox/door-purge-test/after.json');
  const res = run(
    ['--env', 'beta', '--fixture', fixture, '--apply', '--now', T0, '--manifest', manifest, '--fixture-out', '.tmp/sandbox/door-purge-test/after.json', '--out-dir', '.tmp/sandbox/door-purge-test/out'],
    token,
  );
  assert.equal(res.status, 0, res.stderr);
  const left = JSON.parse(fs.readFileSync(after, 'utf8')).collections;
  assert.deepEqual(Object.keys(left.doorTestTickets).sort(), ['live1', 'real']);
  assert.deepEqual(Object.keys(left.doorTestAttempts), []);
  assert.deepEqual(left.checkinTestingLog, SNAPSHOT.collections.checkinTestingLog);
  assert.deepEqual(left.tickets, SNAPSHOT.collections.tickets);
});

test('PG-unknown: an unknown environment name is refused and nothing is written', () => {
  const fixture = prepare();
  const res = run(['--env', 'staging', '--fixture', fixture, '--out-dir', '.tmp/sandbox/door-purge-test/out']);
  assert.equal(res.status, USAGE);
  assert.equal(fs.existsSync(path.join(WORK, 'out')), false);
});

test('PG-env: apply without an explicit --env is refused before anything is read or deleted', () => {
  const fixture = prepare();
  const { manifest, token } = dry(fixture);
  const res = run(['--fixture', fixture, '--apply', '--now', T0, '--manifest', manifest, '--out-dir', '.tmp/sandbox/door-purge-test/out'], token);
  assert.equal(res.status, USAGE);
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture, 'utf8')), SNAPSHOT);
});

test('PG-print: apply prints every id it will delete before it reports the result', () => {
  const fixture = prepare();
  const { manifest, token } = dry(fixture);
  const res = run(
    ['--env', 'beta', '--fixture', fixture, '--apply', '--now', T0, '--manifest', manifest, '--fixture-out', '.tmp/sandbox/door-purge-test/after.json', '--out-dir', '.tmp/sandbox/door-purge-test/out'],
    token,
  );
  assert.equal(res.status, 0, res.stderr);
  const selection = res.stdout.indexOf('APPLY selection');
  const complete = res.stdout.indexOf('APPLY complete');
  assert.ok(selection >= 0 && selection < complete);
  for (const id of ['doorTestAttempts/x', 'doorTestTickets/a', 'doorTestTickets/b']) {
    const at = res.stdout.indexOf(`delete ${id}`);
    assert.ok(at > selection && at < complete, id);
  }
});

test('PG-drift: a document added after the dry run fails the digest gate', () => {
  const fixture = prepare();
  const { manifest, token } = dry(fixture);
  const drifted = JSON.parse(fs.readFileSync(fixture, 'utf8'));
  drifted.collections.doorTestTickets.late = { env: 'beta', bookingRef: 'TEST-2027-DEFGHJKMNPQR' };
  fs.writeFileSync(fixture, JSON.stringify(drifted));
  const res = run(['--env', 'beta', '--fixture', fixture, '--apply', '--now', T0, '--manifest', manifest, '--out-dir', '.tmp/sandbox/door-purge-test/out'], token);
  assert.equal(res.status, GATE_FAIL);
});

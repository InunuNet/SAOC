import assert from 'node:assert/strict';
import test from 'node:test';

import { consumeRateLimit } from './newsletter-rate-limit.ts';
import { createAttemptStore } from './newsletter-rate-store.ts';
import { plantEntryDigest } from './plant-entry-digest.ts';
import {
  PLANT_ENTRY_FIELD_MAX_LENGTHS,
  PLANT_ENTRY_MAX_PLANTS,
  PLANT_ENTRY_SOCIETIES,
  isPlantEntryOpen,
  type PlantEntryDraft,
} from './plant-entry.ts';
import {
  buildPlantEntryRequestBody,
  INITIAL_PLANT_ENTRY_VALUES,
  type PlantEntryFormValues,
} from './plant-entry-form-validation.ts';
import {
  PLANT_ENTRY_CLOSED_ERROR,
  PLANT_ENTRY_MAX_BODY_BYTES,
  PLANT_ENTRY_RATE_LIMIT_MAX_ATTEMPTS,
  PLANT_ENTRY_RATE_LIMIT_WINDOW_MS,
  handlePlantEntrySubmit,
  type PlantEntrySubmitDeps,
} from './plant-entry-submit.ts';
import { isHoneypotHit } from './request-guards.ts';
import { logFailureSafely, safeErrorType } from './safe-log.ts';

const OPEN_NOW = new Date('2027-01-10T08:00:00Z');
const URL = 'https://example.test/api/plant-entries';
const TOKEN = '11111111-1111-4111-8111-111111111111';
const OTHER_TOKEN = '22222222-2222-4222-8222-222222222222';
const PII = ['Lee-Ann', 'McCleland', '+27821234567', 'grower@example.com'];

function body(): Record<string, unknown> {
  return {
    name: 'Lee-Ann',
    surname: 'McCleland',
    societyName: 'Walker Bay Orchid Society',
    contactCell: '+27821234567',
    email: 'grower@example.com',
    plants: [{ plantName: 'Disa', classNumber: '12', nationalShowJudging: true, saocJudging: false }],
    accepted: { diseaseRemoval: true, lateEntries: true, collection: true, declaration: true },
    submissionToken: TOKEN,
  };
}

function post(payload: unknown, headers: Record<string, string> = {}): Request {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fah-client-ip': '203.0.113.9', ...headers },
    body: text,
  });
}

interface Harness {
  deps: PlantEntrySubmitDeps;
  /** Every call to commitPlantEntry, replays included. */
  commits: Array<{ input: PlantEntryDraft; now: Date; token: string }>;
  /** The entries actually issued: first write per token wins, as the store does. */
  issued: Map<string, { growerCode: string; plantIds: string[]; digest: string }>;
  confirmations: unknown[];
  notices: unknown[];
  logs: Array<{ message: string; error: unknown }>;
  clock: { now: Date };
}

function harness(overrides: Partial<PlantEntrySubmitDeps> = {}): Harness {
  const attempts = createAttemptStore(PLANT_ENTRY_RATE_LIMIT_WINDOW_MS);
  const clock = { now: OPEN_NOW };
  const h: Harness = {
    commits: [],
    issued: new Map(),
    confirmations: [],
    notices: [],
    logs: [],
    clock,
    deps: {} as PlantEntrySubmitDeps,
  };
  h.deps = {
    now: () => clock.now,
    attempts,
    isHoneypotHit,
    consumeDurableRateLimit: async () => ({ state: 'allowed' }),
    consumeRateLimit,
    isPlantEntryOpen,
    // Mirrors the store's contract: a known token replays (flagging different content), only a
    // new token meets the closing instant, the digest is the real one.
    commitPlantEntry: async (input, now, token, isOpen) => {
      h.commits.push({ input, now, token });
      const digest = plantEntryDigest(input);
      const earlier = h.issued.get(token);
      if (earlier) {
        const { growerCode, plantIds } = earlier;
        return { closed: false, growerCode, plantIds, replayed: true, sameContent: earlier.digest === digest };
      }
      if (!isOpen(now)) return { closed: true };
      const number = h.issued.size + 1;
      const entry = { growerCode: `LM${number}-SS`, plantIds: [`LM${number}-SS-1`], digest };
      h.issued.set(token, entry);
      return { closed: false, growerCode: entry.growerCode, plantIds: entry.plantIds, replayed: false, sameContent: true };
    },
    deliverConfirmationEmailAfterCommit: async (send, onError) => {
      try {
        await send();
      } catch (error) {
        onError(error);
      }
    },
    sendConfirmation: async (input) => {
      h.confirmations.push(input);
    },
    sendAdminNotice: async (input) => {
      h.notices.push(input);
    },
    logFailure: (message, error) => {
      h.logs.push({ message, error });
    },
    ...overrides,
  };
  return h;
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

test('happy path: 201 with the code and ids, one commit, both emails after it', async () => {
  const h = harness();
  const response = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(response.status, 201);
  assert.deepEqual(await json(response), {
    success: true,
    growerCode: 'LM1-SS',
    plantIds: ['LM1-SS-1'],
  });
  assert.equal(h.commits.length, 1);
  assert.equal(h.commits[0].now.getTime(), OPEN_NOW.getTime());
  assert.equal(h.confirmations.length, 1);
  assert.deepEqual(h.notices, [{ growerCode: 'LM1-SS' }]);
  assert.deepEqual(h.confirmations[0], {
    name: 'Lee-Ann',
    surname: 'McCleland',
    societyName: 'Walker Bay Orchid Society',
    contactCell: '+27821234567',
    email: 'grower@example.com',
    growerCode: 'LM1-SS',
    plants: [
      { plantName: 'Disa', classNumber: '12', nationalShowJudging: true, saocJudging: false, plantId: 'LM1-SS-1' },
    ],
  });
});

test('guard: declared content-length over the cap gets 413 before anything else', async () => {
  const h = harness();
  const over = String(PLANT_ENTRY_MAX_BODY_BYTES + 1);
  const response = await handlePlantEntrySubmit(post(body(), { 'content-length': over }), h.deps);
  assert.equal(response.status, 413);
  assert.equal(h.commits.length, 0);
});

test('guard: streamed body over the cap gets 413 even without a declared length', async () => {
  const h = harness();
  const big = { ...body(), padding: 'x'.repeat(PLANT_ENTRY_MAX_BODY_BYTES + 10) };
  const response = await handlePlantEntrySubmit(post(big), h.deps);
  assert.equal(response.status, 413);
  assert.equal(h.commits.length, 0);
});

test('guard: malformed JSON gets 400', async () => {
  const h = harness();
  const response = await handlePlantEntrySubmit(post('{not json'), h.deps);
  assert.equal(response.status, 400);
  assert.equal((await json(response)).error, 'Malformed JSON body.');
  assert.equal(h.commits.length, 0);
});

test('guard: rate limit allows the vendor value, then 429 with Retry-After', async () => {
  const h = harness();
  for (let i = 0; i < PLANT_ENTRY_RATE_LIMIT_MAX_ATTEMPTS; i += 1) {
    const ok = await handlePlantEntrySubmit(post(body()), h.deps);
    assert.equal(ok.status, 201, `attempt ${i + 1}`);
  }
  const blocked = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal(h.commits.length, PLANT_ENTRY_RATE_LIMIT_MAX_ATTEMPTS);
});

test('guard: the limit is per address and counted before the body is read', async () => {
  const h = harness();
  for (let i = 0; i < PLANT_ENTRY_RATE_LIMIT_MAX_ATTEMPTS; i += 1) {
    await handlePlantEntrySubmit(post('{bad'), h.deps);
  }
  const blocked = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(blocked.status, 429);
  const other = await handlePlantEntrySubmit(post(body(), { 'x-fah-client-ip': '198.51.100.7' }), h.deps);
  assert.equal(other.status, 201);
});

test('guard: honeypot hit answers 201 success and stores and sends nothing', async () => {
  const h = harness();
  const response = await handlePlantEntrySubmit(post({ ...body(), _hp: 'http://spam' }), h.deps);
  assert.equal(response.status, 201);
  assert.deepEqual(await json(response), { success: true });
  assert.equal(h.commits.length, 0);
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.notices.length, 0);
});

test('guard: invalid input gets 400 with every field error and writes nothing', async () => {
  const h = harness();
  const response = await handlePlantEntrySubmit(post({ ...body(), name: '', plants: [] }), h.deps);
  assert.equal(response.status, 400);
  const result = await json(response);
  assert.equal(result.error, 'Please check the highlighted fields.');
  assert.ok(Array.isArray(result.fieldErrors));
  assert.ok((result.fieldErrors as string[]).length >= 2);
  assert.equal(h.commits.length, 0);
});

test('guard: a body that is not an object is a 400', async () => {
  const h = harness();
  for (const payload of ['[]', '7', 'null', '"x"']) {
    const response = await handlePlantEntrySubmit(post(payload), h.deps);
    assert.equal(response.status, 400, payload);
  }
});

test('closing instant: one millisecond before is accepted, the instant itself is refused', async () => {
  const before = harness();
  before.clock.now = new Date('2027-09-22T09:59:59.999Z');
  assert.equal((await handlePlantEntrySubmit(post(body()), before.deps)).status, 201);
  assert.equal(before.commits.length, 1);

  const at = harness();
  at.clock.now = new Date('2027-09-22T10:00:00.000Z');
  const refused = await handlePlantEntrySubmit(post(body()), at.deps);
  assert.equal(refused.status, 403);
  assert.equal((await json(refused)).error, PLANT_ENTRY_CLOSED_ERROR);
  // The closing instant is applied inside the commit, to a new token only: nothing was issued.
  assert.equal(at.issued.size, 0);
  assert.equal(at.confirmations.length, 0);
  assert.equal(at.notices.length, 0);
});

test('closing: the stored time is the same reading that passed the check', async () => {
  const h = harness();
  const readings = [OPEN_NOW, OPEN_NOW, new Date('2028-01-01T00:00:00Z')];
  let call = 0;
  h.deps.now = () => readings[Math.min(call++, readings.length - 1)];
  const response = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(response.status, 201);
  assert.equal(h.commits[0].now.getTime(), OPEN_NOW.getTime());
});

test('the browser cannot supply a code, id, status, number or time', async () => {
  const h = harness();
  const hostile = { ...body(), growerCode: 'ZZ99-AA', growerNumber: 99, status: 'received', submittedAt: '1999-01-01' };
  const response = await handlePlantEntrySubmit(post(hostile), h.deps);
  assert.equal(response.status, 201);
  assert.equal((await json(response)).growerCode, 'LM1-SS');
  assert.equal(h.commits[0].now.getTime(), OPEN_NOW.getTime());
});

test('a failed commit is a 500 with the house line, logs the error type only, sends no email', async () => {
  const secret = new Error('boom for Lee-Ann grower@example.com');
  const h = harness({
    commitPlantEntry: async () => {
      throw secret;
    },
  });
  const response = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(response.status, 500);
  assert.equal((await json(response)).error, 'Failed to submit. Please try again.');
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.notices.length, 0);
  assert.equal(h.logs.length, 1);
  assert.equal(safeErrorType(h.logs[0].error), 'Error');
});

test('a failed email never changes the answer; the other email is still tried', async () => {
  const h = harness({
    sendConfirmation: async () => {
      throw new Error('resend down');
    },
  });
  const response = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(response.status, 201);
  assert.equal(h.notices.length, 1);
  assert.equal(h.logs.length, 1);

  const second = harness({
    sendAdminNotice: async () => {
      throw new Error('resend down');
    },
  });
  assert.equal((await handlePlantEntrySubmit(post(body()), second.deps)).status, 201);
  assert.equal(second.confirmations.length, 1);
});

test('logs carry the entry id only, never a name, phone number or email address', async () => {
  const h = harness({
    sendConfirmation: async () => {
      throw new Error('fail');
    },
    sendAdminNotice: async () => {
      throw new Error('fail');
    },
  });
  await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(h.logs.length, 2);
  for (const log of h.logs) {
    assert.ok(log.message.includes('LM1-SS'));
    for (const piece of PII) assert.ok(!log.message.includes(piece), piece);
  }
});

type Mutation = [label: string, sentinel: string, mutate: (d: Record<string, unknown>) => void];

function plantRow(d: Record<string, unknown>): Record<string, unknown> {
  return (d.plants as Array<Record<string, unknown>>)[0];
}

const SENTINEL_CASES: Mutation[] = [
  ['name start', 'ZQ1NAME', (d) => { d.name = '3ZQ1NAME'; }],
  ['surname start', 'ZQ2SURNAME', (d) => { d.surname = '(ZQ2SURNAME'; }],
  ['name too long', 'ZQ3LONGNAME', (d) => { d.name = `ZQ3LONGNAME${'x'.repeat(200)}`; }],
  ['society', 'ZQ4SOCIETY', (d) => { d.societyName = 'ZQ4SOCIETY Orchid Society'; }],
  ['email', 'ZQ5EMAIL', (d) => { d.email = 'ZQ5EMAIL-not-an-address'; }],
  ['email too long', 'ZQ6BIGMAIL', (d) => { d.email = `ZQ6BIGMAIL${'x'.repeat(300)}@example.com`; }],
  ['cell', 'ZQ7CELL', (d) => { d.contactCell = 'ZQ7CELL'; }],
  ['plant name too long', 'ZQ8PLANT', (d) => { plantRow(d).plantName = `ZQ8PLANT${'x'.repeat(300)}`; }],
  ['class too long', 'ZQ9CLASS', (d) => { plantRow(d).classNumber = `ZQ9CLASS${'x'.repeat(100)}`; }],
  ['name wrong type', 'ZQ10OBJ', (d) => { d.name = { ZQ10OBJ: 'ZQ10OBJ' }; }],
  ['plant name wrong type', 'ZQ11ARR', (d) => { plantRow(d).plantName = ['ZQ11ARR']; }],
  ['judging wrong type', 'ZQ12JUDGE', (d) => { plantRow(d).saocJudging = 'ZQ12JUDGE'; }],
  ['national judging wrong type', 'ZQ13NAT', (d) => { plantRow(d).nationalShowJudging = 'ZQ13NAT'; }],
  ['plant row wrong type', 'ZQ14ROW', (d) => { (d.plants as unknown[])[0] = 'ZQ14ROW'; }],
  ['plants wrong type', 'ZQ15PLANTS', (d) => { d.plants = 'ZQ15PLANTS'; }],
  ['accepted flag wrong', 'ZQ16ACC', (d) => { (d.accepted as Record<string, unknown>).lateEntries = 'ZQ16ACC'; }],
  ['accepted wrong type', 'ZQ17ACC', (d) => { d.accepted = 'ZQ17ACC'; }],
  ['unknown key', 'ZQ18KEY', (d) => { d.ZQ18KEY = 'ZQ18KEY'; d.name = ''; }],
];

test('no validation error or response body ever contains a submitted value', async () => {
  for (const [label, sentinel, mutate] of SENTINEL_CASES) {
    const h = harness();
    const payload = body();
    mutate(payload);
    const response = await handlePlantEntrySubmit(post(payload), h.deps);
    const text = await response.text();
    assert.ok(!text.includes(sentinel), `${label}: response echoed the value`);
    assert.ok(!JSON.stringify(h.logs).includes(sentinel), `${label}: log held the value`);
    assert.equal(response.status === 400 || response.status === 201, true, label);
  }
});

test('the sentinel cases that must be rejected are rejected with field keys only', async () => {
  const rejected = SENTINEL_CASES.filter(([label]) => label !== 'unknown key');
  for (const [label, sentinel, mutate] of rejected) {
    const h = harness();
    const payload = body();
    mutate(payload);
    const response = await handlePlantEntrySubmit(post(payload), h.deps);
    assert.equal(response.status, 400, label);
    const fieldErrors = (await json(response)).fieldErrors as string[];
    assert.ok(fieldErrors.length >= 1, label);
    assert.ok(fieldErrors.every((e) => !e.includes(sentinel)), label);
    assert.equal(h.commits.length, 0, label);
  }
});

test('real logger output holds the error type only, never a submitted value or error text', async () => {
  const captured: unknown[][] = [];
  const originals = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  const capture = (...args: unknown[]) => { captured.push(args); };
  console.error = capture;
  console.warn = capture;
  console.log = capture;
  console.info = capture;
  try {
    const leaky = new Error('ZQ20ERRTEXT Lee-Ann grower@example.com');
    const failCommit = harness({
      logFailure: logFailureSafely,
      commitPlantEntry: async () => { throw leaky; },
    });
    await handlePlantEntrySubmit(post(body()), failCommit.deps);
    const failEmail = harness({
      logFailure: logFailureSafely,
      sendConfirmation: async () => { throw leaky; },
      sendAdminNotice: async () => { throw leaky; },
    });
    await handlePlantEntrySubmit(post(body()), failEmail.deps);
    const bad = harness({ logFailure: logFailureSafely });
    await handlePlantEntrySubmit(post({ ...body(), name: '3ZQ21NAME' }), bad.deps);
  } finally {
    Object.assign(console, originals);
  }
  const output = JSON.stringify(captured);
  assert.ok(captured.length >= 3);
  for (const piece of [...PII, 'ZQ20ERRTEXT', 'ZQ21NAME']) {
    assert.ok(!output.includes(piece), piece);
  }
});

const VALID_SENTINELS = {
  name: 'Quillfeather',
  surname: 'Rhododendron',
  contactCell: '+27829876543',
  email: 'zqsentinelmail@example.com',
  plantName: 'Zqplantsentinel',
  classNumber: 'ZQCLASS9917',
};

function sentinelBody(): Record<string, unknown> {
  return {
    ...body(),
    name: VALID_SENTINELS.name,
    surname: VALID_SENTINELS.surname,
    contactCell: VALID_SENTINELS.contactCell,
    email: VALID_SENTINELS.email,
    plants: [
      {
        plantName: VALID_SENTINELS.plantName,
        classNumber: VALID_SENTINELS.classNumber,
        nationalShowJudging: true,
        saocJudging: true,
      },
    ],
  };
}

test('valid submission: only the issued code and ids leave, in the body and in every log', async () => {
  const failures: Array<Partial<PlantEntrySubmitDeps>> = [
    {},
    { sendConfirmation: async () => { throw new Error(VALID_SENTINELS.email); } },
    { sendAdminNotice: async () => { throw new Error(VALID_SENTINELS.name); } },
    {
      sendConfirmation: async () => { throw new Error(VALID_SENTINELS.surname); },
      sendAdminNotice: async () => { throw new Error(VALID_SENTINELS.plantName); },
    },
  ];
  const captured: unknown[][] = [];
  const originals = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  const capture = (...args: unknown[]) => { captured.push(args); };
  console.error = capture;
  console.warn = capture;
  console.log = capture;
  console.info = capture;
  const bodies: string[] = [];
  const keys: string[][] = [];
  const stored: string[] = [];
  try {
    for (const failure of failures) {
      const h = harness({
        logFailure: logFailureSafely,
        commitPlantEntry: async () => ({
          closed: false,
          growerCode: 'QR1-SS',
          plantIds: ['QR1-SS-1'],
          replayed: false,
          sameContent: true,
        }),
        ...failure,
      });
      const response = await handlePlantEntrySubmit(post(sentinelBody()), h.deps);
      assert.equal(response.status, 201);
      const text = await response.text();
      bodies.push(text);
      keys.push(Object.keys(JSON.parse(text) as Record<string, unknown>).sort());
      stored.push(JSON.stringify(h.logs));
    }
  } finally {
    Object.assign(console, originals);
  }
  const sentinels = Object.values(VALID_SENTINELS);
  assert.ok(sentinels.every((s) => s.length >= 8));
  for (const text of [...bodies, ...stored, JSON.stringify(captured)]) {
    for (const sentinel of sentinels) assert.ok(!text.includes(sentinel), sentinel);
  }
  for (const set of keys) assert.deepEqual(set, ['growerCode', 'plantIds', 'success']);
  assert.ok(captured.length >= 4, 'email-failure paths must have logged');
});

// ---------------------------------------------------------------------------------------------
// R1: one function builds the POST body, and it always carries the honeypot and the token.

function filledValues(): PlantEntryFormValues {
  return {
    ...INITIAL_PLANT_ENTRY_VALUES,
    name: 'Lee-Ann',
    surname: 'McCleland',
    societyName: 'Walker Bay Orchid Society',
    contactCell: '+27821234567',
    email: 'grower@example.com',
    plants: [
      { plantName: 'Disa', classNumber: '12', nationalShowJudging: 'true', saocJudging: 'false' },
    ],
    diseaseRemoval: true,
    lateEntries: true,
    collection: true,
    declaration: true,
  };
}

test('R1: the form body always carries _hp and the token, even when the honeypot is empty', () => {
  const requestBody = buildPlantEntryRequestBody(filledValues(), '', TOKEN);
  assert.equal(Object.hasOwn(requestBody, '_hp'), true);
  assert.equal(requestBody._hp, '');
  assert.equal(requestBody.submissionToken, TOKEN);
});

test('R1: a filled honeypot in the form body is dropped by the route like the vendor route does', async () => {
  const h = harness();
  const response = await handlePlantEntrySubmit(
    post(buildPlantEntryRequestBody(filledValues(), 'http://spam.example', TOKEN)),
    h.deps,
  );
  // The vendor route answers a honeypot hit with 201 success and stores nothing.
  assert.equal(response.status, 201);
  assert.deepEqual(await json(response), { success: true });
  assert.equal(h.commits.length, 0);
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.notices.length, 0);
});

test('R1: the same form body with an empty honeypot is a real entry', async () => {
  const h = harness();
  const response = await handlePlantEntrySubmit(
    post(buildPlantEntryRequestBody(filledValues(), '', TOKEN)),
    h.deps,
  );
  assert.equal(response.status, 201);
  assert.equal((await json(response)).growerCode, 'LM1-SS');
  assert.equal(h.commits.length, 1);
});

// ---------------------------------------------------------------------------------------------
// R3: the body cap comes from the validation constants.

const HTTP_OK = 201;
const HTTP_TOO_LARGE = 413;

function maxEmail(): string {
  const local = 'a'.repeat(64);
  const labels = ['b'.repeat(63), 'c'.repeat(63)];
  const used = local.length + 1 + labels.join('.').length + 1 + '.com'.length;
  const filler = 'd'.repeat(254 - used);
  return `${local}@${labels.join('.')}.${filler}.com`;
}

function longestSociety(): string {
  return [...PLANT_ENTRY_SOCIETIES.map((society) => society.name)].sort(
    (a, b) => b.length - a.length,
  )[0];
}

/** A payload at every length limit, every free-text character chosen by `fill`. */
function maximalBody(fill: (length: number) => string): Record<string, unknown> {
  const limits = PLANT_ENTRY_FIELD_MAX_LENGTHS;
  const plant = {
    plantName: fill(limits.plantName),
    classNumber: fill(limits.classNumber),
    nationalShowJudging: true,
    saocJudging: true,
  };
  return {
    ...body(),
    name: `A${fill(limits.name - 1)}`,
    surname: `B${fill(limits.surname - 1)}`,
    societyName: longestSociety(),
    contactCell: '+27821234567',
    email: maxEmail(),
    plants: Array.from({ length: PLANT_ENTRY_MAX_PLANTS }, () => plant),
  };
}

// Each fill is a character that JSON writes at a different width: the six-byte control escape,
// the two-byte quote escape, a three-byte UTF-8 euro sign and a four-byte emoji (two code units).
const FILLS: Array<[label: string, fill: (length: number) => string]> = [
  ['control escape', (n) => '\u0001'.repeat(n)],
  ['quote and backslash', (n) => '"\\'.repeat(n).slice(0, n)],
  ['three-byte', (n) => '€'.repeat(n)],
  ['surrogate pairs', (n) => '😀'.repeat(Math.floor(n / 2)).padEnd(n, 'x')],
  ['plain', (n) => 'x'.repeat(n)],
];

function bytesOf(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

test('R3: the largest accepted payloads, of every character width, are under the cap and accepted', async () => {
  let widest = 0;
  for (const [label, fill] of FILLS) {
    const text = JSON.stringify(maximalBody(fill));
    widest = Math.max(widest, bytesOf(text));
    assert.ok(bytesOf(text) <= PLANT_ENTRY_MAX_BODY_BYTES, `${label}: ${bytesOf(text)} bytes`);
    const h = harness();
    const response = await handlePlantEntrySubmit(post(text), h.deps);
    assert.equal(response.status, HTTP_OK, `${label}: ${JSON.stringify(await json(response))}`);
    assert.equal(h.commits.length, 1, label);
  }
  // The cap is tight to the widest real payload (only the email and the society, which cannot
  // hold an escape, are narrower in the real one), not a round number typed in.
  const longestSociety = Math.max(...PLANT_ENTRY_SOCIETIES.map((society) => society.name.length));
  assert.ok(PLANT_ENTRY_MAX_BODY_BYTES - widest <= 6 * (PLANT_ENTRY_FIELD_MAX_LENGTHS.email + longestSociety));
});

test('R3: a payload of exactly the cap is accepted and one byte more is refused', async () => {
  const text = JSON.stringify(maximalBody(FILLS[0][1]));
  const exact = text + ' '.repeat(PLANT_ENTRY_MAX_BODY_BYTES - bytesOf(text));
  assert.equal(bytesOf(exact), PLANT_ENTRY_MAX_BODY_BYTES);
  const accepted = harness();
  assert.equal((await handlePlantEntrySubmit(post(exact), accepted.deps)).status, HTTP_OK);
  assert.equal(accepted.commits.length, 1);

  const refused = harness();
  const response = await handlePlantEntrySubmit(post(`${exact} `), refused.deps);
  assert.equal(response.status, HTTP_TOO_LARGE);
  assert.equal(refused.commits.length, 0);
});

// ---------------------------------------------------------------------------------------------
// R4: one form session is at most one entry.

test('R4: the token is required and must be a v4 UUID', async () => {
  for (const bad of [undefined, '', 'not-a-uuid', 7, null, ['x'], 'ABCDEFAB-ABCD-4ABC-8ABC-ABCDEFABCDEF']) {
    const h = harness();
    const payload = body();
    if (bad === undefined) delete payload.submissionToken;
    else payload.submissionToken = bad;
    const response = await handlePlantEntrySubmit(post(payload), h.deps);
    assert.equal(response.status, 400, String(bad));
    assert.equal(h.commits.length, 0, String(bad));
  }
});

test('R4: a body that is null or not an object never reaches the token read', async () => {
  const h = harness();
  for (const payload of ['null', '[]', '7', '"x"']) {
    const response = await handlePlantEntrySubmit(post(payload), h.deps);
    assert.equal(response.status, 400, payload);
  }
  assert.equal(h.commits.length, 0);
});

test('R4: two concurrent submits with one token give one entry, one email set, the same code', async () => {
  const h = harness();
  const [a, b] = await Promise.all([
    handlePlantEntrySubmit(post(body()), h.deps),
    handlePlantEntrySubmit(post(body()), h.deps),
  ]);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal((await json(a)).growerCode, (await json(b)).growerCode);
  assert.equal(h.issued.size, 1);
  assert.equal(h.confirmations.length, 1);
  assert.equal(h.notices.length, 1);
});

test('R4: a retry after a lost response returns the same code and sends no second email', async () => {
  const h = harness();
  const first = await json(await handlePlantEntrySubmit(post(body()), h.deps));
  const retry = await json(await handlePlantEntrySubmit(post(body()), h.deps));
  assert.deepEqual(retry, first);
  assert.equal(h.issued.size, 1);
  assert.equal(h.confirmations.length, 1);
  assert.equal(h.notices.length, 1);
});

test('R4: different tokens give different entries, each with its own emails', async () => {
  const h = harness();
  const a = await json(await handlePlantEntrySubmit(post(body()), h.deps));
  const b = await json(
    await handlePlantEntrySubmit(post({ ...body(), submissionToken: OTHER_TOKEN }), h.deps),
  );
  assert.notEqual(a.growerCode, b.growerCode);
  assert.equal(h.issued.size, 2);
  assert.equal(h.confirmations.length, 2);
  assert.equal(h.notices.length, 2);
});

test('T3: a retry after the closing instant gets the stored code; a new token gets plant-entry-closed', async () => {
  const h = harness();
  const first = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(first.status, 201);
  h.clock.now = new Date('2027-09-22T10:00:00.000Z');
  const retry = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(retry.status, 201);
  assert.deepEqual(await json(retry), { success: true, growerCode: 'LM1-SS', plantIds: ['LM1-SS-1'] });
  assert.equal(h.confirmations.length, 1, 'a replay sends no second email');
  const fresh = await handlePlantEntrySubmit(post({ ...body(), submissionToken: OTHER_TOKEN }), h.deps);
  assert.equal(fresh.status, 403);
  assert.equal((await json(fresh)).error, PLANT_ENTRY_CLOSED_ERROR);
  assert.equal(h.issued.size, 1);
});

test('T2: the same token with different content is refused with no code, no write, no email', async () => {
  const h = harness();
  await handlePlantEntrySubmit(post(body()), h.deps);
  const emailsBefore = [h.confirmations.length, h.notices.length];
  const edited = { ...body(), plants: [{ plantName: 'Disa corrected', classNumber: '12', nationalShowJudging: true, saocJudging: false }] };
  const refused = await handlePlantEntrySubmit(post(edited), h.deps);
  assert.equal(refused.status, 500);
  const text = JSON.stringify(await json(refused));
  assert.equal(text, JSON.stringify({ error: 'Failed to submit. Please try again.' }));
  assert.doesNotMatch(text, /LM1|growerCode|plantIds/);
  assert.equal(h.issued.size, 1);
  assert.deepEqual([h.confirmations.length, h.notices.length], emailsBefore);
  assert.equal(h.logs.length, 1);
  assert.doesNotMatch(JSON.stringify(h.logs), /Disa|Lee-Ann|grower@example/);
});

test('T2: whitespace and key order that validation normalises still replay', async () => {
  const h = harness();
  await handlePlantEntrySubmit(post(body()), h.deps);
  const original = body();
  const reordered = Object.fromEntries(Object.entries(original).reverse());
  const retry = await handlePlantEntrySubmit(post(reordered), h.deps);
  assert.equal(retry.status, 201);
  assert.equal((await json(retry)).growerCode, 'LM1-SS');
});

test('durable limit: the handler asks the durable limiter at 10 an hour, keyed by address', async () => {
  const seen: Array<{ scope: string; key: string; maxAttempts: number; windowMs: number }> = [];
  const h = harness({
    consumeDurableRateLimit: async ({ scope, key, maxAttempts, windowMs }) => {
      seen.push({ scope, key, maxAttempts, windowMs });
      return { state: 'allowed' };
    },
  });
  const response = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(response.status, 201);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].scope, 'plant-entry');
  assert.equal(seen[0].maxAttempts, 10);
  assert.equal(seen[0].windowMs, 3_600_000);
  assert.ok(seen[0].key.length > 0);
});

test('durable limit: a denial from another instance gives 429 with its Retry-After, writes nothing', async () => {
  const h = harness({
    consumeDurableRateLimit: async () => ({ state: 'denied', retryAfterSeconds: 1234 }),
  });
  const response = await handlePlantEntrySubmit(post(body()), h.deps);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '1234');
  assert.equal(h.commits.length, 0);
  assert.equal(h.confirmations.length, 0);
});

test('durable limit: unavailable falls back to the in-memory limiter, which still caps', async () => {
  const h = harness({ consumeDurableRateLimit: async () => ({ state: 'unavailable' }) });
  for (let i = 0; i < PLANT_ENTRY_RATE_LIMIT_MAX_ATTEMPTS; i += 1) {
    assert.equal((await handlePlantEntrySubmit(post(body()), h.deps)).status, 201);
  }
  assert.equal((await handlePlantEntrySubmit(post(body()), h.deps)).status, 429);
});

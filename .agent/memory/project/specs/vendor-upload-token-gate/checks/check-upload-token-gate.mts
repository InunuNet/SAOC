// Gate check for vendor-upload-token-gate. No server, no build, no network, no Firestore: it imports the
// repo's own modules from VUTG_ROOT (default: the working directory) and drives them with injected fakes
// against goldens/upload-gate-vectors.json and goldens/owned-photo-paths.json. The route checks import the
// REAL route modules with Firebase Admin credentials removed from the environment, so any Firestore or
// Storage access throws inside initAdmin() before a socket is opened.
//   npx tsx .agent/memory/project/specs/vendor-upload-token-gate/checks/check-upload-token-gate.mts --check gate|route-marketing|route-proof|register|photos-owned|wiring
// Against another tree (e.g. a worktree at main), from the repo root:
//   VUTG_ROOT=<tree> TSX_TSCONFIG_PATH=<tree>/tsconfig.json npx tsx <this file> --check <name>
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(readFileSync(join(HERE, '../goldens/upload-gate-vectors.json'), 'utf8'));
const P = JSON.parse(readFileSync(join(HERE, '../goldens/owned-photo-paths.json'), 'utf8'));
const ROOT = resolve(process.env.VUTG_ROOT ?? process.cwd());
const EXIT_FAIL = 1;
const EXIT_SETUP = 2;

type Json = Record<string, unknown>;
type AnyFn = (...args: unknown[]) => unknown;
const failures: string[] = [];
const fail = (id: string, why: string): void => {
  failures.push(`${id}: ${why}`);
};
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

/** A module the change must create is a FAIL when absent; a module that already exists failing to load is SETUP. */
async function load(rel: string, mustExistBeforeChange: boolean): Promise<Json | null> {
  const path = join(ROOT, rel);
  if (!existsSync(path)) {
    if (mustExistBeforeChange) {
      process.stderr.write(`setup: ${path} is missing\n`);
      process.exit(EXIT_SETUP);
    }
    fail(rel, 'module does not exist');
    return null;
  }
  try {
    return (await import(pathToFileURL(path).href)) as Json;
  } catch (error) {
    process.stderr.write(`setup: cannot import ${path}: ${error instanceof Error ? error.message : 'unknown'}\n`);
    process.exit(EXIT_SETUP);
  }
}

function fn(mod: Json | null, name: string, owner: string): AnyFn | null {
  if (!mod) return null;
  const value = mod[name];
  if (typeof value !== 'function') {
    fail(owner, `does not export a function named ${name}`);
    return null;
  }
  return value as AnyFn;
}

const NOW = new Date(V.now);
const THIRTY_DAYS_MS = 1000 * 60 * 60 * 24 * 30;

interface Minters {
  photo: AnyFn;
  stand: AnyFn;
  verifyPhoto: AnyFn;
}

async function minters(): Promise<Minters> {
  const photoMod = await load('lib/vendor-photo-resume-token.ts', true);
  const standMod = await load('lib/vendor-stand-payment-token.ts', true);
  return {
    photo: fn(photoMod, 'mintVendorPhotoResumeToken', 'vendor-photo-resume-token') as AnyFn,
    stand: fn(standMod, 'mintVendorStandPaymentToken', 'vendor-stand-payment-token') as AnyFn,
    verifyPhoto: fn(photoMod, 'verifyVendorPhotoResumeToken', 'vendor-photo-resume-token') as AnyFn,
  };
}

/** `at` is the clock the verifier will use: the vector clock for pure checks, the real clock for routes. */
function tokenOf(kind: string, m: Minters, at: Date = NOW): unknown {
  const NOW = at;
  const mintPhoto = (id: string, secret: string, now: Date): string =>
    (m.photo({ vendorSubmissionId: id, secret, now }) as { token: string }).token;
  switch (kind) {
    case 'absent':
      return undefined;
    case 'empty':
      return '';
    case 'non-string':
      return 12345;
    case 'valid':
      return mintPhoto(V.pathId, V.secret, NOW);
    case 'wrong-secret':
      return mintPhoto(V.pathId, V.otherSecret, NOW);
    case 'tampered': {
      const good = mintPhoto(V.pathId, V.secret, NOW);
      const last = good.slice(-1);
      return `${good.slice(0, -1)}${last === '0' ? '1' : '0'}`;
    }
    case 'other-vendor':
      return mintPhoto(V.otherId, V.secret, NOW);
    case 'expired':
      return mintPhoto(V.pathId, V.secret, new Date(NOW.getTime() - THIRTY_DAYS_MS - 1));
    case 'stand-payment':
      return (m.stand({ vendorSubmissionId: V.pathId, secret: V.secret, now: NOW }) as { token: string }).token;
    default:
      throw new Error(`unknown token kind ${kind}`);
  }
}

function expectedBody(name: string): unknown {
  return name === 'refused' ? V.refusedBody : V.lockedBody;
}

async function checkGate(): Promise<void> {
  const m = await minters();
  const mod = await load('lib/vendor-upload-gate.ts', false);
  const authorise = fn(mod, 'authoriseVendorUpload', 'lib/vendor-upload-gate.ts');
  if (!authorise) return;
  const refusedSerialised = new Set<string>();
  for (const vector of V.gate.vectors) {
    const loads: string[] = [];
    const deps = {
      loadSubmission: async (id: string) => {
        loads.push(id);
        return vector.submission === null ? null : { ...vector.submission };
      },
    };
    const input: Json = { pathId: V.pathId, secret: vector.secretSet ? V.secret : undefined, now: NOW };
    const token = tokenOf(vector.token, m);
    if (vector.token !== 'absent') input.token = token;
    let result: Json;
    try {
      result = (await authorise(input, deps)) as Json;
    } catch (error) {
      fail(vector.id, `threw ${error instanceof Error ? error.message : 'unknown'}`);
      continue;
    }
    if (loads.length !== vector.expectLoads) {
      fail(vector.id, `loadSubmission called ${loads.length} times, expected ${vector.expectLoads}`);
    }
    if (loads.some((id) => id !== V.pathId)) fail(vector.id, `loadSubmission called with ${JSON.stringify(loads)}, only the path id is allowed`);
    if (vector.expect.ok) {
      if (result.ok !== true) fail(vector.id, `expected ok, got ${JSON.stringify(result)}`);
      continue;
    }
    if (result.ok !== false) {
      fail(vector.id, `expected a refusal, got ${JSON.stringify(result)}`);
      continue;
    }
    if (result.status !== vector.expect.status) fail(vector.id, `status ${String(result.status)}, expected ${vector.expect.status}`);
    if (!same(result.body, expectedBody(vector.expect.body))) {
      fail(vector.id, `body ${JSON.stringify(result.body)}, expected ${JSON.stringify(expectedBody(vector.expect.body))}`);
    }
    if (vector.expect.body === 'refused') refusedSerialised.add(JSON.stringify({ s: result.status, b: result.body, k: Object.keys(result).sort() }));
  }
  if (refusedSerialised.size > 1) fail('G-blind', `the 403 refusals differ from one another: ${[...refusedSerialised].join(' | ')}`);
}

async function checkRoute(which: 'marketing' | 'proof'): Promise<void> {
  const spec = V.route[which];
  for (const name of V.route.env.unset) delete process.env[name];
  process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET = V.route.env.set.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;
  process.env.VENDOR_STAND_PAYMENT_TOKEN_SECRET = V.secret;
  const m = await minters();
  const route = await load(spec.module, true);
  const post = fn(route, 'POST', spec.module);
  const server = await import('next/server');
  if (!post) return;
  let ipOctet = 10;
  for (const vector of V.route.vectors) {
    ipOctet += 1;
    const body: Json = { ...spec.body };
    // The route reads the real clock, so its tokens are minted against it.
    const token = tokenOf(vector.token, m, new Date());
    if (vector.token !== 'absent') body.resumeToken = token;
    const url = `http://localhost/api/vendors/${V.pathId}/${which === 'marketing' ? 'marketing-asset' : 'proof-of-payment'}`;
    const request = new server.NextRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fah-client-ip': `203.0.113.${ipOctet}`, host: 'localhost' },
      body: JSON.stringify(body),
    });
    let status: number | null = null;
    let responseBody: unknown = null;
    let threw: string | null = null;
    try {
      const response = (await post(request, { params: Promise.resolve({ id: V.pathId }) })) as Response;
      status = response.status;
      responseBody = await response.json().catch(() => null);
    } catch (error) {
      threw = error instanceof Error ? error.message : 'unknown';
    }
    const reachedFirestore = threw !== null && /Missing Firebase Admin credentials/.test(threw);
    if (vector.expect === 'refused-403') {
      if (threw !== null) {
        fail(`${which}:${vector.id}`, `the route reached Firestore/Storage for a ${vector.token} token (threw: ${threw}); a refused caller must be answered before any read`);
      } else if (status !== 403 || !same(responseBody, V.refusedBody)) {
        fail(`${which}:${vector.id}`, `got ${status} ${JSON.stringify(responseBody)}, expected 403 ${JSON.stringify(V.refusedBody)}`);
      }
    } else if (!reachedFirestore) {
      fail(`${which}:${vector.id}`, `a valid token for the path id did not get past the gate (status ${status}, body ${JSON.stringify(responseBody)}, threw ${threw})`);
    }
  }
}

async function checkRegister(): Promise<void> {
  const m = await minters();
  const mod = await load('lib/vendor-upload-gate.ts', false);
  const withToken = fn(mod, 'withRegistrationUploadToken', 'lib/vendor-upload-gate.ts');
  if (withToken) {
    for (const vector of V.register.vectors) {
      const input = JSON.parse(JSON.stringify(vector.result));
      const before = JSON.stringify(input);
      const out = withToken(input, vector.secretSet ? V.secret : undefined, NOW) as { status: number; body: Json };
      if (JSON.stringify(input) !== before) fail(vector.id, 'mutated its input');
      if (out.status !== vector.result.status) fail(vector.id, `status changed to ${out.status}`);
      if (vector.expect === 'unchanged') {
        if (!same(out.body, vector.result.body)) fail(vector.id, `body changed to ${JSON.stringify(out.body)}`);
        if (vector.expectKeys && !same(Object.keys(out.body).sort(), vector.expectKeys)) fail(vector.id, `keys ${JSON.stringify(Object.keys(out.body))}`);
        continue;
      }
      if (!same(Object.keys(out.body).sort(), vector.expectKeys)) fail(vector.id, `keys ${JSON.stringify(Object.keys(out.body).sort())}, expected ${JSON.stringify(vector.expectKeys)}`);
      const token = out.body.resumeToken;
      if (typeof token !== 'string') {
        fail(vector.id, 'resumeToken is not a string');
        continue;
      }
      const verified = m.verifyPhoto({ token, secret: V.secret, now: NOW }) as Json;
      if (verified.ok !== true || verified.vendorSubmissionId !== vector.result.body.id) {
        fail(vector.id, `resumeToken does not verify as a photo-resume token for ${vector.result.body.id}: ${JSON.stringify(verified)}`);
      } else if ((verified.expiresAt as Date).getTime() !== NOW.getTime() + THIRTY_DAYS_MS) {
        fail(vector.id, `resumeToken expires at ${(verified.expiresAt as Date).toISOString()}, expected the default 30 days from now`);
      }
      const forOther = m.verifyPhoto({ token, secret: V.otherSecret, now: NOW }) as Json;
      if (forOther.ok === true) fail(vector.id, 'resumeToken verifies under a different secret');
    }
  }
  const describeMod = await load('lib/vendor-register-response.ts', true);
  const describe = fn(describeMod, 'describeVendorRegistrationResponse', 'lib/vendor-register-response.ts');
  if (!describe) return;
  for (const vector of V.register.descriptor) {
    const out = describe(vector.status, vector.body);
    if (!same(out, vector.expect)) fail(vector.id, `descriptor ${JSON.stringify(out)}, expected ${JSON.stringify(vector.expect)}`);
  }
}

async function checkPhotosOwned(): Promise<void> {
  const mod = await load('lib/vendor-product-photos.ts', true);
  const count = fn(mod, 'countOwnedProductPhotoPaths', 'lib/vendor-product-photos.ts');
  if (count) {
    for (const vector of P.count) {
      const got = count(vector.submissionId ?? P.id, vector.paths);
      if (got !== vector.expect) fail(vector.id, `counted ${String(got)}, expected ${vector.expect}${vector.why ? ` (${vector.why})` : ''}`);
    }
  }
  const m = await minters();
  const gateMod = await load('lib/vendor-photo-resume-gate.ts', true);
  const resolveState = fn(gateMod, 'resolveVendorPhotoResumeState', 'lib/vendor-photo-resume-gate.ts');
  if (!resolveState) return;
  const token = (m.photo({ vendorSubmissionId: P.id, secret: V.secret, now: NOW }) as { token: string }).token;
  const state = await resolveState({
    token,
    secret: V.secret,
    now: NOW,
    loadSubmission: async () => ({ ...P.resumeGate.submission }),
  });
  if (!same(state, P.resumeGate.expect)) fail('PG1', `photo page state ${JSON.stringify(state)}, expected ${JSON.stringify(P.resumeGate.expect)}`);
}

function read(rel: string): string {
  const path = join(ROOT, rel);
  if (!existsSync(path)) {
    fail(rel, 'file does not exist');
    return '';
  }
  return readFileSync(path, 'utf8');
}

/** Static wiring: the client and route hand-offs that a server-side vector cannot reach. */
function checkWiring(): void {
  const field = read('components/vendors/VendorMarketingUploadField.tsx');
  if (!/\n\s*resumeToken:\s*string;/.test(field)) fail('W-field-prop', 'VendorMarketingUploadField must take a REQUIRED resumeToken: string prop (a required prop makes tsc refuse any caller that forgets it)');
  const fetchCall = field.match(/fetch\(`\/api\/vendors\/\$\{submissionId\}\/marketing-asset`[\s\S]*?\}\);/);
  if (!fetchCall || !/JSON\.stringify\(\{[\s\S]*\bresumeToken\b[\s\S]*\}\)/.test(fetchCall[0])) fail('W-field-body', 'the marketing-asset fetch body does not carry resumeToken');

  const resume = read('components/vendors/VendorPhotoResumeUploads.tsx');
  if (!/\n\s*resumeToken:\s*string;/.test(resume)) fail('W-resume-prop', 'VendorPhotoResumeUploads must take a required resumeToken: string prop');
  if (!/<VendorMarketingUploadField[\s\S]*?resumeToken=\{resumeToken\}[\s\S]*?\/>/.test(resume)) fail('W-resume-pass', 'VendorPhotoResumeUploads does not pass resumeToken to each field');

  const page = read('app/(nos)/national-show/vendors/photos/page.tsx');
  if (!/<VendorPhotoResumeUploads[\s\S]*?resumeToken=\{token\}[\s\S]*?\/>/.test(page)) fail('W-page', 'the photo page does not pass its verified ?token= to VendorPhotoResumeUploads');

  const success = read('components/vendors/VendorRegisterSuccess.tsx');
  const fields = success.match(/<VendorMarketingUploadField[\s\S]*?\/>/g) ?? [];
  if (fields.length !== 4) fail('W-success-count', `expected the 4 upload fields on the success screen, found ${fields.length}`);
  if (fields.some((tag) => !/resumeToken=\{[^}]*descriptor\.resumeToken[^}]*\}/.test(tag))) fail('W-success-pass', 'every success-screen upload field must receive descriptor.resumeToken');

  const register = read('app/api/vendors/register/route.ts');
  if (!/withRegistrationUploadToken\(\s*result\s*,\s*getSecret\('VENDOR_STAND_PAYMENT_TOKEN_SECRET'\)/.test(register)) fail('W-register', "the register route does not pass the handler result through withRegistrationUploadToken(result, getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET'), ...)");

  const resend = read('app/api/admin/vendors/[id]/resend-photo-link/route.ts');
  if (!/(countOwnedProductPhotoPaths\(\s*id\s*,|decidePhotoLinkRotation\(\s*id\s*,)/.test(resend)) fail('W-resend', 'resend-photo-link must count photos with decidePhotoLinkRotation(id, ...) or countOwnedProductPhotoPaths(id, ...) (the path id), not countProductPhotoPaths');
  if (/countProductPhotoPaths\(/.test(resend)) fail('W-resend-old', 'resend-photo-link still calls the ownership-blind countProductPhotoPaths');

  for (const rel of ['app/api/vendors/[id]/marketing-asset/route.ts', 'app/api/vendors/[id]/proof-of-payment/route.ts']) {
    const src = read(rel);
    if (!/authoriseVendorUpload\(/.test(src)) fail(`W-${rel}`, 'route does not call authoriseVendorUpload');
    if (!/getSecret\('VENDOR_STAND_PAYMENT_TOKEN_SECRET'\)/.test(src)) fail(`W-${rel}-secret`, 'route does not read VENDOR_STAND_PAYMENT_TOKEN_SECRET');
  }
}

const which = arg('--check');
const runners: Record<string, () => Promise<void> | void> = {
  gate: checkGate,
  'route-marketing': () => checkRoute('marketing'),
  'route-proof': () => checkRoute('proof'),
  register: checkRegister,
  'photos-owned': checkPhotosOwned,
  wiring: checkWiring,
};
const runner = which ? runners[which] : undefined;
if (!runner) {
  process.stderr.write(`usage: --check ${Object.keys(runners).join('|')}\n`);
  process.exit(EXIT_SETUP);
}
await runner();
if (failures.length > 0) {
  process.stdout.write(`FAIL ${which} (${failures.length})\n${failures.map((line) => `  ${line}`).join('\n')}\n`);
  process.exit(EXIT_FAIL);
}
process.stdout.write(`PASS ${which}\n`);
process.exit(0);

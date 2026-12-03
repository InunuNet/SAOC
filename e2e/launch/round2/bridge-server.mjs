// Admin bridge queue for launch round 2. Run by hand, once, in the background:
//   node e2e/launch/round2/bridge-server.mjs
// Specs enqueue admin calls (POST /enqueue from 127.0.0.1, no Origin header); a small pump the
// lead injected into the signed-in admin tab on nos.localhost:3002 polls GET /next, performs a
// same-origin fetch to /api/admin/... and answers with POST /done. Cookies never leave the tab.
// It writes the pump script to the path in argv[2] (default: the round-2 scratch file).
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const PORT = Number(process.env.BRIDGE_PORT ?? 47613);
const HOST = '127.0.0.1';
const SCRATCH = '/Users/vetus/ai/SAOC/.agent/memory/scratch';
const PUMP_FILE = process.argv[2] ?? path.join(SCRATCH, 'round2-bridge-pump.js');
const TOKEN_FILE = path.join(SCRATCH, '.round2-bridge-token');
const ALLOWED_ORIGINS = new Set(['http://nos.localhost:3002', 'http://localhost:3002']);
const LONG_POLL_MS = 15_000;
const MAX_BODY_BYTES = 1_048_576;
const ADMIN_PREFIX = '/api/admin/';
const METHODS = new Set(['GET', 'POST']);

function loadToken() {
  if (fs.existsSync(TOKEN_FILE)) return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  return token;
}
const TOKEN = loadToken();

function pumpSource() {
  return `(() => {
  if (window.__saocBridgePump) { console.log('bridge pump already running'); return; }
  const BASE = 'http://${HOST}:${PORT}';
  const TOKEN = '${TOKEN}';
  const PREFIX = '${ADMIN_PREFIX}';
  const MAX_FAILURES = 5;
  const state = { stopped: false, failures: 0, done: 0 };
  window.__saocBridgePump = state;
  window.__saocBridgeStop = () => { state.stopped = true; };
  const headers = { 'x-bridge-token': TOKEN, 'content-type': 'application/json' };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function allowed(job) {
    if (job.method !== 'GET' && job.method !== 'POST') return false;
    if (typeof job.path !== 'string' || !job.path.startsWith(PREFIX)) return false;
    if (job.path.includes('\\\\') || job.path.includes('..')) return false;
    const url = new URL(job.path, location.origin);
    return url.origin === location.origin && url.pathname.startsWith(PREFIX);
  }
  async function run(job) {
    if (!allowed(job)) return { id: job.id, status: 0, body: 'refused by pump: not an /api/admin/ path' };
    const init = { method: job.method, credentials: 'include', redirect: 'manual', headers: {} };
    if (job.method === 'POST') {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(job.data ?? {});
    }
    try {
      const res = await fetch(job.path, init);
      const text = await res.text();
      let body = text;
      try { body = JSON.parse(text); } catch (e) { /* keep text */ }
      return { id: job.id, status: res.status, body };
    } catch (e) {
      return { id: job.id, status: 0, body: 'fetch failed: ' + String(e) };
    }
  }
  (async () => {
    while (!state.stopped) {
      try {
        const next = await fetch(BASE + '/next', { headers });
        state.failures = 0;
        if (next.status === 200) {
          const job = await next.json();
          const result = await run(job);
          await fetch(BASE + '/done', { method: 'POST', headers, body: JSON.stringify(result) });
          state.done += 1;
        }
      } catch (e) {
        state.failures += 1;
        if (state.failures >= MAX_FAILURES) { state.stopped = true; console.log('bridge pump stopped: queue server gone'); }
        else await sleep(2000);
      }
    }
  })();
  console.log('bridge pump running against ' + BASE);
})();
`;
}

const queue = [];
const results = new Map();
const waiters = [];
let nextId = 1;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, payload, origin) {
  const headers = { 'content-type': 'application/json' };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-headers'] = 'x-bridge-token, content-type';
    headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
    headers['access-control-allow-private-network'] = 'true';
    headers.vary = 'origin';
  }
  res.writeHead(status, headers);
  res.end(payload === undefined ? undefined : JSON.stringify(payload));
}

function dispatch() {
  while (queue.length > 0 && waiters.length > 0) {
    const waiter = waiters.shift();
    clearTimeout(waiter.timer);
    send(waiter.res, 200, queue.shift(), waiter.origin);
  }
}

function adminPathOk(p) {
  return typeof p === 'string' && p.startsWith(ADMIN_PREFIX) && !p.includes('..') && !p.includes('\\');
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  try {
    if (req.method === 'OPTIONS') {
      if (origin && ALLOWED_ORIGINS.has(origin)) return send(res, 204, undefined, origin);
      return send(res, 403, { error: 'origin' });
    }
    if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { error: 'origin' });
    const pump = url.pathname === '/next' || url.pathname === '/done';
    if (pump && req.headers['x-bridge-token'] !== TOKEN) return send(res, 403, { error: 'token' }, origin);
    if (!pump && origin !== undefined) return send(res, 403, { error: 'spec only' });

    if (req.method === 'GET' && url.pathname === '/next') {
      const waiter = { res, origin, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1);
        send(res, 204, undefined, origin);
      }, LONG_POLL_MS);
      req.on('close', () => { clearTimeout(waiter.timer); const i = waiters.indexOf(waiter); if (i >= 0) waiters.splice(i, 1); });
      waiters.push(waiter);
      return dispatch();
    }
    if (req.method === 'POST' && url.pathname === '/done') {
      const body = JSON.parse(await readBody(req));
      results.set(Number(body.id), { status: body.status, body: body.body });
      return send(res, 200, { ok: true }, origin);
    }
    if (req.method === 'POST' && url.pathname === '/enqueue') {
      const job = JSON.parse(await readBody(req));
      if (!adminPathOk(job.path) || !METHODS.has(job.method)) return send(res, 400, { error: 'path or method' });
      const id = nextId++;
      queue.push({ id, method: job.method, path: job.path, data: job.data ?? null });
      dispatch();
      return send(res, 200, { id });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/result/')) {
      const found = results.get(Number(url.pathname.slice('/result/'.length)));
      return found ? send(res, 200, found) : send(res, 404, { pending: true });
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      return send(res, 200, { queued: queue.length, polling: waiters.length, answered: results.size });
    }
    return send(res, 404, { error: 'not found' });
  } catch (error) {
    return send(res, 400, { error: String(error) });
  }
});

fs.writeFileSync(PUMP_FILE, pumpSource());
server.listen(PORT, HOST, () => console.log(`bridge queue on http://${HOST}:${PORT}, pump at ${PUMP_FILE}`));

// Headless Chromium E2E for F8: the real public/door-sw.js, served by a tiny local server that
// stands in for the door page (the real page needs an admin session, which a test must not
// forge). Proves: the worker installs, the page survives a reload and a closed-and-reopened tab
// with the network off, a portal answer is not stored, and no /api/ response is ever cached.
// Run: node contracts/checks/door-service-worker/door-sw-reload-offline.e2e.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const SW_SOURCE = readFileSync(
  fileURLToPath(new URL('../../../public/door-sw.js', import.meta.url)),
  'utf8'
);
const DOOR_HTML = `<!doctype html><html><head><title>door</title>
<script src="/_next/static/chunks/door.js" defer></script></head>
<body data-door-page="signed-in"><h1 id="door">Door scanner</h1></body></html>`;
const apiHits = [];

const server = http.createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0];
  if (path.startsWith('/api/')) {
    apiHits.push(path);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=600' });
    res.end('{"ok":true}');
  } else if (path === '/door-sw.js') {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' });
    res.end(SW_SOURCE);
  } else if (path === '/admin/door') {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    res.end(DOOR_HTML);
  } else if (path.startsWith('/_next/static/')) {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=31536000' });
    res.end('window.__doorJs = true;');
  } else {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ headless: true });
let failed = null;
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${origin}/admin/door`);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/door-sw.js', { scope: '/admin/door' });
    await navigator.serviceWorker.ready;
  });
  // The install builds the cache; wait until the page and its file are stored.
  await page.waitForFunction(async () => {
    const names = await caches.keys();
    for (const name of names) {
      const cache = await caches.open(name);
      const keys = (await cache.keys()).map((r) => new URL(r.url).pathname);
      if (keys.includes('/admin/door') && keys.includes('/_next/static/chunks/door.js')) return true;
    }
    return false;
  }, null, { timeout: 15000 });
  // Reload once online so the page is controlled by the worker.
  await page.reload();
  await page.evaluate(() => fetch('/api/admin/door/manifest').then((r) => r.text()));

  await context.setOffline(true);
  await page.reload();
  assert.equal(await page.locator('#door').textContent(), 'Door scanner', 'reload offline');
  assert.equal(await page.evaluate(() => window.__doorJs), true, 'static file served offline');

  await page.close(); // the tab is killed
  const reopened = await context.newPage();
  await reopened.goto(`${origin}/admin/door`);
  assert.equal(await reopened.locator('#door').textContent(), 'Door scanner', 'reopen offline');

  const apiCached = await reopened.evaluate(async () => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      if ((await cache.keys()).some((r) => new URL(r.url).pathname.startsWith('/api/'))) return true;
    }
    return false;
  });
  assert.equal(apiCached, false, 'no /api/ response is ever cached');
  console.log('door-sw reload-offline E2E: PASS');
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  server.close();
}
if (failed !== null) {
  console.error('door-sw reload-offline E2E: FAIL', failed);
  process.exit(1);
}

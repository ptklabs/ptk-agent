'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { startAuthProxy, guardAuthContext } = require('./auth-surface-proxy.cjs');
const { chromium } = require(process.env.PTK_PLAYWRIGHT_MODULE);
async function main() {
  let foreignHits = 0, posts = 0;
  const foreign = http.createServer((req, res) => { foreignHits++; res.end('forbidden'); });
  await new Promise(r => foreign.listen(0, '127.0.0.1', r));
  const trap = `http://127.0.0.1:${foreign.address().port}/trap`;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') posts++;
    if (req.url === '/redirect') { res.writeHead(302, { location: trap }).end(); return; }
    if (req.url === '/ok') { res.end('<h1>Ready</h1>'); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<button id="open" onclick="window.open('/ok')">Open</button><button id="redirect" onclick="window.open('/redirect')">Redirect</button><button id="direct" onclick="window.open('${trap}')">Direct</button><iframe id="frame" src="/ok"></iframe>`);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`; const proxy = await startAuthProxy(origin); let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: process.env.PTK_BROWSER_PATH, proxy: proxy.proxy });
    for (const mode of ['popup-ok', 'popup-direct', 'popup-redirect', 'frame-redirect', 'post-budget']) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      try {
        const guard = await guardAuthContext(context, origin); const page = await context.newPage(); await page.goto(origin);
        await page.frameLocator('#frame').locator('h1').waitFor();
        if (mode.startsWith('popup')) {
          const promise = context.waitForEvent('page'); await page.click(mode === 'popup-ok' ? '#open' : mode === 'popup-direct' ? '#direct' : '#redirect');
          const popup = await promise; await popup.waitForLoadState('domcontentloaded').catch(() => {});
          if (mode === 'popup-ok') assert.equal(await popup.locator('h1').textContent(), 'Ready');
        } else if (mode === 'frame-redirect') {
          await page.locator('#frame').evaluate(e => { e.src = '/redirect'; });
        } else {
          await page.evaluate(async () => { await fetch('/ok', { method: 'POST' }); await fetch('/ok', { method: 'POST' }).catch(() => {}); });
          assert.equal(posts, 1);
        }
        await new Promise(r => setTimeout(r, 300)); assert.equal(foreignHits, 0);
        if (mode.includes('redirect')) assert(proxy.state.denied > 0 || guard.foreignNavigation);
        console.log(JSON.stringify({ mode, passed: true, foreignHits }));
      } finally { await context.close(); }
    }
    assert(proxy.state.forwarded > 0, 'Browser bypassed proxy');
  } finally { await browser?.close(); await proxy.close(); for (const s of [server, foreign]) { s.closeAllConnections(); await new Promise(r => s.close(r)); } }
}
main().catch(e => { console.error(e); process.exitCode = 1; });

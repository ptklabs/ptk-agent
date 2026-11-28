'use strict';
// Explicit optional dependency paths keep this experiment out of normal installs.
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const source = process.env.PTK_AGENT_SOURCE_ROOT || path.resolve(__dirname, '../agents');
const { createLocalOcrChallenge } = require(path.join(source, 'src/scenario/localOcrChallenge.cjs'));
const { runScenario } = require(path.join(source, 'src/scenario/scenarioWorker.cjs'));
const { chromium } = require(process.env.PTK_PLAYWRIGHT_MODULE || 'playwright');
const { createWorker, PSM } = require(process.env.PTK_OCR_MODULE);
async function main() {
  assert(path.isAbsolute(process.env.PTK_OCR_LANG_PATH), 'Local model path required');
  let posts = 0;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.method === 'POST') {
      posts++; let body = ''; for await (const chunk of req) body += chunk;
      const valid = new URLSearchParams(body).get('answer') === 'AB1234';
      return res.end(valid ? '<h1 id="signed">Signed in</h1>' : '<h1>Rejected</h1>');
    }
    res.end(`<canvas id="challenge" width="400" height="100"></canvas>
      <form id="login" method="post"><input name="answer" required><button>Login</button></form>
      <script>const c=document.querySelector('canvas').getContext('2d');c.fillStyle='white';c.fillRect(0,0,400,100);c.fillStyle='black';c.font='bold 56px Arial';c.fillText('AB1234',30,70);</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true,
      ...(process.env.PTK_BROWSER_PATH ? { executablePath: process.env.PTK_BROWSER_PATH } : {}) });
    for (const mode of ['recognize', 'oversized', 'duplicate', 'wrong-origin']) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      let adapter, worker;
      try {
        await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        const page = await context.newPage(); await page.goto(origin);
        if (mode === 'oversized') await page.locator('#challenge').evaluate(e => { e.width = 2048; });
        if (mode === 'duplicate') await page.locator('#challenge').evaluate(e => e.after(e.cloneNode()));
        worker = await createWorker('eng', 1, { langPath: process.env.PTK_OCR_LANG_PATH, cacheMethod: 'none', logger: () => {}, errorHandler: () => {} });
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
        adapter = createLocalOcrChallenge({ page, origin: mode === 'wrong-origin' ? 'http://localhost:1' : origin,
          selector: '#challenge', challengeId: 'local-image', worker, minLength: 6, maxLength: 6 });
        const before = posts;
        const result = await runScenario({ page, authChallenge: adapter, config: { target: { baseUrl: origin } },
          scenario: { version: 'ptk-scenario-v4', steps: [{ id: 'auth', type: 'auth', timeoutMs: 15000,
            stages: [{ id: 'login', surface: { kind: 'main' }, form: '#login',
              bindings: [{ selector: '[name=answer]', source: { kind: 'challenge', id: 'local-image' } }],
              postcondition: { selector: '#signed', text: 'Signed in' } }],
            verification: { kind: 'dom', selector: '#signed', equals: 'Signed in', timeoutMs: 500 }, success: { authState: 'authenticated' } }] } });
        assert.equal(result.ok, mode === 'recognize', JSON.stringify(result.stepResults));
        assert.equal(posts - before, mode === 'recognize' ? 1 : 0);
        assert.doesNotMatch(JSON.stringify(result), /AB1234|data:image/);
        console.log(JSON.stringify({ mode, expectedOutcome: true, posts: posts - before }));
      } finally { if (adapter) await adapter.dispose(); else if (worker) await worker.terminate(); await context.close(); }
    }
  } finally { await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

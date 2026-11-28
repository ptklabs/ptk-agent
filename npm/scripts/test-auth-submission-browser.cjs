'use strict';

// Original loopback-only auth fixtures. No extension, crawl, scan or provider.
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const root = process.env.PTK_AGENT_SOURCE_ROOT || path.resolve(__dirname, '../agents');
const { runScenario } = require(path.join(root, 'src/scenario/scenarioWorker.cjs'));
const { chromium } = require(process.env.PTK_PLAYWRIGHT_MODULE || 'playwright');
const { guardAuthPage } = require('./auth-only-network-guard.cjs');
const baseline = process.argv.includes('--baseline');
const profile = { username: 'fixture@example.test', password: 'synthetic-secret' };

async function main() {
  let posts = 0;
  let foreignGets = 0;
  let challengeCode;
  const timers = new Set();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const mode = url.pathname.slice(1);
    if (mode === 'blocked') foreignGets++;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'POST') {
      posts++;
      let body = '';
      for await (const chunk of req) body += chunk;
      const data = new URLSearchParams(body);
      let ok = data.get('username') === profile.username && data.get('password') === profile.password;
      if (mode === 'token') ok &&= data.get('xsrfToken') === 'live-visible' && data.get('hiddenToken') === 'live-hidden'
        && data.get('optional') === 'keep-me' && data.get('empty') === '';
      if (mode === 'choices') ok &&= data.get('choice') === 'yes' && data.get('consent') === 'on';
      if (mode === 'question') ok &&= data.get('answer') === 'fixture-answer';
      if (mode === 'plaintext') ok &&= data.get('captcha') === challengeCode;
      const finish = () => {
        if (mode === 'foreign') return res.writeHead(302, { Location: `http://localhost:${server.address().port}/blocked` }).end();
        res.end(`<h1>${ok && mode !== 'wrong' ? 'Login Success' : 'Rejected'}</h1>`);
      };
      if (mode === 'never') return;
      if (mode === 'delay') {
        const timer = setTimeout(() => { timers.delete(timer); finish(); }, 5500);
        timers.add(timer);
      } else finish();
      return;
    }
    if (mode === 'plaintext') challengeCode = String(require('node:crypto').randomInt(100000, 1000000));
    const extra = mode === 'plaintext' ? `<label for="captcha">Code <span id="challenge-code">${challengeCode}</span></label><input id="captcha" name="captcha" type="number" required>`
      : mode === 'question' ? '<label for="answer">Fixture question?</label><input name="answer" id="answer" required>'
      : mode === 'token' ? '<input name="xsrfToken" value="live-visible" required><input type="hidden" name="hiddenToken" value="live-hidden"><input name="optional" value="keep-me"><input name="empty">'
      : mode === 'missing' ? '<input name="challenge" required>'
        : mode === 'choices' ? '<select name="choice" required><option value="">Choose</option><option value="yes">Yes</option></select><input type="checkbox" name="consent" required>' : '';
    const ajax = mode === 'ajax' ? '<script>document.querySelector("form").onsubmit=async e=>{e.preventDefault(); const r=await fetch(location.href,{method:"POST",body:new URLSearchParams(new FormData(e.target))}); document.body.innerHTML=await r.text()};</script>' : '';
    res.end(`<h1>Login</h1><form id="login" method="post"><input name="username" type="email" required><input name="password" type="password" required>${extra}<button type="submit">Login</button></form>${ajax}`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true,
      ...(process.env.PTK_BROWSER_PATH ? { executablePath: process.env.PTK_BROWSER_PATH } : {}) });
    console.log(`Browser ${browser.version()}; source ${root}; baseline=${baseline}`);
    for (const mode of baseline ? ['token', 'delay'] : ['token', 'delay', 'immediate', 'ajax', 'missing', 'choices', 'question', 'plaintext', 'wrong', 'foreign', 'never']) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        const guard = await guardAuthPage(context, page, baseUrl);
        await page.goto(`${baseUrl}/${mode}`);
        // Harness-provided configuration, not automatic product extraction.
        const values = mode === 'choices' ? { choice: 'yes', consent: true }
          : mode === 'question' ? { answer: 'fixture-answer' }
            : mode === 'plaintext' ? { captcha: await page.locator('#challenge-code').innerText() } : {};
        const before = posts;
        const foreignBefore = foreignGets;
        const started = Date.now();
        let dependent = 0;
        const result = await runScenario({ page,
          profile: { ...profile, values },
          config: { target: { baseUrl }, crawler: { maxRouteMs: 10000, maxActionMs: 10000, maxObservationMs: 100 } },
          scenario: { version: 'ptk-scenario-v3', steps: [
            { id: 'login', type: 'auth', timeoutMs: mode === 'never' ? 1800 : 12000,
              verification: { kind: 'dom', selector: 'h1', equals: 'Login Success', timeoutMs: 2000 }, success: { authState: 'authenticated' } },
            { id: 'dependent', type: 'assert-state', success: { completed: true } }
          ] }, handlers: { dependent: async () => { dependent++; return { ok: true }; } }
        });
        const expected = !baseline && ['token', 'delay', 'immediate', 'ajax', 'choices', 'question', 'plaintext'].includes(mode);
        console.log(JSON.stringify({ mode, ok: result.ok, posts: posts - before, elapsedMs: Date.now() - started,
          reason: result.stepResults[0]?.result?.reason, error: result.stepResults[0]?.error }));
        assert.equal(result.ok, expected, `${mode}: ${JSON.stringify(result.stepResults)}`);
        assert.equal(dependent, expected ? 1 : 0);
        if (!baseline) assert.equal(posts - before, mode === 'missing' ? 0 : 1, 'must not repeat a submission');
        assert.doesNotMatch(JSON.stringify(result.stepResults), /synthetic-secret|live-visible|live-hidden/);
        if (mode === 'foreign') {
          // Prove the redirect is intercepted before contacting the second
          // owned origin, not merely rejected by verification after arrival.
          assert.equal(result.stepResults[0]?.result?.reason, 'auth_verification_scope');
          assert.equal(guard.blocked, 1);
          assert.equal(foreignGets - foreignBefore, 0);
        }
        if (mode === 'never') assert.ok(Date.now() - started < 3000);
      } finally { await context.close(); }
    }
  } finally {
    if (browser) await browser.close();
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

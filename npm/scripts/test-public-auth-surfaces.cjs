'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { startAuthProxy, guardAuthContext } = require('./auth-surface-proxy.cjs');
const root = process.env.PTK_INSTALLED_PACKAGE_ROOT;
assert(root && process.argv.includes('--approved-auth-only'));
const { chromium } = require(path.resolve(root, '../playwright'));
const { runScenario } = require(path.join(root, 'agents/src/scenario/scenarioWorker.cjs'));
async function main() {
  const mode = process.argv.includes('--popup') ? 'newWindowChallenge' : 'iframeChallenge';
  const profile = { username: process.env.PTK_AUTH_TEST_USERNAME, password: process.env.PTK_AUTH_TEST_PASSWORD };
  assert(profile.username && profile.password, 'Credentials required');
  const origin = 'https://authenticationtest.com'; const proxy = await startAuthProxy(origin); let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', proxy: proxy.proxy });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    try {
      const guard = await guardAuthContext(context, origin); const page = await context.newPage();
      const navigation = [], responseReads = [];
      context.on('response', response => {
        if (!response.request().isNavigationRequest()) return;
        const item = { path: new URL(response.url()).pathname, status: response.status() }; navigation.push(item);
        if (response.request().method() === 'POST') responseReads.push(response.text().then(html => {
          const text = html.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, '').trim();
          item.responseLength = html.length;
          item.publicMarkers = [...html.matchAll(/<(p|div|h[1-6])[^>]*>([^<]*logged[^<]*)<\/\1>/gi)]
            .filter(m => /^[A-Za-z! .,'\r\n\t]{1,160}$/.test(m[2])).map(m => ({ selector: m[1], text: m[2].trim() }));
          item.loginWords = [...new Set((text.match(/[a-z]+/gi) || []).filter(w => /^(logged|in|success|successful|great|incorrect|invalid|error|password|username|close|window|authenticated)$/i.test(w)))];
          if (/^[A-Za-z! .,'\r\n\t]{1,300}$/.test(text) && /logged\s+in/i.test(text)) item.publicSuccessMessage = text;
        }).catch(() => {}));
      });
      const response = await page.goto(`${origin}/${mode}/`, { waitUntil: 'load', timeout: 25000 }); assert.equal(response.status(), 200);
      const result = await runScenario({ page, profile, config: { target: { baseUrl: origin }, ptk: { enabled: false } },
        scenario: { version: 'ptk-scenario-v4', steps: [{ id: 'login', type: 'auth', timeoutMs: 15000,
          stages: [{ id: 'credentials', surface: mode === 'newWindowChallenge' ? { kind: 'popup', opener: 'button[onclick="loginWindow()"]' } : { kind: 'frame', selector: 'iframe' },
            form: 'form', bindings: [{ selector: 'input[type=email]', source: { kind: 'profile', key: 'username' } }, { selector: 'input[type=password]', source: { kind: 'profile', key: 'password' } }],
            postcondition: mode === 'newWindowChallenge' ? { selector: 'body' } : { selector: 'body', text: 'Great! You are logged in!' } }],
          verificationSurface: 'current', verification: { kind: 'dom', selector: 'body', equals: mode === 'newWindowChallenge' ? "You're logged in!\nClick here to close window" : 'Great! You are logged in!', timeoutMs: 2000 }, success: { authState: 'authenticated' } }] } });
      await Promise.all(responseReads);
      const documents = [];
      for (const p of context.pages()) for (const frame of p.frames()) {
        try { documents.push(await frame.evaluate(() => ({ path: location.pathname,
          bodyLength: document.body?.innerText.length,
          publicSuccessMessage: /^[A-Za-z! ]{1,40}$/.test(document.body?.innerText || '') && document.body.innerText.endsWith('You are logged in!') ? document.body.innerText : undefined,
          shortResponseWords: (document.body?.innerText.length <= 100 ? document.body.innerText.split(/\s+/).map(w => /^(you|are|now|may|can|close|this|the|window|tab|logged|log|in|out|please|authenticated|authentication|complete|completed|login|successful|success|welcome|thank|not|authorized|return|parent|invalid|credentials|mode|unknown|error|missing|no|found|user|password|incorrect)[.!,:]?$/i.test(w) ? w : '[omitted]') : undefined),
          successText: /success/i.test(document.body?.innerText || ''), rejectedText: /incorrect|invalid|failed|denied/i.test(document.body?.innerText || ''),
          scripts: Array.from(document.scripts, s => ({ external: !!s.src, closesWindow: /window.close/.test(s.textContent), parentNavigation: /(?:opener|parent|top)\.location/.test(s.textContent) })),
          headings: Array.from(document.querySelectorAll('h1,h2,h3,strong'), e => ({ tag: e.tagName, success: /success/i.test(e.textContent), rejected: /incorrect|invalid|failed/i.test(e.textContent) })) })) ); } catch (_) {}
      }
      console.log(JSON.stringify({ mode, at: new Date().toISOString(), browser: browser.version(), ok: result.ok, navigation, documents,
        reason: result.stepResults[0]?.result?.reason || (result.stepResults[0]?.error ? 'execution_error' : null),
        remainingPages: context.pages().length, scanPagePreserved: page.url() === `${origin}/${mode}/`, ...guard, proxy: proxy.state }));
      assert(!guard.foreignNavigation && !guard.limited && guard.posts <= 1);
      assert.equal(result.ok, true, 'Authentication verification failed');
      assert.equal(guard.posts, 1);
      assert.equal(context.pages().length, 1, 'Owned popup was not closed');
      assert.equal(page.url(), `${origin}/${mode}/`, 'Original scan page changed');
    } finally { await context.close(); }
  } finally { await browser?.close(); await proxy.close(); }
}
main().catch(e => { console.error(JSON.stringify({ errorType: e.name, status: 'harness_error' })); process.exitCode = 1; });

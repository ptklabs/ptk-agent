'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const source = process.env.PTK_AGENT_SOURCE_ROOT || path.resolve(__dirname, '../agents');
const { runScenario } = require(path.join(source, 'src/scenario/scenarioWorker.cjs'));
const { chromium } = require(process.env.PTK_PLAYWRIGHT_MODULE || 'playwright');
const baseline = process.argv.includes('--baseline');
const { totp } = baseline ? {} : require(path.join(source, 'src/scenario/authBindings.cjs'));
async function main() {
  let posts = 0;
  const form = (action, fields) => `<form id="login" method="post" action="${action}">${fields}<button>Continue</button></form>`;
  const user = '<input name="username" type="email" required>';
  const pass = '<input name="password" type="password" required>';
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    const route = new URL(req.url, 'http://127.0.0.1').pathname;
    let data = new URLSearchParams();
    if (req.method === 'POST') { posts++; let body = ''; for await (const c of req) body += c; data = new URLSearchParams(body); }
    if (route === '/multi') return res.end(form('/password', user));
    if (route === '/password') return res.end(data.get('username') === 'fixture@example.test' ? form('/finish', pass) : '<h1>Rejected</h1>');
    if (route === '/form') return res.end(form('/finish', user + pass));
    if (route === '/frame') return res.end('<iframe id="auth" src="/form"></iframe>');
    if (route === '/ambiguous-frame') return res.end('<iframe id="auth" src="/form"></iframe><iframe id="auth" src="/form"></iframe>');
    if (route === '/foreign-frame') return res.end(`<iframe id="auth" src="http://localhost:${server.address().port}/form"></iframe>`);
    if (route === '/popup') return res.end('<button id="open" onclick="window.open(\'/form\')">Login</button>');
    if (route === '/dynamic') return res.end('<label id="challenge">Enter [fixture-code] now</label>' + form('/challenge-finish', user + pass + '<input name="answer" required>'));
    if (route === '/question' || route === '/unknown') return res.end(`<label id="challenge">${route === '/unknown' ? 'Unknown question?' : '  Your   city? '}</label>` + form('/challenge-finish', user + pass + '<input name="answer" required>'));
    if (['/totp', '/callback', '/missing-callback', '/late-callback', '/wrong'].includes(route)) return res.end(form(route === '/totp' ? '/totp-finish' : '/challenge-finish', user + pass + '<input name="answer" required>'));
    if (route === '/challenge-finish' || route === '/totp-finish') {
      const expected = route === '/totp-finish' ? totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ') : 'fixture-code';
      if (data.get('answer') !== expected || data.get('password') !== 'synthetic-secret') return res.end('<h1 id="signed">Rejected</h1>');
      res.setHeader('Set-Cookie', 'fixture=authenticated; HttpOnly; SameSite=Strict; Path=/');
      return res.end('<h1 id="signed">Signed in</h1>');
    }
    if (route === '/finish') {
      if (data.get('password') !== 'synthetic-secret') return res.end('<h1>Rejected</h1>');
      res.setHeader('Set-Cookie', 'fixture=authenticated; HttpOnly; SameSite=Strict; Path=/');
      return res.end('<h1 id="signed">Signed in</h1>');
    }
    if (route === '/me') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ user: (req.headers.cookie || '').includes('fixture=authenticated') ? 'fixture' : null })); }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true,
      ...(process.env.PTK_BROWSER_PATH ? { executablePath: process.env.PTK_BROWSER_PATH } : {}) });
    for (const mode of (baseline ? ['multi', 'frame', 'popup'] : ['multi', 'frame', 'popup', 'dynamic', 'question', 'unknown', 'totp', 'callback', 'missing-callback', 'wrong', 'ambiguous-frame', 'foreign-frame', 'late-callback'])) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      await context.route('**/*', route => new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort());
      try {
        const page = await context.newPage(); await page.goto(`${baseUrl}/${mode}`);
        const before = posts;
        const stages = mode === 'multi' ? [
          { id: 'username', surface: { kind: 'main' }, form: '#login', bindings: [{ selector: '[name=username]', source: { kind: 'profile', key: 'username' } }], postcondition: { selector: '[name=password]' } },
          { id: 'password', surface: { kind: 'main' }, form: '#login', bindings: [{ selector: '[name=password]', source: { kind: 'profile', key: 'password' } }], postcondition: { selector: '#signed' } }
        ] : [{ id: 'login', surface: mode.includes('frame') ? { kind: 'frame', selector: '#auth' } : mode === 'popup' ? { kind: 'popup', opener: '#open' } : { kind: 'main' },
          form: '#login', bindings: [{ selector: '[name=username]', source: { kind: 'profile', key: 'username' } }, { selector: '[name=password]', source: { kind: 'profile', key: 'password' } }], postcondition: { selector: '#signed', text: 'Signed in' } }];
        const challengeSources = {
          dynamic: { kind: 'dom', selector: '#challenge', prefix: '[', suffix: ']' },
          question: { kind: 'question', selector: '#challenge', answers: { 'Your city?': 'answer' } },
          unknown: { kind: 'question', selector: '#challenge', answers: { 'Your city?': 'answer' } },
          totp: { kind: 'totp', key: 'seed' }, callback: { kind: 'challenge', id: 'fixture' },
          'missing-callback': { kind: 'challenge', id: 'fixture' }, 'late-callback': { kind: 'challenge', id: 'fixture' }, wrong: { kind: 'profile', key: 'wrong' }
        };
        if (challengeSources[mode]) stages[0].bindings.push({ selector: '[name=answer]', source: challengeSources[mode] });
        const result = await runScenario({ page, authChallenge: mode === 'callback' ? () => 'fixture-code' : mode === 'late-callback' ? () => new Promise(resolve => setTimeout(() => resolve('fixture-code'), 1000)) : undefined,
          profile: { username: 'fixture@example.test', password: 'synthetic-secret', values: { answer: 'fixture-code', wrong: 'incorrect', seed: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' } },
          config: { target: { baseUrl } }, scenario: { version: baseline ? 'ptk-scenario-v3' : 'ptk-scenario-v4', steps: [{ id: 'auth', type: 'auth', timeoutMs: mode === 'late-callback' ? 500 : 6000,
            ...(!baseline ? { stages, verificationSurface: 'main' } : {}),
            verification: { kind: 'http-json', url: '/me', status: 200, pointer: '/user', equals: 'fixture', timeoutMs: 500 }, success: { authState: 'authenticated' } }] } });
        console.log(JSON.stringify({ mode, ok: result.ok, posts: posts - before, baseline }));
        if (mode === 'late-callback') await new Promise(resolve => setTimeout(resolve, 1100));
        const negative = ['unknown', 'missing-callback', 'wrong', 'ambiguous-frame', 'foreign-frame', 'late-callback'].includes(mode);
        assert.equal(result.ok, !baseline && !negative, JSON.stringify(result.stepResults));
        assert.equal(posts - before, baseline ? (mode === 'multi' ? 1 : 0) : negative && mode !== 'wrong' ? 0 : mode === 'multi' ? 2 : 1);
        if (['multi', 'frame', 'popup'].includes(mode)) assert.equal(page.url(), `${baseUrl}/${mode === 'multi' ? (baseline ? 'password' : 'finish') : mode}`);
        assert.doesNotMatch(JSON.stringify(result.stepResults), /synthetic-secret|fixture-code|GEZDGNB/);
      } finally { await context.close(); }
    }
  } finally { if (browser) await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

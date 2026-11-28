'use strict';

// Manual, specifically authorized authenticationtest.com trials only.
// Not part of CI; no scanner/extension/orchestrator/provider is loaded.
const assert = require('node:assert/strict');
const path = require('node:path');
const root = process.env.PTK_INSTALLED_PACKAGE_ROOT;
assert.ok(root && path.isAbsolute(root), 'Explicit installed package required');
assert.ok(process.argv.includes('--approved-auth-only'), 'Explicit public auth-only authorization required');
const { chromium } = require(path.resolve(root, '../playwright'));
const { runScenario } = require(path.join(root, 'agents/src/scenario/scenarioWorker.cjs'));
const { guardAuthPage } = require('./auth-only-network-guard.cjs');
const origin = 'https://authenticationtest.com';
const cases = ['simpleFormAuth', 'complexAuth', 'delayChallenge', 'multiStepAuth',
  'newWindowChallenge', 'iframeChallenge', 'xsrfChallenge', 'dynamicChallenge',
  'questionChallenge', 'bootstrapAuth', 'totpChallenge', 'ocrChallenge'];

async function main() {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true,
    executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', timeout: 20000 });
  try {
    console.log(JSON.stringify({ browser: browser.version(), package: require(path.join(root, 'package.json')).version,
      mode: 'auth-only; no scanners/extensions; fresh context per case' }));
    const selected = process.argv.find(arg => arg.startsWith('--case='))?.slice(7);
    if (selected) assert.ok(cases.includes(selected), 'Unknown case');
    const b2 = process.argv.includes('--b2-confirmation');
    if (b2) assert.ok(['xsrfChallenge', 'delayChallenge', 'questionChallenge', 'bootstrapAuth'].includes(selected) && process.argv.includes('--v3'), 'Guarded confirmation requires one reviewed top-page case');
    for (const name of selected ? [selected] : cases) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      let foreignNavigation = false, limited = false, posts = 0;
      let guard;
      try {
        if (!b2) await context.route('**/*', async route => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin !== origin || url.username || url.password) {
            if (request.isNavigationRequest()) foreignNavigation = true;
            return route.abort();
          }
          if (limited || foreignNavigation) return route.abort();
          if (!['GET', 'HEAD', 'POST'].includes(request.method())) return route.abort();
          if (request.method() === 'POST' && ++posts > 1) return route.abort();
          return route.continue();
        });
        context.on('response', response => { if ([423, 429].includes(response.status())) limited = true; });
        const page = await context.newPage();
        if (b2) guard = await guardAuthPage(context, page, origin);
        await page.goto(`${origin}/${name}/`, { waitUntil: 'domcontentloaded', timeout: 25000 });
        const info = await page.evaluate(() => {
          const text = document.body.innerText;
          let email = text.match(/E-Mail:\s*([^\s]+@[^\s]+)/i)?.[1];
          if (!email) {
            const encoded = document.querySelector('[data-cfemail]')?.getAttribute('data-cfemail');
            if (encoded) { const key = parseInt(encoded.slice(0, 2), 16); email = '';
              for (let i = 2; i < encoded.length; i += 2) email += String.fromCharCode(parseInt(encoded.slice(i, i + 2), 16) ^ key); }
          }
          return { email, password: text.match(/Password:\s*(\S+)/)?.[1],
            forms: Array.from(document.forms, f => ({ action: new URL(f.action).pathname,
              fields: Array.from(f.elements, e => ({ tag: e.tagName, type: e.type, name: e.name, id: e.id })) })),
            frames: document.querySelectorAll('iframe').length };
        });
        const row = { case: name, forms: info.forms, frames: info.frames, documentedCredentials: !!(info.email && info.password) };
        if (process.argv.includes('--submit') && info.email && info.password && !foreignNavigation && !limited
          && !guard?.foreignNavigation && !guard?.limited) {
          const values = process.argv.includes('--configured') ? await page.evaluate(() => {
            const result = {};
            const choice = document.querySelector('select[name="selectLogin"]');
            if (choice) result.selectLogin = Array.from(choice.options).find(o => o.textContent.trim() === 'Please Log Me In')?.value;
            if (document.querySelector('[name="loveForm"]')) result.loveForm = true;
            const token = document.querySelector('[name="xsrfToken"]');
            if (token) result.xsrfToken = token.value;
            // Test-site configuration only, not an automatic product resolver.
            // Select the published answer for the question currently displayed.
            const answer = document.querySelector('[name="answer"]');
            if (answer) {
              const question = Array.from(answer.labels || []).map(label => label.textContent).join(' ').trim().toLowerCase();
              const answers = new Map([
                ['what city were you born in?', 'Chicago'],
                ['what make was your first car?', 'Bentley'],
                ['who did you take to the prom?', 'Nobody']
              ]);
              if (!answers.has(question)) throw new Error('Unrecognized documented question');
              result.answer = answers.get(question);
            }
            const captcha = document.querySelector('input#captcha');
            if (captcha) {
              const code = document.body.innerText.match(/Enter\s*['‘’`]?\s*(\d{4,8})\s*['‘’`]?\s*in the box/i)?.[1];
              if (!code) throw new Error('Missing documented plaintext challenge');
              result[captcha.name || captcha.id] = code;
            }
            return result;
          }) : {};
          const outcome = await runScenario({ page, profile: { username: info.email,
            password: process.argv.includes('--wrong-password') ? 'intentionally-invalid-test-password' : info.password, values },
            scenario: { version: process.argv.includes('--v3') ? 'ptk-scenario-v3' : 'ptk-scenario-v2', steps: [{ id: 'login', type: 'auth', timeoutMs: 30000,
              ...(process.argv.includes('--v3') ? { verification: { kind: 'dom', selector: 'h1', equals: 'Login Success', timeoutMs: 5000 } } : {}),
              success: { authState: 'authenticated' } }] },
            config: { target: { baseUrl: origin, scope: { include: [`${origin}/**`], exclude: [] } },
              ptk: { enabled: false }, crawler: { maxRouteMs: 25000, maxActionMs: 25000, maxObservationMs: 500 } } });
          row.agentOk = outcome.ok;
          row.steps = outcome.stepResults.map(s => ({ id: s.stepId, ok: s.ok,
            elapsedMs: s.timing?.durationMs,
            error: typeof s.error === 'string' ? s.error.split(info.email).join('[identity]').split(info.password).join('[password]').slice(0, 240) : null,
            reason: /^[a-z_]+$/.test(s.reason || s.result?.reason || s.result?.code || '')
              ? s.reason || s.result?.reason || s.result?.code : 'see_local_diagnosis' }));
          row.finalPath = new URL(page.url()).pathname;
          row.successElement = await page.locator('#loginSuccess').count();
          row.successHeading = await page.locator('h1').allTextContents();
          row.configured = process.argv.includes('--configured');
          row.negativeControl = process.argv.includes('--wrong-password');
        }
        row.posts = guard?.posts ?? posts; row.foreignNavigation = guard?.foreignNavigation ?? foreignNavigation; row.limited = guard?.limited ?? limited;
        if (guard) row.blockedHttpRequests = guard.blocked;
        console.log(JSON.stringify(row));
        if (row.limited || row.foreignNavigation) break;
      } catch (error) {
        console.log(JSON.stringify({ case: name, status: 'execution_error', errorType: error.name,
          posts: guard?.posts ?? posts, foreignNavigation: guard?.foreignNavigation ?? foreignNavigation, limited: guard?.limited ?? limited }));
      } finally { await context.close(); }
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error.name); process.exitCode = 1; });

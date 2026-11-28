'use strict';
// Explicitly authorized, manual authentication-only acceptance. Not a CI task.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { guardAuthPage } = require('./auth-only-network-guard.cjs');
const root = process.env.PTK_INSTALLED_PACKAGE_ROOT;
assert.ok(root && path.isAbsolute(root));
assert.ok(process.argv.includes('--approved-auth-only'));
const { chromium } = require(path.resolve(root, '../playwright'));
const { runScenario } = require(path.join(root, 'agents/src/scenario/scenarioWorker.cjs'));
const origin = 'https://authenticationtest.com';
const cases = ['simpleFormAuth', 'complexAuth', 'delayChallenge', 'multiStepAuth', 'xsrfChallenge', 'dynamicChallenge', 'questionChallenge', 'bootstrapAuth', 'totpChallenge', 'ocrChallenge'];
const binding = (selector, key) => ({ selector, source: { kind: 'profile', key } });
async function main() {
  const selected = process.argv.find(s => s.startsWith('--case='))?.slice(7);
  assert.ok(!selected || cases.includes(selected));
  const sha = crypto.createHash('sha256').update(fs.readFileSync(path.resolve(root, '../../../pentestkit-9.9.9.tgz'))).digest('hex');
  assert.equal(sha, 'ded4f53eadd126980ccc763b9122226c75eb9bfc437ae857c49bf2d242276e4f');
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' });
  console.log(JSON.stringify({ browser: browser.version(), candidate: sha, scanning: false, startedAt: new Date().toISOString() }));
  try {
    for (const name of selected ? [selected] : cases) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      let guard, stop = false;
      try {
        const page = await context.newPage();
        guard = await guardAuthPage(context, page, origin, name === 'multiStepAuth' ? 2 : 1);
        const response = await page.goto(`${origin}/${name}/`, { waitUntil: 'domcontentloaded', timeout: 25000 });
        assert.equal(response.status(), 200, 'Fixture unavailable');
        const info = await page.evaluate(() => {
          const text = document.body.innerText;
          let email = text.match(/E-Mail:\s*([^\s]+@[^\s]+)/i)?.[1];
          if (!email) {
            const encoded = document.querySelector('[data-cfemail]')?.getAttribute('data-cfemail');
            if (encoded) { const key = parseInt(encoded.slice(0, 2), 16); email = '';
              for (let i = 2; i < encoded.length; i += 2) email += String.fromCharCode(parseInt(encoded.slice(i, i + 2), 16) ^ key); }
          }
          const choice = document.querySelector('select[name=selectLogin]');
          return { email, password: text.match(/Password:\s*(\S+)/)?.[1], seed: text.match(/Secret:\s*([A-Z2-7]+)/)?.[1],
            choice: choice ? Array.from(choice.options).find(o => o.textContent.trim() === 'Please Log Me In')?.value : undefined,
            codeElement: document.querySelectorAll('label[for=captcha] code').length === 1 };
        });
        assert.ok(info.email && info.password, 'Published credentials missing');
        const values = { seed: info.seed, selectLogin: info.choice, loveForm: true, city: 'Chicago', car: 'Bentley', prom: 'Nobody' };
        const first = { id: 'credentials', surface: { kind: 'main' }, form: 'form', bindings: [binding('input[type=email]', 'username')], postcondition: { selector: 'h1', text: 'Login Success' } };
        const stages = [first];
        if (name === 'multiStepAuth') {
          first.postcondition = { selector: 'input[type=password]' };
          stages.push({ id: 'password', surface: { kind: 'main' }, form: 'form', bindings: [binding('input[type=password]', 'password')], postcondition: { selector: 'h1', text: 'Login Success' } });
        } else first.bindings.push(binding('input[type=password]', 'password'));
        if (name === 'complexAuth') first.bindings.push(binding('#selectLogin', 'selectLogin'), binding('#loveForm', 'loveForm'));
        if (name === 'questionChallenge') first.bindings.push({ selector: '#answer', source: { kind: 'question', selector: 'label[for=answer]', answers: {
          'what city were you born in?': 'city', 'what make was your first car?': 'car', 'who did you take to the prom?': 'prom' } } });
        if (name === 'bootstrapAuth') first.bindings.push({ selector: '#captcha', source: info.codeElement
          ? { kind: 'dom', selector: 'label[for=captcha] code' }
          : { kind: 'dom', selector: 'label[for=captcha]', prefix: "Enter '", suffix: "'" } });
        if (name === 'totpChallenge') first.bindings.push({ selector: '#totpmfa', source: { kind: 'totp', key: 'seed' } });
        if (name === 'ocrChallenge') first.bindings.push({ selector: 'input[name=captcha]', source: { kind: 'challenge', id: 'image-captcha' } });
        const result = await runScenario({ page, profile: { username: info.email, password: info.password, values },
          scenario: { version: 'ptk-scenario-v4', steps: [{ id: 'login', type: 'auth', timeoutMs: 30000, stages,
            verification: { kind: 'dom', selector: 'h1', equals: 'Login Success', timeoutMs: 3000 }, success: { authState: 'authenticated' } }] },
          config: { target: { baseUrl: origin, scope: { include: [`${origin}/**`], exclude: [] } }, ptk: { enabled: false } } });
        const step = result.stepResults[0];
        console.log(JSON.stringify({ case: name, ok: result.ok, reason: step.result?.reason || (step.error ? 'execution_error' : null),
          elapsedMs: step.timing?.durationMs, finalPath: new URL(page.url()).pathname, ...guard }));
        stop = guard.foreignNavigation || guard.limited;
      } catch (error) { stop = true; console.log(JSON.stringify({ case: name, status: 'harness_error', errorType: error.name, ...guard })); }
      finally { await context.close(); }
      if (stop) break;
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e.name); process.exitCode = 1; });

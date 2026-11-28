'use strict';
// One approved image challenge, one possible POST, no scanner/crawler.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { guardAuthPage } = require('./auth-only-network-guard.cjs');
const root = process.env.PTK_INSTALLED_PACKAGE_ROOT;
assert(root && path.isAbsolute(root) && process.argv.includes('--approved-auth-only'));
assert(path.isAbsolute(process.env.PTK_OCR_LANG_PATH));
const { chromium } = require(path.resolve(root, '../playwright'));
const { runScenario } = require(path.join(root, 'agents/src/scenario/scenarioWorker.cjs'));
const { createLocalOcrChallenge } = require(path.join(root, 'agents/src/scenario/localOcrChallenge.cjs'));
const { createWorker, PSM } = require(process.env.PTK_OCR_MODULE);
async function main() {
  const profile = { username: process.env.PTK_AUTH_TEST_USERNAME, password: process.env.PTK_AUTH_TEST_PASSWORD };
  assert(profile.username && profile.password, 'Supply PTK_AUTH_TEST_USERNAME and PTK_AUTH_TEST_PASSWORD');
  const origin = 'https://authenticationtest.com';
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  let adapter, worker, guard;
  try {
    const page = await context.newPage();
    guard = await guardAuthPage(context, page, origin, 1);
    const response = await page.goto(`${origin}/ocrChallenge/`, { waitUntil: 'networkidle', timeout: 25000 });
    assert.equal(response.status(), 200);
    const diagnostics = { recognitionCalled: false, recognitionCompleted: false };
    worker = await createWorker('eng', 1, { langPath: process.env.PTK_OCR_LANG_PATH, cacheMethod: 'none', logger: () => {}, errorHandler: () => {} });
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
    const observedWorker = {
      terminate: () => worker.terminate(),
      recognize: async (...args) => {
        diagnostics.recognitionCalled = true;
        const result = await worker.recognize(...args);
        diagnostics.recognitionCompleted = true;
        const text = typeof result?.data?.text === 'string' ? result.data.text.trim() : '';
        diagnostics.confidence = Number.isFinite(result?.data?.confidence) ? result.data.confidence : null;
        diagnostics.lengthAccepted = text.length >= 4 && text.length <= 8;
        diagnostics.charactersAccepted = /^[A-Za-z0-9]+$/.test(text);
        diagnostics.confidenceAccepted = diagnostics.confidence !== null && diagnostics.confidence >= 80;
        return result;
      }
    };
    adapter = createLocalOcrChallenge({ page, origin, selector: '#captchaimg', challengeId: 'image-captcha', worker: observedWorker });
    const result = await runScenario({ page, authChallenge: adapter, profile,
      config: { target: { baseUrl: origin }, ptk: { enabled: false } },
      scenario: { version: 'ptk-scenario-v4', steps: [{ id: 'login', type: 'auth', timeoutMs: 30000,
        stages: [{ id: 'credentials', surface: { kind: 'main' }, form: 'form', bindings: [
          { selector: '#email', source: { kind: 'profile', key: 'username' } },
          { selector: '#password', source: { kind: 'profile', key: 'password' } },
          { selector: '#captcha', source: { kind: 'challenge', id: 'image-captcha' } }
        ], postcondition: { selector: 'h1', text: 'Login Success' } }],
        verification: { kind: 'dom', selector: 'h1', equals: 'Login Success', timeoutMs: 3000 }, success: { authState: 'authenticated' } }] } });
    console.log(JSON.stringify({ case: 'ocrChallenge', browser: browser.version(), scanning: false,
      candidate: createHash('sha256').update(fs.readFileSync(path.resolve(root, '../../../pentestkit-9.9.9.tgz'))).digest('hex'),
      at: new Date().toISOString(), ok: result.ok, reason: result.stepResults[0]?.result?.reason || null,
      credentialSource: 'supplied_environment_profile', diagnostics,
      finalPath: new URL(page.url()).pathname, ...guard }));
    assert(!guard.limited && !guard.foreignNavigation && guard.posts <= 1);
  } finally { if (adapter) await adapter.dispose(); else if (worker) await worker.terminate(); await context.close(); await browser.close(); }
}
main().catch(error => { console.error(JSON.stringify({ status: 'harness_error', errorType: error.name })); process.exitCode = 1; });

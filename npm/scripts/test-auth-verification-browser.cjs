'use strict';

// Explicit auth-only acceptance; no extension, provider, scanner or public URL.
// PTK_AGENT_SOURCE_ROOT may point at an installed package's agents directory.
const assert = require('node:assert/strict');
const path = require('node:path');
const { startFixture } = require('../agents/test/fixtures/authentication/server.cjs');
const source = process.env.PTK_AGENT_SOURCE_ROOT || path.resolve(__dirname, '../agents');
const { runScenario } = require(path.join(source, 'src/scenario/scenarioWorker.cjs'));
const { prepareVerification, runVerification } = require(path.join(source, 'src/scenario/authVerification.cjs'));
const { createDeadline } = require(path.join(source, 'src/core/budgets.cjs'));
const { orchestrateRun } = require(path.join(source, 'src/core/orchestrator.cjs'));
const { chromium } = require(process.env.PTK_PLAYWRIGHT_MODULE || 'playwright');

async function main() {
  const fixture = await startFixture();
  let browser;
  let passed = 0;
  const check = async (name, fn) => { await fn(); passed++; console.log(`PASS ${name}`); };
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(process.env.PTK_BROWSER_PATH ? { executablePath: process.env.PTK_BROWSER_PATH } : {}) });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === fixture.baseUrl ? route.continue() : route.abort());
    const page = await context.newPage();
    const profile = { username: 'fixture@example.test', password: 'synthetic-secret' };
    const dom = { kind: 'dom', selector: '#identity', identity: 'username', loggedOutSelector: '#login-error' };
    const json = { kind: 'http-json', url: '/me', status: 200, pointer: '/user', identity: 'username' };
    const verify = verification => runVerification(page, prepareVerification(verification, fixture.baseUrl, profile), { deadline: createDeadline(2000) });
    const run = async (verification, customProfile = profile) => {
      let dependent = 0;
      const result = await runScenario({
        scenario: { version: 'ptk-scenario-v3', steps: [
          { id: 'login', type: 'auth', verification, timeoutMs: 8000, success: { authState: 'authenticated' } },
          { id: 'dependent', type: 'assert-state', success: { completed: true } }
        ] }, page, profile: customProfile,
        config: { target: { baseUrl: fixture.baseUrl }, crawler: { maxRouteMs: 2000, maxActionMs: 1000, maxObservationMs: 100 } },
        handlers: { dependent: async () => { dependent++; return { ok: true }; } }
      });
      assert.doesNotMatch(JSON.stringify(result.stepResults), /synthetic-secret|fixture@example\.test/);
      return { result, dependent };
    };
    console.log(`Browser ${browser.version()}; local auth-only fixture; source ${source}`);
    for (const verification of [dom, json, { kind: 'http-text', url: '/account', status: 200, equals: '<span id="identity">', loggedOutText: 'Login required' }]) {
      await check(`${verification.kind}: fresh login then reused session`, async () => {
        await context.clearCookies(); await page.goto(`${fixture.baseUrl}/login`);
        const before = fixture.counts.submissions;
        const first = await run(verification);
        assert.equal(first.result.ok, true, JSON.stringify(first.result.stepResults));
        assert.equal(first.dependent, 1);
        assert.equal(fixture.counts.submissions, before + 1);
        const second = await run(verification);
        assert.equal(second.result.ok, true);
        assert.equal(fixture.counts.submissions, before + 1);
      });
    }
    await check('wrong credentials: no dependent action, no duplicate submission', async () => {
      await context.clearCookies(); await page.goto(`${fixture.baseUrl}/login`);
      const before = fixture.counts.submissions;
      const outcome = await run(dom, { ...profile, password: 'invalid-synthetic' });
      assert.equal(outcome.result.ok, false); assert.equal(outcome.dependent, 0);
      assert.equal(fixture.counts.submissions, before + 1);
    });
    await check('existing wrong account is rejected without switching or resubmitting', async () => {
      await context.clearCookies(); await page.goto(`${fixture.baseUrl}/login`);
      assert.equal((await run(json)).result.ok, true);
      const before = fixture.counts.submissions;
      const outcome = await run(json, { ...profile, username: 'other@example.test' });
      assert.equal(outcome.result.ok, false); assert.equal(outcome.dependent, 0);
      assert.equal(fixture.counts.submissions, before);
    });
    await check('anonymous 200 and expired session cannot verify', async () => {
      await context.clearCookies(); await page.goto(`${fixture.baseUrl}/account`);
      assert.equal((await run(json)).result.ok, false);
      assert.equal((await run(dom)).result.ok, false);
    });
    await check('DOM postcondition appears late and completes before deadline', async () => {
      await page.goto(`${fixture.baseUrl}/delayed`);
      const start = Date.now(); assert.equal((await verify(dom)).ok, true);
      assert.ok(Date.now() - start < 1500);
    });
    for (const [route, spec, code] of [
      ['/ambiguous', { ...dom, selector: '.identity' }, 'auth_verification_ambiguous'],
      ['/negative', dom, 'auth_verification_logged_out'],
      ['/hidden', { ...dom, timeoutMs: 150 }, 'auth_verification_timeout'],
      ['/wrong-dom', dom, 'auth_verification_mismatch']
    ]) await check(`DOM ${code}`, async () => {
      await page.goto(fixture.baseUrl + route); assert.equal((await verify(spec)).code, code);
    });
    await page.goto(`${fixture.baseUrl}/account`);
    for (const [url, code] of [
      ['/wrong', 'auth_verification_mismatch'], ['/redirect', 'auth_verification_request'],
      ['/oversized', 'auth_verification_oversized'], ['/slow', 'auth_verification_timeout'],
      ['/slow-body', 'auth_verification_timeout']
    ]) await check(`HTTP ${url}`, async () => assert.equal((await verify({ ...json, url, timeoutMs: 150 })).code, code));
    assert.equal(fixture.counts.redirected, 0, 'redirect target was contacted');
    await check('invalid CSS fails before credential submission', async () => {
      await page.goto(`${fixture.baseUrl}/login`);
      const before = fixture.counts.submissions;
      assert.equal((await run({ ...dom, selector: '[' })).result.ok, false);
      assert.equal(fixture.counts.submissions, before);
    });
    await check('page replacement fails verification rather than inheriting next document', async () => {
      await page.goto(`${fixture.baseUrl}/hidden`);
      const pending = verify({ ...dom, timeoutMs: 1000 });
      await page.waitForTimeout(30);
      await page.goto(`${fixture.baseUrl}/account`);
      assert.equal((await pending).code, 'auth_verification_context_lost');
    });
    await check('orchestrator: required authentication vetoes continueOnFailure', async () => {
      await page.goto(`${fixture.baseUrl}/wrong-dom`);
      const outcome = await orchestrateRun({ page, config: {
        target: { baseUrl: fixture.baseUrl, scope: { include: [`${fixture.baseUrl}/**`], exclude: [] } },
        scenario: { enabled: true, continueOnFailure: true, file: path.resolve(__dirname, '../agents/test/fixtures/authentication/required-login.json') },
        profile, ptk: { enabled: false },
        crawler: { maxRoutes: 1, maxRouteMs: 1000, maxActionMs: 1000, maxObservationMs: 100, maxActionsPerRoute: 0 }
      } });
      assert.equal(outcome.status, 'scenario_failed');
      assert.deepEqual(outcome.routes, []);
      assert.equal(page.url(), `${fixture.baseUrl}/wrong-dom`);
    });
    console.log(`PASS ${passed} browser acceptance cases; redirected requests: 0`);
    await context.close();
  } finally {
    if (browser) await browser.close();
    await fixture.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';
// Local browser replay/verification acceptance; lifecycle hooks are doubles,
// not evidence of scanner findings or installed-package qualification.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startFixture } = require('../agents/test/fixtures/authentication/server.cjs');
const { prepareAuthMacro, runAuthMacroJourney, runVerification } = require('../agents/src/scenario/authMacro.cjs');
const { runScenario } = require('../agents/src/scenario/scenarioWorker.cjs');
const { macroArtifactSensitiveValues } = require('../agents/src/core/orchestrator.cjs');
const { resolveConfig } = require('../agents/src/core/config.cjs');

async function main() {
  assert.ok(process.env.PTK_PLAYWRIGHT_MODULE && process.env.PTK_EXTENSION_DIR, 'Explicit local Playwright module and extension adapter directory required');
  const { chromium } = require(process.env.PTK_PLAYWRIGHT_MODULE);
  const fixture = await startFixture();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ptk-auth-macro-'));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, timeout: 20000,
      ...(process.env.PTK_BROWSER_PATH ? { executablePath: process.env.PTK_BROWSER_PATH } : {}) });
    for (const mode of ['valid', 'wrong-identity', 'bad-password']) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      try {
        await context.route('**/*', r => new URL(r.request().url()).origin === fixture.baseUrl ? r.continue() : r.abort());
        const page = await context.newPage(); await page.goto(`${fixture.baseUrl}/login`);
        const source = JSON.parse(fs.readFileSync(path.join(__dirname, '../agents/test/fixtures/authentication/juice-shop-auth-flow.json')));
        source.startUrl = `${fixture.baseUrl}/login`;
        source.steps = [
          { id: 'user', type: 'fill', locators: [{ type: 'css', value: '[name=username]' }], data: { kind: 'secret', name: 'USERNAME' } },
          { id: 'pass', type: 'fill', locators: [{ type: 'css', value: '[name=password]' }], data: { kind: 'secret', name: 'PASSWORD' } },
          { id: 'submit', type: 'click', locators: [{ type: 'css', value: 'button[type=submit]' }] }
        ];
        const macroFile = path.join(temp, 'login.json');
        const verificationFile = path.join(temp, 'verify.json');
        fs.writeFileSync(macroFile, JSON.stringify(source));
        fs.writeFileSync(verificationFile, JSON.stringify({ kind: 'dom', selector: '#identity', identity: 'username', timeoutMs: 1000 }));
        const config = resolveConfig({ config: {
          target: { baseUrl: fixture.baseUrl, scope: { include: [`${fixture.baseUrl}/**`], exclude: [] } },
          authentication: { macroFile, verificationFile },
          ptk: { extensionPath: process.env.PTK_EXTENSION_DIR },
          profile: { username: mode === 'wrong-identity' ? 'other@example.test' : 'fixture@example.test', includeSecrets: true }
        } });
        const before = fixture.counts.submissions;
        let continued = false; let collected = 0; let started = false;
        const result = await runAuthMacroJourney({ config, session: { page }, options: { env: {
          PTK_MACRO_SECRET_USERNAME: 'fixture@example.test', PTK_MACRO_SECRET_PASSWORD: mode === 'bad-password' ? 'wrong' : 'synthetic-secret'
        } } }, async next => {
          continued = true; assert.equal(next.session.page, page);
          await page.goto(`${fixture.baseUrl}/account`);
          assert.equal(await page.locator('#identity').innerText(), 'fixture@example.test');
          return { status: 'completed', coverage: {} };
        }, {
          prepare: prepareAuthMacro, sensitiveValues: macroArtifactSensitiveValues,
          start: async () => { assert.equal(fixture.counts.submissions, before); started = true; return { scanStarted: true }; },
          replay: async input => { assert.equal(started, true); return runScenario(input); },
          verify: runVerification,
          collect: async () => { collected++; return { testDouble: true }; }
        });
        assert.equal(result.coverage.authMacro.ok, mode === 'valid');
        assert.equal(continued, mode === 'valid');
        assert.equal(collected, 1);
        assert.equal(fixture.counts.submissions - before, 1);
        console.log(`${mode}: PASS (local replay/verification; scan lifecycle doubled)`);
      } finally { await context.close(); }
    }
  } finally {
    if (browser) await browser.close();
    await fixture.close(); fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });

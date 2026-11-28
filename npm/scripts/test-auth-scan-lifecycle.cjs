'use strict';

// Explicit installed-candidate lifecycle check, NOT a finding-coverage oracle.
// Run only inside the workspace's reviewed loopback-only process containment.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { startFixture } = require('../agents/test/fixtures/authentication/server.cjs');

async function main() {
  const root = process.env.PTK_INSTALLED_PACKAGE_ROOT;
  assert.ok(root && path.isAbsolute(root), 'Explicit installed candidate root required');
  // Reject uncontained execution before opening any browser/fixture. TEST-NET
  // is not a service: require an OS denial, not timeout or connection refusal.
  const denied = await new Promise(resolve => {
    const socket = net.connect({ host: '192.0.2.1', port: 443 });
    socket.on('connect', () => { socket.destroy(); resolve('CONNECTED'); });
    socket.on('error', error => resolve(error.code));
    socket.setTimeout(1000, () => { socket.destroy(); resolve('TIMEOUT'); });
  });
  assert.ok(['EPERM', 'EACCES'].includes(denied), 'OS loopback-only containment required');
  const { chromium } = require(path.resolve(root, '../playwright'));
  const { ensureUnpackedPtkExtension } = require(path.join(root, 'extensions/index.cjs'));
  const { orchestrateRun } = require(path.join(root, 'agents/src/core/orchestrator.cjs'));
  const { enablePtkAutomationInExtension } = require(path.join(root, 'agents/src/browser/context.cjs'));
  const { waitForPtkBridge } = require(path.join(root, 'agents/src/browser/ptkBridge.cjs'));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ptk-auth-lifecycle-'));
  const fixture = await startFixture();
  let context;
  try {
    const extension = ensureUnpackedPtkExtension({ packageRoot: root, cacheRoot: temp });
    console.log(JSON.stringify({ packageVersion: require(path.join(root, 'package.json')).version,
      extensionSha256: extension.sha256, target: fixture.baseUrl, scope: 'installed auth lifecycle only' }));
    context = await chromium.launchPersistentContext(path.join(temp, 'profile'), {
      headless: true, chromiumSandbox: true, timeout: 20000,
      executablePath: process.env.PTK_BROWSER_PATH || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      args: [`--disable-extensions-except=${extension.path}`, `--load-extension=${extension.path}`]
    });
    console.log(`Browser ${context.browser()?.version() || 'persistent Edge'}`);
    await context.route('**/*', route => new URL(route.request().url()).origin === fixture.baseUrl
      ? route.continue() : route.abort());
    const page = await context.newPage();
    for (const valid of [true, false]) {
      await context.clearCookies();
      await page.goto(`${fixture.baseUrl}/login`);
      const activation = await enablePtkAutomationInExtension(context, {
        extensionPath: extension.path, targetUrl: page.url(),
        targetScope: { include: [`${fixture.baseUrl}/**`], exclude: [] }, ttlMs: 60000, timeoutMs: 10000
      });
      assert.equal(activation.ok, true, 'Existing automation activation failed');
      await page.reload();
      assert.equal((await waitForPtkBridge(page, { timeoutMs: 10000 })).available, true);
      const before = fixture.counts.submissions;
      const outcome = await orchestrateRun({ page, config: {
        engines: ['dast', 'iast', 'sast', 'sca'],
        target: { baseUrl: fixture.baseUrl, scope: { include: [`${fixture.baseUrl}/**`], exclude: [] } },
        scenario: { enabled: true, continueOnFailure: true,
          file: path.resolve(__dirname, '../agents/test/fixtures/authentication/required-login.json') },
        profile: { username: 'fixture@example.test', password: valid ? 'synthetic-secret' : 'invalid-synthetic' },
        ptk: { enabled: true, drainMode: 'until-complete', drainTimeoutMs: 15000, exportDrainMs: 15000,
          requireBridge: true, requireFindingsExport: true },
        crawler: { maxRoutes: 1, maxRouteMs: 3000, maxActionMs: 1000, maxObservationMs: 100, maxActionsPerRoute: 0 }
      } });
      const ptk = outcome.coverage?.ptk;
      // Only summarized non-secret runtime evidence is printed.
      console.log(JSON.stringify({ case: valid ? 'verified' : 'rejected', status: outcome.status,
        authOk: outcome.scenario?.ok, routes: outcome.routes?.length, submissions: fixture.counts.submissions - before,
        exported: ptk?.exported, validity: ptk?.validity?.status,
        lifecycle: ptk && { scanStarted: ptk.lifecycle?.scanStarted, scanStopped: ptk.lifecycle?.scanStopped,
          stopStatus: ptk.lifecycle?.stopStatus, drain: ptk.lifecycle?.drain,
          requestedEngines: ptk.lifecycle?.engineSelectionRequested,
          attackCompletion: ptk.lifecycle?.attackCompletion,
          exportRetrievalResolved: ptk.lifecycle?.exportRetrievalResolved } }));
      assert.equal(outcome.scenario.ok, valid);
      if (!valid) { assert.equal(outcome.status, 'scenario_failed'); assert.deepEqual(outcome.routes, []); }
      assert.equal(ptk?.exported, true, 'Native report collection failed');
      assert.equal(ptk.lifecycle.scanStarted, true);
      assert.equal(ptk.lifecycle.scanStopped, true);
      assert.equal(ptk.lifecycle.stopStatus, 'completed');
      assert.equal(ptk.lifecycle.exportRetrievalResolved, true);
      assert.equal(ptk.lifecycle.drain?.status, 'completed');
      assert.deepEqual([...ptk.lifecycle.engineSelectionRequested].sort(), ['DAST', 'IAST', 'SAST', 'SCA']);
      // With DAST running, server POST totals include scanner attacks. The
      // separate auth-only suite owns the one-login-submission assertion.
    }
    console.log('PASS installed verified/rejected authentication with report collection; finding coverage NOT QUALIFIED');
  } finally {
    if (context) await context.close();
    await fixture.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });

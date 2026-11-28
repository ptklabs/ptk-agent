'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  classifyExactOwnerStatus,
  recoverExactOwnerStatus,
  runOwnerDeadlineTask
} = require('../../../src/core/ptkOwnerRecovery.cjs');
const { collectPtkEvidence, pollPtkDrainStatus } = require('../../../src/core/orchestrator.cjs');

const sessionId = 'owned-session';
const config = { target: { baseUrl: 'http://app.test/' }, ptk: { enabled: true, exportDrainMs: 5000 } };
const engines = { DAST: { status: 'completed' }, IAST: { status: 'completed' }, SAST: { status: 'completed' } };

function ownerPage() {
  return {
    url: () => 'http://app.test/#/profile',
    isClosed: () => false,
    async waitForLoadState() {},
    async reload() { this.reloads = (this.reloads || 0) + 1 }
  };
}

test('same-tab rearm reads the original session and allows only one recovery', async () => {
  const page = ownerPage();
  let reads = 0;
  const readStatus = async (_page, options) => {
    assert.equal(_page, page);
    assert.equal(options.statusOptions.sessionId, sessionId);
    assert.equal(options.statusOptions.sessionScope, 'current-tab');
    reads += 1;
    return reads === 1 ? { ok: false, reason: 'bridge_missing' }
      : { ok: true, status: { sessionId, status: 'running', engines } };
  };
  const recovered = await recoverExactOwnerStatus({ page, config, sessionId,
    expectedEngines: Object.keys(engines), deadlineAtMs: Date.now() + 5000, readStatus,
    waitBridge: async () => ({ available: true, source: 'PTK_AGENT' }) });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.state, 'running');
  assert.equal(recovered.reloaded, true);
  assert.equal(page.reloads, 1);
  assert.equal(reads, 2);
  assert.equal((await recoverExactOwnerStatus({ page, config, sessionId,
    deadlineAtMs: Date.now() + 5000, readStatus })).reason, 'owner_recovery_already_attempted');
});

test('same-tab rearm waits for a late content bridge before exact Status', async () => {
  const page = ownerPage();
  let bridgeProbes = 0;
  page.evaluate = async (fn, args) => {
    bridgeProbes += 1;
    const previous = global.window;
    global.window = bridgeProbes < 3 ? {} : { PTK_AGENT: { scanStatus() {} } };
    try { return await fn(args) } finally { global.window = previous }
  };
  let statusReads = 0;
  const result = await recoverExactOwnerStatus({ page, config, sessionId,
    expectedEngines: Object.keys(engines), deadlineAtMs: Date.now() + 3000,
    readStatus: async (_page, options) => {
      assert.equal(_page, page);
      statusReads += 1;
      if (statusReads === 1) return { ok: false, reason: 'bridge_missing' };
      assert.equal(options.bridge.source, 'PTK_AGENT');
      assert.equal(options.statusOptions.sessionId, sessionId);
      return { ok: true, status: { sessionId, status: 'running', engines } };
    } });
  assert.equal(result.ok, true);
  assert.equal(result.reloaded, true);
  assert.equal(page.reloads, 1);
  assert.equal(statusReads, 2);
  assert.equal(bridgeProbes, 3);
});

test('same-tab rearm fails closed when the bridge never appears', async () => {
  const page = ownerPage();
  let statusReads = 0;
  const result = await recoverExactOwnerStatus({ page, config, sessionId,
    deadlineAtMs: Date.now() + 5000,
    readStatus: async () => { statusReads += 1; return { ok: false, reason: 'bridge_missing' } },
    waitBridge: async () => ({ available: false, reason: 'not_detected' }) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_detected');
  assert.equal(page.reloads, 1);
  assert.equal(statusReads, 1);
});

test('wrong-session Status fails without reload or Stop', async () => {
  const page = ownerPage();
  const result = await recoverExactOwnerStatus({ page, config, sessionId,
    deadlineAtMs: Date.now() + 5000,
    readStatus: async () => ({ ok: true, status: { sessionId: 'other-session', status: 'running', engines } }) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ptk_status_session_mismatch');
  assert.equal(page.reloads, undefined);
});

test('a known owner with missing selected engine state fails without reload', async () => {
  const page = ownerPage();
  const result = await recoverExactOwnerStatus({ page, config, sessionId,
    expectedEngines: Object.keys(engines), deadlineAtMs: Date.now() + 5000,
    readStatus: async () => ({ ok: true,
      status: { sessionId, status: 'running', engines: { DAST: engines.DAST } } }) });
  assert.equal(result.reason, 'owner_engine_status_unverified');
  assert.equal(page.reloads, undefined);
});

test('already-stopping Status is observed without a new Stop decision', () => {
  const result = classifyExactOwnerStatus({ ok: true,
    status: { sessionId, status: 'running', stopRequestedAt: '2026-11-28T00:00:00Z', engines } }, sessionId, Object.keys(engines));
  assert.equal(result.ok, true);
  assert.equal(result.state, 'stopping');
});

test('failed same-tab rearm remains a failure', async () => {
  const page = ownerPage();
  page.reload = async () => { throw new Error('navigation failed') };
  const result = await recoverExactOwnerStatus({ page, config, sessionId,
    deadlineAtMs: Date.now() + 5000, readStatus: async () => ({ ok: false, reason: 'bridge_missing' }) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'owner_rearm_failed');
});

test('an unsettled owner operation cannot extend the original lifecycle deadline', async () => {
  const observed = await runOwnerDeadlineTask(() => new Promise(() => {}), Date.now() + 10);
  assert.equal(observed.completed, false);
});

test('generic empty Status has no recovery cause', async () => {
  let clock = 0;
  const result = await pollPtkDrainStatus({ mode: 'until-complete', timeoutMs: 2,
    intervalMs: 1, readTimeoutMs: 1, expectedSessionId: sessionId,
    readStatus: async () => ({ ok: false, reason: 'automation_background_no_response' }),
    now: () => clock++, sleepFn: async () => {} });
  assert.equal(result.transportCause, undefined);
  assert.notEqual(result.reason, 'extension_context_invalidated');
});

test('only the explicit invalidated-context cause exits the drain for owner recovery', async () => {
  const result = await pollPtkDrainStatus({ mode: 'until-complete', timeoutMs: 5000,
    expectedSessionId: sessionId,
    readStatus: async () => ({ ok: false, reason: 'automation_background_no_response',
      transportCause: 'extension_context_invalidated' }) });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.transportCause, 'extension_context_invalidated');
  assert.equal(result.polls, 1);
});

test('recovered owner issues one Stop and accepts only exact physical Stop with a valid export', async () => {
  let stopCalls = 0;
  let liveAgent;
  const finding = { engine: 'DAST', title: 'SQL Injection', severity: 'high' };
  const status = () => ({ ok: true, sessionId, status: stopCalls ? 'completed' : 'running',
    engines: Object.fromEntries(Object.keys(engines).map(name => [name, { status: 'completed' }])) });
  const healthyAgent = {
    describe: () => ({ ok: true, agentApiVersion: 1 }),
    scanStatus(options) { assert.equal(options.sessionId, sessionId); return status() },
    stopScan(options) { assert.equal(options.sessionId, sessionId); stopCalls += 1; return { ok: true, status: 'stopping' } },
    exportFullReport(options) { assert.equal(options.sessionId, sessionId); return { ok: true, findings: [finding] } },
    getFindings(options) { assert.equal(options.sessionId, sessionId); return { ok: true, findings: [finding] } }
  };
  liveAgent = { ...healthyAgent, scanStatus: () => ({ ok: false, error: 'automation_background_no_response' }) };
  const page = ownerPage();
  page.reload = async () => { page.reloads = (page.reloads || 0) + 1; liveAgent = healthyAgent };
  page.evaluate = async (fn, args) => {
    const previous = global.window;
    global.window = { PTK_AGENT: liveAgent };
    try { return await fn(args) } finally { global.window = previous }
  };
  const result = await collectPtkEvidence(page, {
    config,
    lifecycleStart: { bridgeDetected: true, scanStarted: true, sessionId,
      engineSelectionRequested: Object.keys(engines), engineSelectionAppliedToPtk: true },
    preDrain: { mode: 'until-complete', status: 'unavailable', transportCause: 'extension_context_invalidated',
      deadlineAtMs: Date.now() + 5000 }
  });
  assert.equal(page.reloads, 1);
  assert.equal(stopCalls, 1);
  assert.equal(result.lifecycle.scanStopped, true);
  assert.equal(result.lifecycle.exportSucceeded, true);
  assert.equal(result.validity.valid, true);
});

test('already-started Stop is observed without issuing a duplicate Stop', async () => {
  let stopCalls = 0;
  let statusReads = 0;
  const agent = {
    describe: () => ({ ok: true, agentApiVersion: 1 }),
    scanStatus: () => ({ ok: true, sessionId, status: ++statusReads < 2 ? 'stopping' : 'completed', engines }),
    stopScan: () => { stopCalls += 1; return { ok: true } },
    exportFullReport: () => ({ ok: true, findings: [] }),
    getFindings: () => ({ ok: true, findings: [] })
  };
  const page = ownerPage();
  page.evaluate = async (fn, args) => {
    const previous = global.window;
    global.window = { PTK_AGENT: agent };
    try { return await fn(args) } finally { global.window = previous }
  };
  const result = await collectPtkEvidence(page, { config,
    lifecycleStart: { bridgeDetected: true, scanStarted: true, sessionId, engineSelectionRequested: Object.keys(engines) },
    preDrain: { transportCause: 'extension_context_invalidated', deadlineAtMs: Date.now() + 5000 } });
  assert.equal(stopCalls, 0);
  assert.equal(result.lifecycle.scanStopped, true);
  assert.equal(result.lifecycle.exportSucceeded, true);
});

test('recovered owner does not call an unusable export successful', async () => {
  const agent = {
    describe: () => ({ ok: true, agentApiVersion: 1 }),
    scanStatus: () => ({ ok: true, sessionId, status: 'completed', engines }),
    exportFullReport: () => ({ ok: false, error: 'session_not_completed' }),
    getFindings: () => ({ ok: true, findings: [{ engine: 'DAST', title: 'SQL Injection' }] })
  };
  const page = ownerPage();
  page.evaluate = async (fn, args) => {
    const previous = global.window;
    global.window = { PTK_AGENT: agent };
    try { return await fn(args) } finally { global.window = previous }
  };
  const result = await collectPtkEvidence(page, { config,
    lifecycleStart: { bridgeDetected: true, scanStarted: true, sessionId, engineSelectionRequested: Object.keys(engines) },
    preDrain: { transportCause: 'extension_context_invalidated', deadlineAtMs: Date.now() + 5000 } });
  assert.equal(result.exported, false);
  assert.equal(result.lifecycle.exportSucceeded, false);
  assert.equal(result.validity.valid, false);
});

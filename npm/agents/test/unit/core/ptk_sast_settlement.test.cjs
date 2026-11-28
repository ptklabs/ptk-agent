'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const { classifyPtkDrainStatus, collectPtkEvidence, pollPtkDrainStatus } = require('../../../src/core/orchestrator.cjs');
const ptkBridge = require('../../../src/browser/ptkBridge.cjs');

// Exercise the existing private report builder without adding a product export.
const filename = path.resolve(__dirname, '../../../src/core/orchestrator.cjs');
const reportModule = new Module(filename, module);
reportModule.filename = filename;
reportModule.paths = Module._nodeModulePaths(path.dirname(filename));
reportModule._compile(`${fs.readFileSync(filename, 'utf8')}\nmodule.exports.testLifecycle = ptkLifecycleFromResults;`, filename);
const lifecycle = reportModule.exports.testLifecycle;

const settled = () => ({
  collectionState: 'waiting_for_page_activity',
  analysisState: 'complete',
  isAnalysisRunning: false,
  activeCollectionCount: 0,
  pendingCollectionCount: 0
});
const scan = (engine, status = 'running') => ({ status, engines: { SAST: engine } });
const running = (fields = {}) => ({
  status: 'running', phase: 'waiting', isRunning: true,
  progress: { done: 6, total: 6, remaining: 0 }, ...fields
});

for (const [name, native] of [
  ['active collection', { ...settled(), activeCollectionCount: 1 }],
  ['pending collection', { ...settled(), pendingCollectionCount: 23 }],
  ['active analysis contradicting complete labels', { ...settled(), isAnalysisRunning: true }],
  ['unfinished analysis', { ...settled(), analysisState: 'analyzing' }],
  ['unfinished collection', { ...settled(), collectionState: 'payload_received' }],
  ['unknown collection state', { ...settled(), collectionState: 'unknown' }]
]) {
  for (const placement of ['engine', 'runtime', 'progress']) {
    test(`SAST finite progress cannot override ${name} in ${placement}`, () => {
      const engine = running();
      if (placement === 'engine') Object.assign(engine, native);
      else engine[placement] = { ...engine[placement], ...native };
      const result = classifyPtkDrainStatus(scan(engine));
      assert.equal(result.engines.SAST.complete, false);
      assert.equal(result.engines.SAST.idle, false);
      assert.equal(result.complete, false);
      assert.equal(result.idle, false);
    });
  }
}

test('SAST 0/0 is not drainage while first collection and analysis are active', () => {
  const result = classifyPtkDrainStatus(scan(running({
    phase: 'scan_start', progress: { done: 0, total: 0 },
    isAnalysisRunning: true, activeCollectionCount: 1, pendingCollectionCount: 23
  })));
  assert.equal(result.complete, false);
  assert.equal(result.idle, false);
});

test('coarse completed/idle labels cannot override pending native SAST work', () => {
  const result = classifyPtkDrainStatus(scan(running({
    status: 'completed', idle: true, isRunning: false,
    runtime: { ...settled(), pendingCollectionCount: 1 }
  }), 'completed'));
  assert.equal(result.complete, false);
  assert.equal(result.idle, false);
});

test('running SAST without settlement evidence cannot complete from finite progress', () => {
  assert.equal(classifyPtkDrainStatus(scan(running())).complete, false);
});

test('settled streaming SAST remains eligible for pre-stop drainage', () => {
  const result = classifyPtkDrainStatus(scan(running({ runtime: settled() })));
  assert.equal(result.complete, true);
  assert.equal(result.idle, true);
});

test('recorded source failure remains incomplete despite quiet collection counters', () => {
  const result = classifyPtkDrainStatus(scan(running({
    runtime: { ...settled(), firstCollectionError: 'sast_captured_source_partial:4' }
  })));
  assert.equal(result.engines.SAST.complete, false);
  assert.equal(result.complete, false);
});

test('physical terminal with partial coverage never classifies as clean Agent drainage', () => {
  const result = classifyPtkDrainStatus({
    status: 'completed', completionStatus: 'engine_incomplete', releaseStatus: 'incomplete',
    engines: { SAST: { status: 'stopped', completionStatus: 'partial', isRunning: false,
      runtime: settled(), progress: { done: 1, total: 1, remaining: 0 } } }
  });
  assert.equal(result.complete, false);
});

test('explicit non-running legacy SAST terminal state remains supported', () => {
  const result = classifyPtkDrainStatus(scan({
    status: 'completed', isRunning: false, progress: { done: 6, total: 6, remaining: 0 }
  }, 'completed'));
  assert.equal(result.complete, true);
  assert.equal(result.idle, true);
});

test('drain polling waits for native SAST settlement, not repeated complete counters', async () => {
  let clock = 0;
  let polls = 0;
  const result = await pollPtkDrainStatus({
    mode: 'until-complete', timeoutMs: 100, intervalMs: 10,
    now: () => clock, sleepFn: async ms => { clock += ms; },
    readStatus: async () => ({ ok: true, status: scan(running({
      runtime: { ...settled(), pendingCollectionCount: ++polls < 3 ? 1 : 0 }
    })) })
  });
  assert.equal(result.polls, 3);
  assert.equal(result.status, 'completed');
});

function completedStatus(sessionId = 'owned-session') {
  return {
    ok: true,
    status: {
      sessionId, status: 'completed',
      engines: { SAST: { ...running(), ...settled(), status: 'completed', isRunning: false } }
    }
  };
}

function report(finalStatus = completedStatus(), overrides = {}) {
  return lifecycle({
    lifecycleStart: { sessionId: 'owned-session', bridgeDetected: true, scanStarted: true },
    stopped: { stopped: true },
    stopStatus: { completed: false, status: 'stopping', latest: { status: { status: 'stopping' } }, reason: 'stop_wait_timeout' },
    exported: { available: true, collected: true, exported: true, exportAttemptStage: 'after-stop', validity: { valid: true } },
    finalStatus,
    ...overrides
  });
}

test('final exact-session native completion reconciles stale stop observation without deleting history', () => {
  const result = report();
  assert.equal(result.scanStopped, true);
  assert.equal(result.stopStatus, 'completed');
  assert.ok(result.rawStatusSamples.some(sample => sample.stage === 'after-stop' && sample.status.status === 'stopping'));
  assert.ok(result.rawStatusSamples.some(sample => sample.status && sample.status.sessionId === 'owned-session'));
});

for (const [name, change] of [
  ['foreign session', value => { value.status.sessionId = 'foreign-session'; }],
  ['missing session identity', value => { delete value.status.sessionId; }],
  ['unsuccessful native read', value => { value.ok = false; }],
  ['unfinished native session', value => { value.status.status = 'stopping'; }],
  ['physical terminal with partial coverage', value => {
    value.status.completionStatus = 'engine_incomplete';
    value.status.releaseStatus = 'incomplete';
  }],
  ['pending SAST collection', value => { value.status.engines.SAST.pendingCollectionCount = 1; }],
  ['still-running engine', value => { value.status.engines.SAST.isRunning = true; }],
  ['engine error', value => { value.status.engines.SAST.status = 'error'; }],
  ['contradictory engine running label', value => { value.status.engines.SAST.status = 'running'; }],
  ['pending publisher', value => { value.status.engines.IAST = { status: 'completed', isRunning: false, publisher: { pendingCount: 1 } }; }]
]) {
  test(`stop reconciliation rejects ${name}`, () => {
    const value = completedStatus();
    change(value);
    assert.equal(report(value).scanStopped, false);
  });
}

test('successful findings fallback cannot reconcile native stop', () => {
  assert.equal(report(completedStatus(), {
    exported: { available: true, collected: true, exported: false, findingsApiFallbackUsed: true }
  }).scanStopped, false);
});

test('failed stop request cannot be replaced by an unrelated final completion', () => {
  assert.equal(report(completedStatus(), { stopped: { stopped: false } }).scanStopped, false);
});

test('native completion does not erase a genuine stop observer error', () => {
  const result = report(completedStatus(), {
    stopStatus: { completed: false, status: 'error', reason: 'error' }
  });
  assert.equal(result.scanStopped, false);
  assert.equal(result.stopStatus, 'error');
});

test('reconciliation does not rewrite requested DAST Partial into full attack completion', () => {
  const finalStatus = completedStatus();
  finalStatus.status.engines.DAST = {
    status: 'cancelled', isRunning: false,
    progress: { done: 4, total: 10, remaining: 6 }
  };
  const result = report(finalStatus);
  assert.equal(result.scanStopped, true);
  assert.equal(result.attackCompletion.partial, true);
});

test('SAST runtime settlement cannot hide a contradictory root collection queue', () => {
  assert.equal(classifyPtkDrainStatus(scan(running({
    runtime: settled(), pendingCollectionCount: 1
  }))).complete, false);
});

test('SAST error is not idle drainage', () => {
  const result = classifyPtkDrainStatus(scan(running({ ...settled(), status: 'error', isRunning: false })));
  assert.equal(result.complete, false);
  assert.equal(result.idle, false);
});

test('settled completion requires every requested engine to be present', () => {
  assert.equal(report(completedStatus(), {
    lifecycleStart: { sessionId: 'owned-session', engineSelectionRequested: ['SAST', 'IAST'] }
  }).scanStopped, false);
});

for (const foreign of [false, true]) {
  test(`evidence collection performs a fresh scoped native read and ${foreign ? 'rejects foreign completion' : 'reconciles only after native export'}`, async t => {
    let stopRequested = false;
    let nativeExported = false;
    let finalReads = 0;
    t.mock.method(ptkBridge, 'exportPtkEvidence', async () => {
      if (!stopRequested) return { available: true, collected: false, exported: false, reason: 'session_not_completed' };
      nativeExported = true;
      return {
        available: true, collected: true, exported: true,
        validity: { valid: true, findingsCount: 0 },
        evidence: { export: { ok: true, scans: [] }, findings: [] }
      };
    });
    t.mock.method(ptkBridge, 'stopPtkScan', async (_page, options) => {
      assert.equal(options.stopOptions.sessionId, 'owned-session');
      stopRequested = true;
      return { available: true, stopped: true };
    });
    t.mock.method(ptkBridge, 'readPtkStatus', async (_page, options) => {
      assert.equal(options.statusOptions.sessionId, 'owned-session');
      if (nativeExported) {
        finalReads += 1;
        return completedStatus(foreign ? 'foreign-session' : 'owned-session');
      }
      const value = completedStatus();
      value.status.engines.SAST.activeCollectionCount = 1;
      return value;
    });
    const result = await collectPtkEvidence({}, {
      config: { ptk: { enabled: true, exportDrainMs: 1 } },
      lifecycleStart: { sessionId: 'owned-session', bridgeDetected: true, scanStarted: true }
    });
    assert.equal(result.exported, true);
    assert.equal(finalReads, 1);
    assert.equal(result.lifecycle.scanStopped, !foreign);
    assert.ok(result.lifecycle.rawStatusSamples.some(sample => sample.stage === 'after-stop'
      && sample.status.engines.SAST.activeCollectionCount === 1));
  });
}

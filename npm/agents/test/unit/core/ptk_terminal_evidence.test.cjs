'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const statuses = require('../../fixtures/ptk-terminal-status.json');
const { classifyTerminalPtkEvidence } = require('../../../src/core/ptkTerminalEvidence.cjs');
const { createPtkLifecycle } = require('../../../src/core/runner.cjs');
const { findingSourceSummary, createFindingFingerprintDiff } = require('../../../src/core/findingDiff.cjs');
const { summarizePtkLifecycle, summarizeReleaseOutcome, renderMatrixMarkdown } =
  require('../../../src/benchmarks/matrixRunner.cjs');
const { printRunResult } = require('../../../src/cli/status.cjs');

const selectedEngines = ['DAST', 'IAST', 'SAST'];
const read = status => ({ ok: true, status });
const observe = (status, overrides = {}) => classifyTerminalPtkEvidence({
  expectedSessionId: 'fixture-session-1', selectedEngines, stopAccepted: true,
  finalStatus: read(status), ...overrides
});

function partialResult() {
  const terminalEvidence = observe(statuses.partialSast);
  return {
    ok: true, status: 'completed',
    coverage: {
      ptk: {
        exported: true, collected: true,
        validity: { valid: true, hasFindingsExport: true, findingsCount: 212 },
        evidence: { export: { findings: [] } },
        lifecycle: {
          scanStarted: true, scanStopped: false, stopRequested: true, stopStatus: 'completed',
          exportSucceeded: true, exportRetrievalResolved: true,
          terminalEvidence,
          rawStatusSamples: [
            { stage: 'drain', status: statuses.earlierRunning },
            { stage: 'after-export-stop-reconciliation', status: statuses.partialSast }
          ],
          attackCompletion: {
            available: true, partial: false,
            engines: Object.fromEntries(selectedEngines.map(name =>
              [name, { status: 'idle', partial: false, planned: 1, completed: 1, remaining: 0 }]))
          },
          drain: { status: 'completed', timedOut: false }
        }
      }
    }
  };
}

function matrixRow(result) {
  return {
    target: 'synthetic-target', mode: 'no-agent', scenario: 'explicit',
    ok: result.ok, status: result.status,
    ptkLifecycle: summarizePtkLifecycle(result),
    ptkExportSource: findingSourceSummary(result.coverage),
    ptkValidity: result.coverage.ptk.validity,
    findings: { count: 212, byEngine: { DAST: 22, IAST: 99, SAST: 91 } },
    findingQualityGate: { applicable: true, passed: true, status: 'passed', requiredCount: 5, satisfiedCount: 5 }
  };
}

test('clean terminal completion is separate from physical shutdown', () => {
  const evidence = observe(statuses.clean);
  assert.equal(evidence.identity, 'matched');
  assert.equal(evidence.physicalShutdown, 'observed_stopped');
  assert.equal(evidence.nativeCompletion, 'completed');
  assert.equal(evidence.engines.SAST.completion, 'completed');
  assert.equal(evidence.primaryFailure, null);
});

test('stopped engines retain partial native SAST result despite complete counters', () => {
  const evidence = observe(statuses.partialSast);
  assert.equal(evidence.physicalShutdown, 'observed_stopped');
  assert.equal(evidence.nativeCompletion, 'partial');
  assert.equal(evidence.engines.SAST.completion, 'partial');
  assert.equal(evidence.engines.SAST.completedFiles, 9);
  assert.equal(evidence.engines.SAST.completedModules, 11);
  assert.equal(evidence.primaryFailure, 'sast_collection_incomplete');
  assert.doesNotMatch(JSON.stringify(evidence), /fixture-session-1/);
});

test('later authoritative stopped status supersedes earlier running observation', () => {
  const evidence = observe(statuses.partialSast, {
    stopStatus: { latest: read(statuses.earlierRunning) }
  });
  assert.equal(evidence.source, 'final-reconciliation');
  assert.equal(evidence.physicalShutdown, 'observed_stopped');
});

test('missing terminal evidence, wrong session, absent Stop acceptance, and missing engine remain unverified', () => {
  assert.equal(classifyTerminalPtkEvidence({ expectedSessionId: 'fixture-session-1',
    selectedEngines, stopAccepted: true }).physicalShutdown, 'unverified');
  const wrong = structuredClone(statuses.clean);
  wrong.sessionId = 'another-session';
  assert.equal(observe(wrong).identity, 'mismatched');
  assert.equal(observe(wrong).physicalShutdown, 'unverified');
  assert.equal(observe(statuses.clean, { stopAccepted: false }).physicalShutdown, 'unverified');
  const missing = structuredClone(statuses.clean);
  delete missing.engines.IAST;
  assert.equal(observe(missing).selectedEngines, 'missing');
  assert.equal(observe(missing).physicalShutdown, 'unverified');
  assert.equal(observe(statuses.clean, { expectedSessionId: null }).identity, 'unverified');
  assert.equal(observe(statuses.clean, { selectedEngines: [...selectedEngines, 'FUTURE'] }).selectedEngines, 'missing');
  const ambiguous = structuredClone(statuses.clean);
  ambiguous.engines.sast = ambiguous.engines.SAST;
  assert.equal(observe(ambiguous).selectedEngines, 'missing');
  const active = structuredClone(statuses.clean);
  active.engines.SAST.isAnalysisRunning = true;
  assert.equal(observe(active).physicalShutdown, 'not_stopped');
});

test('masked and unusable equal session identifiers never authenticate ownership', () => {
  for (const sessionId of ['[REDACTED]', '<masked>', 'REDACTED', '***', '••••', '', ' ', 'unknown', null]) {
    const native = structuredClone(statuses.clean);
    native.sessionId = sessionId;
    const evidence = observe(native, { expectedSessionId: sessionId });
    assert.equal(evidence.identity, 'unverified', String(sessionId));
    assert.equal(evidence.physicalShutdown, 'unverified');
    assert.doesNotMatch(JSON.stringify(evidence), /fixture-session-1|REDACTED|masked/);
  }
  const legitimate = observe(statuses.clean);
  assert.equal(legitimate.identity, 'matched');
  assert.equal(observe(statuses.clean, { expectedSessionId: 'fixture-session-2' }).identity, 'mismatched');
});

test('engine-level SAST failures override an empty or optimistic nested runtime', () => {
  for (const runtime of [{}, { collectionState: 'completed', analysisState: 'complete' }]) {
    const status = structuredClone(statuses.clean);
    status.engines.SAST.collectionState = 'collection_failed';
    status.engines.SAST.analysisState = 'error';
    status.engines.SAST.runtime = runtime;
    const evidence = observe(status);
    assert.equal(evidence.nativeCompletion, 'partial');
    assert.equal(evidence.engines.SAST.collectionState, 'collection_failed');
    assert.equal(evidence.engines.SAST.analysisState, 'error');
    assert.equal(evidence.primaryFailure, 'sast_collection_incomplete');
  }
});

test('active engine evidence cannot inherit aggregate completed status', () => {
  for (const update of [
    engine => { engine.status = 'running'; engine.isRunning = true; },
    engine => { engine.runtime = { isAnalysisRunning: true, analysisState: 'analysis_running' }; },
    engine => { engine.collectionState = 'collecting'; }
  ]) {
    const status = structuredClone(statuses.clean);
    update(status.engines.SAST);
    const evidence = observe(status);
    assert.equal(evidence.physicalShutdown, 'not_stopped');
    assert.equal(evidence.nativeCompletion, 'unverified');
    assert.equal(evidence.engines.SAST.completion, 'unverified');
    assert.equal(evidence.primaryFailure, 'native_terminal_conflict');
  }
});

test('later mismatched status cannot be replaced by earlier clean Stop status', () => {
  const wrong = structuredClone(statuses.clean);
  wrong.sessionId = 'another-session';
  const evidence = observe(wrong, { stopStatus: { latest: read(statuses.clean) } });
  assert.equal(evidence.source, 'final-reconciliation');
  assert.equal(evidence.identity, 'mismatched');
  assert.equal(evidence.physicalShutdown, 'unverified');
});

test('matrix and CLI reject a mismatched terminal claim even if it says stopped', () => {
  const result = partialResult();
  result.coverage.ptk.lifecycle.terminalEvidence.identity = 'mismatched';
  const release = summarizeReleaseOutcome(matrixRow(result));
  assert.equal(release.physicalStop, 'unverified');
  assert.equal(release.nativeCompletion, 'unverified');
  let stdout = '';
  printRunResult({ io: { stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write() { throw new Error('unexpected stderr'); } } } }, result);
  assert.match(stdout, /PTK engine shutdown: UNVERIFIED \| Collection and analysis: UNVERIFIED/);
});

test('terminal status propagates to lifecycle artifact and matrix without changing strict Stop', () => {
  const result = partialResult();
  const artifact = createPtkLifecycle({ coverage: result.coverage, status: result.status });
  assert.deepEqual(artifact.terminalEvidence, result.coverage.ptk.lifecycle.terminalEvidence);
  assert.equal(artifact.scanStopped, false);
  const row = matrixRow(result);
  assert.equal(row.ptkLifecycle.engineIncomplete, true);
  assert.equal(row.ptkLifecycle.engineParticipation.SAST.failedObserved, true);
  assert.equal(row.ptkLifecycle.attackCompletion.engines.SAST.status, 'idle');
  const release = summarizeReleaseOutcome(row);
  assert.equal(release.physicalStop, 'observed_stopped');
  assert.equal(release.participation, 'verified');
  assert.equal(release.nativeCompletion, 'partial');
  assert.equal(release.overallCompleteness, 'partial');
  assert.equal(release.strictStop, false);
  assert.equal(release.verdict, 'FAIL');
  assert.equal(release.primaryReason, 'sast_collection_incomplete');
  assert(release.reasons.includes('strict_stop_incomplete'));
  assert(release.reasons.includes('sast_engine_failed'));
  assert(!release.reasons.includes('physical_stop_unverified'));
  const markdown = renderMatrixMarkdown({ generatedAt: '2026-12-15T00:00:00Z', results: [row], comparisons: [] });
  assert.match(markdown, /Engine shutdown: PASS/);
  assert.match(markdown, /Native collection\/analysis: PARTIAL/);
  assert.match(markdown, /Overall scan: PARTIAL/);
  assert.match(markdown, /Required findings: PASS \(5\/5; 212 findings\)/);
  assert.match(markdown, /SAST source collection was incomplete during finalization/);
});

test('clean native terminal evidence can qualify independently of legacy summaries', () => {
  const result = partialResult();
  const lifecycle = result.coverage.ptk.lifecycle;
  lifecycle.terminalEvidence = observe(statuses.clean);
  lifecycle.rawStatusSamples[1].status = statuses.clean;
  lifecycle.scanStopped = true;
  const row = matrixRow(result);
  const release = summarizeReleaseOutcome(row);
  assert.equal(release.overallCompleteness, 'complete');
  assert.equal(release.verdict, 'PASS');
  assert.equal(release.physicalStop, 'observed_stopped');
  assert.equal(release.nativeCompletion, 'completed');
});

test('CLI explains usable partial results without changing the completed journey status', () => {
  const result = partialResult();
  let stdout = '';
  printRunResult({ io: { stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write() { throw new Error('unexpected stderr'); } } } }, result);
  assert.match(stdout, /PTK scan completed\./);
  assert.match(stdout, /PTK engine shutdown: PASS \| Collection and analysis: PARTIAL/);
  assert.match(stdout, /PTK coverage is partial\. SAST source collection was incomplete/);
  assert.match(stdout, /PTK findings export: valid and retrieved/);
});

test('valid partial export and complete zero-finding export remain usable transfer evidence', () => {
  const partial = partialResult().coverage;
  assert.equal(findingSourceSummary(partial).source, 'export');
  assert.equal(findingSourceSummary(partial).exportValid, true);
  assert.equal(findingSourceSummary(partial).complete, false);
  assert.equal(findingSourceSummary(partial).coverageCompleteness, 'partial');
  const zero = { ptk: { exported: true, validity: { valid: true, hasFindingsExport: true },
    evidence: { export: { findings: [] } } } };
  assert.equal(findingSourceSummary(zero).complete, true);
  assert.equal(findingSourceSummary(zero).count, 0);
  zero.ptk.evidence.truncated = true;
  zero.ptk.evidence.export.truncatedAny = false;
  assert.equal(findingSourceSummary(zero).complete, true, 'diagnostic finding sample truncation is not export truncation');
});

test('partial native export preserves findings without inferring disappearance', () => {
  const finding = { engine: 'SAST', ruleId: 'synthetic-rule', title: 'Synthetic', severity: 'high',
    url: 'https://fixture.invalid/' };
  const baseline = { ptk: { exported: true, evidence: { export: { findings: [finding] } } } };
  const final = partialResult().coverage;
  const diff = createFindingFingerprintDiff({ baseline, final });
  assert.equal(diff.finalSource.exportValid, true);
  assert.equal(diff.finalSource.complete, false);
  assert.equal(diff.comparisonReliable, false);
  assert.equal(diff.agentRegression, false);
  assert.equal(diff.agentLostUniqueFindings, 0);
});

test('empty or malformed export cannot prove complete findings or override snapshots', () => {
  const finding = { engine: 'DAST', ruleId: 'synthetic-rule', title: 'Synthetic', severity: 'high',
    url: 'https://fixture.invalid/' };
  const baseline = { ptk: { exported: true, evidence: { export: { findings: [finding] } } } };
  for (const envelope of [{}, [{}], { scans: [{}] }, { findings: 'invalid' }, { findings: ['invalid'] }]) {
    const final = { ptk: { exported: true, validity: { valid: true, hasFindingsExport: true },
      evidence: { export: envelope, findings: [finding] } } };
    const source = findingSourceSummary(final);
    assert.equal(source.source, 'malformed-export');
    assert.equal(source.complete, false);
    assert.equal(source.count, 1);
    assert.equal(createFindingFingerprintDiff({ baseline, final }).comparisonReliable, false);
  }
  const final = { ptk: { exported: true, evidence: { export: { findings: [] }, findings: [finding] } } };
  const diff = createFindingFingerprintDiff({ baseline, final });
  assert.equal(diff.finalSource.complete, true);
  assert.equal(diff.finalUniqueFindings, 0);
  assert.equal(diff.agentRegression, true);
});

test('supported legacy populated and zero-finding exports remain comparable', () => {
  const finding = { engine: 'DAST', ruleId: 'synthetic-rule', title: 'Synthetic', severity: 'high',
    url: 'https://fixture.invalid/' };
  for (const exportValue of [
    { findings: [finding] },
    { DAST: { findings: [finding] } },
    { scans: [{ engine: 'DAST', content: { findings: [finding] } }] },
    [finding]
  ]) {
    const source = findingSourceSummary({ ptk: { exported: true, export: exportValue } });
    assert.equal(source.complete, true);
    assert.equal(source.count, 1);
  }
  assert.equal(findingSourceSummary({ ptk: { exported: true, export: { scans: [] } } }).complete, true);
});

test('invalid export and findings snapshot without export are diagnostic only', () => {
  const invalid = { ptk: { exported: false, validity: { valid: false, hasFindingsExport: false },
    evidence: { export: { findings: [] } } } };
  assert.equal(findingSourceSummary(invalid).complete, false);
  assert.equal(findingSourceSummary(invalid).reason, 'export_not_verified');
  const snapshot = { ptk: { findings: [{ engine: 'DAST', title: 'Synthetic finding' }] } };
  assert.equal(findingSourceSummary(snapshot).complete, false);
  assert.equal(findingSourceSummary(snapshot).source, 'findings-api');
});

test('invalid export remains unverified in matrix and ordinary CLI reporting', () => {
  const result = partialResult();
  result.coverage.ptk.exported = false;
  result.coverage.ptk.validity.valid = false;
  result.coverage.ptk.validity.hasFindingsExport = false;
  result.coverage.ptk.lifecycle.exportSucceeded = false;
  result.coverage.ptk.lifecycle.exportRetrievalResolved = false;
  const release = summarizeReleaseOutcome(matrixRow(result));
  assert.equal(release.export, 'unverified');
  assert.equal(release.overallCompleteness, 'incomplete');
  assert(release.reasons.includes('export_not_verified'));
  let stdout = '';
  printRunResult({ io: { stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write() { throw new Error('unexpected stderr'); } } } }, result);
  assert.match(stdout, /PTK findings export: unverified/);
});

test('malformed export fails matrix verification and CLI export summary', () => {
  const result = partialResult();
  result.coverage.ptk.evidence.export = {};
  const release = summarizeReleaseOutcome(matrixRow(result));
  assert.equal(release.export, 'unverified');
  let stdout = '';
  printRunResult({ io: { stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write() { throw new Error('unexpected stderr'); } } } }, result);
  assert.match(stdout, /PTK findings export: unverified/);
});

test('legacy artifact without terminal evidence keeps existing matrix and CLI shape', () => {
  const result = partialResult();
  delete result.coverage.ptk.lifecycle.terminalEvidence;
  assert.equal(createPtkLifecycle({ coverage: result.coverage, status: result.status }).terminalEvidence, undefined);
  const row = matrixRow(result);
  assert.equal(row.ptkLifecycle.terminalEvidence, undefined);
  const release = summarizeReleaseOutcome(row);
  assert.equal(release.physicalStop, 'unverified');
  row.releaseOutcome = { verdict: 'FAIL', reasons: ['physical_stop_unverified'], physicalStop: 'unverified',
    export: 'valid_retrieved' };
  assert.match(renderMatrixMarkdown({ generatedAt: '2026-12-15T00:00:00Z', results: [row], comparisons: [] }),
    /Overall scan: UNVERIFIED/);
  let stdout = '';
  printRunResult({ io: { stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write() { throw new Error('unexpected stderr'); } } } }, result);
  assert.doesNotMatch(stdout, /PTK engine shutdown:/);
});

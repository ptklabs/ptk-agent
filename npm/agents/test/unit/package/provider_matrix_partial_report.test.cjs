'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');

const runnerPath = path.resolve(__dirname, '../../../../scripts/run-provider-release-matrix.cjs');
const loaded = new Module(runnerPath, module);
loaded.filename = runnerPath;
loaded.paths = Module._nodeModulePaths(path.dirname(runnerPath));
loaded._compile(`${fs.readFileSync(runnerPath, 'utf8')}\nmodule.exports.__runRow = runRow;`, runnerPath);

const row = { provider: 'browserbase', framework: 'playwright', browser: 'Chromium', required: true };

async function runFixture(result, errorMessage = 'PTK session ended with an unsuccessful Stop') {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptk-provider-report-'));
  try {
    const error = new Error(errorMessage);
    error.code = 'PTK_STOP_FAILED';
    error.result = result;
    const context = {
      outputDir,
      packageRoot: '/tmp/fixture-package',
      packageJson: { version: '10.0.0' },
      provenance: { extensionVersion: '10.0.0', hashes: { zipSha256: 'fixture-hash' } },
      targetUrl: 'https://preview.owasp-juice.shop/',
      sanitize: (value) => value,
      packageRequire: (name) => name === 'pentestkit/providers/browserbase'
        ? { connectBrowserbasePlaywright: async () => ({ page: {}, close: async () => {} }) }
        : { withPtkScan: () => {} },
      runPtkProviderExample: async () => {
        if (errorMessage === null) return {
          result,
          participation: { passed: true },
          findingsCount: 1
        };
        throw error;
      }
    };
    return await loaded.exports.__runRow(row, context);
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
}

test('failed Stop retains observed exact-session participation and findings without claiming export', async () => {
  const result = {
    ok: false,
    scanStarted: true,
    scanStartUrl: 'https://preview.owasp-juice.shop/#/',
    session: { sessionId: 'session-1' },
    sessionStopped: false,
    stopError: { code: 'PTK_STOP_FAILED' },
    beforeStop: {
      progress: { sessionId: 'session-1', engines: { IAST: { status: 'running' } } },
      findings: { findings: Array.from({ length: 7 }, () => ({ engine: 'IAST' })) }
    }
  };
  const summary = await runFixture(result);
  assert.equal(summary.status, 'fail');
  assert.equal(summary.scanStarted, true);
  assert.equal(summary.scanStopped, false);
  assert.equal(summary.engines.IAST.observed, true);
  assert.equal(summary.findingsByEngine.IAST, 7);
  assert.equal(summary.findingsTotal, 7);
  assert.equal(summary.exportSucceeded, false);
  assert.equal(summary.failureClass, 'stop_failed');
  assert.equal(summary.failure.code, 'PTK_STOP_FAILED');
});

test('a session that never started remains unobserved', async () => {
  const summary = await runFixture({ ok: false, scanStarted: false, sessionStopped: false });
  assert.equal(summary.status, 'fail');
  assert.equal(summary.scanStarted, false);
  assert.equal(summary.findingsTotal, 0);
});

test('failed Stop does not attribute progress from another session', async () => {
  const result = {
    ok: false, scanStarted: true, session: { sessionId: 'session-1' },
    stopError: { code: 'PTK_STOP_FAILED' },
    beforeStop: {
      progress: { sessionId: 'session-2', engines: { IAST: { status: 'running' } } },
      findings: { findings: [{ engine: 'IAST' }] }
    }
  };
  const summary = await runFixture(result);
  assert.equal(summary.status, 'fail');
  assert.equal(summary.scanStarted, true);
  assert.equal(summary.engines.IAST.observed, false);
  assert.equal(summary.findingsByEngine.IAST, 1);
});

test('a clean stopped and exported owner retains a PASS', async () => {
  const states = Object.fromEntries(['DAST', 'SAST', 'IAST', 'SCA'].map((engine) => [engine, {
    status: 'stopped', isRunning: false, progress: { done: 1, total: 1, remaining: 0 }
  }]));
  const result = {
    ok: true, scanStarted: true, sessionStopped: true,
    scanStartUrl: 'https://preview.owasp-juice.shop/#/',
    session: { sessionId: 'session-clean' },
    afterStop: {
      progress: { sessionId: 'session-clean', engines: states },
      findings: { findings: [{ engine: 'IAST' }] },
      export: { ok: true }
    }
  };
  const summary = await runFixture(result, null);
  assert.equal(summary.status, 'pass');
  assert.equal(summary.scanStopped, true);
  assert.equal(summary.findingsTotal, 1);
});

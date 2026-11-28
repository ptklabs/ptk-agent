'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const npmRoot = process.env.PTK_EXAMPLE_PACKAGE_ROOT
  ? path.resolve(process.env.PTK_EXAMPLE_PACKAGE_ROOT)
  : path.resolve(__dirname, '..');
const readExample = (relative) => fs.readFileSync(path.join(npmRoot, relative), 'utf8');

test('public framework examples request settled Stop before reporting results', () => {
  for (const file of [
    'frameworks/playwright/examples/juice-shop-with-ptk.mjs',
    'frameworks/selenium/examples/juice-shop-selenium.cjs',
    'frameworks/puppeteer/examples/juice-shop-with-ptk.cjs'
  ]) {
    const source = readExample(file);
    assert.match(source, /stop:\s*\{\s*wait:\s*true\s*\}/, file);
    assert.match(source, /PTK report:.*report\.json/, file);
  }
  const cypress = readExample('frameworks/cypress/examples/juice-shop.cy.js');
  assert.match(cypress, /ptkEndSession\(\{\s*wait:\s*true/);
  assert.match(cypress, /ptkGetFindings\(500\)/);
  assert.match(cypress, /ptkWriteExampleResults/);
});

test('Cypress example task writes a redacted settled report and findings', () => {
  const configFile = path.join(npmRoot, 'frameworks/cypress/examples/cypress.config.js');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ptk-public-cypress-example-'));
  const originalLoad = Module._load;
  let config;
  try {
    Module._load = function loadWithExampleStubs(request, parent, isMain) {
      if (parent && parent.filename === configFile) {
        if (request === 'cypress') return { defineConfig: (value) => value };
        if (request === '..') return { setupPtkCypress() {} };
        if (request === 'http') {
          return { createServer: () => ({ listen() {}, close() {} }) };
        }
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    config = require(configFile);
  } finally {
    Module._load = originalLoad;
  }

  try {
    const handlers = {};
    config.e2e.setupNodeEvents((event, handler) => { handlers[event] = handler; }, {
      baseUrl: 'http://localhost:3001',
      env: { PTK_ARTIFACTS_DIR: tempRoot }
    });
    const files = handlers.task.ptkWriteExampleResults({
      project: 'example',
      engines: ['SAST'],
      result: {
        ok: true,
        scanStarted: true,
        sessionStopped: true,
        session: { sessionId: 'owned-session' },
        stop: { status: 'completed' },
        afterStop: {
          findings: { ok: true, findings: [{ engine: 'SAST', severity: 'High', Authorization: 'private-value' }] },
          stats: { findingsCount: 1 }
        }
      }
    });
    assert.equal(files.length, 2);
    const report = JSON.parse(fs.readFileSync(path.join(tempRoot, 'example/report.json'), 'utf8'));
    const findings = JSON.parse(fs.readFileSync(path.join(tempRoot, 'example/findings.json'), 'utf8'));
    assert.equal(report.sessionStopped, true);
    assert.equal(report.status, 'completed');
    assert.equal(report.findings.count, 1);
    assert.equal(findings.findingsCount, 1);
    assert.equal(findings.findings[0].Authorization, '[redacted]');
    assert.equal(JSON.stringify(findings).includes('private-value'), false);
    handlers['after:run']();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createPtkBridge, REQUIRED_CAPABILITIES, withPtkScan } = require('../../../../browser/src/index.cjs');

function createMockPage() {
  return {
    url: 'about:blank',
    gotoCalls: [],
    async goto(url) {
      this.url = url;
      this.gotoCalls.push(url);
    },
    async evaluate(fn) {
      const source = typeof fn === 'function' ? fn.toString() : String(fn || '');
      if (source.includes('window.location')) return this.url;
      return null;
    }
  };
}

function createMockBridge() {
  const calls = {
    waitReady: 0,
    startSession: 0,
    endSession: 0,
    getFindings: 0,
    getStats: 0
  };
  return {
    calls,
    async waitReady() {
      calls.waitReady += 1;
      return { ok: true };
    },
    async startSession(options = {}) {
      calls.startSession += 1;
      return {
        ok: true,
        sessionId: 'session-1',
        engines: options.engines || ['DAST']
      };
    },
    async endSession(options = {}) {
      calls.endSession += 1;
      return {
        ok: true,
        status: options.wait ? 'completed' : 'stopped',
        sessionId: options.sessionId
      };
    },
    async getFindings() {
      calls.getFindings += 1;
      return { ok: true, findings: [] };
    },
    async getStats() {
      calls.getStats += 1;
      return { ok: true, findingsCount: 0 };
    },
    async call() {
      return { ok: true };
    }
  };
}

test('withPtkScan deferred mode starts scan only when startPtkScan is called', async () => {
  const page = createMockPage();
  const bridge = createMockBridge();

  const result = await withPtkScan(page, {
    deferStart: true,
    bridge,
    engines: ['DAST', 'IAST'],
    stop: { wait: false },
    collect: { beforeStop: true }
  }, async ({ startPtkScan }) => {
    assert.equal(bridge.calls.startSession, 0);
    await page.goto('https://example.test/');
    const first = await startPtkScan();
    const second = await startPtkScan();
    assert.equal(first.session, second.session);
  });

  assert.equal(result.ok, true);
  assert.equal(result.deferred, true);
  assert.equal(result.scanStarted, true);
  assert.equal(result.scanStartUrl, 'https://example.test/');
  assert.equal(result.sessionStarted, true);
  assert.equal(result.sessionStopped, true);
  assert.equal(bridge.calls.waitReady, 1);
  assert.equal(bridge.calls.startSession, 1);
  assert.equal(bridge.calls.endSession, 1);
  assert.equal(page.gotoCalls.length, 1);
});

test('withPtkScan deferred mode reports PTK_SCAN_NOT_STARTED when callback never starts', async () => {
  const page = createMockPage();
  const bridge = createMockBridge();

  const result = await withPtkScan(page, {
    deferStart: true,
    bridge,
    throwOnError: false
  }, async () => {
    await page.goto('https://example.test/');
  });

  assert.equal(result.ok, false);
  assert.equal(result.deferred, true);
  assert.equal(result.scanStarted, false);
  assert.equal(result.sessionStarted, false);
  assert.equal(result.sessionStopped, false);
  assert.equal(result.error.code, 'PTK_SCAN_NOT_STARTED');
  assert.equal(bridge.calls.waitReady, 0);
  assert.equal(bridge.calls.startSession, 0);
  assert.equal(bridge.calls.endSession, 0);
});

test('withPtkScan navigates to the bootstrap page before starting the normal page bridge session', async () => {
  const page = createMockPage();
  const bridge = createMockBridge();
  const order = [];
  page.goto = async function goto(url) {
    order.push(`goto:${url}`);
    this.url = url;
    this.gotoCalls.push(url);
  };
  const originalWaitReady = bridge.waitReady;
  bridge.waitReady = async () => {
    order.push('waitReady');
    return originalWaitReady();
  };

  const result = await withPtkScan(page, {
    bridge,
    bootstrapUrl: 'https://example.test/scoped/',
    engines: ['IAST'],
    stop: { wait: false }
  }, async () => null);

  assert.equal(result.ok, true);
  assert.deepEqual(order.slice(0, 2), [
    'goto:https://example.test/scoped/',
    'waitReady'
  ]);
});

function createWaitedStopPage(readProgress) {
  const calls = [];
  let completed = false;
  const page = {
    calls,
    async evaluate(fn, request) {
      if (!request) {
        if (fn.toString().includes('window.location')) return 'https://example.test/';
        return { ok: true, capabilities: REQUIRED_CAPABILITIES, automationEnabled: true };
      }
      const { bridgeMethod, bridgeOptions } = request;
      calls.push([bridgeMethod, bridgeOptions, completed]);
      switch (bridgeMethod) {
        case 'startSession':
          return { ok: true, sessionId: 'owned-session' };
        case 'endSession':
          return {};
        case 'getSessionProgress': {
          const status = await readProgress();
          completed = status?.sessionId === 'owned-session' && status.status === 'completed';
          return status;
        }
        case 'exportScan':
          return { ok: completed };
        default:
          throw new Error(`Unexpected bridge method: ${bridgeMethod}`);
      }
    }
  };
  return page;
}

test('waited Stop ignores an empty acknowledgement and foreign terminal status before after-Stop export', async () => {
  const replies = [
    { ok: true, sessionId: 'owned-session', status: 'running' },
    { ok: true, sessionId: 'other-session', status: 'completed' },
    { ok: true, sessionId: 'owned-session', status: 'completed', completionStatus: 'completed', releaseStatus: 'clean' }
  ];
  const page = createWaitedStopPage(() => replies.shift());
  const bridge = createPtkBridge(page);
  const result = await withPtkScan(page, {
    bridge,
    engines: ['SAST'],
    stop: { wait: true, stopTimeoutMs: 2000 },
    collect: { export: true, beforeStop: false, afterStop: false },
    throwOnError: false
  }, async () => {});

  assert.equal(result.sessionStopped, true);
  assert.equal(result.stop.sessionId, 'owned-session');
  assert.equal(result.stop.status, 'completed');
  assert.equal(result.afterStop.export.ok, true);
  assert.equal(bridge.sessionId, null);
  const stopIndex = page.calls.findIndex(([name]) => name === 'endSession');
  assert.deepEqual(page.calls.slice(stopIndex).map(([name, options, completed]) => [name, options.sessionId, completed]), [
    ['endSession', 'owned-session', false],
    ['getSessionProgress', 'owned-session', false],
    ['getSessionProgress', 'owned-session', false],
    ['getSessionProgress', 'owned-session', false],
    ['exportScan', 'owned-session', true]
  ]);
  assert.equal(page.calls[stopIndex][1].wait, true);
});

test('unconfirmed waited Stop keeps the session ID and skips after-Stop collection', async () => {
  const page = createWaitedStopPage(() => new Promise(() => {}));
  const bridge = createPtkBridge(page);
  const result = await withPtkScan(page, {
    bridge,
    engines: ['SAST'],
    stop: { wait: true, stopTimeoutMs: 250 },
    collect: { export: true, beforeStop: false, afterStop: true },
    throwOnError: false
  }, async () => {});

  assert.equal(result.ok, false);
  assert.equal(result.stopError.code, 'PTK_STOP_UNCONFIRMED');
  assert.equal(result.sessionStopped, false);
  assert.equal(result.afterStop, null);
  assert.equal(bridge.sessionId, 'owned-session');
  const stopIndex = page.calls.findIndex(([name]) => name === 'endSession');
  assert.deepEqual(page.calls.slice(stopIndex).map(([name]) => name), ['endSession', 'getSessionProgress']);
});

test('same-session incomplete Stop fails while non-waited Stop keeps acknowledgement semantics', async () => {
  const page = createWaitedStopPage(() => ({
    ok: true,
    sessionId: 'owned-session',
    status: 'cancelled',
    completionStatus: 'engine_incomplete'
  }));
  const bridge = createPtkBridge(page);
  await bridge.startSession({ engines: ['SAST'] });
  await assert.rejects(bridge.endSession({ wait: true, stopTimeoutMs: 2000 }), { code: 'PTK_STOP_FAILED' });
  assert.equal(bridge.sessionId, 'owned-session');

  const requestsBefore = page.calls.length;
  assert.deepEqual(await bridge.endSession({ wait: false }), { ok: true });
  assert.equal(page.calls.length, requestsBefore + 1);
  assert.equal(page.calls.at(-1)[1].wait, false);
  assert.equal(bridge.sessionId, 'owned-session');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PTKBridge, PtkBridgeError } = require('../../../../browser/src/ptkBridge.cjs');
const { withPtkScan } = require('../../../../browser/src/index.cjs');

const partial = {
  ok: true,
  sessionId: 'owned-session',
  status: 'completed',
  completionStatus: 'engine_incomplete',
  releaseStatus: 'incomplete',
  stopRequestedAt: '2026-11-27T10:00:00.000Z',
  finishedAt: '2026-11-27T10:01:00.000Z',
  finalSummary: { status: 'engine_incomplete' }
};

test('waited SDK Stop rejects an incomplete physical terminal with exact progress attached', async () => {
  const bridge = new PTKBridge({ evaluate: async () => null });
  bridge.sessionId = partial.sessionId;
  bridge.call = async method => method === 'endSession'
    ? { ok: true, sessionId: partial.sessionId, status: 'stopping' }
    : partial;
  await assert.rejects(bridge.endSession({ wait: true, sessionId: partial.sessionId }), error => {
    assert.equal(error.code, 'PTK_STOP_FAILED');
    assert.deepEqual(error.details, partial);
    return true;
  });
  assert.equal(bridge.sessionId, partial.sessionId);
});

test('scan wrapper exports an exact physical partial Stop and still fails the scan', async () => {
  let exports = 0;
  const bridge = {
    sessionId: partial.sessionId,
    async waitReady() {},
    async startSession() { return { ok: true, sessionId: partial.sessionId }; },
    async endSession() {
      throw new PtkBridgeError('partial Stop', 'PTK_STOP_FAILED', partial);
    },
    async getSessionProgress() { return partial; },
    async getFindings() { return { ok: true, findings: [] }; },
    async exportScan() { exports += 1; return { ok: true, sessionId: partial.sessionId }; },
    async getStats() { return { ok: true }; },
    call() {}
  };
  const result = await withPtkScan({}, {
    bridge, stop: { wait: true }, throwOnError: false,
    collect: { beforeStop: false, afterStop: { findings: true }, export: true }
  }, async () => {});
  assert.equal(result.ok, false);
  assert.equal(result.stopError.code, 'PTK_STOP_FAILED');
  assert.equal(result.sessionStopped, true);
  assert.equal(result.afterStop.export.ok, true);
  assert.ok(exports >= 1);
});

test('foreign or unverified partial Stop cannot trigger after-Stop export', async () => {
  for (const details of [{ ...partial, sessionId: 'foreign' },
    { ...partial, finishedAt: null }]) {
    let exports = 0;
    const bridge = {
      async waitReady() {},
      async startSession() { return { ok: true, sessionId: partial.sessionId }; },
      async endSession() { throw new PtkBridgeError('unverified', 'PTK_STOP_FAILED', details); },
      async exportScan() { exports += 1; return { ok: true }; },
      call() {}
    };
    const result = await withPtkScan({}, {
      bridge, stop: { wait: true }, throwOnError: false,
      collect: { beforeStop: false, afterStop: { findings: true }, export: true }
    }, async () => {});
    assert.equal(result.ok, false);
    assert.equal(result.sessionStopped, false);
    assert.equal(result.afterStop, null);
    assert.equal(exports, 1, 'only the existing before-Stop export is allowed');
  }
});

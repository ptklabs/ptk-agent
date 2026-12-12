'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { primeOwnedSastCache, releaseOwnedSastCache } = require('../../../src/browser/sastCachePrime.cjs');

function fixture({ failAt = null, returnedSession = 'original-session', returnedStatus = 'running' } = {}) {
  const events = [];
  const page = {
    async reload(options) {
      events.push(['reload', options]);
      if (failAt === 'reload') throw new Error('reload failed');
    }
  };
  const cdp = {
    async send(method, params) {
      events.push(['cdp', method, params]);
      if (method === failAt) throw new Error(`${method} failed`);
    },
    async detach() { events.push(['detach']); }
  };
  const browserContext = {
    async newCDPSession(target) {
      assert.equal(target, page);
      events.push(['attach']);
      if (failAt === 'attach') throw new Error('attach failed');
      return cdp;
    }
  };
  const readStatus = async (target, options) => {
    assert.equal(target, page);
    events.push(['status', options]);
    return { ok: failAt !== 'status', status: { sessionId: returnedSession, status: returnedStatus, engines: { DAST: { status: 'running' }, SAST: { status: 'running' } } } };
  };
  return { page, browserContext, readStatus, events };
}

test('owned SAST priming keeps Network enabled, reloads the same tab, and checks the exact session', async () => {
  const f = fixture();
  const result = await primeOwnedSastCache({
    ...f, ownedTemporaryProfile: true, selectedEngines: ['DAST', 'SAST'],
    sessionId: 'original-session', reloadTimeoutMs: 30000, statusTimeoutMs: 10000
  });
  assert.deepEqual(result, { status: 'ready', reason: null });
  assert.deepEqual(f.events.map(event => event[0] === 'cdp' ? event[1] : event[0]),
    ['attach', 'Network.enable', 'Network.setCacheDisabled', 'reload', 'status']);
  assert.deepEqual(f.events[2][2], { cacheDisabled: true });
  assert.deepEqual(f.events[4][1].statusOptions, { sessionId: 'original-session' });
  assert.equal(f.events[4][1].requireSessionStatus, true);
  assert.equal(f.events.some(event => event[0] === 'detach'), false);
  await releaseOwnedSastCache(f.page);
  assert.equal(f.events.at(-1)[0], 'detach');
});

test('priming does not touch no-SAST, borrowed, or configured-profile sessions', async () => {
  for (const options of [
    { ownedTemporaryProfile: true, selectedEngines: ['DAST'] },
    { ownedTemporaryProfile: false, selectedEngines: ['SAST'] }
  ]) {
    const f = fixture();
    const result = await primeOwnedSastCache({ ...f, ...options, sessionId: 'original-session' });
    assert.equal(result.status, 'skipped');
    assert.deepEqual(f.events, []);
  }
});

test('failed setup or reload detaches and reports a failed prime without hiding Start', async () => {
  for (const failAt of ['attach', 'Network.enable', 'Network.setCacheDisabled', 'reload', 'status']) {
    const f = fixture({ failAt });
    const result = await primeOwnedSastCache({
      ...f, ownedTemporaryProfile: true, selectedEngines: ['SAST'], sessionId: 'original-session'
    });
    assert.equal(result.status, 'failed', failAt);
    assert.equal(result.reason, `sast_cache_prime_${failAt === 'Network.enable' || failAt === 'Network.setCacheDisabled' ? 'cdp_setup' : failAt}_failed`, failAt);
    if (failAt !== 'attach') assert.equal(f.events.at(-1)[0], 'detach', failAt);
  }
});

test('a mismatched session cannot qualify the prime and releases the extra CDP session', async () => {
  const f = fixture({ returnedSession: 'other-session' });
  const result = await primeOwnedSastCache({
    ...f, ownedTemporaryProfile: true, selectedEngines: ['SAST'], sessionId: 'original-session'
  });
  assert.deepEqual(result, { status: 'failed', reason: 'sast_cache_prime_session_mismatch' });
  assert.equal(f.events.at(-1)[0], 'detach');
});

test('priming requires every selected engine in the exact-session status', async () => {
  const f = fixture();
  const result = await primeOwnedSastCache({
    ...f, ownedTemporaryProfile: true, selectedEngines: ['DAST', 'IAST', 'SAST'],
    sessionId: 'original-session'
  });
  assert.deepEqual(result, { status: 'failed', reason: 'sast_cache_prime_engine_missing_failed' });
  assert.equal(f.events.at(-1)[0], 'detach');
});

test('a stopped exact session cannot qualify the prime', async () => {
  const f = fixture({ returnedStatus: 'completed' });
  const result = await primeOwnedSastCache({
    ...f, ownedTemporaryProfile: true, selectedEngines: ['SAST'], sessionId: 'original-session'
  });
  assert.deepEqual(result, { status: 'failed', reason: 'sast_cache_prime_session_inactive_failed' });
  assert.equal(f.events.at(-1)[0], 'detach');
});

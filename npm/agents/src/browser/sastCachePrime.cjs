'use strict';

const heldSessions = new WeakMap();

function statusValue(reply) {
  let value = reply && reply.status;
  if (value && value.invocation) value = value.invocation.value;
  if (value && value.value) value = value.value;
  if (value && value.status && typeof value.status === 'object') value = value.status;
  return value;
}

async function primeOwnedSastCache({ page, browserContext, ownedTemporaryProfile = false,
  selectedEngines = [], sessionId, reloadTimeoutMs = 30000, statusTimeoutMs = 10000,
  readStatus = require('./ptkBridge.cjs').readPtkStatus } = {}) {
  if (!ownedTemporaryProfile || !selectedEngines.some(name => String(name).toUpperCase() === 'SAST')) {
    return { status: 'skipped', reason: null };
  }
  if (!sessionId || !page || !browserContext || typeof browserContext.newCDPSession !== 'function') {
    return { status: 'failed', reason: 'sast_cache_prime_owner_unavailable' };
  }
  let cdp = null;
  let stage = 'attach';
  try {
    cdp = await browserContext.newCDPSession(page);
    stage = 'cdp_setup';
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    stage = 'reload';
    await page.reload({ waitUntil: 'domcontentloaded', timeout: reloadTimeoutMs });
    stage = 'status';
    const reply = await readStatus(page, {
      statusOptions: { sessionId }, requireSessionStatus: true, timeoutMs: statusTimeoutMs
    });
    const value = statusValue(reply);
    if (!reply || reply.ok !== true) throw new Error('status unavailable');
    if (!value || value.sessionId !== sessionId) stage = 'session_mismatch';
    else if (value.status !== 'running') stage = 'session_inactive';
    else if (!value.engines || !selectedEngines.every(selected =>
      Object.keys(value.engines).some(name => name.toUpperCase() === String(selected).toUpperCase()))) stage = 'engine_missing';
    else {
      heldSessions.set(page, cdp);
      return { status: 'ready', reason: null };
    }
    throw new Error(stage);
  } catch (_) {
    if (cdp && typeof cdp.detach === 'function') await cdp.detach().catch(() => null);
    return { status: 'failed', reason: `sast_cache_prime_${stage}_failed`.replace('_session_mismatch_failed', '_session_mismatch') };
  }
}

async function releaseOwnedSastCache(page) {
  const cdp = page && heldSessions.get(page);
  if (!cdp) return;
  heldSessions.delete(page);
  await cdp.detach().catch(() => null);
}

module.exports = { primeOwnedSastCache, releaseOwnedSastCache };

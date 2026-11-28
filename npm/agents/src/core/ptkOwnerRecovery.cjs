'use strict';

const { isInScope, scopeFromConfig } = require('../browser/context.cjs');
const { readPtkStatus, waitForPtkBridge } = require('../browser/ptkBridge.cjs');

const attemptedByPage = new WeakMap();

async function runOwnerDeadlineTask(task, deadlineAtMs, now = Date.now) {
  const remainingMs = Number(deadlineAtMs) - now();
  if (!Number.isFinite(remainingMs) || remainingMs < 1) return { completed: false };
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(task).then(value => ({ completed: true, value }), error => ({ completed: true, error })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ completed: false }), remainingMs) })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function classifyExactOwnerStatus(read, sessionId, expectedEngines = []) {
  const status = read?.status;
  if (read?.ok !== true || !status || typeof status !== 'object') {
    return { ok: false, reason: read?.reason || 'owner_status_unavailable' };
  }
  if (!sessionId || status.sessionId !== sessionId) {
    return { ok: false, reason: 'ptk_status_session_mismatch' };
  }
  const engines = status.engines;
  if (!engines || typeof engines !== 'object' || Array.isArray(engines)
    || expectedEngines.some(name => !Object.keys(engines).some(key => key.toUpperCase() === String(name).toUpperCase()))) {
    return { ok: false, reason: 'owner_engine_status_unverified' };
  }
  const state = String(status.status || '').toLowerCase();
  if (state === 'completed') return { ok: true, state: 'completed', read };
  if (state === 'stopping' || status.stopRequestedAt) return { ok: true, state: 'stopping', read };
  if (state === 'running') return { ok: true, state: 'running', read };
  return { ok: false, reason: `owner_status_unverified:${state || 'missing'}` };
}

async function recoverExactOwnerStatus({
  page,
  config = {},
  sessionId,
  expectedEngines = [],
  deadlineAtMs,
  readStatus = readPtkStatus,
  waitBridge = waitForPtkBridge,
  now = Date.now
} = {}) {
  if (!page || typeof page !== 'object' || !sessionId) {
    return { ok: false, reason: 'owner_recovery_missing_identity' };
  }
  let attempted = attemptedByPage.get(page);
  if (!attempted) {
    attempted = new Set();
    attemptedByPage.set(page, attempted);
  }
  if (attempted.has(sessionId)) return { ok: false, reason: 'owner_recovery_already_attempted' };
  attempted.add(sessionId);

  const remaining = () => Math.max(0, Number(deadlineAtMs) - now());
  if (!Number.isFinite(Number(deadlineAtMs)) || remaining() < 1) {
    return { ok: false, reason: 'owner_recovery_deadline_expired' };
  }
  if (typeof page.isClosed === 'function' && page.isClosed()) {
    return { ok: false, reason: 'owner_tab_closed' };
  }
  const scope = scopeFromConfig(config);
  const currentUrl = typeof page.url === 'function' ? page.url() : '';
  if (!scope || !isInScope(currentUrl, scope)) {
    return { ok: false, reason: 'owner_document_out_of_scope' };
  }

  const readExact = async (bridge = null) => {
    if (remaining() < 1) return { ok: false, reason: 'owner_recovery_deadline_expired' };
    const timeoutMs = Math.min(5000, remaining());
    const observed = await runOwnerDeadlineTask(() => readStatus(page, {
      ...(config.ptk || {}),
      ...(bridge ? { bridge } : {}),
      timeoutMs,
      lowLevelTimeoutMs: Math.min(1000, timeoutMs),
      requireSessionStatus: true,
      statusOptions: { sessionId, sessionScope: 'current-tab' }
    }), deadlineAtMs, now);
    if (!observed.completed) return { ok: false, reason: 'owner_recovery_deadline_expired' };
    const read = observed.error
      ? { ok: false, reason: observed.error?.message || 'owner_status_unavailable' }
      : observed.value;
    return classifyExactOwnerStatus(read, sessionId, expectedEngines);
  };

  if (typeof page.waitForLoadState === 'function') {
    if (remaining() > 0) {
      await page.waitForLoadState('domcontentloaded', { timeout: Math.max(1, Math.min(5000, remaining())) }).catch(() => {});
    }
  }
  let result = await readExact();
  if (result.ok) return { ...result, reloaded: false, deadlineAtMs };
  if (result.reason === 'ptk_status_session_mismatch'
    || result.reason === 'owner_engine_status_unverified'
    || String(result.reason || '').startsWith('owner_status_unverified:')) return result;
  if (remaining() < 1 || typeof page.reload !== 'function') {
    return { ok: false, reason: result.reason || 'owner_rearm_failed' };
  }

  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: Math.max(1, Math.min(5000, remaining())) });
  } catch (error) {
    return { ok: false, reason: 'owner_rearm_failed', detail: error?.message || null };
  }
  if (typeof page.isClosed === 'function' && page.isClosed()) {
    return { ok: false, reason: 'owner_tab_closed' };
  }
  if (!isInScope(typeof page.url === 'function' ? page.url() : '', scope)) {
    return { ok: false, reason: 'owner_document_out_of_scope' };
  }
  const bridgeReady = await runOwnerDeadlineTask(() => waitBridge(page, {
    ...(config.ptk || {}),
    timeoutMs: Math.max(1, Math.min(5000, remaining())),
    probeMetadata: false
  }), deadlineAtMs, now);
  if (!bridgeReady.completed) return { ok: false, reason: 'owner_recovery_deadline_expired', reloaded: true };
  if (bridgeReady.error) return { ok: false, reason: 'owner_rearm_failed', reloaded: true,
    detail: bridgeReady.error.message || null };
  if (!bridgeReady.value?.available) return { ok: false,
    reason: bridgeReady.value?.reason || 'owner_rearm_failed', reloaded: true };
  result = await readExact(bridgeReady.value);
  return result.ok
    ? { ...result, reloaded: true, deadlineAtMs }
    : { ok: false, reason: result.reason || 'owner_rearm_failed', reloaded: true };
}

module.exports = { classifyExactOwnerStatus, recoverExactOwnerStatus, runOwnerDeadlineTask };

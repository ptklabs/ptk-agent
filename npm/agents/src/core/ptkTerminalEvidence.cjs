'use strict';

const ENGINE_NAMES = new Set(['DAST', 'IAST', 'SAST', 'SCA']);
const INCOMPLETE_STATES = new Set(['partial', 'engine_incomplete', 'publisher_incomplete', 'incomplete']);

function unwrapStatus(read) {
  if (!read || typeof read !== 'object') return null;
  if (read.status && typeof read.status === 'object' && read.status.engines) return read.status;
  if (read.value && typeof read.value === 'object') return unwrapStatus(read.value);
  if (read.invocation && typeof read.invocation === 'object') return unwrapStatus(read.invocation.value || read.invocation);
  return read.engines && typeof read.engines === 'object' ? read : null;
}

function safeState(value, allowed) {
  const state = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return allowed.includes(state) ? state : state ? 'other' : null;
}

function numberOrNull(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function usableSessionId(value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) return false;
  const marker = value.replace(/^[\[({<]\s*/, '').replace(/\s*[\])}>]$/, '').trim().toLowerCase();
  if (/^(?:redacted|masked|hidden|removed|omitted|unknown|none|null|undefined|n\/a)(?:\s*[:_].*)?$/.test(marker)) {
    return false;
  }
  return !/^[*•●#]+$/.test(value);
}

function engineState(sources, key, allowed, failed = [], active = []) {
  const states = sources.map(source => safeState(source[key], allowed)).filter(Boolean);
  return states.find(state => failed.includes(state))
    || states.find(state => active.includes(state))
    || states[0] || null;
}

function emptyObservation(source = 'none', identity = 'unverified', selectedEngines = 'unverified') {
  return {
    schemaVersion: 'ptk-agent-v2-terminal-evidence',
    source,
    identity,
    selectedEngines,
    physicalShutdown: 'unverified',
    nativeCompletion: 'unverified',
    primaryFailure: null,
    engines: {}
  };
}

function chooseRead(finalStatus, stopStatus) {
  // A readable later status is authoritative, including a wrong-session or
  // incomplete result. Never replace it with an earlier clean observation.
  if (finalStatus?.ok === true && unwrapStatus(finalStatus)) {
    return { source: 'final-reconciliation', read: finalStatus };
  }
  if (stopStatus?.latest?.ok === true && unwrapStatus(stopStatus.latest)) {
    return { source: 'stop-wait', read: stopStatus.latest };
  }
  return { source: 'none', read: null };
}

function classifyTerminalPtkEvidence({ expectedSessionId, selectedEngines = [], stopAccepted = false,
  finalStatus = null, stopStatus = null } = {}) {
  const { source, read } = chooseRead(finalStatus, stopStatus);
  if (!read) return emptyObservation();
  const native = unwrapStatus(read);
  const identity = !usableSessionId(expectedSessionId) || !usableSessionId(native?.sessionId) ? 'unverified'
    : native.sessionId === expectedSessionId ? 'matched' : 'mismatched';
  const requestedRaw = Array.isArray(selectedEngines)
    ? selectedEngines.map(name => String(name || '').trim().toUpperCase()) : [];
  const requested = [...new Set(requestedRaw)];
  const knownSelection = requested.length > 0 && requested.every(name => ENGINE_NAMES.has(name));
  const nativeEngines = native?.engines && typeof native.engines === 'object' && !Array.isArray(native.engines)
    ? native.engines : {};
  const entries = Object.entries(nativeEngines);
  const matches = requested.map(name => entries.filter(([actual]) => actual.toUpperCase() === name));
  const selected = matches.map(items => items[0]);
  const selectedState = knownSelection && matches.every(items => items.length === 1) ? 'present'
    : requested.length ? 'missing' : 'unverified';
  const observation = emptyObservation(source, identity, selectedState);
  if (identity !== 'matched' || selectedState !== 'present' || stopAccepted !== true
    || native.status !== 'completed' || native.ok === false || native.error) return observation;

  let anyRunning = false;
  let allStopped = true;
  let allSettled = true;
  let anyPartial = INCOMPLETE_STATES.has(String(native.completionStatus || '').toLowerCase())
    || native.releaseStatus === 'incomplete';
  for (let index = 0; index < requested.length; index += 1) {
    const name = requested[index];
    const engine = selected[index][1];
    if (!engine || typeof engine !== 'object') return emptyObservation(source, identity, 'missing');
    const sources = [engine, engine.runtime, engine.progress].filter(value =>
      value && typeof value === 'object' && !Array.isArray(value));
    const status = safeState(engine.status, ['running', 'stopping', 'stopped', 'completed', 'idle', 'error', 'cancelled']);
    const collectionState = engineState(sources, 'collectionState',
      ['completed', 'complete', 'collection_failed', 'waiting_for_page_activity', 'collection_pending', 'collecting', 'payload_received', 'idle'],
      ['collection_failed'], ['waiting_for_page_activity', 'collection_pending', 'collecting', 'payload_received']);
    const analysisState = engineState(sources, 'analysisState',
      ['complete', 'completed', 'error', 'analysis_running', 'analyzing', 'waiting', 'idle'],
      ['error'], ['analysis_running', 'analyzing']);
    const completionStatus = engineState(sources, 'completionStatus',
      ['completed', 'complete', 'partial', 'incomplete'], ['partial', 'incomplete']);
    const active = ['running', 'stopping'].includes(status)
      || ['waiting_for_page_activity', 'collection_pending', 'collecting', 'payload_received'].includes(collectionState)
      || ['analysis_running', 'analyzing'].includes(analysisState)
      || sources.some(source => source.isRunning === true || source.isSessionRunning === true
        || source.isAnalysisRunning === true);
    const stopped = status === 'stopped' && engine.isRunning === false && !active;
    const running = active;
    if (!stopped) allStopped = false;
    if (running) anyRunning = true;
    const partial = INCOMPLETE_STATES.has(completionStatus) || collectionState === 'collection_failed'
      || analysisState === 'error' || status === 'error' || sources.some(source => Boolean(source.error));
    if (partial) anyPartial = true;
    if (active || partial || !['stopped', 'completed', 'idle'].includes(status) || engine.isRunning !== false) {
      allSettled = false;
    }
    observation.engines[name] = {
      shutdown: stopped ? 'stopped' : running ? 'running' : 'unverified',
      completion: partial ? 'partial' : 'unverified',
      status,
      collectionState,
      analysisState,
      completionStatus,
      completedFiles: numberOrNull(engine.completedFiles),
      totalFiles: numberOrNull(engine.totalFiles),
      completedModules: numberOrNull(engine.completedModules),
      totalModules: numberOrNull(engine.totalModules)
    };
  }
  observation.physicalShutdown = allStopped ? 'observed_stopped' : anyRunning ? 'not_stopped' : 'unverified';
  const nativeComplete = ['completed', 'complete'].includes(String(native.completionStatus || '').toLowerCase())
    && native.releaseStatus !== 'incomplete';
  observation.nativeCompletion = anyPartial ? 'partial' : allSettled && nativeComplete ? 'completed' : 'unverified';
  if (observation.nativeCompletion === 'completed') {
    for (const engine of Object.values(observation.engines)) engine.completion = 'completed';
  }
  observation.primaryFailure = observation.engines.SAST?.collectionState === 'collection_failed'
    ? 'sast_collection_incomplete'
    : anyPartial ? 'native_engine_incomplete'
      : anyRunning && nativeComplete ? 'native_terminal_conflict' : null;
  return observation;
}

module.exports = { classifyTerminalPtkEvidence };

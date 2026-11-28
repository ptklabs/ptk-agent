'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { validateVerification, prepareVerification, verifyInPage, runVerification } = require('../../../src/scenario/authVerification.cjs');
const { compileScenario, compileMarkdownScenario } = require('../../../src/scenario/scenarioCompiler.cjs');
const { runScenario } = require('../../../src/scenario/scenarioWorker.cjs');
const { orchestrateRun } = require('../../../src/core/orchestrator.cjs');
const path = require('node:path');
const base = 'http://127.0.0.1:31999';
const json = { kind: 'http-json', url: '/me', status: 200, pointer: '/user', identity: 'username' };
const dom = { kind: 'dom', selector: '#identity', identity: 'username' };
const profile = { username: 'fixture@example.test', password: 'synthetic-secret' };

function scenario(verification = json) {
  return { version: 'ptk-scenario-v3', steps: [
    { id: 'login', type: 'auth', verification, success: { authState: 'authenticated' } },
    { id: 'next', type: 'assert-state', success: { completed: true } }
  ] };
}

test('v3 preserves required verification; v2 and Markdown stay v2', () => {
  assert.deepEqual(compileScenario(scenario()).scenario.steps[0].verification, json);
  assert.equal(compileMarkdownScenario('1. Login with credentials').scenario.version, 'ptk-scenario-v2');
  const old = scenario(); old.version = 'ptk-scenario-v2';
  assert.throws(() => compileScenario(old), /v3 auth/);
});

test('v3 cannot omit verification, repeat login, or continue after failed auth', () => {
  for (const patch of [{ verification: undefined }, { retry: { maxAttempts: 2 } }, { failureBehavior: 'continue' }, { failureBehavior: 'defer' }]) {
    const value = scenario(); Object.assign(value.steps[0], patch);
    assert.throws(() => compileScenario(value));
  }
});

test('validation rejects unsupported fields, malformed pointers, unbounded or empty checks', () => {
  for (const patch of [{ headers: {} }, { pointer: '/~x' }, { pointer: '/a'.repeat(17) }, { timeoutMs: 60001 }, { timeoutMs: '100' }, { equals: 'also supplied' }]) {
    assert.ok(validateVerification({ ...json, ...patch }).length);
  }
  for (const equals of ['', '  ', Infinity, {}, 'a'.repeat(257)]) {
    assert.ok(validateVerification({ ...json, identity: undefined, equals }).length);
  }
  assert.deepEqual(validateVerification({ kind: 'http-json', url: '/flag', status: 200, pointer: '', equals: false }), []);
});

test('preparation rejects foreign origins, URL credentials, fragments and missing identity', () => {
  for (const url of ['https://outside.invalid/me', 'http://user:pass@127.0.0.1:31999/me', '/me#fragment', 'javascript:alert(1)']) {
    assert.equal(prepareVerification({ ...json, url }, base, profile).ok, false);
  }
  assert.equal(prepareVerification(json, base, {}).code, 'auth_verification_identity_missing');
  assert.equal(prepareVerification(json, base, profile).spec.expected, profile.username);
});

test('verification uses the same active-persona and email-alias resolver as form filling', () => {
  const selected = { username: 'root', activePersonaId: 'buyer', personas: [
    { id: 'other', credentials: { username: 'wrong' } },
    { id: 'buyer', credentials: { username: 'selected' } }
  ] };
  assert.equal(prepareVerification(json, base, selected).spec.expected, 'selected');
  assert.equal(prepareVerification(json, base, { values: { email: 'alias@example.test' } }).spec.expected, 'alias@example.test');
  assert.equal(prepareVerification(json, base, { username: '  ' }).ok, false);
});

async function httpCheck(body, { verification = json, status = 200, error = false } = {}) {
  const prepared = prepareVerification(verification, base, profile);
  let requests = 0;
  const context = vm.createContext({
    URL, AbortController, TextDecoder, setTimeout, clearTimeout,
    location: { origin: base },
    fetch: async (url, options) => {
      requests++;
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.mode, 'same-origin');
      assert.equal(options.method, 'GET');
      if (error) throw new Error('sensitive-server-details');
      const response = new Response(body, { status });
      Object.defineProperty(response, 'url', { value: `${base}/me` });
      return response;
    },
    input: { spec: prepared.spec, timeoutMs: 1000 }
  });
  const result = await vm.runInContext(`(${verifyInPage.toString()})(input)`, context);
  assert.equal(requests, 1);
  assert.doesNotMatch(JSON.stringify(result), /fixture@|synthetic|sensitive-server/);
  return result;
}

test('JSON exact identity positive; wrong identity and anonymous 200 fail', async () => {
  assert.equal((await httpCheck(JSON.stringify({ user: profile.username }))).ok, true);
  assert.equal((await httpCheck('{"user":"other"}')).code, 'auth_verification_mismatch');
  assert.equal((await httpCheck('{}')).ok, false);
  assert.equal((await httpCheck('{"user":"fixture@example.test"}', { status: 401 })).code, 'auth_verification_status');
});

test('HTTP text works without identity API, and logged-out evidence vetoes marker', async () => {
  const verification = { kind: 'http-text', url: '/account', status: 200, equals: 'data-auth="yes"', loggedOutText: 'login failed' };
  assert.equal((await httpCheck('<main data-auth="yes">account</main>', { verification })).ok, true);
  assert.equal((await httpCheck('<main data-auth="yes">login failed</main>', { verification })).code, 'auth_verification_logged_out');
});

test('HTTP parse, oversized body and transport errors fail without leakage', async () => {
  assert.equal((await httpCheck('<html>Login</html>')).code, 'auth_verification_parse');
  assert.equal((await httpCheck('x'.repeat(65537))).code, 'auth_verification_oversized');
  assert.equal((await httpCheck('', { error: true })).code, 'auth_verification_request');
});

test('JSON pointer decoding is exact and cannot read inherited properties', async () => {
  assert.equal((await httpCheck('{"a/b":{"~name":"fixture@example.test"}}', { verification: { ...json, pointer: '/a~1b/~0name' } })).ok, true);
  assert.equal((await httpCheck('{}', { verification: { ...json, pointer: '/constructor' } })).ok, false);
});

test('expired/cancelled verifier never evaluates the page', async () => {
  const page = { evaluate() { throw new Error('should not evaluate'); } };
  const prepared = prepareVerification(dom, base, profile);
  assert.equal((await runVerification(page, prepared, { deadline: { remainingMs: () => 0 } })).code, 'auth_verification_timeout');
  assert.equal((await runVerification(page, prepared, { signal: AbortSignal.abort() })).code, 'auth_verification_cancelled');
});

async function workerCheck({ initial = 'login', verified = true, verification = json } = {}) {
  let submissions = 0, dependent = 0, marked = 0;
  let state = initial;
  const page = {
    async snapshot() { return { url: `${base}/${state}`, title: 'Fixture', links: [], actions: [],
      visibleText: state === 'login' ? 'Login' : 'My account Logout',
      forms: state === 'login' ? [{ id: 'login', method: 'post', action: '/login', selector: '#login', fields: [
        { name: 'email', type: 'email', selector: '[name=email]' }, { name: 'password', type: 'password', selector: '[name=password]' }
      ] }] : [] }; },
    on() {}, off() {},
    locator() { return {
      count: async () => 1,
      elementHandle: async () => ({
        evaluate: async (fn) => {
          if (fn.name === 'prepareForm') return { ok: true, action: `${base}/login` };
          submissions++; state = 'account';
          return { submitted: true, nativeNavigation: false };
        },
        dispose: async () => {}
      })
    }; },
    async evaluate(fn, input) {
      if (typeof input === 'string') return input === base;
      if (input?.spec) return input.preflight ? { ok: true } : { ok: verified, code: verified ? 'auth_verified' : 'auth_verification_mismatch' };
      return [];
    }
  };
  const result = await runScenario({ scenario: scenario(verification), page, profile,
    personaSession: { markAuthenticated() { marked++; } },
    config: { target: { baseUrl: base }, crawler: { maxRouteMs: 50, maxActionMs: 50, maxObservationMs: 1 } },
    observe: async () => ({ events: [] }),
    handlers: { next: async () => { dependent++; return { ok: true }; } }
  });
  assert.doesNotMatch(JSON.stringify(result.stepResults), /fixture@|synthetic-secret/);
  return { result, submissions, dependent, marked };
}

test('required verification success permits dependent step and marks persona once', async () => {
  const outcome = await workerCheck();
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.submissions, 1);
  assert.equal(outcome.dependent, 1);
  assert.equal(outcome.marked, 1);
});

test('required failure blocks dependent step and cannot resubmit or mark persona', async () => {
  for (const initial of ['login', 'account']) {
    const outcome = await workerCheck({ initial, verified: false });
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.submissions, initial === 'login' ? 1 : 0);
    assert.equal(outcome.dependent, 0);
    assert.equal(outcome.marked, 0);
  }
});

test('out-of-scope verification fails before any credential submission', async () => {
  const outcome = await workerCheck({ verification: { ...json, url: 'https://outside.invalid/me' } });
  assert.equal(outcome.result.ok, false);
  assert.equal(outcome.submissions, 0);
  assert.equal(outcome.dependent, 0);
});

for (const [file, required] of [['required-login', true], ['blocked-required-login', true], ['legacy-failed-contract', false]]) {
test(`global continueOnFailure: ${file}`, async () => {
  let navigations = 0;
  const snapshot = { url: base, title: 'Account', visibleText: 'My account Logout', links: [], forms: [], actions: [] };
  const page = {
    snapshot: async () => snapshot,
    collectDomSnapshot: async () => snapshot,
    goto: async () => { navigations++; return { status: () => 200 }; },
    evaluate: async (_fn, input) => typeof input === 'string' ? true : input?.preflight ? { ok: true } : { ok: false, code: 'auth_verification_mismatch' }
  };
  const result = await orchestrateRun({ page, config: {
    target: { baseUrl: base, scope: { include: [`${base}/**`], exclude: [] } },
    scenario: { enabled: true, file: path.resolve(__dirname, `../../fixtures/authentication/${file}.json`), continueOnFailure: true },
    profile, ptk: { enabled: false },
    crawler: { maxRoutes: 1, maxRouteMs: 50, maxActionMs: 50, maxObservationMs: 1, maxActionsPerRoute: 0 }
  } });
  assert.equal(result.scenario.ok, false);
  if (required) {
    assert.equal(result.status, 'scenario_failed');
    assert.equal(navigations, 0);
    assert.deepEqual(result.routes, []);
  } else {
    assert.equal(result.status, 'completed_with_scenario_failure');
    assert.ok(navigations > 0);
  }
});
}

// Contract doubles, not live engine/finding certification. Required auth must
// not bypass collection of the session started before the scenario.
for (const file of ['required-login', 'blocked-required-login', 'required-staged-login']) {
test(`failed required authentication finalizes its existing scan: ${file}`, async t => {
  const bridge = require('../../../src/browser/ptkBridge.cjs');
  const calls = [];
  const sessionId = 'auth-contract-session';
  let stopped = false;
  t.mock.method(bridge, 'startPtkScan', async () => {
    calls.push('start');
    return { available: true, started: true,
      bridge: { available: true, source: 'PTK_AGENT' },
      invocation: { value: { ok: true, sessionId, status: 'running' } } };
  });
  t.mock.method(bridge, 'exportPtkEvidence', async (_page, options) => {
    calls.push(stopped ? 'export-after-stop' : 'export-before-stop');
    assert.equal(options.exportOptions.sessionId, sessionId);
    assert.equal(options.exportOptions.includeSecrets, false);
    if (!stopped) return { available: true, exported: false, collected: false,
      reason: 'session_not_completed' };
    return { available: true, exported: true, collected: true,
      evidence: { status: { status: 'completed' }, findings: [], export: { findings: [] } }, findings: [] };
  });
  t.mock.method(bridge, 'stopPtkScan', async (_page, options) => {
    calls.push('stop');
    assert.equal(options.stopOptions.sessionId, sessionId);
    assert.equal(options.stopOptions.wait, false);
    stopped = true;
    return { available: true, stopped: true };
  });
  t.mock.method(bridge, 'readPtkStatus', async () => {
    calls.push('status');
    return { ok: true, status: { status: 'completed' } };
  });
  const snapshot = { url: base, title: 'Account', visibleText: 'My account Logout', links: [], forms: [], actions: [] };
  const page = {
    snapshot: async () => snapshot,
    collectDomSnapshot: async () => snapshot,
    goto: async () => { assert.fail('failed auth must not start crawling'); },
    evaluate: async (_fn, input) => {
      assert.equal(calls[0], 'start', 'scan must precede authentication');
      return typeof input === 'string' ? true : input?.preflight ? { ok: true }
        : { ok: false, code: 'auth_verification_mismatch' };
    }
  };
  const result = await orchestrateRun({ page, config: {
    target: { baseUrl: base, scope: { include: [`${base}/**`], exclude: [] } },
    scenario: { enabled: true, file: path.resolve(__dirname, `../../fixtures/authentication/${file}.json`), continueOnFailure: true },
    profile, ptk: { enabled: true, drainMode: 'off', exportDrainMs: 1 },
    crawler: { maxRoutes: 1, maxRouteMs: 50, maxActionMs: 50, maxObservationMs: 1, maxActionsPerRoute: 0 }
  } });
  assert.equal(result.status, 'scenario_failed');
  assert.deepEqual(result.routes, []);
  assert.equal(result.coverage.ptk.exported, true);
  // Retry count is not the auth-finalization contract: the 1ms observation
  // budget may expire before an optional retry under concurrent unit load.
  // Retain exact lifecycle order and multiplicity for every non-retry action.
  const ordered = calls.filter((call, i) => call !== 'export-before-stop' || calls[i - 1] !== call);
  assert.deepEqual(ordered, ['start', 'export-before-stop', 'stop', 'status', 'export-after-stop']);
  assert.equal(calls.filter(call => call === 'stop').length, 1);
  assert.equal(calls.filter(call => call === 'export-after-stop').length, 1);
  assert.equal(result.coverage.ptk.lifecycle.scanStopped, true);
});
}

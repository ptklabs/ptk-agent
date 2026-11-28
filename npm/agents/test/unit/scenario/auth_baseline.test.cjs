'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { runScenario } = require('../../../src/scenario/scenarioWorker.cjs');

// Characterization only: these tests deliberately record existing shortcomings.
// Passing means reproduced, not fixed. No browser, network or real credentials.
function fixture({ initial = 'login', after = 'account', probeStatus = 200 } = {}) {
  const base = 'http://127.0.0.1:31999';
  const fields = [
    { name: 'email', type: 'email', required: true, selector: '[name=email]' },
    { name: 'password', type: 'password', required: true, selector: '[name=password]' }
  ];
  const form = (inputs) => ({ id: 'login', method: 'post', action: '/login', selector: '#login', fields: inputs });
  const snapshots = {
    login: { url: `${base}/login`, visibleText: 'Login Email Password', forms: [form(fields)] },
    username: { url: `${base}/identify`, visibleText: 'Enter email and continue', forms: [form(fields.slice(0, 1))] },
    account: { url: `${base}/account`, visibleText: 'My account Profile Logout', forms: [] },
    submitted: { url: `${base}/login`, visibleText: 'Request submitted', forms: [] }
  };
  const page = {
    state: initial, submissions: 0, probes: [],
    async snapshot() { return { title: 'Auth fixture', links: [], actions: [], ...snapshots[this.state] }; },
    async submitForm() { this.submissions++; this.state = after; },
    async evaluate(_fn, input) {
      if (!Array.isArray(input)) return [];
      this.probes.push(...input);
      return input.map(p => ({ url: p.url, method: p.method, status: probeStatus, ok: probeStatus >= 200 && probeStatus < 300 }));
    }
  };
  return { page, base };
}

async function run(options = {}, probes = ['/protected']) {
  const { page, base } = fixture(options);
  const result = await runScenario({
    scenario: { version: 'ptk-scenario-v2', steps: [{
      id: 'login', type: 'auth', retry: { maxAttempts: 1 },
      postAuthProbes: probes, success: { 'result.authState': 'authenticated' }
    }] },
    page,
    profile: { username: 'fixture@example.test', password: 'synthetic-fixture-secret' },
    config: { target: { baseUrl: base }, crawler: { maxRouteMs: 50, maxActionMs: 50, maxObservationMs: 1 } },
    observe: async () => ({ events: [] })
  });
  assert.doesNotMatch(JSON.stringify(result), /synthetic-fixture-secret/);
  return { page, result };
}

test('auth baseline positive: ordinary form and successful probe', async () => {
  const { result, page } = await run();
  assert.equal(result.ok, true);
  assert.equal(page.submissions, 1);
  assert.equal(result.stepResults[0].result.postAuthProbes[0].status, 200);
});

test('auth baseline negative: submission alone is not authentication', async () => {
  const { result, page } = await run({ after: 'submitted' });
  assert.equal(result.ok, false);
  assert.equal(page.submissions, 1);
});

test('CHARACTERIZATION: failed post-auth probe does not veto inferred success', async () => {
  const { result } = await run({ probeStatus: 401 });
  assert.equal(result.ok, true, 'known gap: heuristic success survives rejected probe');
  assert.equal(result.stepResults[0].result.postAuthProbes[0].ok, false);
});

test('CHARACTERIZATION: already-authenticated text bypasses rejected verification', async () => {
  const { result, page } = await run({ initial: 'account', probeStatus: 403 });
  assert.equal(result.ok, true, 'known gap: pre-existing account text is trusted');
  assert.equal(page.submissions, 0);
  assert.equal(result.stepResults[0].result.postAuthProbes[0].ok, false);
});

test('CHARACTERIZATION: unsupported probe origin/method is silently omitted', async () => {
  const { result, page } = await run({}, [
    { url: 'https://unapproved.example.test/identity' }, { url: '/update', method: 'POST' }
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(page.probes, []);
  assert.deepEqual(result.stepResults[0].result.postAuthProbes, []);
});

test('CHARACTERIZATION: username-only first stage is not discovered as login', async () => {
  const { result, page } = await run({ initial: 'username' });
  assert.equal(result.ok, false);
  assert.equal(page.submissions, 0);
  assert.equal(result.stepResults[0].result.reason, 'login_form_not_found');
});

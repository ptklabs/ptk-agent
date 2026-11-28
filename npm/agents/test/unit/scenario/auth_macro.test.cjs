'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runAuthMacroJourney, getAuthMacroRun } = require('../../../src/scenario/authMacro.cjs');
const { resolveConfig, configOverridesFromCli } = require('../../../src/core/config.cjs');
const { buildExecutionPlan } = require('../../../src/core/executionPlan.cjs');

function fixture(overrides = {}) {
  const events = [];
  const context = { config: { authentication: { macroFile: 'login.json' } } };
  const session = { page: {}, close: async () => events.push('close') };
  const deps = {
    prepare: async () => { events.push('prepare'); return { compiled: { scenario: {}, dag: {}, macroRuntime: {} }, prepared: {} }; },
    open: async () => { events.push('open'); return session; },
    start: async () => { events.push('start'); return { scanStarted: true }; },
    replay: async input => { assert.equal(input.context.page, session.page); assert.equal(input.stopOnFailure, true); events.push('replay'); return { ok: true }; },
    verify: async page => { assert.equal(page, session.page); events.push('verify'); return { ok: true, code: 'auth_verified' }; },
    sensitiveValues: () => ['test-secret'],
    collect: async () => { events.push('collect'); return { exported: true }; },
    ...overrides
  };
  const next = async c => { assert.equal(c.session, session); assert.equal(c.ptkLifecycleStart.scanStarted, true); events.push('next'); return { status: 'completed', coverage: {} }; };
  return { context, events, session, deps, next };
}

test('auth macro starts scans before replay and hands same session to continuation', async () => {
  const f = fixture();
  const result = await runAuthMacroJourney(f.context, f.next, f.deps);
  assert.deepEqual(f.events, ['prepare', 'open', 'start', 'replay', 'verify', 'next', 'collect', 'close']);
  assert.equal(result.coverage.authMacro.ok, true);
  assert.equal(getAuthMacroRun(f.context.config), undefined);
  assert.ok(!JSON.stringify(result).includes('test-secret'));
});
for (const phase of ['replay', 'verify']) test(`${phase} failure blocks continuation and exports`, async () => {
  const f = fixture({ [phase]: async () => ({ ok: false, code: 'rejected' }) });
  const result = await runAuthMacroJourney(f.context, f.next, f.deps);
  assert.equal(result.status, 'scenario_failed');
  assert.equal(result.coverage.authMacro.ok, false);
  assert.ok(!f.events.includes('next'));
  assert.ok(f.events.includes('collect'));
});
test('failed scanner startup never replays login', async () => {
  const f = fixture({ start: async () => ({ scanStarted: false }) });
  const result = await runAuthMacroJourney(f.context, f.next, f.deps);
  assert.equal(result.coverage.authMacro.code, 'auth_macro_scan_start_failed');
  assert.ok(!f.events.includes('replay'));
});
test('throwing replay is sanitized, exported and closed', async () => {
  const f = fixture({ replay: async () => { throw new Error('test-secret'); } });
  const result = await runAuthMacroJourney(f.context, f.next, f.deps);
  assert.equal(result.status, 'scenario_failed');
  assert.ok(!JSON.stringify(result).includes('test-secret'));
  assert.deepEqual(f.events.slice(-2), ['collect', 'close']);
});
test('continuation collection is not duplicated', async () => {
  const f = fixture();
  await runAuthMacroJourney(f.context, async () => {
    getAuthMacroRun(f.context.config).collected = true;
    return { status: 'completed', coverage: {} };
  }, f.deps);
  assert.ok(!f.events.includes('collect'));
});
test('caller session stays open and existing start is reused', async () => {
  const f = fixture();
  f.context.session = f.session;
  f.context.ptkLifecycleStart = { scanStarted: true };
  await runAuthMacroJourney(f.context, f.next, f.deps);
  assert.ok(!f.events.includes('open'));
  assert.ok(!f.events.includes('start'));
  assert.ok(!f.events.includes('close'));
});
test('invalid preparation has no browser side effects', async () => {
  const f = fixture({ prepare: async () => { throw new Error('invalid'); } });
  await assert.rejects(runAuthMacroJourney(f.context, f.next, f.deps), /invalid/);
  assert.deepEqual(f.events, []);
});
test('config requires verification and rejects exclusive macro combination', () => {
  const overrides = configOverridesFromCli({ authMacroFile: 'login.json', authVerificationFile: 'verify.json' });
  const config = resolveConfig({ overrides });
  assert.deepEqual(config.authentication, { macroFile: 'login.json', verificationFile: 'verify.json' });
  assert.deepEqual(buildExecutionPlan(config).stages.slice(0, 4), ['security-engines-start', 'auth-macro-replay', 'auth-verification', 'crawler']);
  assert.throws(() => resolveConfig({ overrides: configOverridesFromCli({ authMacroFile: 'login.json' }) }), /verificationFile/);
  assert.throws(() => resolveConfig({ overrides: configOverridesFromCli({ authMacroFile: 'login.json', authVerificationFile: 'verify.json', macroFile: 'journey.json' }) }), /cannot be combined/);
  assert.ok(!buildExecutionPlan(resolveConfig()).stages.includes('auth-macro-replay'));
});

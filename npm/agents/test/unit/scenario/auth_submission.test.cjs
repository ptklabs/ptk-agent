'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { explicitAuthFields, submitVerifiedAuth } = require('../../../src/scenario/authSubmission.cjs');
const { resolveFieldValue } = require('../../../src/crawl/formWorker.cjs');
const { createDeadline } = require('../../../src/core/budgets.cjs');

test('only explicit profile values are filled; generic crawler defaults stay unchanged', () => {
  const fields = [{ name: 'username', type: 'email' }, { name: 'password', type: 'password' },
    { name: 'xsrfToken', type: 'text', value: 'live-token' }, { name: 'optional', type: 'text' },
    { name: 'consent', type: 'checkbox' }, { name: 'hiddenToken', type: 'hidden' }];
  const profile = { username: 'fixture@example.test', password: 'synthetic', values: { consent: false } };
  assert.deepEqual(explicitAuthFields({ fields }, profile).map(field => field.name), ['username', 'password', 'consent']);
  assert.equal(explicitAuthFields({ fields }, profile)[2].value, false);
  assert.equal(resolveFieldValue(fields[2], {}).source, 'default');
  assert.equal(resolveFieldValue(fields[2], {}).value, 'ptk test value');
});

function harness({ native = false, submitError = false, prepared = { ok: true } } = {}) {
  const page = new EventEmitter();
  const frame = {};
  let submissions = 0, disposed = 0, loads = 0;
  page.mainFrame = () => frame;
  page.waitForLoadState = async () => { loads++; };
  page.locator = () => ({ count: async () => 1, elementHandle: async () => ({
    async evaluate(fn) {
      if (fn.name === 'prepareForm') return prepared;
      submissions++;
      if (native) {
        page.emit('request', { isNavigationRequest: () => true, frame: () => frame });
        page.emit('framenavigated', frame);
      }
      if (submitError) throw new Error('secret-bearing browser exception');
      return { submitted: true, nativeNavigation: native };
    },
    dispose: async () => { disposed++; }
  }) });
  return { page, counts: () => ({ submissions, disposed, loads }) };
}
const options = { form: { selector: '#login', fields: [] }, profile: {}, origin: 'http://127.0.0.1',
  verify: async () => ({ ok: true, code: 'auth_verified' }) };

test('expired TOTP is not submitted or regenerated', async () => {
  const h = harness();
  const result = await submitVerifiedAuth({ ...options, page: h.page, deadline: createDeadline(1000),
    beforeSubmit: () => ({ ok: false, code: 'auth_totp_expired' }) });
  assert.equal(result.code, 'auth_totp_expired');
  assert.equal(h.counts().submissions, 0);
});

test('uncertain submit fails closed and is never retried', async () => {
  const h = harness({ submitError: true });
  const result = await submitVerifiedAuth({ ...options, page: h.page, deadline: createDeadline(1000) });
  assert.equal(result.code, 'auth_login_submission_uncertain');
  assert.equal(h.counts().submissions, 1);
  assert.equal(h.counts().disposed, 1);
  assert.deepEqual(h.page.eventNames(), []);
  assert.doesNotMatch(JSON.stringify(result), /secret-bearing/);
});

test('observed navigation allows read verification after uncertain submit, not a second action', async () => {
  const h = harness({ native: true, submitError: true });
  let reads = 0;
  const result = await submitVerifiedAuth({ ...options, page: h.page, deadline: createDeadline(1000),
    verify: async () => ++reads === 1 ? { ok: false, code: 'auth_verification_context_lost' } : { ok: true } });
  assert.equal(result.ok, true);
  assert.equal(reads, 2);
  assert.equal(h.counts().submissions, 1);
  assert.deepEqual(h.page.eventNames(), []);
});

test('identity mismatch remains terminal even after observed navigation', async () => {
  const h = harness({ native: true });
  let reads = 0;
  const result = await submitVerifiedAuth({ ...options, page: h.page, deadline: createDeadline(1000),
    verify: async () => { reads++; return { ok: false, code: 'auth_verification_mismatch' }; } });
  assert.equal(result.ok, false);
  assert.equal(reads, 1);
  assert.equal(h.counts().submissions, 1);
});

test('missing required field blocks before any submit or verification', async () => {
  const h = harness({ prepared: { code: 'auth_login_required_field' } });
  const result = await submitVerifiedAuth({ ...options, page: h.page, deadline: createDeadline(1000),
    verify: async () => { throw new Error('must not verify'); } });
  assert.equal(result.code, 'auth_login_required_field');
  assert.equal(h.counts().submissions, 0);
});

test('already cancelled operation cannot fill or submit', async () => {
  const h = harness();
  const result = await submitVerifiedAuth({ ...options, page: h.page, deadline: createDeadline(1000), signal: AbortSignal.abort() });
  assert.equal(result.code, 'auth_verification_cancelled');
  assert.equal(h.counts().submissions, 0);
  assert.deepEqual(h.page.eventNames(), []);
});

test('cancellation during native response wait removes listeners and never resubmits', async () => {
  const h = harness();
  const original = h.page.locator;
  h.page.locator = () => {
    const locator = original();
    const getHandle = locator.elementHandle;
    locator.elementHandle = async () => {
      const handle = await getHandle();
      const evaluate = handle.evaluate;
      handle.evaluate = async (fn, input) => {
        const result = await evaluate(fn, input);
        return fn.name === 'submitFormOnce' ? { ...result, nativeNavigation: true } : result;
      };
      return handle;
    };
    return locator;
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20);
  try {
    const result = await submitVerifiedAuth({ ...options, page: h.page, deadline: createDeadline(1000), signal: controller.signal });
    assert.equal(result.ok, false);
    assert.equal(h.counts().submissions, 1);
    assert.deepEqual(h.page.eventNames(), []);
  } finally { clearTimeout(timer); }
});

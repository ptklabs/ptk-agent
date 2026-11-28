'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { totp, resolveBinding, profileValue } = require('../../../src/scenario/authBindings.cjs');
const { compileScenario } = require('../../../src/scenario/scenarioCompiler.cjs');
const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
function scenario() {
  return { version: 'ptk-scenario-v4', steps: [{ id: 'auth', type: 'auth',
    verification: { kind: 'dom', selector: '#identity', equals: 'fixture' },
    stages: [{ id: 'login', surface: { kind: 'main' }, form: '#login', bindings: [], postcondition: { selector: '#done' } }] }] };
}
test('RFC 6238 SHA1 reference vectors', () => {
  for (const [time, expected] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']]) {
    assert.equal(totp(seed, { now: time * 1000, digits: 8 }), expected);
  }
});
test('bindings preserve active persona and existing username/email aliases', () => {
  const profile = { username: 'base', password: 'base', activePersonaId: 'chosen', personas: [{ id: 'chosen', credentials: { email: 'selected@example.test', username: 'selected', password: 'selected-password' } }] };
  assert.equal(profileValue(profile, 'username'), 'selected');
  assert.equal(profileValue(profile, 'password'), 'selected-password');
  assert.equal(profileValue({ credentials: { email: 'fixture@example.test' } }, 'username'), 'fixture@example.test');
});
test('RFC 6238 SHA256/SHA512 vectors at 59 seconds', () => {
  const base32 = input => {
    let value = 0, bits = 0, out = '';
    for (const byte of Buffer.from(input)) { value = (value << 8) | byte; bits += 8; while (bits >= 5) { bits -= 5; out += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value >>> bits) & 31]; } }
    if (bits) out += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[(value << (5 - bits)) & 31];
    return out;
  };
  assert.equal(totp(base32('12345678901234567890123456789012'), { now: 59000, digits: 8, algorithm: 'SHA256' }), '46119246');
  assert.equal(totp(base32('1234567890123456789012345678901234567890123456789012345678901234'), { now: 59000, digits: 8, algorithm: 'SHA512' }), '90693936');
});
test('malformed seeds and parameters rejected without exposing seed', () => {
  for (const invalid of ['bad secret!', 'AA', seed + 'B', '']) assert.throws(() => totp(invalid), /auth_totp_seed_invalid/);
  assert.throws(() => totp(seed, { period: 0 }), /auth_totp_parameters_invalid/);
});
test('v4 survives compilation and refuses a v3 downgrade', () => {
  const raw = scenario(); assert.deepEqual(compileScenario(raw).scenario.steps[0].stages, raw.steps[0].stages);
  raw.version = 'ptk-scenario-v3'; assert.throws(() => compileScenario(raw), /requires a v4/);
});
test('stage unknown fields, duplicates and unsafe source kinds fail compilation', () => {
  for (const change of [s => { s.script = 'unsafe'; }, s => { s.surface.kind = 'cross-origin'; }, s => { s.bindings = [{ selector: '#x', source: { kind: 'url', url: 'https://example.org' } }]; }]) {
    const raw = scenario(); change(raw.steps[0].stages[0]); assert.throws(() => compileScenario(raw));
  }
  const raw = scenario(); raw.steps[0].stages.push(raw.steps[0].stages[0]); assert.throws(() => compileScenario(raw), /unique/);
});
test('challenge callback absent, rejected and timed out never leaks errors', async () => {
  const options = { deadline: { remainingMs: () => 10 }, stageId: 'login' };
  await assert.rejects(resolveBinding({ kind: 'challenge', id: 'otp' }, options), /auth_interaction_required/);
  await assert.rejects(resolveBinding({ kind: 'challenge', id: 'otp' }, { ...options, challenge: () => { throw Error('sensitive'); } }), /auth_interaction_required/);
  await assert.rejects(resolveBinding({ kind: 'challenge', id: 'otp' }, { ...options, challenge: () => new Promise(() => {}) }), /auth_interaction_required/);
});
test('callback values are in-memory only; cancelled callbacks cannot proceed', async () => {
  const options = { deadline: { remainingMs: () => 100 }, stageId: 'login', challenge: ({ stageId }) => stageId === 'login' ? 'fixture-code' : '' };
  assert.equal(await resolveBinding({ kind: 'challenge', id: 'otp' }, options), 'fixture-code');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(resolveBinding({ kind: 'challenge', id: 'otp' }, { ...options, signal: controller.signal }), /cancelled/);
});

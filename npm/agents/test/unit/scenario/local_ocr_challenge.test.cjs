'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLocalOcrChallenge } = require('../../../src/scenario/localOcrChallenge.cjs');
function fixture({ text = 'AB1234', confidence = 95, count = 1, changed = false, stalled = false } = {}) {
  let calls = 0, terminated = 0, captures = 0;
  const handle = { evaluate: async () => `data:image/png;base64,${Buffer.from(changed && captures++ ? 'changed' : 'pixels').toString('base64')}`, dispose: async () => {} };
  const page = { locator: () => ({ count: async () => count, elementHandle: async () => handle }) };
  const worker = { recognize: async () => { calls++; return stalled ? new Promise(() => {}) : { data: { text, confidence } }; }, terminate: async () => { terminated++; } };
  const callback = createLocalOcrChallenge({ page, origin: 'http://localhost:3000', selector: '#captcha', challengeId: 'captcha', worker, timeoutMs: 20 });
  return { callback, counts: () => ({ calls, terminated }) };
}
test('one valid recognition returns answer; worker terminates once', async () => {
  const f = fixture(); assert.equal(await f.callback({ challengeId: 'captcha' }), 'AB1234');
  await assert.rejects(f.callback({ challengeId: 'captcha' }), /auth_interaction_required/);
  assert.deepEqual(f.counts(), { calls: 1, terminated: 1 });
});
for (const [name, options] of Object.entries({ lowConfidence: { confidence: 20 }, missingConfidence: { confidence: NaN }, badCharacters: { text: 'AB!234' }, tooShort: { text: 'A' }, changedImage: { changed: true }, ambiguous: { count: 2 }, timeout: { stalled: true } })) {
  test(`${name}: no answer and worker closed`, async () => {
    const f = fixture(options); await assert.rejects(f.callback({ challengeId: 'captcha' }), /^Error: auth_interaction_required$/);
    assert.equal(f.counts().terminated, 1);
  });
}
test('cancelled or wrong challenge never recognizes', async () => {
  for (const input of [{ challengeId: 'different' }, { challengeId: 'captcha', signal: AbortSignal.abort() }]) {
    const f = fixture(); await assert.rejects(f.callback(input), /auth_interaction_required/);
    assert.deepEqual(f.counts(), { calls: 0, terminated: 1 });
  }
});
test('unreached challenge can dispose worker without OCR', async () => {
  const f = fixture(); await f.callback.dispose(); await f.callback.dispose();
  assert.deepEqual(f.counts(), { calls: 0, terminated: 1 });
});

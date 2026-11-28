'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createMacroSettlement } = require('../../../src/scenario/macroSettlement.cjs');
const { createDeadline } = require('../../../src/core/budgets.cjs');

const origin = 'http://localhost:3001';
function fixture() {
  const page = new EventEmitter();
  const frame = {};
  page.mainFrame = () => frame;
  page.url = () => origin;
  const request = (overrides = {}) => ({
    url: () => `${origin}/mutation`, method: () => 'POST',
    resourceType: () => 'fetch', frame: () => frame, ...overrides
  });
  const tracker = createMacroSettlement(origin);
  tracker.select(page, frame);
  return { page, frame, request, tracker };
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = () => createDeadline(1000);

test('pending mutations settle before continuation; new pending work is included', async () => {
  const { page, request, tracker } = fixture();
  try {
    const a = request(), b = request();
    page.emit('request', a);
    let done = false;
    const pending = tracker.settle(deadline()).then(() => { done = true; });
    await wait(5);
    assert.equal(done, false);
    page.emit('request', b);
    page.emit('requestfinished', a);
    await wait(5);
    assert.equal(done, false);
    page.emit('requestfinished', b);
    await pending;
    assert.equal(done, true);
  } finally { tracker.dispose(); }
});

test('ignores HEAD/OPTIONS, external origin, unrelated frames and non-XHR/fetch', async () => {
  const { page, request, tracker } = fixture();
  try {
    for (const overrides of [
      { method: () => 'HEAD' }, { method: () => 'OPTIONS' },
      { url: () => 'https://example.invalid/mutation' }, { frame: () => ({}) },
      { resourceType: () => 'websocket' }, { resourceType: () => 'ping' },
      { resourceType: () => 'document' }, { frame: () => { throw Error('worker'); } }
    ]) page.emit('request', request(overrides));
    await tracker.settle(createDeadline(100));
  } finally { tracker.dispose(); }
});

test('tracks every mutating method and failed requests release waits', async () => {
  const { page, request, tracker } = fixture();
  try {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = request({ method: () => method, resourceType: () => 'xhr' });
      page.emit('request', r);
      let done = false;
      const pending = tracker.settle(deadline()).then(() => { done = true; });
      await wait(2);
      assert.equal(done, false);
      page.emit('requestfailed', r);
      await pending;
    }
  } finally { tracker.dispose(); }
});

test('deadline and abort never resume a late action', async () => {
  for (const abort of [false, true]) {
    const { page, request, tracker } = fixture();
    const controller = new AbortController();
    const r = request();
    let actions = 0;
    try {
      page.emit('request', r);
      const pending = tracker.settle(createDeadline(abort ? 1000 : 15), controller.signal)
        .then(() => { actions++; });
      if (abort) controller.abort();
      await assert.rejects(pending, /Macro mutation settlement/);
      page.emit('requestfinished', r);
      await wait(5);
      assert.equal(actions, 0);
    } finally { tracker.dispose(); }
  }
});

test('same-page selection retains late requests; changing page removes listeners', async () => {
  const { page, frame, request, tracker } = fixture();
  try {
    await tracker.settle(deadline());
    const r = request();
    page.emit('request', r); // dispatched between steps
    tracker.select(page, frame);
    const pending = tracker.settle(deadline());
    page.emit('requestfinished', r);
    await pending;
    const other = new EventEmitter();
    tracker.select(other, {});
    assert.equal(page.listenerCount('request'), 0);
    assert.equal(other.listenerCount('request'), 1);
    tracker.dispose();
    assert.equal(other.listenerCount('request'), 0);
  } finally { tracker.dispose(); }
});

test('pre-existing requests are not retroactively admitted; selected child frame is exact', async () => {
  const { page, request, tracker } = fixture();
  const child = {};
  try {
    tracker.dispose();
    page.emit('request', request());
    const fresh = createMacroSettlement(origin);
    try {
      fresh.select(page, child);
      page.emit('request', request());
      await fresh.settle(deadline());
      const r = request({ frame: () => child });
      page.emit('request', r);
      const pending = fresh.settle(deadline());
      page.emit('requestfinished', r);
      await pending;
    } finally { fresh.dispose(); }
  } finally { tracker.dispose(); }
});

test('dispose rejects outstanding wait and removes all owned listeners', async () => {
  const { page, request, tracker } = fixture();
  page.emit('request', request());
  const pending = tracker.settle(deadline());
  tracker.dispose();
  await assert.rejects(pending, /Macro mutation settlement/);
  for (const event of ['request', 'requestfinished', 'requestfailed', 'close']) {
    assert.equal(page.listenerCount(event), 0);
  }
});

function journey(page, ids, options = {}) {
  const macros = ids.map(id => ({ id, type: 'click', frameChain: [],
    locators: [{ type: 'css', value: id }], durationMs: 0 }));
  return {
    scenario: { steps: macros.map(m => ({ id: m.id, type: 'macro-click',
      metadata: { macroStepId: m.id }, timeoutMs: options.timeoutMs || 1000,
      failureBehavior: options.optional === m.id ? 'continue' : undefined })) },
    context: { page, config: {}, macroRuntime: { targetOrigin: origin,
      stepsById: new Map(macros.map(m => [m.id, m])) } }
  };
}

for (const mutation of ['login', 'add-product']) {
  test(`worker waits for delayed ${mutation} before dependent view, with no duplicate action`, async () => {
    const { runScenario } = require('../../../src/scenario/scenarioWorker.cjs');
    const { page, request, tracker } = fixture();
    tracker.dispose(); // Only the worker owns the production tracker.
    let ready = false, viewReady = false;
    const clicks = [];
    let completion;
    page.locator = id => ({
      first() { return this; }, async count() { return 1; }, async isVisible() { return true; },
      async click() {
        clicks.push(id);
        if (id === mutation) {
          const r = request();
          page.emit('request', r);
          completion = wait(30).then(() => { ready = true; page.emit('requestfinished', r); });
        } else if (id === 'open-view') viewReady = ready;
        else assert.equal(viewReady, true, 'dependent view was opened before mutation completed');
      }
    });
    const ids = [mutation, 'open-view', 'dependent-action'];
    const result = await runScenario(journey(page, ids));
    await completion;
    assert.equal(result.ok, true, JSON.stringify(result.blockedSteps));
    assert.deepEqual(clicks, ids);
    assert.equal(page.listenerCount('request'), 0);
  });
}

test('worker deadline on pending mutation prevents following action and cleans up', async () => {
  const { runScenario } = require('../../../src/scenario/scenarioWorker.cjs');
  const { page, request, tracker } = fixture();
  tracker.dispose();
  const r = request();
  const clicks = [];
  page.locator = id => ({ first() { return this; }, async count() { return 1; },
    async isVisible() { return true; }, async click() { clicks.push(id); page.emit('request', r); } });
  const result = await runScenario(journey(page, ['mutate', 'next'], { timeoutMs: 20 }));
  assert.equal(result.ok, false);
  assert.equal(result.failedStepId, 'mutate');
  page.emit('requestfinished', r);
  await wait(10);
  assert.deepEqual(clicks, ['mutate']);
  assert.equal(page.listenerCount('request'), 0);
});

test('optional macro failure keeps continue semantics and no stale listener', async () => {
  const { runScenario } = require('../../../src/scenario/scenarioWorker.cjs');
  const { page, tracker } = fixture();
  tracker.dispose();
  const clicks = [];
  page.locator = id => ({ first() { return this; }, async count() { return 1; },
    async isVisible() { return true; }, async click() {
      clicks.push(id); if (id === 'optional') throw Error('optional action unavailable');
    } });
  const result = await runScenario(journey(page, ['optional', 'next'], { optional: 'optional' }));
  assert.equal(result.ok, true);
  assert.equal(result.stepResults[0].optionalFailure, true);
  assert.deepEqual(clicks, ['optional', 'next']);
  assert.equal(page.listenerCount('request'), 0);
});

test('pending request bound fails closed without logging request data', async () => {
  const { page, request, tracker } = fixture();
  try {
    for (let i = 0; i < 1025; i++) page.emit('request', request());
    await assert.rejects(tracker.settle(deadline()), /^Error: Macro mutation settlement pending request limit exceeded\.$/);
  } finally { tracker.dispose(); }
});

test('late optional handler cannot close the next step tracker or click after timeout', async () => {
  const { runScenario } = require('../../../src/scenario/scenarioWorker.cjs');
  const { page, request, tracker } = fixture();
  tracker.dispose();
  const clicks = [];
  const pending = [];
  page.locator = id => ({ first() { return this; }, async count() { return 1; },
    async isVisible() { if (id === 'optional') await wait(50); return true; },
    async click() {
      clicks.push(id);
      const r = request(); page.emit('request', r);
      pending.push(wait(80).then(() => page.emit('requestfinished', r)));
    } });
  const input = journey(page, ['optional', 'next'], { optional: 'optional' });
  input.scenario.steps[0].timeoutMs = 15;
  const result = await runScenario(input);
  await Promise.all(pending);
  assert.equal(result.ok, true, JSON.stringify(result.blockedSteps));
  assert.equal(result.stepResults[0].optionalFailure, true);
  assert.deepEqual(clicks, ['next']);
  assert.equal(page.listenerCount('request'), 0);
});

test('read-before-write chain settles before opening the dependent view', async () => {
  const { runScenario } = require('../../../src/scenario/scenarioWorker.cjs');
  const { page, request, tracker } = fixture();
  tracker.dispose();
  let viewReady = false, ready = false, completion;
  page.locator = id => ({ first() { return this; }, async count() { return 1; },
    async isVisible() { return true; }, async click() {
      if (id === 'mutate') {
        const read = request({ method: () => 'GET' });
        page.emit('request', read);
        completion = wait(30).then(async () => {
          page.emit('requestfinished', read);
          const write = request(); page.emit('request', write);
          await wait(10);
          ready = true; page.emit('requestfinished', write);
        });
      } else if (id === 'open-view') viewReady = ready;
      else assert.equal(viewReady, true, 'view opened before read/write chain completed');
    } });
  const result = await runScenario(journey(page, ['mutate', 'open-view', 'dependent-action']));
  await completion;
  assert.equal(result.ok, true, JSON.stringify(result.blockedSteps));
  assert.equal(viewReady, true);
  assert.equal(page.listenerCount('request'), 0);
});

test('same-frame GET polling consumes only the existing deadline', async () => {
  const { page, request, tracker } = fixture();
  const r = request({ method: () => 'GET' });
  try {
    page.emit('request', r);
    await assert.rejects(tracker.settle(createDeadline(20)), /deadline exceeded/);
    page.emit('requestfinished', r);
    await tracker.settle(deadline());
  } finally { tracker.dispose(); }
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { extractPageSnapshot, normalizePageModel } = require('../../../src/browser/pageModel.cjs');
const { classifySearchOutcome, executeSafeAction, runActionWorker } = require('../../../src/crawl/actionWorker.cjs');
const { Coverage } = require('../../../src/crawl/coverage.cjs');
const { Frontier } = require('../../../src/crawl/frontier.cjs');

const disabledSearch = {
  ptk: { enabled: false },
  engines: Object.fromEntries(['dast', 'iast', 'sast', 'sca'].map(engine => [engine, { enabled: false }])),
  profile: { searchTerms: ['ptk-search-4821'] }
};

test('collapsed labelled search widget is discovered as a search action without a site selector', async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div aria-label="Click to search"><input id="opaque-input" type="text" disabled>
      <span><span>close</span><span>search</span></span></div>
    <main>All Products</main>
  </body></html>`, { url: 'http://app.test/#/search' });
  dom.window.Element.prototype.getClientRects = () => [{ width: 1, height: 1 }];
  const oldWindow = global.window;
  const oldDocument = global.document;
  const oldLocation = global.location;
  global.window = dom.window;
  global.document = dom.window.document;
  global.location = dom.window.location;
  try {
    const page = { evaluate: async (fn, arg) => fn(arg) };
    const raw = await extractPageSnapshot(page, { browserProbe: { enabled: false }, config: disabledSearch });
    const model = normalizePageModel(raw, { baseUrl: 'http://app.test/#/search' });
    const search = model.actions.find(action => action.kind === 'type-search' && action.source === 'semantic-search-widget');
    assert.ok(search, 'labelled collapsed search control must become a search action');
    assert.ok(search.fieldSelector, 'the discovered action must bind its input');
    assert.ok(search.activationSelector, 'the disabled input needs a discoverable activator');
    const repeated = normalizePageModel({ url: model.url, links: model.links, actions: model.actions, forms: model.forms });
    const repeatedSearch = repeated.actions.find(action => action.source === 'semantic-search-widget');
    assert.equal(repeatedSearch.fieldSelector, search.fieldSelector, 'normalization must preserve search input ownership');
    assert.equal(repeatedSearch.activationSelector, search.activationSelector);
    const scanEnabled = await extractPageSnapshot(page, {
      browserProbe: { enabled: false },
      config: { ...disabledSearch, ptk: { enabled: true }, engines: { ...disabledSearch.engines, dast: { enabled: true } } }
    });
    assert.equal(scanEnabled.actions.some(action => action.source === 'semantic-search-widget'), false);
  } finally {
    global.window = oldWindow;
    global.document = oldDocument;
    global.location = oldLocation;
    dom.window.close();
  }
});

test('explicit scan-disabled search opens, waits for editability, fills the supplied term and presses Enter', async () => {
  const calls = [];
  let editable = false;
  const action = {
    id: 'semantic-search:one', kind: 'type-search', source: 'semantic-search-widget',
    riskTier: 'safe-interaction', label: 'Click to search',
    fieldSelector: '#input', activationSelector: '#open'
  };
  const page = {
    locator(selector) {
      return {
        first() { return this; },
        async isEditable() { calls.push('editable?'); return editable; },
        async click() { calls.push(`click:${selector}`); editable = true; },
        async fill(value) { assert.equal(editable, true); calls.push(`fill:${value}`); },
        async press(key) { calls.push(`press:${key}`); }
      };
    },
    async waitForFunction() { assert.equal(editable, true); calls.push('wait-editable'); }
  };
  await executeSafeAction(page, action, 1000, { config: disabledSearch });
  assert.deepEqual(calls, ['editable?', 'click:#open', 'wait-editable', 'fill:ptk-search-4821', 'press:Enter']);
});

test('search outcome requires application result evidence, not an input echo or route change alone', () => {
  assert.equal(classifySearchOutcome({ url: 'http://app.test/#/search', visibleTextSummary: 'Search Results - ptk-search-4821', resultHeadings: ['Search Results - ptk-search-4821'] }, 'ptk-search-4821').status, 'verified');
  assert.equal(classifySearchOutcome({ url: 'http://app.test/#/search?q=ptk-search-4821', visibleTextSummary: 'No results found' }, 'ptk-search-4821').status, 'verified');
  assert.equal(classifySearchOutcome({ url: 'http://app.test/#/about', visibleTextSummary: 'Search Results ptk-search-4821' }, 'ptk-search-4821').status, 'unverified');
  assert.equal(classifySearchOutcome({ url: 'http://app.test/#/search', visibleTextSummary: 'All Products' }, 'ptk-search-4821').status, 'unverified');
  assert.equal(classifySearchOutcome({ url: 'http://app.test/#/search?q=ptk-search-4821', visibleTextSummary: 'All Products' }, 'ptk-search-4821').status, 'unverified');
  assert.equal(classifySearchOutcome({ url: 'http://app.test/#/about', visibleTextSummary: 'ptk-search-4821' }, 'ptk-search-4821').status, 'unverified');
});

test('three ordinary link changes retain route exploration without search completion credit', async () => {
  const url = 'http://app.test/#/search';
  const links = ['login', 'contact', 'about'].map((name, index) => ({ id: `link:${index + 1}`, href: `http://app.test/#/${name}`, text: name }));
  const seed = normalizePageModel({ url, links, forms: [], actions: [] });
  const coverage = new Coverage();
  const frontier = new Frontier({ baseUrl: url, include: ['http://app.test/**'], maxRoutes: 4 });
  let current = seed;
  const results = await runActionWorker({
    page: { async performAction(action) { current = normalizePageModel({ url: action.href, links: [], forms: [], actions: [] }); } },
    pageModel: seed, frontier, coverage,
    config: {
      ...disabledSearch,
      target: { baseUrl: url, scope: { include: ['http://app.test/**'], exclude: [] } },
      crawler: { maxActionMs: 100, maxObservationMs: 1, maxActionsPerRoute: 3, maxNoProgressActions: 3 }
    },
    observe: async () => ({ events: [] }),
    modelExtractor: async () => current
  });
  assert.deepEqual(results.map(result => result.action.id), ['link:1', 'link:2', 'link:3']);
  assert.ok(results.every(result => result.transition && result.transition.changed));
  assert.ok(results.every(result => result.transition.searchOutcome === undefined));
  assert.ok(coverage.snapshot().actions.every(action => !action.transition || action.transition.searchOutcome === undefined));
});

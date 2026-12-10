'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { searchFor, searchOutcomeApplied } = require('../../../../frameworks/puppeteer/smoke/juice_shop_scan.cjs');

test('search waits for an opened input to have a clickable layout before typing', async () => {
  let ready = false;
  let typed = null;
  let waitedForLayout = false;
  const searchIcon = { click: async () => {} };
  const input = {
    click: async () => {
      if (!ready) throw new Error('Node is either not clickable or not an Element');
    },
    type: async (value) => { typed = value; }
  };
  const page = {
    $: async (selector) => selector === '.mat-search_icon-search' ? searchIcon
      : selector === '#searchQuery input' ? input : null,
    waitForFunction: async (predicate) => {
      if (String(predicate).includes('getBoundingClientRect')) {
        waitedForLayout = true;
        ready = true;
      }
    },
    keyboard: { press: async () => {} }
  };
  await searchFor(page, { searchTerm: 'ptk-search-control' });
  assert.equal(waitedForLayout, true);
  assert.equal(typed, 'ptk-search-control');
});

test('search completion requires the exact query and application result heading', () => {
  const previousLocation = global.location;
  const previousDocument = global.document;
  try {
    global.location = { hash: '#/search?q=other' };
    global.document = { querySelector: () => ({ textContent: 'Search Results: other' }) };
    assert.equal(searchOutcomeApplied('ptk-search-control'), false);
    global.location.hash = '#/search?q=ptk-search-control';
    assert.equal(searchOutcomeApplied('ptk-search-control'), false);
    global.document = { querySelector: () => ({ textContent: 'Search Results: ptk-search-control' }) };
    assert.equal(searchOutcomeApplied('ptk-search-control'), true);
  } finally {
    global.location = previousLocation;
    global.document = previousDocument;
  }
});

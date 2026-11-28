'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('Cypress example preserves only the reviewed script CSP directives', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/cypress/examples/cypress.config.js'), 'utf8');
  const start = source.indexOf('module.exports = defineConfig({');
  const end = source.indexOf('  e2e: {', start);
  assert.ok(start >= 0 && end > start);
  const config = vm.runInNewContext(source.slice(start, end).replace('module.exports = ', '') + 'e2e: {}})', { defineConfig: value => value });
  assert.deepEqual(Array.from(config.experimentalCspAllowList), ['default-src', 'script-src', 'script-src-elem']);
  assert.doesNotMatch(source, /chromeWebSecurity\s*:\s*false/);
});

test('Cypress after:spec authoritative failure overrides passed artifact but zero failures do not rewrite', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/cypress/examples/cypress.config.js'), 'utf8');
  const start = source.indexOf('on("after:spec",');
  const end = source.indexOf('\n      setupPtkCypress(', start);
  assert.ok(start >= 0 && end > start);
  let hook;
  const writes = [];
  vm.runInNewContext(source.slice(start, end), {
    on: (_event, callback) => { hook = callback; }, path,
    artifactsDir: () => '/private/unused', config: {},
    fs: { existsSync: () => true, readFileSync: () => JSON.stringify({ status: 'passed' }) },
    writeJsonArtifact: (_name, value) => writes.push(value)
  });
  hook({}, { stats: { failures: 1 }, tests: [] });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'failed');
  writes.length = 0;
  hook({}, { stats: { failures: 0 }, tests: [] });
  assert.equal(writes.length, 0);
});

const { evaluateRequiredFindings } = require('./framework-smoke-helpers.cjs');

test('required finding gate enforces engine ownership', () => {
  const falsePositive = {
    engine: 'SAST',
    ruleId: 'no-appendchild',
    ruleName: 'Review uses of appendChild',
    source: 'SPA DOM XSS fixture text that must not satisfy DAST'
  };
  const gate = evaluateRequiredFindings([falsePositive], ['DAST']);

  assert.equal(gate.ok, false);
  assert.equal(
    gate.requirements.find((item) => item.key === 'dast_spa_dom_xss').count,
    0
  );
});

test('required finding gate accepts the same evidence from its owning engine', () => {
  const finding = {
    engine: 'PTK_DAST',
    ruleId: 'spa_dom_xss_default',
    ruleName: 'SPA hash DOM XSS'
  };
  const gate = evaluateRequiredFindings([finding], ['DAST']);

  assert.equal(
    gate.requirements.find((item) => item.key === 'dast_spa_dom_xss').count,
    1
  );
});

test('required finding gate rejects evidence without authoritative engine identity', () => {
  const gate = evaluateRequiredFindings([{
    ruleId: 'dom_innerhtml_xss',
    ruleName: 'DOM XSS via Element.innerHTML'
  }], ['IAST']);

  assert.equal(gate.ok, false);
  assert.equal(gate.requirements[0].count, 0);
});

test('Playwright smoke honors the explicit full-extension activation contract', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/playwright/smoke/juice_shop_scan.mjs'),
    'utf8'
  );

  assert.match(source, /activateBridge:\s*toBoolean\(env\('PTK_BRIDGE_ACTIVATE'\), false\)/);
  assert.match(source, /activate:\s*config\.activateBridge/);
  assert.match(source, /activationReason:\s*'ptk_playwright_smoke'/);
});

test('Playwright Auto smoke uses the visible A → A → B basket journey', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/playwright/smoke/juice_shop_scan.mjs'),
    'utf8'
  );
  const journey = source.slice(
    source.indexOf('async function addProductsToBasket('),
    source.indexOf('async function assertBasketRows(', source.indexOf('async function addProductsToBasket('))
  );
  const first = journey.indexOf("successfulBasketResponse('POST'");
  const repeat = journey.indexOf("successfulBasketResponse('PUT'", first);
  const second = journey.indexOf("successfulBasketResponse('POST'", repeat);
  assert.ok(first >= 0 && repeat > first && second > repeat);
  assert.match(journey, /buttons\.nth\(0\)\.click[\s\S]*buttons\.nth\(0\)\.click[\s\S]*buttons\.nth\(1\)\.click/);
  assert.match(journey, /counts\.POST < 2 \|\| counts\.GET < 1 \|\| counts\.PUT < 1/);
  assert.doesNotMatch(journey, /\bfetch\s*\(|page\.request\./);
  assert.match(source, /await addProductsToBasket\(page\);/);
  const afterRemoval = source.slice(source.indexOf('async function searchFor('), source.indexOf('async function runUserFlow('));
  assert.doesNotMatch(afterRemoval, /await goHome\(page, config\)/);
});

test('Selenium smoke starts before a browser-only A → A → B journey', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/selenium/smoke/juice_shop_scan.cjs'),
    'utf8'
  );
  const journey = source.slice(source.indexOf('async function runUserFlow('), source.indexOf('async function main()'));
  assert.match(source, /for \(const index of \[0, 0, 1\]\)/);
  assert.match(journey, /runLoginFlow[\s\S]*profile link[\s\S]*addProductsToBasket[\s\S]*removeOneItemFromBasket[\s\S]*searchFor/);
  assert.ok(source.indexOf('await ptk.startSession(startOptions)') < source.indexOf('await runUserFlow(driver, config)'));
  assert.doesNotMatch(source, /\bfetch\s*\(|\/api\/Users\/|exerciseJwtCookieSurface|Search control fallback/);
});

test('Selenium overlays use the visible welcome Close, never a backdrop bypass', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/selenium/smoke/juice_shop_scan.cjs'), 'utf8');
  const clickBegin = source.indexOf('async function clickIfPresent(');
  const clickEnd = source.indexOf('\nasync function clickRequired(', clickBegin);
  const dismissBegin = source.indexOf('async function dismissOverlays(');
  const dismissEnd = source.indexOf('\nasync function clearSiteState(', dismissBegin);
  assert.ok(clickBegin >= 0 && clickEnd > clickBegin && dismissBegin >= 0 && dismissEnd > dismissBegin);
  for (const welcomeVisible of [true, false]) {
    const queried = [], clicked = [];
    const dismiss = vm.runInNewContext(`${source.slice(clickBegin, clickEnd)}\n(${source.slice(dismissBegin, dismissEnd)})`, {
      displayedElements: async (_driver, selector) => {
        queried.push(selector);
        if (selector.includes('backdrop')) assert.fail('Backdrop must not substitute for the welcome Close handler');
        const present = (welcomeVisible && selector === "button[aria-label='Close Welcome Banner']") || selector === '.cc-dismiss';
        return present ? [{ click: async () => clicked.push(selector) }] : [];
      }
    });
    await dismiss({});
    assert.equal(queried[0], "button[aria-label='Close Welcome Banner']");
    assert.deepEqual(clicked, welcomeVisible
      ? ["button[aria-label='Close Welcome Banner']", '.cc-dismiss'] : ['.cc-dismiss']);
  }
});

function seleniumLoginObserver(clock) {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/selenium/smoke/juice_shop_scan.cjs'), 'utf8');
  const begin = source.indexOf('async function waitForLoginSuccess(');
  const end = source.indexOf('\nasync function runLoginFlow(', begin);
  assert.ok(begin >= 0 && end > begin);
  return vm.runInNewContext(`(${source.slice(begin, end)})`, {
    Date: { now: () => clock.now },
    clickIfPresent: () => assert.fail('Login observation must not open the account menu'),
    displayedElements: () => assert.fail('Login observation must not use menu visibility as authentication')
  });
}

test('Selenium login observer is read-only and requires authenticated route departure', async () => {
  const clock = { now: 0 };
  const states = [['/#/login', false], ['/#/login', true], ['/#/search', true]];
  let index = 0;
  const driver = {
    getCurrentUrl: async () => states[index][0],
    executeScript: async script => {
      assert.equal(script, "return Boolean(localStorage.getItem('token'))");
      return states[index][1];
    },
    sleep: async ms => { clock.now += ms; index += 1; }
  };
  assert.equal(await seleniumLoginObserver(clock)(driver, 15000), true);
  assert.equal(index, 2);
});

test('Selenium route departure without authenticated state cannot pass', async () => {
  const clock = { now: 0 };
  const driver = {
    getCurrentUrl: async () => '/#/search', executeScript: async () => false,
    sleep: async ms => { clock.now += ms; }
  };
  assert.equal(await seleniumLoginObserver(clock)(driver, 1000), false);
});

test('Puppeteer smoke waits for the shared required-finding gate before blocking stop', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'),
    'utf8'
  );

  assert.match(source, /waitForRequiredFindingGate/);
  assert.match(source, /minScanSeconds:\s*Number\(env\('PTK_MIN_SCAN_SECONDS', '30'\)\)/);
  assert.match(source, /requiredFindingsTimeoutSeconds:/);
  assert.ok(source.indexOf('await waitForRequiredFindingGate(ptk, config)') < source.indexOf('await ptk.endSession({'));
  assert.doesNotMatch(source, /protocolTimeout/);
});

test('Puppeteer smoke requires visible authenticated UI journey without injected target requests', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'),
    'utf8'
  );

  assert.match(source, /await typeRequired\(page,[\s\S]*'email input'/);
  assert.match(source, /await typeRequired\(page,[\s\S]*'password input'/);
  assert.match(source, /await clickRequired\(page,[\s\S]*'login submit button'/);
  assert.match(source, /Boolean\(localStorage\.getItem\('token'\)\)/);
  assert.match(source, /journey-login-diagnostic\.json/);
  assert.match(source, /await addProductsToBasket\(page, config\)/);
  assert.match(source, /await visitBasketAndRemoveOne\(page\)/);
  assert.match(source, /await searchFor\(page, config\)/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
});

test('Puppeteer smoke waits for the rendered basket remove control before clicking it', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'),
    'utf8'
  );

  const visibleRemoveWait = "await page.waitForSelector('app-purchase-basket .cdk-column-remove button', { visible: true, timeout: 15000 });";
  const removeClick = "'basket remove control'";
  assert.ok(source.includes(visibleRemoveWait));
  assert.ok(source.indexOf(visibleRemoveWait) < source.indexOf(removeClick));
  assert.doesNotMatch(source, /waitForSelector\('app-purchase-basket mat-row, app-purchase-basket mat-table'/);
});

test('Puppeteer smoke uses the main root load without reloading inside the visible journey', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'),
    'utf8'
  );

  const journey = source.slice(
    source.indexOf('async function runUserFlow('),
    source.indexOf('\nfunction readConfig()', source.indexOf('async function runUserFlow('))
  );
  assert.doesNotMatch(journey, /page\.goto\(`/);
  assert.doesNotMatch(journey, /\.mat-grid-tile, \.mat-search_icon-search/);
  assert.ok(source.indexOf('await page.goto(`${config.baseUrl}/`, { waitUntil: \'domcontentloaded\' });') > source.indexOf('async function main()'));
  assert.ok(journey.indexOf('await dismissOverlays(page, true)') < journey.indexOf('await runLoginFlow(page, config)'));
});

test('Puppeteer smoke requires the visible Profile control and full pathname navigation', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'),
    'utf8'
  );
  const journey = source.slice(
    source.indexOf('async function runUserFlow('),
    source.indexOf('\nfunction readConfig()', source.indexOf('async function runUserFlow('))
  );

  assert.match(journey, /const profileSelector = 'button\[aria-label="Go to user profile"\]'/);
  assert.match(journey, /waitForSelector\(profileSelector, \{ visible: true, timeout: 15000 \}\)/);
  assert.match(journey, /waitForProfileControlActionable\(page, profileSelector, 15000\)/);
  assert.match(journey, /Promise\.all\(\[\s*page\.waitForNavigation\(\{ waitUntil: 'domcontentloaded', timeout: 15000 \}\),\s*clickRequired\(page, \[profileSelector\], 'profile control'\)\s*\]\)/);
  assert.match(journey, /waitForFunction\(\(\) => location\.pathname === '\/profile', \{ timeout: 15000 \}\)/);
  assert.doesNotMatch(journey, /a\[aria-label="Go to user profile"\]/);
  assert.doesNotMatch(journey, /location\.hash\.includes\('\/profile'\)/);
  assert.doesNotMatch(journey, /pathname === '\/profile'[\s\S]*\.catch\(/);
});

test('Puppeteer Profile actionability gate requires center hit-testing and safe diagnostics', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'),
    'utf8'
  );
  const gate = source.slice(
    source.indexOf('async function waitForProfileControlActionable('),
    source.indexOf('\nasync function runLoginFlow(', source.indexOf('async function waitForProfileControlActionable('))
  );

  assert.match(gate, /document\.elementFromPoint\(rect\.x \+ rect\.width \/ 2, rect\.y \+ rect\.height \/ 2\)/);
  assert.match(gate, /topmost === element \|\| element\.contains\(topmost\)/);
  assert.match(gate, /journey-profile-diagnostic\.json/);
  assert.match(gate, /tag: element\.tagName/);
  assert.match(gate, /ariaLabel: element\.getAttribute/);
  assert.doesNotMatch(gate, /textContent|innerHTML|outerHTML/);
  assert.doesNotMatch(source, /force:\s*true/);
});

function puppeteerProfilePredicate(element, topmost = element) {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'), 'utf8');
  const begin = source.indexOf('async function waitForProfileControlActionable(');
  const end = source.indexOf('\nasync function runLoginFlow(', begin);
  let predicate;
  const page = { waitForFunction: async fn => { predicate = fn; } };
  const gate = vm.runInNewContext(`(${source.slice(begin, end)})`, {
    document: { querySelector: () => element, elementFromPoint: () => topmost },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', pointerEvents: 'auto' })
  });
  return gate(page, '#profile').then(() => predicate('#profile'));
}

function profileElement(animations = [], parentElement = null) {
  return { parentElement, getAnimations: () => animations,
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 100, height: 40 }),
    contains: () => false };
}

test('Puppeteer Profile rejects opening self and ancestor animations', async () => {
  assert.equal(await puppeteerProfilePredicate(profileElement([{ playState: 'running' }])), false);
  const menu = profileElement([{ playState: 'running' }]);
  assert.equal(await puppeteerProfilePredicate(profileElement([], menu)), false);
  assert.equal(await puppeteerProfilePredicate(profileElement([{ playState: 'idle', pending: true }])), false);
});

test('Puppeteer Profile accepts settled controls but never a covering overlay', async () => {
  const control = profileElement([{ playState: 'finished' }], profileElement([]));
  assert.equal(await puppeteerProfilePredicate(control), true);
  assert.equal(await puppeteerProfilePredicate(control, { tagName: 'DIV' }), false);
});

test('Puppeteer executes natural A → A → B with successful XHR evidence', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'), 'utf8');
  const begin = source.indexOf('function isApplicationBasketResponse(');
  const end = source.indexOf('\nasync function assertBasketRows(', begin);
  const clicks = [];
  let observer;
  let pending;
  const response = method => ({ url: () => 'http://localhost:3001/api/BasketItems/' + (method === 'POST' ? '' : '42'),
    status: () => 200, request: () => ({ method: () => method, resourceType: () => 'xhr' }) });
  const page = {
    on: (_, fn) => { observer = fn; }, off: (_, fn) => assert.equal(fn, observer),
    waitForResponse: async predicate => new Promise(resolve => { pending = { predicate, resolve }; }),
    $$: async () => [0, 1].map(index => ({ click: async () => {
      clicks.push(index);
      if (clicks.length === 2) observer(response('GET'));
      const item = response(clicks.length === 2 ? 'PUT' : 'POST');
      observer(item);
      assert.equal(pending.predicate(item), true);
      pending.resolve(item);
    } }))
  };
  let artifact;
  const add = vm.runInNewContext(`${source.slice(begin, end)}; addProductsToBasket`, {
    URL, withTimeout: promise => promise, writeJsonArtifact: (_, value) => { artifact = value; }
  });
  await add(page, { baseUrl: 'http://localhost:3001' });
  assert.deepEqual(clicks, [0, 0, 1]);
  assert.equal(artifact.counts.POST, 2);
  assert.equal(artifact.counts.GET, 1);
  assert.equal(artifact.counts.PUT, 1);
  const search = source.slice(source.indexOf('async function searchFor('), source.indexOf('async function runUserFlow('));
  assert.doesNotMatch(search, /goHome|\.catch\(/);
  assert.match(source, /assertBasketRows\(page, 2\)[\s\S]*assertBasketRows\(page, 1\)/);
});

test('Cypress journey admits only same-origin application XHR, not scanner fetch', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/cypress/smoke/juice-shop-smoke.cy.js'), 'utf8');
  const begin = source.indexOf('function isApplicationRequest(');
  const end = source.indexOf('\nfunction observeApplicationRequest(', begin);
  const predicate = vm.runInNewContext(`(${source.slice(begin, end)})`, {
    URL, Cypress: { config: () => 'http://localhost:3001' }
  });
  assert.equal(predicate({ resourceType: 'xhr', url: 'http://localhost:3001/api/BasketItems/' }), true);
  for (const resourceType of ['fetch', undefined]) {
    assert.equal(predicate({ resourceType, url: 'http://localhost:3001/api/BasketItems/' }), false);
  }
  assert.equal(predicate({ resourceType: 'xhr', url: 'http://elsewhere.invalid/api/BasketItems/' }), false);
  assert.doesNotMatch(source, /cy\.request\(|win\.fetch\(|location\.hash\s*=|force:\s*true|ensureSmokeUser|exerciseJwtCookieSurface/);
  assert.equal((source.match(/cy\.visit\(/g) || []).length, 1);
  assert.ok(source.indexOf('cy.ptkStartSession(') < source.indexOf('cy.visit("/")'));
  assert.match(source, /dismissOverlays\(true\);[\s\S]*runLoginFlow\(\);[\s\S]*openProfilePage\(\);[\s\S]*goHome\(\);[\s\S]*addProductsToBasket\(\);[\s\S]*visitBasketAndRemoveOne\(\);[\s\S]*typeIntoSearch\(SEARCH_TERM\)/);
  assert.match(source, /\.eq\(0\)\.click\(\)[\s\S]*\.eq\(0\)\.click\(\)[\s\S]*\.eq\(1\)\.click\(\)/);
  assert.match(source, /assertBasketRows\(2\)[\s\S]*assertBasketRows\(1\)/);
  assert.match(source, /get\(welcome, \{ timeout: 15000 \}\)\.should\("be.visible"\)\.click\(\)/);
});

test('Cypress natural response assertion rejects an admitted HTTP failure', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/cypress/smoke/juice-shop-smoke.cy.js'), 'utf8');
  const begin = source.indexOf('function waitForApplicationResponse(');
  const end = source.indexOf('\nfunction runLoginFlow(', begin);
  let status = 200;
  const wait = vm.runInNewContext(`(${source.slice(begin, end)})`, {
    cy: { wait: async (alias, options) => {
      assert.equal(alias, '@basket'); assert.equal(options.timeout, 15000);
      return { request: { method: 'POST' }, response: { statusCode: status } };
    } },
    expect: value => ({ to: { be: { within: (min, max) => assert.ok(value >= min && value <= max) } } })
  });
  assert.equal((await wait('basket')).status, 200);
  status = 500;
  await assert.rejects(wait('basket'));
  status = 0;
  await assert.rejects(wait('basket'));
});


function puppeteerRequiredControlSource(name, end) {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/puppeteer/smoke/juice_shop_scan.cjs'), 'utf8');
  const begin = source.indexOf('async function ' + name + '('), finish = source.indexOf('\nasync function ' + end + '(', begin);
  assert.ok(begin >= 0 && finish > begin); return source.slice(begin, finish);
}

async function puppeteerRequiredControlPredicate(state = {}) {
  const element = { disabled: !!state.disabled, getAttribute: () => state.ariaDisabled ? 'true' : null,
    getBoundingClientRect: () => ({ x: 1, y: 1, width: 10, height: 10 }),
    getAnimations: () => state.moving ? [{ pending: false, playState: 'running' }] : [], contains: node => node === element };
  let predicate;
  const gate = vm.runInNewContext('(' + puppeteerRequiredControlSource('waitForProfileControlActionable', 'runLoginFlow') + ')', {
    document: { querySelector: () => state.absent ? null : element, elementFromPoint: () => state.covered ? {} : element },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', pointerEvents: state.pointer || 'auto' })
  });
  await gate({ waitForFunction: async (fn, options) => { predicate = fn; assert.equal(options.timeout, 3000); } }, '#navbarLoginButton', 3000, 'Login');
  return predicate('#navbarLoginButton');
}

test('Puppeteer required menu controls reject animated, covered and nonpointer clicks', async () => {
  for (const state of [{ moving: true }, { moving: true, pointer: 'none', covered: true }, { covered: true }, { pointer: 'none' }]) {
    assert.equal(await puppeteerRequiredControlPredicate(state), false);
  }
  assert.equal(await puppeteerRequiredControlPredicate(), true);
});

test('Puppeteer required menu controls reject absent and disabled elements', async () => {
  for (const state of [{ absent: true }, { disabled: true }, { ariaDisabled: true }]) assert.equal(await puppeteerRequiredControlPredicate(state), false);
});

test('Puppeteer menu actionability precedes original normal clicks without changing route budget', async () => {
  const calls = [], stop = new Error('stop before credential entry');
  const login = vm.runInNewContext('(' + puppeteerRequiredControlSource('runLoginFlow', 'goHome') + ')', {
    URL, waitForProfileControlActionable: async (_page, selector, timeout) => calls.push(['gate', selector, timeout]),
    clickRequired: async (_page, selectors) => calls.push(['click', selectors[0]])
  });
  await assert.rejects(login({ on() {}, off() {}, waitForFunction: async (_fn, options) => { calls.push(['route', options.timeout]); throw stop; } }, {}), error => error === stop);
  assert.deepEqual(calls, [['gate', '#navbarAccount', 3000], ['click', '#navbarAccount'], ['gate', '#navbarLoginButton', 3000], ['click', '#navbarLoginButton'], ['route', 15000]]);
});

test('Puppeteer shared Profile default keeps fifteen-second budget and diagnostic contract', async () => {
  const writes = [], diagnostic = { route: null, element: null, topmost: null, box: null };
  const gate = vm.runInNewContext('(' + puppeteerRequiredControlSource('waitForProfileControlActionable', 'runLoginFlow') + ')', {
    writeJsonArtifact: (name, value) => writes.push([name, value])
  });
  await assert.rejects(gate({ waitForFunction: async (_fn, options) => { assert.equal(options.timeout, 15000); throw Error('fixture timeout'); }, evaluate: async () => diagnostic }, '#profile'), /^Error: Profile control did not become actionable:/);
  assert.deepEqual(writes, [['journey-profile-diagnostic.json', diagnostic]]);
});

function cypressHomeHarness(visibleSelector) {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/cypress/smoke/juice-shop-smoke.cy.js'), 'utf8');
  const clickBegin = source.indexOf('function clickRequired('), clickEnd = source.indexOf('\nfunction typeRequired(', clickBegin);
  const homeBegin = source.indexOf('function goHome('), homeEnd = source.indexOf('\nfunction addProductsToBasket(', homeBegin);
  assert.ok(clickBegin >= 0 && clickEnd > clickBegin && homeBegin >= 0 && homeEnd > homeBegin);
  const calls = [], absent = new Error('visible home control absent');
  const cy = { get(selector, options) {
    assert.equal(options.timeout, 15000);
    if (selector === "button[aria-label='Add to Basket']") return { should(...args) { calls.push(['basket', ...args]); } };
    calls.push(['get', selector]);
    let found = selector.split(', ').includes(visibleSelector);
    const chain = {
      filter(value) { assert.equal(value, ':visible'); return chain; },
      first() { return chain; },
      should(value) { assert.equal(value, 'be.visible'); if (!found) throw absent; return chain; },
      click(...args) { assert.deepEqual(args, []); calls.push(['click', visibleSelector]); return chain; }
    };
    return chain;
  } };
  const goHome = vm.runInNewContext(`${source.slice(clickBegin, clickEnd)}\n(${source.slice(homeBegin, homeEnd)})`, {
    cy, dismissOverlays: () => calls.push(['dismiss'])
  });
  return { goHome, calls, absent, source: source.slice(clickBegin, clickEnd) + source.slice(homeBegin, homeEnd) };
}

test('Cypress Home uses each ordinary visible canonical control, including relative/root anchors', () => {
  for (const selector of ["button[aria-label='Back to homepage']", '#navbarLogo', "a[href='./#/']", "a[href='/#/']"]) {
    const harness = cypressHomeHarness(selector);
    harness.goHome();
    assert.deepEqual(harness.calls.slice(1), [['click', selector], ['dismiss'], ['basket', 'have.length.at.least', 2]]);
  }
});

test('Cypress Home cannot bypass absent visible control or force/hash-navigate', () => {
  const harness = cypressHomeHarness(null);
  assert.throws(harness.goHome, error => error === harness.absent);
  assert.equal(harness.calls.length, 1);
  assert.doesNotMatch(harness.source, /force\s*:|location\s*[.[]|cy\.visit\(|navigateSpaHash|fetch\s*\(/);
});

function cypressCartHarness({ absent = false, staysHidden = false, remount = false } = {}) {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/cypress/smoke/juice-shop-smoke.cy.js'), 'utf8');
  const clickBegin = source.indexOf('function clickRequired('), clickEnd = source.indexOf('\nfunction typeRequired(', clickBegin);
  const cartBegin = source.indexOf('function visitBasketAndRemoveOne('), cartEnd = source.indexOf('\ndescribe(', cartBegin);
  assert.ok(clickBegin >= 0 && clickEnd > clickBegin && cartBegin >= 0 && cartEnd > cartBegin);
  const selector = "button[aria-label='Show the shopping cart']", calls = [], failure = new Error('cart unavailable');
  let current = { visible: false }, cartQueries = 0;
  const cy = { get(value, options) {
    assert.equal(options.timeout, 15000);
    if (value !== selector) return { filter() { return this; }, first() { return this; }, should() { return this; }, click(...args) { assert.deepEqual(args, []); calls.push(['remove']); } };
    calls.push(['get', ++cartQueries]);
    if (absent) throw failure;
    const subject = current;
    const chain = {
      scrollIntoView(...args) { assert.deepEqual(args, []); calls.push(['scroll']); if (remount) current = { visible: !staysHidden }; else current.visible = !staysHidden; return chain; },
      filter(value) { assert.equal(value, ':visible'); calls.push(['filter']); if (!subject.visible) throw failure; return chain; },
      first() { return chain; },
      should(value) { assert.equal(value, 'be.visible'); assert.equal(subject.visible, true); calls.push(['visible']); return chain; },
      click(...args) { assert.deepEqual(args, []); assert.equal(subject, current, 'fresh query must own the post-scroll element'); calls.push(['click']); return chain; }
    };
    return chain;
  } };
  const visit = vm.runInNewContext(`${source.slice(clickBegin, clickEnd)}\n(${source.slice(cartBegin, cartEnd)})`, {
    cy, assertBasketRows: count => calls.push(['rows', count])
  });
  return { visit, calls, failure, source: source.slice(clickBegin, clickEnd) + source.slice(cartBegin, cartEnd) };
}

test('Cypress cart scrolls normally before visibility selection, then re-queries before existing visible click', () => {
  const h = cypressCartHarness(); h.visit();
  assert.deepEqual(h.calls, [['get', 1], ['scroll'], ['get', 2], ['filter'], ['visible'], ['click'], ['rows', 2], ['remove'], ['rows', 1]]);
});

test('Cypress cart fresh query handles remount after scroll without reusing the old subject', () => {
  const h = cypressCartHarness({ remount: true }); h.visit();
  assert.equal(h.calls.filter(([name]) => name === 'get').length, 2);
  assert.equal(h.calls.filter(([name]) => name === 'click').length, 1);
});

test('Cypress absent or still-hidden cart cannot bypass its original visibility or row gates', () => {
  for (const options of [{ absent: true }, { staysHidden: true }]) {
    const h = cypressCartHarness(options); assert.throws(h.visit, error => error === h.failure);
    assert.equal(h.calls.some(([name]) => ['click', 'rows', 'remove'].includes(name)), false);
    if (options.absent) assert.equal(h.calls.some(([name]) => name === 'scroll'), false);
  }
});

test('Cypress cart scrolling does not force actions, remove filters or add route/request/wait fallbacks', () => {
  const h = cypressCartHarness();
  assert.doesNotMatch(h.source, /force\s*:|cy\.wait\(|cy\.visit\(|fetch\s*\(|navigateSpaHash|location\s*[.[]/);
  assert.equal((h.source.match(/scrollIntoView\(\)/g) || []).length, 1);
  assert.match(h.source, /\.filter\(":visible"\)\.first\(\)[\s\S]*\.should\("be.visible"\)\.click\(\)/);
});

function cypressFrameworkStatusHarness() {
  const source = fs.readFileSync(path.resolve(__dirname, '../frameworks/cypress/smoke/juice-shop-smoke.cy.js'), 'utf8');
  const latchStart = source.indexOf('let frameworkFailed = false;');
  const latchEnd = source.indexOf('\nfunction requiredEngines(', latchStart);
  const writeStart = source.indexOf('function writeFrameworkRunArtifact(');
  const writeEnd = source.indexOf('\n// The caller', writeStart);
  assert.ok(latchStart >= 0 && latchEnd > latchStart && writeStart >= 0 && writeEnd > writeStart);
  const handlers = {}, artifacts = [], returned = {};
  const write = vm.runInNewContext(`${source.slice(latchStart, latchEnd)}\n(${source.slice(writeStart, writeEnd)})`, {
    Cypress: { on: (name, callback) => { handlers[name] = callback; }, env: () => null, config: () => null, browser: { name: 'fixture' } },
    frameworkStartedAt: 'fixture', Date,
    writeJsonArtifact: (name, payload) => { artifacts.push({ name, payload }); return returned; }
  });
  return { write, handlers, artifacts, returned };
}

test('Cypress aggregate status retains journey failure through later passing lifecycle test', () => {
  const h = cypressFrameworkStatusHarness();
  h.handlers['test:after:run']({ state: 'failed' });
  h.handlers['test:after:run']({ state: 'passed' });
  assert.equal(h.write('passed'), h.returned);
  assert.equal(h.artifacts[0].payload.status, 'failed');
  assert.equal(h.artifacts[0].payload.failureReason, 'A Cypress test or hook failed');
  h.write('passed'); assert.equal(h.artifacts[1].payload.status, 'failed');
});

test('Cypress aggregate status preserves clean pass, started and explicit failure metadata', () => {
  const h = cypressFrameworkStatusHarness();
  h.handlers['test:after:run']({ state: 'passed' }); h.write('passed');
  assert.equal(h.artifacts[0].payload.status, 'passed'); assert.equal(h.artifacts[0].payload.failureReason, null);
  h.handlers['test:after:run']({ state: 'failed', error: new Error('private hook failure') });
  h.write('started'); assert.equal(h.artifacts[1].payload.status, 'started');
  h.write('failed', 'existing reason'); assert.equal(h.artifacts[2].payload.failureReason, 'existing reason');
  assert.doesNotMatch(JSON.stringify(h.artifacts), /private hook failure/);
});

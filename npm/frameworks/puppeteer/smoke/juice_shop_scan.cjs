#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const helpers = require('../../../scripts/framework-smoke-helpers.cjs');

const {
  evaluateRequiredFindings,
  logFindingGate,
  missingRequirementDescriptions,
  waitForProgressEvidence,
  waitForRequiredFindingGate
} = helpers;

function loadPtkPuppeteer() {
  const packageRoot = process.env.PTK_PACKAGE_ROOT;
  if (process.env.PTK_RELEASE_TEST_MODE === 'package' && packageRoot) {
    return require(path.join(packageRoot, 'frameworks', 'puppeteer', 'index.cjs'));
  }
  return require('../src/index.cjs');
}

const { launchPtkBrowser, normalizeEngines } = loadPtkPuppeteer();

function env(name, fallback = null) {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function normalizeAppBaseUrl(value) {
  const parsed = new URL(String(value || 'http://localhost:3001'));
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`Application URL must use http or https: ${value}`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function toBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function toOptionalBoolean(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return toBoolean(value, undefined);
}

function isoNow() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function artifactDir() {
  const dir = path.resolve(env('PTK_ARTIFACTS_DIR', path.join(process.cwd(), '.ptk', 'artifacts', 'puppeteer-juice-shop')));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeName(name) {
  return String(name).replace(/[^A-Za-z0-9_.-]/g, '_');
}

function writeJsonArtifact(name, payload) {
  const filePath = path.join(artifactDir(), safeName(name));
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Artifact written: ${filePath}`);
  return filePath;
}

function frameworkPayload(config, status, failureReason = null) {
  return {
    framework: 'puppeteer',
    browser: config.browser,
    mode: env('PTK_RELEASE_TEST_MODE', 'source'),
    packageRoot: env('PTK_PACKAGE_ROOT'),
    sdkRoot: path.resolve(__dirname, '..'),
    extensionPath: config.extensionPath,
    targetUrl: config.baseUrl,
    profileDir: config.profileDir,
    artifactsDir: artifactDir(),
    startedAt: config.startedAt,
    endedAt: status === 'started' ? null : isoNow(),
    status,
    failureReason
  };
}

function progressEngines(progress) {
  return progress && progress.engines && typeof progress.engines === 'object' ? progress.engines : {};
}

function evaluateEngineGate(progress, requiredEngines) {
  const engines = progressEngines(progress);
  const observed = Object.keys(engines).map((name) => name.toUpperCase()).sort();
  const required = Array.from(new Set(requiredEngines.map((name) => String(name).toUpperCase()))).sort();
  const missing = required.filter((name) => !observed.includes(name));
  const errorEngines = Object.entries(engines)
    .filter(([, payload]) => payload && payload.status === 'error')
    .map(([name]) => name.toUpperCase())
    .sort();
  return {
    requiredEngines: required,
    observedEngines: observed,
    missingEngines: missing,
    errorEngines,
    passed: missing.length === 0 && errorEngines.length === 0
  };
}

function findingsFromPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload && payload.findings)) return payload.findings;
  if (Array.isArray(payload && payload.data && payload.data.findings)) return payload.data.findings;
  return [];
}

async function clickIfPresent(page, selectors) {
  for (const selector of selectors) {
    let element = null;
    try {
      element = await page.$(selector);
    } catch (_) {
      continue;
    }
    if (!element) continue;
    try {
      await withTimeout(element.click(), 3000);
      return true;
    } catch (_) {
      // Try the next selector.
    }
  }
  return false;
}

async function typeIfPresent(page, selectors, value) {
  for (const selector of selectors) {
    let element = null;
    try {
      element = await page.$(selector);
    } catch (_) {
      continue;
    }
    if (!element) continue;
    try {
      await withTimeout(element.click({ clickCount: 3 }), 3000);
      await withTimeout(element.type(value), 3000);
      return true;
    } catch (_) {
      // Try the next selector.
    }
  }
  return false;
}

async function clickRequired(page, selectors, label) {
  if (!await clickIfPresent(page, selectors)) {
    throw new Error(`Could not click required ${label}`);
  }
}

async function typeRequired(page, selectors, value, label) {
  if (!await typeIfPresent(page, selectors, value)) {
    throw new Error(`Could not type into required ${label}`);
  }
}

function withTimeout(promise, timeoutMs) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function dismissOverlays(page, initial = false) {
  if (initial) {
    const welcome = "button[aria-label='Close Welcome Banner']";
    await page.waitForSelector(welcome, { visible: true, timeout: 15000 });
    await clickRequired(page, [welcome], 'welcome close control');
    await page.waitForSelector(welcome, { hidden: true, timeout: 15000 });
  }
  await clickIfPresent(page, [
    "button[aria-label='Close Welcome Banner']",
    "button[aria-label='close Welcome Banner']",
    '.close-dialog',
    'mat-dialog-container button'
  ]);
  await clickIfPresent(page, [
    "a[aria-label='dismiss cookie message']",
    "button[aria-label='dismiss cookie message']",
    '.cc-dismiss'
  ]);
}

async function waitForLoginSuccess(page, timeoutMs = 15000) {
  return page.waitForFunction(() => !location.hash.includes('/login')
    && Boolean(localStorage.getItem('token')), { timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);
}

async function waitForProfileControlActionable(page, selector, timeoutMs = 15000, label = 'Profile') {
  try {
    await page.waitForFunction(profileSelector => {
      const element = document.querySelector(profileSelector);
      if (!element) return false;
      if (element.disabled || element.getAttribute?.('aria-disabled') === 'true') return false;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
      // A centre hit-test can pass while the Material menu is still scaling.
      // Wait for this control's own/ancestor animations, never disable them.
      for (let node = element; node; node = node.parentElement) {
        if (node.getAnimations().some(animation => animation.pending || animation.playState === 'running')) return false;
      }
      const topmost = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return topmost === element || element.contains(topmost);
    }, { timeout: timeoutMs }, selector);
  } catch (error) {
    const diagnostic = await page.evaluate(profileSelector => {
      const summarize = element => element ? {
        tag: element.tagName,
        id: element.id || null,
        classes: String(element.className || '').slice(0, 200),
        ariaLabel: element.getAttribute?.('aria-label') || null
      } : null;
      const element = document.querySelector(profileSelector);
      const rect = element?.getBoundingClientRect();
      const topmost = rect
        ? document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
        : null;
      return {
        route: location.pathname + location.hash,
        element: summarize(element),
        topmost: summarize(topmost),
        box: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null
      };
    }, selector).catch(() => ({ route: null, element: null, topmost: null, box: null }));
    writeJsonArtifact(label === 'Profile' ? 'journey-profile-diagnostic.json' : 'journey-login-control-diagnostic.json', diagnostic);
    throw new Error(`${label} control did not become actionable: ${JSON.stringify(diagnostic)}`);
  }
}

async function runLoginFlow(page, config) {
  const loginResponses = [];
  const observeLogin = response => {
    try {
      const url = new URL(response.url());
      if (url.origin === new URL(config.baseUrl).origin && url.pathname === '/rest/user/login') {
        loginResponses.push({ method: response.request().method(), status: response.status() });
      }
    } catch (_) {}
  };
  page.on('response', observeLogin);
  try {
    await waitForProfileControlActionable(page, '#navbarAccount', 3000, 'Account');
    await clickRequired(page, ['#navbarAccount'], 'account menu');
    await waitForProfileControlActionable(page, '#navbarLoginButton', 3000, 'Login');
    await clickRequired(page, ['#navbarLoginButton'], 'login menu item');
    await page.waitForFunction(() => location.hash.includes('/login'), { timeout: 15000 });
    await page.waitForSelector('#email, input#emailControl', { visible: true, timeout: 15000 });
    await dismissOverlays(page);
    await typeRequired(page, [
      '#email',
      'input#emailControl',
      "input[formcontrolname='email']",
      "input[type='email']"
    ], config.loginEmail, 'email input');
    await typeRequired(page, [
      '#password',
      'input#passwordControl',
      "input[formcontrolname='password']",
      "input[type='password']"
    ], config.loginPassword, 'password input');
    await clickRequired(page, [
      '#loginButton',
      'button#loginButton',
      "button[type='submit']"
    ], 'login submit button');
    if (!await waitForLoginSuccess(page, 15000)) {
      writeJsonArtifact('journey-login-diagnostic.json', {
        loginResponses,
        page: await page.evaluate(() => ({
          route: location.pathname + location.hash,
          authenticated: Boolean(localStorage.getItem('token')),
          emailValid: document.querySelector('#email')?.validity?.valid,
          passwordValid: document.querySelector('#password')?.validity?.valid,
          submitDisabled: document.querySelector('#loginButton')?.disabled,
          formError: document.querySelector('#login-form .error')?.textContent?.trim() || null
        }))
      });
      throw new Error('Login did not complete. Verify PTK_LOGIN_EMAIL/PTK_LOGIN_PASSWORD or the Juice Shop fixture user setup.');
    }
  } finally {
    page.off('response', observeLogin);
  }
}

async function goHome(page) {
  await clickRequired(page, [
    'button[aria-label="Back to homepage"]',
    "a[href='./#/']",
    "a[href='/#/']",
    '#navbarLogo'
  ], 'home control');
  await dismissOverlays(page);
  await page.waitForSelector("button[aria-label='Add to Basket']", { visible: true, timeout: 15000 });
}

function isApplicationBasketResponse(response, baseUrl) {
  const request = response.request();
  const url = new URL(response.url());
  return url.origin === new URL(baseUrl).origin && request.resourceType() === 'xhr'
    && ((request.method() === 'POST' && /^\/api\/BasketItems\/?$/.test(url.pathname))
      || (['GET', 'PUT'].includes(request.method()) && /^\/api\/BasketItems\/[^/]+$/.test(url.pathname)));
}

async function addProductsToBasket(page, config) {
  const observed = [];
  const observe = response => {
    if (isApplicationBasketResponse(response, config.baseUrl)) {
      observed.push({ method: response.request().method(), status: response.status() });
    }
  };
  page.on('response', observe);
  try {
    for (const [index, method] of [[0, 'POST'], [0, 'PUT'], [1, 'POST']]) {
      const buttons = await page.$$("button[aria-label='Add to Basket']");
      if (buttons.length < 2) throw new Error('The visible journey requires two distinct products.');
      const [response] = await Promise.all([
        page.waitForResponse(response => isApplicationBasketResponse(response, config.baseUrl)
          && response.request().method() === method, { timeout: 15000 }),
        withTimeout(buttons[index].click(), 10000)
      ]);
      if (response.status() < 200 || response.status() >= 400) throw new Error(`Basket ${method} failed: ${response.status()}`);
    }
    const counts = Object.fromEntries(['POST', 'GET', 'PUT'].map(method => [method,
      observed.filter(item => item.method === method && item.status >= 200 && item.status < 400).length]));
    writeJsonArtifact('journey-basket-traffic.json', { counts, responses: observed });
    if (counts.POST < 2 || counts.GET < 1 || counts.PUT < 1) throw new Error('Missing natural A → A → B basket traffic');
  } finally {
    page.off('response', observe);
  }
}

async function assertBasketRows(page, expected) {
  await page.waitForFunction(count => {
    const rows = [...document.querySelectorAll('app-purchase-basket mat-row')]
      .filter(row => row.getBoundingClientRect().width > 0 && row.getBoundingClientRect().height > 0);
    const signatures = rows.map(row => String(row.innerText || '').replace(/\s+/g, ' ').trim());
    return rows.length === count && signatures.every(Boolean) && new Set(signatures).size === count;
  }, { timeout: 15000 }, expected);
}

async function visitBasketAndRemoveOne(page) {
  await clickRequired(page, ['button[aria-label="Show the shopping cart"]'], 'basket control');
  await assertBasketRows(page, 2);
  await page.waitForSelector('app-purchase-basket .cdk-column-remove button', { visible: true, timeout: 15000 });
  await clickRequired(page, [
    'app-purchase-basket button[aria-label="Remove from Basket"]',
    'app-purchase-basket .cdk-column-remove button',
    'app-purchase-basket mat-cell.cdk-column-remove button',
    'app-purchase-basket mat-row mat-cell:nth-of-type(5) button'
  ], 'basket remove control');
  await assertBasketRows(page, 1);
}

async function searchFor(page, config) {
  await clickRequired(page, [
    "button[aria-label='Search']",
    '.mat-search_icon-search'
  ], 'search button');
  // Juice Shop creates the input before its expansion animation gives it a
  // clickable width. Puppeteer's ElementHandle.click() does not wait for that.
  await page.waitForFunction(() => {
    const input = document.querySelector('#searchQuery input');
    if (!input || input.disabled) return false;
    const rect = input.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit === input || input.contains(hit);
  }, { timeout: 5000 });
  await typeRequired(page, [
    'input#searchQuery',
    '#searchQuery input',
    "input[placeholder*='Search']",
    "input[aria-label='Search']",
    "input[type='search']"
  ], config.searchTerm, 'search input');
  await page.keyboard.press('Enter');
  await page.waitForFunction(searchOutcomeApplied, { timeout: 15000 }, config.searchTerm);
}

function searchOutcomeApplied(expected) {
  const [route, query = ''] = String(location.hash || '').split('?');
  return route === '#/search' && new URLSearchParams(query).get('q') === expected
    && document.querySelector('#searchValue')?.textContent?.includes(expected) === true;
}

async function runUserFlow(page, config) {
  if (!config.loginEmail || !config.loginPassword || config.loginEmail === 'YOUR_USERNAME' || config.loginPassword === 'YOUR_PASSWORD') {
    throw new Error('Prepared PTK_LOGIN_EMAIL/PTK_LOGIN_PASSWORD are required');
  }
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(20000);
  await page.setViewport({ width: 1433, height: 990 });
  await dismissOverlays(page, true);
  await runLoginFlow(page, config);
  await clickRequired(page, ['#navbarAccount'], 'account menu');
  const profileSelector = 'button[aria-label="Go to user profile"]';
  await page.waitForSelector(profileSelector, { visible: true, timeout: 15000 });
  await waitForProfileControlActionable(page, profileSelector, 15000);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }),
    clickRequired(page, [profileSelector], 'profile control')
  ]);
  await page.waitForFunction(() => location.pathname === '/profile', { timeout: 15000 });
  await goHome(page);
  await addProductsToBasket(page, config);
  await visitBasketAndRemoveOne(page);
  await searchFor(page, config);
}

function readConfig() {
  const engines = normalizeEngines(env('PTK_ENGINES', 'DAST,IAST,SAST,SCA'));
  return {
    startedAt: isoNow(),
    baseUrl: normalizeAppBaseUrl(env('JUICE_SHOP_URL', 'http://localhost:3001')),
    browser: env('PTK_BROWSER', 'chrome-for-testing'),
    project: env('PTK_PROJECT', 'juice-shop-puppeteer-smoke'),
    engines,
    policyCode: env('PTK_POLICY_CODE'),
    extensionPath: env('PTK_EXTENSION_PATH') || env('PTK_EXTENSION_DIR'),
    profileDir: env('PTK_PROFILE_DIR') || path.join(os.tmpdir(), `ptk-puppeteer-profile-${Date.now()}`),
    executablePath: env('PTK_PUPPETEER_EXECUTABLE_PATH') || env('PTK_EXECUTABLE_PATH') || env('PTK_CHROME_BINARY'),
    headless: toBoolean(env('PTK_HEADLESS'), false),
    immediateAnalysis: toOptionalBoolean(env('PTK_IMMEDIATE_ANALYSIS')),
    loginEmail: env('PTK_LOGIN_EMAIL', env('PTK_JUICE_USERNAME', 'YOUR_USERNAME')),
    loginPassword: env('PTK_LOGIN_PASSWORD', env('PTK_JUICE_PASSWORD', 'YOUR_PASSWORD')),
    searchTerm: env('PTK_SEARCH_TERM', 'test'),
    readyTimeoutMs: Number(env('PTK_READY_TIMEOUT_MS', '30000')),
    progressTimeoutMs: Number(env('PTK_PROGRESS_TIMEOUT_MS', '60000')),
    minScanSeconds: Number(env('PTK_MIN_SCAN_SECONDS', '30')),
    requiredFindingsTimeoutSeconds: Number(env('PTK_REQUIRED_FINDINGS_TIMEOUT', env('PTK_MAX_SCAN_SECONDS', '300'))),
    findingsLimit: Number(env('PTK_FINDINGS_LIMIT', '500'))
  };
}

async function main() {
  const config = readConfig();
  let browser = null;
  let status = 'failed';
  let failureReason = null;

  writeJsonArtifact('framework-run.json', frameworkPayload(config, 'started'));

  try {
    const launched = await launchPtkBrowser({
      extensionPath: config.extensionPath,
      profileDir: config.profileDir,
      executablePath: config.executablePath,
      headless: config.headless
    });
    browser = launched.browser;
    config.extensionPath = launched.extensionPath;
    config.profileDir = launched.profileDir;

    writeJsonArtifact('browser-launch.json', {
      browserName: config.browser,
      browserVersion: await launched.browser.version().catch(() => null),
      executablePath: launched.launchOptions.executablePath || null,
      headless: launched.launchOptions.headless,
      extensionPath: launched.extensionPath,
      profileMode: 'user-data-dir',
      profileDir: launched.profileDir,
      launchArgs: launched.launchOptions.args,
      targetUrl: config.baseUrl
    });
    writeJsonArtifact('framework-run.json', frameworkPayload(config, 'started'));

    const { page, ptk } = launched;
    const startOptions = {
      project: config.project,
      engines: config.engines,
      policyCode: config.policyCode
    };
    await page.goto(`${config.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    const bridgeInfo = await ptk.waitReady(config.readyTimeoutMs);
    console.log('PTK bridge ready:', {
      version: bridgeInfo.version,
      capabilities: bridgeInfo.capabilities
    });

    const startResult = await ptk.startSession(startOptions);
    config.scanStartedAt = Date.now();
    writeJsonArtifact('session_start.json', {
      status: 'started',
      startedAt: isoNow(),
      sessionId: startResult.sessionId,
      response: startResult
    });

    await runUserFlow(page, config);

    const preStopFindingsResult = await waitForRequiredFindingGate(ptk, config);
    const progress = await waitForProgressEvidence(ptk, config.engines, config.progressTimeoutMs);
    const engineGate = evaluateEngineGate(progress, config.engines);

    writeJsonArtifact('progress-summary.json', progress);
    writeJsonArtifact('engine_gate.json', engineGate);

    const stopResult = await ptk.endSession({
      wait: true,
      includeFindings: true,
      limit: config.findingsLimit,
      immediateAnalysis: config.immediateAnalysis
    });
    const finalFindingPayload = Array.isArray(stopResult.findings)
      ? { findings: stopResult.findings, truncated: stopResult.truncated === true }
      : preStopFindingsResult.payload;
    const finalFindings = findingsFromPayload(finalFindingPayload);
    const findingGate = evaluateRequiredFindings(finalFindings, config.engines);

    writeJsonArtifact('findings.json', finalFindingPayload);
    writeJsonArtifact('finding_gate.json', findingGate);
    writeJsonArtifact('scan_stop.json', {
      stopSucceeded: stopResult.ok !== false,
      response: stopResult
    });
    writeJsonArtifact('session_stats.json', stopResult.stats || (stopResult.summary && stopResult.summary.stats) || {});
    logFindingGate(findingGate);

    let gateError = null;
    if (!engineGate.passed) {
      gateError = new Error(`Puppeteer engine gate failed: missing ${engineGate.missingEngines.join(', ')}`);
    } else if (!findingGate.ok) {
      gateError = new Error(
        `Required Juice Shop findings were not all observed: ${missingRequirementDescriptions(findingGate).join(', ')}`
      );
    }

    if (gateError) throw gateError;
    status = 'passed';
  } catch (error) {
    failureReason = error && error.message ? error.message : String(error);
    try {
      writeJsonArtifact('failure.json', {
        error: failureReason,
        stack: error && error.stack ? error.stack : null
      });
    } catch (_) {}
    throw error;
  } finally {
    writeJsonArtifact('framework-run.json', frameworkPayload(config, status, failureReason));
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  });
}

module.exports = { searchFor, searchOutcomeApplied };

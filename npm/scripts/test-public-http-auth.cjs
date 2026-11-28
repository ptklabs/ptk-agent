'use strict';
// Manual auth-only feasibility check through Agent's existing context factory.
const assert = require('node:assert/strict');
const path = require('node:path');
const { startAuthProxy, guardAuthContext } = require('./auth-surface-proxy.cjs');
const root = process.env.PTK_INSTALLED_PACKAGE_ROOT;
assert(root && process.argv.includes('--approved-auth-only'));
const playwright = require(path.resolve(root, '../playwright'));
const { createBrowserContext, closeBrowserSession } = require(path.join(root, 'agents/src/browser/context.cjs'));
async function main() {
  const origin = 'https://authenticationtest.com';
  const username = process.env.PTK_AUTH_TEST_USERNAME, password = process.env.PTK_AUTH_TEST_PASSWORD;
  assert(username && password, 'Supply HTTP authentication credentials');
  const proxy = await startAuthProxy(origin); let session;
  try {
    session = await createBrowserContext(playwright, { target: { baseUrl: origin }, ptk: { enabled: false } }, {
      launchOptions: { headless: true, chromiumSandbox: true, executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', proxy: proxy.proxy },
      contextOptions: { serviceWorkers: 'block', httpCredentials: { origin, username, password } }
    });
    const guard = await guardAuthContext(session.context, origin, 0);
    const page = await session.context.newPage();
    const response = await page.goto(`${origin}/HTTPAuth/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const indicators = await page.evaluate(() => ({
      success: Array.from(document.querySelectorAll('strong')).some(e => e.textContent.trim() === 'Success!'),
      authenticatedText: /authenticated|logged in/i.test(document.body.innerText),
      successText: /success/i.test(document.body.innerText)
    }));
    console.log(JSON.stringify({ at: new Date().toISOString(), status: response.status(), ...indicators,
      throughAgentContextFactory: true, credentialSource: 'supplied_context_options', scanning: false, ...guard }));
    assert.equal(response.status(), 200);
    assert(indicators.success, 'Expected exact Success! marker');
    assert(!guard.foreignNavigation && !guard.limited && guard.posts === 0);
  } finally { if (session) await closeBrowserSession(session); await proxy.close(); }
}
main().catch(e => { console.error(JSON.stringify({ status: 'failed', errorType: e.name })); process.exitCode = 1; });

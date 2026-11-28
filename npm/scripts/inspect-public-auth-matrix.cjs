'use strict';
// Read-only availability/form inventory; deliberately cannot submit credentials.
// Use reviewed per-case runners for actual auth acceptance after availability.
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { guardAuthPage } = require('./auth-only-network-guard.cjs');
const root = process.env.PTK_INSTALLED_PACKAGE_ROOT;
assert.ok(root && path.isAbsolute(root));
assert.ok(process.argv.includes('--approved-auth-only'));
const { chromium } = require(path.resolve(root, '../playwright'));
const origin = 'https://authenticationtest.com';
const cases = ['simpleFormAuth', 'complexAuth', 'delayChallenge', 'multiStepAuth', 'newWindowChallenge', 'iframeChallenge', 'xsrfChallenge', 'dynamicChallenge', 'questionChallenge', 'bootstrapAuth', 'totpChallenge', 'ocrChallenge'];
async function main() {
  const selected = process.argv.find(x => x.startsWith('--case='))?.slice(7);
  assert.ok(!selected || cases.includes(selected));
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' });
  const tarball = path.resolve(root, '../../../pentestkit-9.9.9.tgz');
  console.log(JSON.stringify({ browser: browser.version(), packageVersion: require(path.join(root, 'package.json')).version,
    tarballSha256: crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex'), inspect: true, scanning: false }));
  try {
    for (const name of selected ? [selected] : cases) {
      if (['newWindowChallenge', 'iframeChallenge'].includes(name)) { console.log(JSON.stringify({ case: name, status: 'not_run', reason: 'all_surface_containment_unqualified' })); continue; }
      const context = await browser.newContext({ serviceWorkers: 'block' });
      let guard;
      try {
        const page = await context.newPage();
        guard = await guardAuthPage(context, page, origin, 0);
        const response = await page.goto(`${origin}/${name}/`, { waitUntil: 'domcontentloaded', timeout: 25000 });
        const info = await page.evaluate(() => {
          const text = document.body.innerText;
          const seed = text.match(/Secret:\s*([A-Z2-7]+)/)?.[1];
          return { title: document.title, seedBytes: seed ? Math.floor(seed.length * 5 / 8) : null,
            forms: Array.from(document.forms, f => ({ id: f.id, action: new URL(f.action).pathname,
              fields: Array.from(f.elements, e => ({ tag: e.tagName, name: e.name, id: e.id, type: e.type, labelFor: Array.from(e.labels || [], l => l.htmlFor) })) })),
            images: Array.from(document.querySelectorAll('img,canvas'), e => ({ tag: e.tagName, id: e.id, inForm: !!e.closest('form'), width: e.naturalWidth || e.width, height: e.naturalHeight || e.height })),
            frames: Array.from(document.querySelectorAll('iframe'), e => ({ id: e.id, name: e.name, path: new URL(e.src, location.href).pathname })),
            openers: Array.from(document.querySelectorAll('a[target],button[onclick],input[onclick]'), e => ({ tag: e.tagName, id: e.id, target: e.target })) };
        });
        console.log(JSON.stringify({ case: name, httpStatus: response?.status(), ...info, ...guard }));
        if (response?.status() >= 500) break;
      } catch (e) { console.log(JSON.stringify({ case: name, status: 'harness_error', errorType: e.name, ...guard })); }
      finally { await context.close(); }
      if (guard?.limited || guard?.foreignNavigation || guard?.error) break;
      await new Promise(r => setTimeout(r, 1200));
    }
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e.name); process.exitCode = 1; });

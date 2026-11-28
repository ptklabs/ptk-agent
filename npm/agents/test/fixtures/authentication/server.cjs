'use strict';

const http = require('node:http');
const { gzipSync } = require('node:zlib');

// Original local fixtures, not a copy/proxy of AuthenticationTest. No scanner.
async function startFixture() {
  const counts = { submissions: 0, redirected: 0 };
  const timers = new Set();
  const later = (fn, delay) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, delay);
    timers.add(timer);
  };
  const login = '<form id="login" action="/login" method="post"><label>Email<input name="username" type="email" required></label><label>Password<input name="password" type="password" required></label><button type="submit">Log in</button></form>';
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const authenticated = (req.headers.cookie || '').split(';').some(value => value.trim() === 'fixture_session=active');
    if (path === '/login' && req.method === 'POST') {
      counts.submissions++;
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 4096) { res.writeHead(413).end(); return; } }
      const data = new URLSearchParams(body);
      if (data.get('username') === 'fixture@example.test' && data.get('password') === 'synthetic-secret') {
        res.setHeader('Set-Cookie', 'fixture_session=active; HttpOnly; SameSite=Strict; Path=/');
        res.writeHead(302, { Location: '/account' }).end();
      } else res.end(`<div id="login-error" role="alert">Invalid credentials</div>${login}`);
      return;
    }
    if (path === '/login') return res.end(login);
    if (path === '/account') return res.end(authenticated
      ? '<h1>My account</h1><span id="identity">fixture@example.test</span><a href="/logout">Logout</a>'
      : '<h1>My account</h1><div id="login-error">Login required</div>');
    if (path === '/me') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ user: authenticated ? 'fixture@example.test' : null }));
    }
    if (path === '/wrong') return res.end('{"user":"other@example.test"}');
    if (path === '/redirect') return res.writeHead(302, { Location: '/redirected' }).end();
    if (path === '/redirected') { counts.redirected++; return res.end('must not be requested'); }
    if (path === '/oversized') {
      res.setHeader('Content-Encoding', 'gzip');
      return res.end(gzipSync('x'.repeat(65537)));
    }
    if (path === '/slow') { later(() => res.end('{"user":"fixture@example.test"}'), 1000); return; }
    if (path === '/slow-body') { res.write('{"user":'); later(() => res.end('"fixture@example.test"}'), 1000); return; }
    if (path === '/delayed') return res.end('<h1>Waiting</h1><script>setTimeout(() => { const e = document.createElement("span"); e.id = "identity"; e.textContent = "fixture@example.test"; document.body.append(e); }, 300)</script>');
    if (path === '/ambiguous') return res.end('<span class="identity">fixture@example.test</span><span class="identity">fixture@example.test</span>');
    if (path === '/hidden') return res.end('<span id="identity" hidden>fixture@example.test</span>');
    if (path === '/negative') return res.end('<span id="identity">fixture@example.test</span><div id="login-error">Rejected</div>');
    if (path === '/wrong-dom') return res.end('<span id="identity">other@example.test</span>');
    res.writeHead(404).end('Not found');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, counts,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

module.exports = { startFixture };

'use strict';
// Test-only HTTP(S) destination guard. No TLS interception or credential logs.
// Not OS containment and not a scanner scope implementation.
const http = require('node:http');
const net = require('node:net');
async function startAuthProxy(origin) {
  const allowed = new URL(origin);
  if (allowed.origin !== origin || !['http:', 'https:'].includes(allowed.protocol)) throw Error('Invalid origin');
  const state = { forwarded: 0, denied: 0 };
  const sockets = new Set();
  const track = socket => { if (sockets.has(socket)) return socket; sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => socket.destroy()); return socket; };
  const server = http.createServer((req, res) => {
    let url; try { url = new URL(req.url); } catch (_) {}
    if (!url || url.origin !== origin || url.protocol !== 'http:' || url.username || url.password || !['GET', 'HEAD', 'POST'].includes(req.method)) {
      state.denied++; res.writeHead(403).end(); return;
    }
    state.forwarded++;
    const headers = { ...req.headers, host: allowed.host }; delete headers['proxy-authorization']; delete headers['proxy-connection'];
    const upstream = http.request(url, { method: req.method, headers }, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res); });
    upstream.on('socket', track); upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  server.on('connection', track);
  server.on('upgrade', (_, socket) => { state.denied++; socket.destroy(); });
  server.on('connect', (req, socket, head) => {
    if (allowed.protocol !== 'https:' || req.url.toLowerCase() !== `${allowed.hostname}:${allowed.port || '443'}`) {
      state.denied++; socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
    }
    const upstream = track(net.connect(Number(allowed.port || 443), allowed.hostname, () => {
      state.forwarded++; socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head); socket.pipe(upstream); upstream.pipe(socket);
    }));
    socket.on('close', () => upstream.destroy()); upstream.on('close', () => socket.destroy());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { state, proxy: { server: `http://127.0.0.1:${server.address().port}` },
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); } };
}
async function guardAuthContext(context, origin, maxPosts = 1) {
  const state = { posts: 0, blocked: 0, foreignNavigation: false, limited: false };
  await context.route('**/*', async route => {
    const request = route.request(); const url = new URL(request.url());
    const foreign = url.origin !== origin || url.username || url.password;
    if (foreign && request.isNavigationRequest()) state.foreignNavigation = true;
    if (foreign || state.foreignNavigation || state.limited || !['GET', 'HEAD', 'POST'].includes(request.method())
      || (request.method() === 'POST' && ++state.posts > maxPosts)) { state.blocked++; await route.abort(); }
    else await route.continue();
  });
  context.on('response', response => { if ([423, 429].includes(response.status())) state.limited = true; });
  return state;
}
module.exports = { startAuthProxy, guardAuthContext };

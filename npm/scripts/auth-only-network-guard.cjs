'use strict';

// Test harness only: Chromium page HTTP interception, including redirect hops.
// Not OS-level containment, not a PTK scope fix, and not suitable for scans,
// extension workers, popup/frame challenges or arbitrary untrusted targets.
async function guardAuthPage(context, page, origin, maxPosts = 1) {
  const session = await context.newCDPSession(page);
  const state = { posts: 0, blocked: 0, foreignNavigation: false, limited: false };
  let failed = false;
  session.on('Fetch.requestPaused', async event => {
    try {
      const url = new URL(event.request.url);
      const foreign = url.origin !== origin || url.username || url.password;
      if (foreign && event.resourceType === 'Document') state.foreignNavigation = true;
      const deny = foreign || state.foreignNavigation || state.limited || failed
        || !['GET', 'HEAD', 'POST'].includes(event.request.method)
        || (event.request.method === 'POST' && ++state.posts > maxPosts);
      if (deny) {
        state.blocked++;
        await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
      } else await session.send('Fetch.continueRequest', { requestId: event.requestId });
    } catch (_) {
      failed = true;
      await page.close().catch(() => {});
    }
  });
  page.on('response', response => { if ([423, 429].includes(response.status())) state.limited = true; });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  return state;
}

module.exports = { guardAuthPage };

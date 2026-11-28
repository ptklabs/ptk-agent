'use strict';

// This is a bounded request barrier, not network-idle or proof of application
// success. Only the currently selected replay page/frame is observed. Request
// objects are held until settlement; bodies/headers/URLs are never copied out.
function createMacroSettlement(targetOrigin) {
  let page = null;
  let frame = null;
  let disposed = false;
  let overflow = false;
  const pending = new Set();
  const waiters = new Set();
  const notify = () => { for (const check of [...waiters]) check(); };
  const onRequest = request => {
    try {
      if (disposed || request.frame() !== frame
        || !['xhr', 'fetch'].includes(request.resourceType())
        || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())
        || new URL(request.url()).origin !== targetOrigin) return;
      if (pending.size >= 1024) overflow = true;
      else pending.add(request);
      notify();
    } catch (_) { /* Worker-owned or detached requests have no replay frame. */ }
  };
  const onFinished = request => { pending.delete(request); notify(); };
  const onClose = () => api.dispose();
  function detach() {
    if (page && typeof page.removeListener === 'function') {
      page.removeListener('request', onRequest);
      page.removeListener('requestfinished', onFinished);
      page.removeListener('requestfailed', onFinished);
      page.removeListener('close', onClose);
    }
    pending.clear();
    page = null;
    frame = null;
  }
  const api = {
    select(nextPage, nextFrame) {
      if (disposed) throw new Error('Macro mutation settlement is closed.');
      if (page === nextPage && frame === nextFrame) return;
      detach();
      page = nextPage;
      frame = nextFrame;
      if (page && typeof page.on === 'function') {
        page.on('request', onRequest);
        page.on('requestfinished', onFinished);
        page.on('requestfailed', onFinished);
        page.on('close', onClose);
      }
      notify();
    },
    settle(deadline, signal) {
      return new Promise((resolve, reject) => {
        let timer;
        let finished = false;
        const complete = error => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          waiters.delete(check);
          signal?.removeEventListener('abort', check);
          if (error) reject(new Error(`Macro mutation settlement ${error}.`));
          else resolve();
        };
        const check = () => {
          if (disposed || signal?.aborted) return complete('cancelled');
          if (overflow) return complete('pending request limit exceeded');
          if (deadline.expired()) return complete('deadline exceeded');
          if (!pending.size) complete();
        };
        waiters.add(check);
        signal?.addEventListener('abort', check, { once: true });
        timer = setTimeout(() => complete('deadline exceeded'), deadline.remainingMs());
        check();
      });
    },
    dispose() {
      disposed = true;
      detach();
      notify();
    }
  };
  return api;
}

module.exports = { createMacroSettlement };

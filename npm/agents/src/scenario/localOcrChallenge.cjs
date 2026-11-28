'use strict';

const { createHash } = require('node:crypto');
const failure = () => new Error('auth_interaction_required');

// Optional SDK adapter. The caller explicitly supplies a ready, local worker;
// this module never installs packages, downloads models, or loads scenario code.
// The returned one-shot callback owns the worker and exposes dispose() for the
// case where the scenario never reaches this challenge.
function createLocalOcrChallenge({ page, origin, selector, challengeId, worker,
  characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  minLength = 4, maxLength = 8, minConfidence = 80, timeoutMs = 10000 } = {}) {
  if (!page || !worker || typeof worker.recognize !== 'function' || typeof worker.terminate !== 'function'
    || typeof selector !== 'string' || !selector || selector.length > 512
    || typeof challengeId !== 'string' || !challengeId
    || typeof characters !== 'string' || !/^[A-Za-z0-9]+$/.test(characters) || characters.length > 62
    || !Number.isInteger(minLength) || !Number.isInteger(maxLength) || minLength < 1 || maxLength > 32 || minLength > maxLength
    || !Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 100
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw failure();
  let parsed;
  try { parsed = new URL(origin); } catch (_) { throw failure(); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password) throw failure();
  let used = false, disposal;
  const dispose = () => disposal ||= Promise.resolve().then(() => worker.terminate()).catch(() => {});
  const callback = async ({ challengeId: requested, signal } = {}) => {
    let timer, abort, handle, image, repeat, cancelled = false;
    const stop = () => cancelled || signal?.aborted;
    const capture = async () => {
      if (stop()) throw failure();
      const data = await handle.evaluate((element, origin) => {
        if (location.origin !== origin || !element.isConnected || !element.getClientRects().length) return null;
        if (!['IMG', 'CANVAS'].includes(element.tagName)) return null;
        if (element.tagName === 'IMG' && (!element.complete || new URL(element.currentSrc || element.src, location.href).origin !== origin)) return null;
        const width = element.naturalWidth || element.width, height = element.naturalHeight || element.height;
        if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 1024 || height > 256) return null;
        const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext('2d'); ctx.drawImage(element, 0, 0);
        const encoded = canvas.toDataURL('image/png');
        canvas.width = canvas.height = 0;
        return encoded.length <= 700000 ? encoded : null;
      }, origin);
      if (stop() || typeof data !== 'string' || !data.startsWith('data:image/png;base64,')) throw failure();
      return Buffer.from(data.slice(22), 'base64');
    };
    try {
      if (used || disposal || requested !== challengeId || stop()) throw failure();
      used = true;
      const work = async () => {
        const locator = page.locator(selector);
        if (await locator.count() !== 1 || stop()) throw failure();
        handle = await locator.elementHandle({ timeout: timeoutMs });
        if (stop()) { await handle.dispose().catch(() => {}); throw failure(); }
        image = await capture();
        const result = await worker.recognize(image, {}, { text: true });
        if (stop()) throw failure();
        const text = typeof result?.data?.text === 'string' ? result.data.text.trim() : '';
        const confidence = result?.data?.confidence;
        if (!Number.isFinite(confidence) || confidence < minConfidence || text.length < minLength || text.length > maxLength
          || [...text].some(ch => !characters.includes(ch))) throw failure();
        // Detect replacement/refresh while recognition was in progress. Never
        // retry a second image or submit an answer to an observed changed image.
        repeat = await capture();
        const hash = bytes => createHash('sha256').update(bytes).digest('hex');
        if (stop() || hash(image) !== hash(repeat)) throw failure();
        return text;
      };
      return await Promise.race([work(), new Promise((_, reject) => {
        abort = () => { cancelled = true; void dispose(); reject(failure()); };
        timer = setTimeout(abort, timeoutMs);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      })]);
    } catch (_) { throw failure(); }
    finally {
      cancelled = true;
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      await dispose();
      image?.fill(0); repeat?.fill(0);
      await handle?.dispose().catch(() => {});
    }
  };
  callback.dispose = dispose;
  return callback;
}

module.exports = { createLocalOcrChallenge };

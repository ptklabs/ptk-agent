'use strict';

const { resolveProfileValues } = require('../profiles/profileValueResolver.cjs');

// Required verification is opt-in. Diagnostic v2 postAuthProbes are independent.
const KINDS = ['dom', 'http-json', 'http-text'];
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;

function validateVerification(value) {
  if (!object(value) || !KINDS.includes(value.kind)) return ['verification.kind is invalid.'];
  const errors = [];
  const keys = ['kind', 'equals', 'identity', 'timeoutMs', ...(value.kind === 'dom'
    ? ['selector', 'loggedOutSelector'] : ['url', 'status', ...(value.kind === 'http-json' ? ['pointer'] : ['loggedOutText'])])];
  if (Object.keys(value).some(key => !keys.includes(key))) errors.push('verification contains unsupported fields.');
  if (own(value, 'equals') === own(value, 'identity')) errors.push('verification requires exactly one of equals or identity.');
  if (own(value, 'identity') && value.identity !== 'username') errors.push('verification.identity must be username.');
  if (own(value, 'equals')) {
    const scalar = value.equals === null || ['string', 'boolean', 'number'].includes(typeof value.equals);
    if (!scalar || (typeof value.equals === 'number' && !Number.isFinite(value.equals))
      || Buffer.byteLength(String(value.equals), 'utf8') > 256
      || (typeof value.equals === 'string' && !value.equals.trim())
      || (value.kind !== 'http-json' && typeof value.equals !== 'string')) errors.push('verification.equals is invalid.');
  }
  if (value.timeoutMs !== undefined && (!Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > 60000)) errors.push('verification.timeoutMs must be 1–60000.');
  if (value.kind === 'dom') {
    if (!bounded(value.selector, 512)) errors.push('verification.selector is invalid.');
    if (value.loggedOutSelector !== undefined && !bounded(value.loggedOutSelector, 512)) errors.push('verification.loggedOutSelector is invalid.');
  } else {
    if (!bounded(value.url, 2048)) errors.push('verification.url is invalid.');
    if (!Number.isInteger(value.status) || value.status < 200 || value.status > 299) errors.push('verification.status must be an explicit 2xx status.');
    if (value.kind === 'http-json' && (typeof value.pointer !== 'string' || value.pointer.length > 256
      || (value.pointer !== '' && !value.pointer.startsWith('/')) || /~(?![01])/u.test(value.pointer)
      || value.pointer.split('/').length > 17)) errors.push('verification.pointer is invalid.');
    if (value.loggedOutText !== undefined && (!bounded(value.loggedOutText, 256) || !value.loggedOutText.trim())) errors.push('verification.loggedOutText is invalid.');
  }
  return errors;
}

function prepareVerification(value, baseUrl, profile = {}) {
  if (validateVerification(value).length) return { ok: false, code: 'auth_verification_config' };
  try {
    const base = new URL(baseUrl);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error();
    const url = value.kind === 'dom' ? null : new URL(value.url, base);
    if (url && (url.origin !== base.origin || url.username || url.password || url.href.length > 2048 || url.hash)) throw new Error();
    const expected = value.identity === 'username' ? resolveProfileValues(profile).values.username : value.equals;
    if (value.identity && (!bounded(expected, 256) || !expected.trim() || Buffer.byteLength(expected, 'utf8') > 256)) return { ok: false, code: 'auth_verification_identity_missing' };
    return { ok: true, spec: { ...value, origin: base.origin, url: url?.href, expected } };
  } catch (_) {
    return { ok: false, code: 'auth_verification_scope' };
  }
}

// Self-contained for page.evaluate. Never returns body, selector, URL or identity.
async function verifyInPage({ spec, timeoutMs, preflight = false }) {
  const fail = code => ({ ok: false, code });
  const pass = () => ({ ok: true, code: 'auth_verified', kind: spec.kind });
  try {
    if (spec.kind === 'dom') {
      document.querySelector(spec.selector);
      if (spec.loggedOutSelector) document.querySelector(spec.loggedOutSelector);
    }
  } catch (_) { return fail('auth_verification_selector'); }
  if (preflight) return { ok: true };
  if (location.origin !== spec.origin) return fail('auth_verification_scope');
  if (!(timeoutMs > 0)) return fail('auth_verification_timeout');
  const end = Date.now() + timeoutMs;
  if (spec.kind === 'dom') {
    const visible = element => {
      const style = getComputedStyle(element);
      return element.getClientRects().length > 0 && style.display !== 'none'
        && style.visibility !== 'hidden' && style.visibility !== 'collapse'
        && (typeof element.checkVisibility !== 'function' || element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
    };
    do {
      if (location.origin !== spec.origin) return fail('auth_verification_scope');
      if (spec.loggedOutSelector && Array.from(document.querySelectorAll(spec.loggedOutSelector)).some(visible)) return fail('auth_verification_logged_out');
      const targets = Array.from(document.querySelectorAll(spec.selector)).filter(visible);
      if (targets.length > 1) return fail('auth_verification_ambiguous');
      if (targets.length === 1) {
        const text = targets[0].innerText || '';
        if (text.length > 4096) return fail('auth_verification_oversized');
        return text.trim() === spec.expected ? pass() : fail('auth_verification_mismatch');
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, end - Date.now()))));
    } while (Date.now() < end);
    return fail('auth_verification_timeout');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let reader;
  try {
    const response = await fetch(spec.url, { method: 'GET', credentials: 'same-origin',
      mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal });
    if (location.origin !== spec.origin || response.redirected || new URL(response.url).origin !== spec.origin) return fail('auth_verification_scope');
    if (response.status !== spec.status) return fail('auth_verification_status');
    if (!response.body) return fail('auth_verification_empty');
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) return fail('auth_verification_oversized');
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (Date.now() >= end) return fail('auth_verification_timeout');
    if (spec.kind === 'http-text') {
      if (spec.loggedOutText && text.includes(spec.loggedOutText)) return fail('auth_verification_logged_out');
      return text.includes(spec.expected) ? pass() : fail('auth_verification_mismatch');
    }
    let data;
    try { data = JSON.parse(text); } catch (_) { return fail('auth_verification_parse'); }
    const parts = spec.pointer === '' ? [] : spec.pointer.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    for (const part of parts) {
      if (data === null || typeof data !== 'object' || !Object.prototype.hasOwnProperty.call(data, part)) return fail('auth_verification_mismatch');
      data = data[part];
    }
    return data === spec.expected ? pass() : fail('auth_verification_mismatch');
  } catch (_) {
    return fail(controller.signal.aborted ? 'auth_verification_timeout' : 'auth_verification_request');
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (reader) await reader.cancel().catch(() => {});
  }
}

async function runVerification(page, prepared, { deadline, signal, preflight = false } = {}) {
  if (!prepared.ok) return prepared;
  if (signal?.aborted) return { ok: false, code: 'auth_verification_cancelled' };
  const timeoutMs = Math.min(prepared.spec.timeoutMs || 5000, deadline ? deadline.remainingMs() : 5000);
  if (timeoutMs <= 0) return { ok: false, code: 'auth_verification_timeout' };
  try {
    const result = await page.evaluate(verifyInPage, { spec: prepared.spec, timeoutMs, preflight });
    if (signal?.aborted) return { ok: false, code: 'auth_verification_cancelled' };
    return result;
  } catch (_) {
    return { ok: false, code: 'auth_verification_context_lost' };
  }
}

module.exports = { validateVerification, prepareVerification, verifyInPage, runVerification };

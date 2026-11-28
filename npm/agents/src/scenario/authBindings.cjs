'use strict';

const { createHmac } = require('node:crypto');
const { resolveProfileValues } = require('../profiles/profileValueResolver.cjs');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const scalar = value => ['string', 'number', 'boolean'].includes(typeof value) && String(value).length <= 1024;

function profileValue(profile, key) {
  if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key)) return fail('auth_binding_missing');
  const resolved = resolveProfileValues(profile || {}).values;
  const value = Object.hasOwn(resolved, key) ? resolved[key] : undefined;
  if (!scalar(value)) return fail('auth_binding_missing');
  return value;
}

function decodeBase32(seed) {
  if (typeof seed !== 'string' || !/^[A-Z2-7]+={0,6}$/i.test(seed)) return fail('auth_totp_seed_invalid');
  const text = seed.replace(/=+$/, '').toUpperCase();
  const bytes = []; let buffer = 0, bits = 0;
  for (const ch of text) {
    buffer = (buffer << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch); bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((buffer >>> bits) & 255); buffer &= (1 << bits) - 1; }
  }
  if (buffer || ![0, 2, 4, 5, 7].includes(text.length % 8) || bytes.length < 16 || bytes.length > 128) return fail('auth_totp_seed_invalid');
  return Buffer.from(bytes);
}

// RFC 6238: one current counter only. No adjacent-window guesses or retries.
function totp(seed, { algorithm = 'SHA1', digits = 6, period = 30, now = Date.now() } = {}) {
  if (!['SHA1', 'SHA256', 'SHA512'].includes(algorithm) || ![6, 8].includes(digits)
    || !Number.isInteger(period) || period < 15 || period > 120 || !Number.isSafeInteger(now) || now < 0) return fail('auth_totp_parameters_invalid');
  const key = decodeBase32(seed);
  try {
    const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / period)));
    const digest = createHmac(algorithm.toLowerCase(), key).update(counter).digest();
    const offset = digest[digest.length - 1] & 15;
    const code = String((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
    digest.fill(0);
    return code;
  } finally { key.fill(0); }
}

async function readFresh(document, source, origin) {
  return document.evaluate(({ source, origin }) => {
    if (location.origin !== origin) return { code: 'auth_verification_scope' };
    let nodes;
    try { nodes = document.querySelectorAll(source.selector); } catch (_) { return { code: 'auth_binding_selector_invalid' }; }
    if (nodes.length !== 1) return { code: 'auth_binding_ambiguous' };
    let value = source.read === 'value' ? nodes[0].value : nodes[0].textContent;
    if (typeof value !== 'string' || value.length > 1024) return { code: 'auth_binding_too_large' };
    if (source.prefix !== undefined) {
      const at = value.indexOf(source.prefix);
      if (at < 0 || value.indexOf(source.prefix, at + source.prefix.length) !== -1) return { code: 'auth_binding_extraction' };
      value = value.slice(at + source.prefix.length);
    }
    if (source.suffix !== undefined) {
      const at = value.indexOf(source.suffix);
      if (at < 0 || value.indexOf(source.suffix, at + source.suffix.length) !== -1) return { code: 'auth_binding_extraction' };
      value = value.slice(0, at);
    }
    return { value: value.trim() };
  }, { source, origin });
}

async function resolveBinding(source, { document, profile, origin, challenge, stageId, signal, deadline }) {
  if (signal?.aborted || deadline.remainingMs() <= 0) return fail('auth_verification_cancelled');
  if (source.kind === 'profile') return profileValue(profile, source.key);
  if (source.kind === 'totp') return totp(String(profileValue(profile, source.key)), source);
  if (source.kind === 'challenge') {
    if (typeof challenge !== 'function') return fail('auth_interaction_required');
    let timer, abort;
    try {
      const value = await Promise.race([
        Promise.resolve().then(() => challenge(Object.freeze({ stageId, challengeId: source.id, signal }))),
        new Promise((_, reject) => {
          abort = () => reject(Object.assign(new Error('auth_interaction_timeout'), { code: 'auth_interaction_timeout' }));
          timer = setTimeout(abort, Math.max(1, deadline.remainingMs()));
          signal?.addEventListener('abort', abort, { once: true });
        })
      ]);
      if (signal?.aborted || deadline.remainingMs() <= 0) return fail('auth_verification_cancelled');
      if (!scalar(value) || String(value).length === 0) return fail('auth_interaction_required');
      return value;
    } catch (_) { return fail('auth_interaction_required'); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  const read = await readFresh(document, source, origin);
  if (read.code) return fail(read.code);
  if (source.kind === 'dom') return read.value;
  if (source.kind === 'question') {
    const normalize = value => value.replace(/\s+/g, ' ').trim().toLowerCase();
    const entries = Object.entries(source.answers).filter(([question]) => normalize(question) === normalize(read.value));
    if (entries.length !== 1) return fail('auth_question_unknown');
    return profileValue(profile, entries[0][1]);
  }
  return fail('auth_binding_unsupported');
}

module.exports = { profileValue, decodeBase32, totp, resolveBinding };

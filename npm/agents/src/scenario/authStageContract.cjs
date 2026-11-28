'use strict';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 1024;
function validateStages(step) {
  const errors = [];
  const check = (value, keys, name) => {
    if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) errors.push(`${name}: invalid or unknown keys.`);
  };
  if (!Array.isArray(step.stages) || step.stages.length < 1 || step.stages.length > 8) return ['stages must contain 1–8 entries.'];
  if (!['main', 'current'].includes(step.verificationSurface || 'main')) errors.push('verificationSurface must be main or current.');
  const ids = new Set();
  for (const stage of step.stages) {
    check(stage, ['id', 'surface', 'form', 'bindings', 'postcondition'], 'stage');
    if (!stage) continue;
    if (!text(stage.id) || ids.has(stage.id)) errors.push('stage IDs must be unique.');
    ids.add(stage.id);
    if (!text(stage.form)) errors.push('stage form selector required.');
    const surface = stage.surface;
    check(surface, ['kind', 'selector', 'opener'], 'surface');
    if (!surface || !['main', 'frame', 'popup'].includes(surface.kind)
      || (surface.kind === 'frame' && !text(surface.selector))
      || (surface.kind !== 'frame' && surface.selector !== undefined)
      || (surface.kind !== 'popup' && surface.opener !== undefined)
      || (surface.opener !== undefined && !text(surface.opener))) errors.push('Invalid auth surface.');
    check(stage.postcondition, ['selector', 'text'], 'postcondition');
    if (!text(stage.postcondition?.selector) || (stage.postcondition?.text !== undefined && !text(stage.postcondition.text))) errors.push('Explicit postcondition required.');
    if (!Array.isArray(stage.bindings) || stage.bindings.length > 32) { errors.push('bindings must be an array of at most 32 entries.'); continue; }
    const selectors = new Set();
    for (const binding of stage.bindings) {
      check(binding, ['selector', 'source'], 'binding');
      if (!text(binding?.selector) || selectors.has(binding?.selector)) errors.push('Unique binding selector required.');
      selectors.add(binding?.selector);
      const source = binding?.source;
      const keys = { profile: ['key'], dom: ['selector', 'read', 'prefix', 'suffix'], question: ['selector', 'read', 'prefix', 'suffix', 'answers'], totp: ['key', 'algorithm', 'digits', 'period'], challenge: ['id'] };
      if (!source || !Object.hasOwn(keys, source.kind)) { errors.push('Unsupported binding source.'); continue; }
      check(source, ['kind', ...keys[source.kind]], 'source');
      if (['profile', 'totp'].includes(source.kind) && (!text(source.key) || ['constructor', '__proto__', 'prototype'].includes(source.key))) errors.push('Invalid profile reference.');
      if (['dom', 'question'].includes(source.kind)) {
        if (!text(source.selector) || !['text', 'value'].includes(source.read || 'text')) errors.push('Invalid DOM source.');
        for (const key of ['prefix', 'suffix']) if (source[key] !== undefined && !text(source[key])) errors.push('Invalid extraction delimiter.');
      }
      if (source.kind === 'question' && (!object(source.answers) || !Object.keys(source.answers).length || Object.keys(source.answers).length > 32
        || Object.entries(source.answers).some(([question, key]) => !text(question) || !text(key)))) errors.push('Invalid question lookup.');
      if (source.kind === 'totp' && ((!['SHA1', 'SHA256', 'SHA512'].includes(source.algorithm || 'SHA1'))
        || ![6, 8].includes(source.digits ?? 6) || !Number.isInteger(source.period ?? 30) || (source.period ?? 30) < 15 || (source.period ?? 30) > 120)) errors.push('Invalid TOTP parameters.');
      if (source.kind === 'challenge' && !text(source.id)) errors.push('Challenge ID required.');
    }
  }
  return errors;
}
module.exports = { validateStages };

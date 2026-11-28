'use strict';

const { resolveFieldValue } = require('../profiles/profileValueResolver.cjs');

function explicitAuthFields(form, profile) {
  return (form.fields || []).flatMap(field => {
    const resolved = resolveFieldValue(field, profile);
    if (resolved.source === 'default' || resolved.value == null
      || ['hidden', 'submit', 'button', 'file'].includes(String(field.type).toLowerCase())) return [];
    return [{ selector: field.selector, name: field.name, id: field.id, value: resolved.value }];
  });
}

// Runs on a pinned form, not a newly matched form after navigation. Unbound
// fields are never read back to Node or filled with crawler-generated defaults.
function prepareForm(element, { origin, fields }) {
  if (location.origin !== origin || !element.isConnected || element.tagName !== 'FORM') return { code: 'auth_verification_scope' };
  for (const field of fields) {
    const matches = Array.from(element.elements).filter(input => field.selector ? input.matches(field.selector)
      : field.name ? input.name === field.name : field.id && input.id === field.id);
    if (matches.length !== 1) return { code: 'auth_login_field_ambiguous' };
    const input = matches[0];
    if (input.disabled || input.readOnly) return { code: 'auth_login_field_unavailable' };
    if (input.type === 'checkbox' || input.type === 'radio') input.checked = Boolean(field.value);
    else if (input.tagName === 'SELECT') {
      const options = Array.from(input.options).filter(option => !option.disabled
        && (option.value === String(field.value) || option.textContent.trim() === String(field.value)));
      if (options.length !== 1) return { code: 'auth_login_option_missing' };
      input.value = options[0].value;
    } else {
      const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, String(field.value));
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  // Check live validity, including untouched required challenges. Do not guess
  // an answer, emit field values or rely on a stale serialized page model.
  if (Array.from(element.elements).some(input => input.willValidate && !input.validity.valid)) return { code: 'auth_login_required_field' };
  const submitter = Array.from(element.elements).find(input => ['submit', 'image'].includes(input.type)
    && !input.disabled && input.getClientRects().length > 0);
  const action = new URL(submitter?.getAttribute('formaction') || element.getAttribute('action') || location.href, location.href);
  return { ok: true, action: action.href };
}

function submitFormOnce(element, { origin, allowedAction }) {
  if (location.origin !== origin || !element.isConnected) return { code: 'auth_verification_scope' };
  const submitters = Array.from(element.elements).filter(input => ['submit', 'image'].includes(input.type) && !input.disabled);
  const submitter = submitters.find(input => input.getClientRects().length > 0);
  const action = new URL(submitter?.getAttribute('formaction') || element.getAttribute('action') || location.href, location.href);
  if (action.origin !== origin || action.href !== allowedAction || action.username || action.password
    || (submitter?.getAttribute('formtarget') || element.target || '_self') !== '_self'
    || !['get', 'post'].includes((submitter?.getAttribute('formmethod') || element.method).toLowerCase())) return { code: 'auth_verification_scope' };
  if (!element.checkValidity()) return { code: 'auth_login_required_field' };
  let event;
  const capture = value => { if (value.target === element) event = value; };
  document.addEventListener('submit', capture, true);
  try {
    // Exactly one action. Never fall back to Enter, another button or submit().
    if (submitter) submitter.click();
    else HTMLFormElement.prototype.requestSubmit.call(element);
    return { submitted: true, nativeNavigation: Boolean(event && !event.defaultPrevented) };
  } finally { document.removeEventListener('submit', capture, true); }
}

async function submitVerifiedAuth({ page, document = page, navigationFrame, fields, form, profile, origin, deadline, signal, verify, observe, assertDestination, beforeSubmit }) {
  const fail = code => ({ ok: false, code });
  const stopped = () => signal?.aborted || deadline.remainingMs() <= 0;
  let timer, handle, wake;
  let navigation = false, committed = false, closed = false;
  const changed = () => { wake?.(); wake = null; };
  const request = req => {
    if (req.isNavigationRequest() && req.frame() === (navigationFrame || page.mainFrame())) { navigation = true; changed(); }
  };
  const navigated = frame => { if (frame === (navigationFrame || page.mainFrame())) { committed = true; changed(); } };
  const close = () => { closed = true; changed(); };
  const wait = () => new Promise(resolve => {
    wake = resolve;
    timer = setTimeout(changed, Math.max(1, deadline.remainingMs()));
  }).finally(() => clearTimeout(timer));
  try {
    if (stopped()) return fail('auth_verification_cancelled');
    const locator = document.locator(form.selector);
    if (await locator.count() !== 1) return fail('auth_login_form_ambiguous');
    handle = await locator.elementHandle({ timeout: Math.max(1, deadline.remainingMs()) });
    const prepared = await handle.evaluate(prepareForm, { origin, fields: fields || explicitAuthFields(form, profile) });
    if (!prepared.ok) return prepared;
    if (assertDestination) {
      try { assertDestination(prepared.action); }
      catch (_) { return fail('auth_verification_scope'); }
    }
    if (stopped()) return fail('auth_verification_cancelled');
    if (beforeSubmit) {
      const allowed = beforeSubmit();
      if (!allowed.ok) return allowed;
    }
    // Observe before dispatch; retain listeners only within this auth step.
    page.on('request', request);
    page.on('framenavigated', navigated);
    page.on('close', close);
    signal?.addEventListener('abort', changed, { once: true });
    let submitted;
    try { submitted = await handle.evaluate(submitFormOnce, { origin, allowedAction: prepared.action }); }
    catch (_) {
      // The action may already have sent credentials. Never retry it. Only an
      // observed main-document navigation permits proceeding to verification.
      if (!navigation && !committed) return fail('auth_login_submission_uncertain');
      submitted = { submitted: true, nativeNavigation: true };
    }
    if (!submitted.submitted) return submitted;
    if (submitted.nativeNavigation) {
      while (!committed && !closed && !stopped()) await wait();
      if (stopped()) return fail('auth_verification_timeout');
      if (closed) return fail('auth_verification_context_lost');
      await document.waitForLoadState('domcontentloaded', { timeout: Math.max(1, deadline.remainingMs()) });
    } else if (!stopped() && observe) {
      // Preserve the existing configured observation window for AJAX forms;
      // this is not networkidle, a new timeout, or a retry of a mismatch.
      await observe();
    }
    if (stopped()) return fail('auth_verification_cancelled');
    let result = await verify();
    // Only reads interrupted by this submission's navigation may be retried.
    // A mismatch, logged-out result or ambiguous identity remains terminal.
    if (result.code === 'auth_verification_context_lost' && navigation && !closed && !stopped()) {
      while (!committed && !closed && !stopped()) await wait();
      if (!closed && !stopped()) {
        await document.waitForLoadState('domcontentloaded', { timeout: Math.max(1, deadline.remainingMs()) });
        result = await verify();
      }
    }
    return result;
  } catch (_) { return fail(stopped() ? 'auth_verification_timeout' : 'auth_login_submission_failed'); }
  finally {
    clearTimeout(timer);
    page.off('request', request);
    page.off('framenavigated', navigated);
    page.off('close', close);
    signal?.removeEventListener('abort', changed);
    await handle?.dispose().catch(() => {});
  }
}

module.exports = { explicitAuthFields, prepareForm, submitFormOnce, submitVerifiedAuth };

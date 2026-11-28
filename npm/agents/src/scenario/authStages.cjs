'use strict';

const { resolveBinding } = require('./authBindings.cjs');
const { submitVerifiedAuth } = require('./authSubmission.cjs');
const { runVerification } = require('./authVerification.cjs');

async function runAuthStages({ page, step, profile, prepared, deadline, signal, challenge, assertDestination }) {
  const origin = prepared.spec.origin;
  const fail = code => ({ ok: false, code });
  const stopped = () => signal?.aborted || deadline.remainingMs() <= 0 || page.isClosed();
  const remaining = () => Math.max(1, deadline.remainingMs());
  let popup, current = page, unexpectedPopup = false, acceptingPopup = false;
  const opened = child => {
    if (acceptingPopup && !popup) popup = child;
    else unexpectedPopup = true;
  };
  const sameOrigin = async document => {
    if (stopped() || unexpectedPopup) return false;
    try { return await document.evaluate(expected => location.origin === expected, origin); }
    catch (_) { return false; }
  };
  const postcondition = async document => {
    const condition = currentCondition;
    while (!stopped()) {
      const result = await document.evaluate(({ condition, origin }) => {
        if (location.origin !== origin) return { code: 'auth_verification_scope' };
        let nodes;
        try { nodes = document.querySelectorAll(condition.selector); } catch (_) { return { code: 'auth_stage_selector_invalid' }; }
        if (nodes.length > 1) return { code: 'auth_stage_ambiguous' };
        if (nodes.length === 1 && nodes[0].getClientRects().length) {
          if (condition.text !== undefined && nodes[0].textContent.trim() !== condition.text) return { code: 'auth_stage_postcondition_mismatch' };
          return { ok: true };
        }
        return { pending: true };
      }, { condition, origin });
      if (!result.pending) return result;
      await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining())));
    }
    return fail('auth_stage_timeout');
  };
  let currentCondition;
  page.on('popup', opened);
  try {
    const selectorsValid = await page.evaluate(stages => {
      try {
        for (const stage of stages) for (const selector of [stage.form, stage.postcondition.selector,
          stage.surface.selector, stage.surface.opener, ...stage.bindings.map(b => b.selector),
          ...stage.bindings.map(b => b.source.selector)].filter(Boolean)) document.querySelectorAll(selector);
        return true;
      } catch (_) { return false; }
    }, step.stages);
    if (!selectorsValid) return fail('auth_stage_selector_invalid');
    for (const stage of step.stages) {
      if (stopped() || unexpectedPopup) return fail('auth_stage_cancelled');
      if (!await sameOrigin(page)) return fail('auth_verification_scope');
      if (stage.surface.kind === 'main') current = page;
      else if (stage.surface.kind === 'frame') {
        const locator = page.locator(stage.surface.selector);
        if (await locator.count() !== 1) return fail('auth_stage_frame_ambiguous');
        const handle = await locator.elementHandle({ timeout: remaining() });
        try { current = await handle.contentFrame(); } finally { await handle.dispose(); }
        if (!current) return fail('auth_stage_frame_missing');
      } else {
        if (stage.surface.opener) {
          if (popup) return fail('auth_stage_popup_repeated');
          const opener = page.locator(stage.surface.opener);
          if (await opener.count() !== 1) return fail('auth_stage_opener_ambiguous');
          acceptingPopup = true;
          try {
            // Observer is attached before the sole opener action.
            await opener.click({ timeout: remaining(), noWaitAfter: true });
            while (!popup && !stopped()) await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining())));
          } finally { acceptingPopup = false; }
        }
        if (!popup || popup.isClosed()) return fail('auth_stage_popup_missing');
        while (popup.url() === 'about:blank' && !stopped()) await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining())));
        current = popup;
        await current.waitForLoadState('domcontentloaded', { timeout: remaining() });
      }
      if (!await sameOrigin(current)) return fail('auth_verification_scope');
      // Preflight every CSS selector before any binding is resolved or filled.
      const valid = await current.evaluate(stage => {
        try {
          for (const selector of [stage.form, stage.postcondition.selector, ...stage.bindings.map(b => b.selector),
            ...stage.bindings.filter(b => b.source.selector).map(b => b.source.selector)]) document.querySelectorAll(selector);
          const forms = document.querySelectorAll(stage.form);
          if (forms.length !== 1 || forms[0].tagName !== 'FORM') return false;
          return stage.bindings.every(binding => Array.from(forms[0].elements).filter(e => e.matches(binding.selector)).length === 1);
        } catch (_) { return false; }
      }, stage);
      if (!valid) return fail('auth_stage_selector_invalid');
      const fields = [];
      let codeExpiresAt = Infinity;
      // Resolve challenges first and TOTP last, immediately before submission.
      const bindings = [...stage.bindings].sort((a, b) => Number(a.source.kind === 'totp') - Number(b.source.kind === 'totp'));
      for (const binding of bindings) {
        if (binding.source.kind === 'totp') {
          const periodMs = (binding.source.period || 30) * 1000;
          codeExpiresAt = Math.min(codeExpiresAt, (Math.floor(Date.now() / periodMs) + 1) * periodMs);
        }
        const value = await resolveBinding(binding.source, { document: current, profile, origin, challenge, stageId: stage.id, signal, deadline });
        if (!await sameOrigin(current)) return fail('auth_verification_scope');
        fields.push({ selector: binding.selector, value });
      }
      currentCondition = stage.postcondition;
      const host = current === page || current === popup ? current : page;
      let result;
      try {
        result = await submitVerifiedAuth({ page: host, document: current,
          navigationFrame: current === host ? host.mainFrame() : current,
          form: { selector: stage.form }, fields, profile, origin, deadline, signal,
          assertDestination, verify: () => postcondition(current),
          beforeSubmit: () => Date.now() < codeExpiresAt ? { ok: true } : fail('auth_totp_expired') });
      } finally { fields.length = 0; }
      if (!result.ok) return result;
      if (unexpectedPopup) return fail('auth_stage_popup_ambiguous');
    }
    if (stopped()) return fail('auth_stage_cancelled');
    const document = step.verificationSurface === 'current' ? current : page;
    if (!await sameOrigin(document)) return fail('auth_verification_scope');
    return await runVerification(document, prepared, { deadline, signal });
  } catch (error) {
    // Never export callback exceptions, extracted challenges or field values.
    return fail(typeof error.code === 'string' && /^auth_[a-z_]+$/.test(error.code) ? error.code : 'auth_stage_failed');
  } finally {
    page.off('popup', opened);
    // Only the explicitly owned auth popup is closed; the scan page survives.
    if (popup && !popup.isClosed()) await popup.close().catch(() => {});
  }
}

module.exports = { runAuthStages };

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { prepareVerification, runVerification } = require('./authVerification.cjs');

// Runtime-only metadata: never serialize imported secrets into config/artifacts.
const runs = new WeakMap();
function getAuthMacroRun(config) { return runs.get(config); }

async function prepareAuthMacro(config, options = {}) {
  const input = config.authentication;
  const cwd = options.cwd || config._resolved?.cwd || process.cwd();
  const root = config._resolved?.configPath ? path.dirname(config._resolved.configPath) : cwd;
  const file = path.resolve(root, input.verificationFile);
  if (fs.statSync(file).size > 16384) throw new Error('Auth verification file exceeds 16 KiB');
  const prepared = prepareVerification(JSON.parse(fs.readFileSync(file, 'utf8')), config.target.baseUrl, config.profile);
  if (!prepared.ok) throw new Error(prepared.code);
  const compiled = await require('./macroLoader.cjs').loadMacroScenario(path.resolve(root, input.macroFile), {
    config, cwd, env: options.env || process.env, format: input.format || 'auto'
  });
  return { compiled, prepared };
}

async function runAuthMacroJourney(context, next, dependencies) {
  const { config } = context;
  // Import, secret resolution and verification config validation precede launch.
  const prepared = await dependencies.prepare(config, context.options || {});
  const session = context.session || (context.page ? { page: context.page } : await dependencies.open(context));
  const owned = !context.session && !context.page;
  const state = { redactValues: dependencies.sensitiveValues(prepared.compiled.macroRuntime), collected: false };
  runs.set(config, state);
  let lifecycleStart = context.ptkLifecycleStart;
  let result;
  let auth = { ok: false, code: 'auth_macro_failed' };
  try {
    lifecycleStart ||= await dependencies.start(session.page, { config, telemetry: context.telemetry, logger: context.logger,
      moduleResolution: context.options?.moduleResolution || null });
    if (lifecycleStart?.scanStarted !== true) {
      auth = { ok: false, code: 'auth_macro_scan_start_failed' };
    } else {
      const replay = await dependencies.replay({
        scenario: prepared.compiled.scenario, dag: prepared.compiled.dag,
        context: { config, page: session.page, profile: config.profile || {},
          telemetry: context.telemetry, logger: context.logger, macroRuntime: prepared.compiled.macroRuntime },
        stopOnFailure: true
      });
      if (replay.ok) auth = await dependencies.verify(session.page, prepared.prepared);
      if (auth.ok) result = await next({ ...context, session, ptkLifecycleStart: lifecycleStart });
    }
  } catch (_) {
    // Browser/recorder errors may contain submitted values. Never publish them.
    if (!auth.ok) auth = { ok: false, code: 'auth_macro_execution_failed' };
  } finally {
    try {
      if (!result) result = { status: 'scenario_failed', routes: [], coverage: {} };
      result.coverage ||= {};
      result.coverage.authMacro = { ok: auth.ok === true, code: auth.code };
      if (lifecycleStart && !state.collected) {
        result.coverage.ptk = await dependencies.collect(session.page, {
          config, telemetry: context.telemetry, logger: context.logger, lifecycleStart,
          redactValues: state.redactValues
        });
      }
    } finally {
      runs.delete(config);
      if (context.keepSession && result && !result.session) Object.defineProperty(result, 'session', { value: session, enumerable: false });
      if (owned && !context.keepSession) await session.close();
    }
  }
  return result;
}

module.exports = { prepareAuthMacro, runAuthMacroJourney, getAuthMacroRun, runVerification };

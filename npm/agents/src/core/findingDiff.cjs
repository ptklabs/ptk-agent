'use strict';

const { extractPtkFindings, findingFingerprint, normalizeFinding } = require('../evidence/ptkEvidenceAdapter.cjs');

const FINDING_ARRAY_KEYS = ['findings', 'alerts', 'issues', 'results', 'vulnerabilities', 'items'];
const ENGINE_KEYS = ['DAST', 'IAST', 'SAST', 'SCA', 'dast', 'iast', 'sast', 'sca'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exportCandidate(ptk = {}) {
  if (ptk.evidence && Object.hasOwn(ptk.evidence, 'export')) return ptk.evidence.export;
  if (Object.hasOwn(ptk, 'export')) return ptk.export;
  return ptk.exported === true ? ptk.evidence || null : null;
}

function hasExportShape(value, depth = 0) {
  if (depth > 4) return false;
  if (Array.isArray(value)) return value.every(item => isObject(item)
    && (extractPtkFindings(item).length > 0 || hasExportShape(item, depth + 1)));
  if (!isObject(value)) return false;
  if (FINDING_ARRAY_KEYS.some(key => Array.isArray(value[key]) && value[key].every(isObject))) return true;
  if (Array.isArray(value.scans)) {
    return value.scans.every(scan => isObject(scan)
      && (FINDING_ARRAY_KEYS.some(key => Array.isArray(scan[key]) && scan[key].every(isObject))
        || hasExportShape(scan.content, depth + 1)));
  }
  if (hasExportShape(value.content, depth + 1) || hasExportShape(value.export, depth + 1)) return true;
  return ENGINE_KEYS.some(key => hasExportShape(value[key], depth + 1));
}

function exportAssessment(ptk = {}) {
  const envelope = exportCandidate(ptk);
  const present = envelope !== null && envelope !== undefined;
  const shapeValid = present && hasExportShape(envelope);
  const lifecycle = ptk.lifecycle || {};
  const evidence = ptk.evidence || {};
  const validity = ptk.validity || evidence.validity || {};
  const positive = ptk.exported === true || lifecycle.exportSucceeded === true
    || validity.valid === true || validity.hasFindingsExport === true || envelope?.ok === true;
  const populated = shapeValid && extractPtkFindings(envelope).length > 0;
  const explicitlyInvalid = ptk.exported === false || lifecycle.exportSucceeded === false
    || lifecycle.exportRetrievalResolved === false || lifecycle.findingsApiFallbackUsed === true
    || lifecycle.findingsExportValiditySource === 'findings-api'
    || validity.valid === false || validity.hasFindingsExport === false
    || evidence.exportRetrievalResolved === false || evidence.findingsApiFallbackUsed === true
    || evidence.findingsExportValiditySource === 'findings-api'
    || envelope?.ok === false || envelope?.retrievalResolved === false
    || envelope?.retrieval?.resolved === false;
  const valid = shapeValid && (positive || populated) && !explicitlyInvalid;
  const truncated = envelope?.truncated === true || envelope?.truncatedAny === true
    || Array.isArray(envelope?.scans)
      && envelope.scans.some(scan => scan && scan.truncated === true);
  const terminal = lifecycle.terminalEvidence || {};
  const trustedTerminal = terminal.identity === 'matched' && terminal.selectedEngines === 'present';
  const nativePartial = trustedTerminal && terminal.nativeCompletion === 'partial'
    || lifecycle.attackCompletion?.partial === true || lifecycle.engineIncomplete === true;
  const completionUnverified = trustedTerminal && terminal.nativeCompletion !== 'completed'
    || lifecycle.stopRequested === true && lifecycle.scanStopped === false;
  const coverageCompleteness = !valid ? 'unverified'
    : nativePartial || truncated ? 'partial'
      : completionUnverified ? 'unverified' : 'complete';
  const reason = !present ? 'no_export' : !shapeValid ? 'malformed_export_envelope'
    : explicitlyInvalid ? 'export_not_verified'
      : !valid ? 'export_not_verified'
        : nativePartial ? 'partial_native_coverage'
          : truncated ? 'truncated_export'
            : completionUnverified ? 'native_completion_unverified' : 'export';
  return { envelope, present, shapeValid, valid, coverageCompleteness, reason };
}

function createFindingFingerprintDiff({ baseline = {}, final = {}, agent = null } = {}) {
  const baselineMap = findingMap(baseline);
  const finalMap = findingMap(final);
  const newUniqueFindings = diffMaps(finalMap, baselineMap);
  const lostUniqueFindings = diffMaps(baselineMap, finalMap);
  const duplicateFindings = duplicateCount(final);
  const baselineSource = findingSourceSummary(baseline);
  const finalSource = findingSourceSummary(final);
  const comparisonReliable = Boolean(baselineSource.complete && finalSource.complete);
  const comparisonReason = comparisonReliable
    ? 'complete_export_comparison'
    : `unreliable_${baselineSource.reason || 'baseline_unknown'}_${finalSource.reason || 'final_unknown'}`;
  return {
    schemaVersion: 'ptk-agent-v2-finding-fingerprint-diff',
    generatedAt: new Date().toISOString(),
    baselineUniqueFindings: baselineMap.size,
    finalUniqueFindings: finalMap.size,
    baselineSource,
    finalSource,
    comparisonReliable,
    comparisonReason,
    newUniqueFindings,
    lostUniqueFindings,
    duplicateFindings,
    severityDelta: severityDelta(baselineMap, finalMap),
    highCriticalDelta: highCriticalCount(finalMap) - highCriticalCount(baselineMap),
    agentAddedUniqueFindings: comparisonReliable ? newUniqueFindings.length : 0,
    agentLostUniqueFindings: comparisonReliable ? lostUniqueFindings.length : 0,
    agentRegression: comparisonReliable ? lostUniqueFindings.length > 0 : false
  };
}

function findingMap(coverage = {}) {
  const out = new Map();
  for (const finding of rawFindingsFromCoverage(coverage)) {
    const fingerprint = findingFingerprint(finding);
    if (!fingerprint || out.has(fingerprint)) continue;
    const normalized = normalizeFinding(finding);
    out.set(fingerprint, {
      fingerprint,
      id: normalized.id,
      engine: normalized.engine,
      title: normalized.title,
      severity: normalized.severity,
      confidence: normalized.confidence,
      url: normalized.url,
      method: normalized.method,
      parameter: normalized.parameter,
      ruleId: normalized.ruleId
    });
  }
  return out;
}

function rawFindingsFromCoverage(coverage = {}) {
  coverage = coverage && typeof coverage === 'object' ? coverage : {};
  const ptk = coverage && coverage.ptk || {};
  const assessment = exportAssessment(ptk);
  if (assessment.shapeValid) {
    const fromExport = extractPtkFindings(assessment.envelope);
    if (fromExport.length || assessment.valid) return fromExport;
  }
  const sources = [
    ptk.evidence && ptk.evidence.findings,
    ptk.findings,
    ptk.findings && ptk.findings.findings,
    coverage.agentPtkSignals,
    coverage.agentPtkSignals && coverage.agentPtkSignals.findings,
    coverage.findings
  ].filter(Boolean);
  const out = [];
  for (const source of sources) out.push(...extractPtkFindings(source));
  return out;
}

function findingSourceSummary(coverage = {}) {
  coverage = coverage && typeof coverage === 'object' ? coverage : {};
  const ptk = coverage && coverage.ptk || {};
  const assessment = exportAssessment(ptk);
  if (assessment.present) {
    return {
      source: assessment.shapeValid ? 'export' : 'malformed-export',
      complete: assessment.valid && assessment.coverageCompleteness === 'complete',
      diagnosticOnly: !assessment.valid,
      count: findingMap(coverage).size,
      reason: assessment.reason,
      exportValid: assessment.valid,
      coverageCompleteness: assessment.coverageCompleteness
    };
  }
  const signals = coverage && coverage.agentPtkSignals;
  if (signals && (Array.isArray(signals.findings) || Number(signals.findingsCount) > 0)) {
    return {
      source: 'pre-agent-findings-api',
      complete: false,
      diagnosticOnly: true,
      count: Number(signals.findingsCount) || (Array.isArray(signals.findings) ? signals.findings.length : 0),
      reason: 'diagnostic_findings_api_snapshot'
    };
  }
  if (ptk.findings || coverage.findings) {
    return {
      source: 'findings-api',
      complete: false,
      diagnosticOnly: true,
      count: findingMap(coverage).size,
      reason: 'findings_api_without_export'
    };
  }
  return {
    source: 'none',
    complete: false,
    diagnosticOnly: true,
    count: 0,
    reason: 'no_findings_source'
  };
}

function diffMaps(left, right) {
  const out = [];
  for (const [fingerprint, finding] of left.entries()) {
    if (!right.has(fingerprint)) out.push(finding);
  }
  return out;
}

function duplicateCount(coverage = {}) {
  const raw = rawFindingsFromCoverage(coverage);
  const seen = new Set();
  let duplicates = 0;
  for (const finding of raw) {
    const fingerprint = findingFingerprint(finding);
    if (!fingerprint) continue;
    if (seen.has(fingerprint)) duplicates += 1;
    seen.add(fingerprint);
  }
  return duplicates;
}

function severityDelta(baselineMap, finalMap) {
  const before = severityCounts(baselineMap);
  const after = severityCounts(finalMap);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const out = {};
  for (const key of keys) out[key] = (after[key] || 0) - (before[key] || 0);
  return out;
}

function severityCounts(map) {
  const out = {};
  for (const finding of map.values()) {
    const severity = finding.severity || 'unknown';
    out[severity] = (out[severity] || 0) + 1;
  }
  return out;
}

function highCriticalCount(map) {
  let count = 0;
  for (const finding of map.values()) {
    if (finding.severity === 'high' || finding.severity === 'critical') count += 1;
  }
  return count;
}

module.exports = {
  createFindingFingerprintDiff,
  findingMap,
  findingSourceSummary
};

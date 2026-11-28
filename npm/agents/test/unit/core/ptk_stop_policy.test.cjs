'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const file = path.resolve(__dirname, '../../../src/core/orchestrator.cjs');
const source = fs.readFileSync(file, 'utf8');
const expressions = [...source.matchAll(/await stopPtkScan\(evidencePage, (\{[\s\S]*?\n[ ]*\})\)\.catch/g)].map(match => match[1]);

test('all four actual orchestrator stop calls delegate native timeout policy', () => {
  assert.equal(expressions.length, 4, 'Cover normal and both fallback paths');
  assert(!source.includes('ptkBridgeStopTimeoutMs'));
  for (const exportDrainMs of [0, 30000, 60000]) for (const immediateAnalysis of [true, false]) {
    const config = { ptk: { exportDrainMs, immediateAnalysis } };
    for (const [index, expression] of expressions.entries()) {
      const result = vm.runInNewContext('(' + expression + ')', { config,
        sessionOption: { sessionId: 'owned' }, ptkOperationTimeoutMs: () => 4000 });
      assert.equal(result.timeoutMs, 4000, 'Bridge RPC budget is independent and unchanged');
      assert.equal(result.stopOptions.wait, false);
      assert.equal(result.stopOptions.immediateAnalysis, immediateAnalysis);
      assert.equal(Object.hasOwn(result.stopOptions, 'stopTimeoutMs'), false);
      assert.equal(Object.hasOwn(result.stopOptions, 'sessionId'), index === 0 || index === 2);
      if (index === 0 || index === 2) assert.equal(result.stopOptions.sessionId, 'owned');
      assert.deepEqual(Object.keys(result.stopOptions).sort(), index === 0 || index === 2
        ? ['immediateAnalysis', 'sessionId', 'wait'] : ['immediateAnalysis', 'wait']);
    }
  }
});

test('public Agent drain and immediate-analysis defaults do not acquire a native timeout setting', () => {
  const { getDefaultConfig } = require('../../../src/core/config.cjs');
  const config = getDefaultConfig();
  assert.equal(config.ptk.exportDrainMs, 30000);
  assert.equal(config.ptk.immediateAnalysis, true);
  assert.equal(Object.hasOwn(config.ptk, 'stopTimeoutMs'), false);
});

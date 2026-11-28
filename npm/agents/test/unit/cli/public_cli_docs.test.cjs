'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { mapPtkScanArgs } = require('../../../src/cli/compat/ptkScan.cjs');

test('ptk-scan common-options documentation only names supported public flags', () => {
  const file = path.resolve(__dirname, '../../../../../docs/npm/cli.md');
  const source = fs.readFileSync(file, 'utf8');
  const section = source.split('Common options:')[1].split('\n## ')[0];
  const flags = section.split('\n').filter(line => line.startsWith('| `--'))
    .flatMap(line => [...line.split('|')[1].matchAll(/--[a-z][a-z0-9-]*/g)].map(match => match[0]));
  assert.ok(flags.length > 30, 'Reviewed public option table must be present');
  for (const flag of flags) {
    // --help avoids config loading or browser execution but still parses every
    // option, so an unknown documented flag cannot be hidden by a dry run.
    assert.doesNotThrow(() => mapPtkScanArgs(['--help', flag, 'documentation-value'], {}), flag);
  }
});

/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

/**
 * Unit tests for the `finding_claim` record `memlab_validate_finding` writes:
 * the claim, check statuses and the gate's measurements, and no evidence or
 * reason text.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import {test} from 'node:test';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'tools', 'validate-finding.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-finding-claim: dist/tools/validate-finding.js is missing; build first.',
  );
  process.exit(1);
}
const {claimRecordData} = await import(pathToFileURL(built).href);

const measured = (evidence, result) => ({status: 'measured', evidence, result});

const LEAK = {
  claim: 'leak',
  title: 'Cache keeps every /home/alice/secret.txt entry',
  fingerprint: 'class:LeakItemFixture',
  checks: {
    reproduced: measured('memlab_replicate run_dir=/tmp/r2', 'r2 0.98'),
    at_rest: measured('memlab_settle_check', 'kept 100%'),
    production_like: {status: 'not_applicable', reason: 'no dev build'},
    retainer_path: measured('memlab_retainer_trace @123', 'Map → store'),
    per_cycle_rate: measured('memlab_rate_model', '40 per cycle'),
    not_known_artifact: measured('memlab_finding_index', 'NEW'),
  },
};

function gateRow(pass, reasons = []) {
  return {
    kind: 'class',
    series: [0, 40, 80, 120],
    settle: 120,
    shape: {shape: 'linear', lastDelta: 40, settleKept: true},
    gate: {
      pass,
      classification: pass ? 'leak' : reasons[0]?.failClass,
      reasons,
    },
  };
}

test('a claim records its statuses and the gate, and no evidence or reason text', () => {
  const data = claimRecordData(
    LEAK,
    [],
    {pass: true, rows: [gateRow(true)]},
    {key: 'LeakItemFixture'},
  );
  assert.deepEqual(data, {
    claim: 'leak',
    population: 'LeakItemFixture',
    fingerprint: 'class:LeakItemFixture',
    checks: {
      reproduced: 'measured',
      at_rest: 'measured',
      production_like: 'not_applicable',
      retainer_path: 'measured',
      per_cycle_rate: 'measured',
      not_known_artifact: 'measured',
    },
    declared: 'VALID',
    problems: 0,
    gate: {
      verdict: 'PASS',
      populations: 1,
      kind: 'class',
      classification: 'leak',
      failed: [],
      shape: 'linear',
      last_interval_delta: 40,
      settle_kept: true,
      rungs: 4,
      settle: true,
      segment: null,
    },
  });
  const text = JSON.stringify(data);
  for (const leaked of [
    'alice',
    'secret',
    '/tmp/r2',
    'store',
    'no dev build',
  ]) {
    assert.ok(!text.includes(leaked), leaked);
  }
});

test('a failed gate names its failed checks; a key that matched several names no row', () => {
  const failed = claimRecordData(
    {claim: 'leak', checks: {}},
    ['missing'],
    {
      pass: false,
      rows: [
        gateRow(false, [
          {id: 'settle', failClass: 'transient'},
          {id: 'shape', failClass: 'bounded'},
        ]),
      ],
    },
    {population: 'class:Foo', segment: 2},
  );
  assert.equal(failed.declared, 'INVALID');
  assert.equal(failed.problems, 1);
  assert.deepEqual(failed.gate.failed, ['settle', 'shape']);
  assert.equal(failed.gate.classification, 'transient');
  assert.equal(failed.gate.segment, 2);
  const ambiguous = claimRecordData(
    null,
    null,
    {pass: false, ambiguous: true, rows: [gateRow(true), gateRow(false)]},
    {key: 'Foo'},
  );
  assert.equal(ambiguous.gate.verdict, 'AMBIGUOUS');
  assert.equal(ambiguous.gate.populations, 2);
  assert.equal(ambiguous.gate.rungs, undefined);
  assert.equal(ambiguous.claim, null);
  assert.equal(ambiguous.declared, null);
});

test('a fixed claim says whether its fix verdict was confirmed; unknown values are dropped', () => {
  const data = claimRecordData(
    {
      claim: 'fixed',
      key: 'https://example.com/x',
      checks: {
        fix_verdict: measured('memlab_verify_fix', 'FIX CONFIRMED: -98%'),
        at_rest: {status: 'guessed'},
      },
    },
    [],
    null,
    {},
  );
  assert.equal(data.fix_confirmed, true);
  assert.deepEqual(data.checks, {fix_verdict: 'measured'});
  assert.equal(data.gate, null);
  assert.ok(!String(data.population).includes('example.com'));
  assert.equal(claimRecordData({claim: 'maybe'}, [], null, {}).claim, null);
});

const {checksOf, validateFinding} = await import(pathToFileURL(built).href);

test('checks given as a list of named entries read as the object form', () => {
  const list = Object.entries(LEAK.checks).map(([id, c]) => ({id, ...c}));
  assert.deepEqual(validateFinding({...LEAK, checks: list}), []);
  assert.deepEqual(
    Object.keys(
      checksOf([{check: 'at_rest'}, {name: 'reproduced'}, 'x', null]),
    ),
    ['at_rest', 'reproduced'],
  );
  assert.deepEqual(
    claimRecordData({...LEAK, checks: list}, [], null, {}).checks,
    claimRecordData(LEAK, [], null, {}).checks,
  );
  assert.match(
    validateFinding({claim: 'leak', checks: []})[0],
    /keyed by check id, or a list of entries with an `id`/,
  );
});

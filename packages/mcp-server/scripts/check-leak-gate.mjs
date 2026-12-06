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
 * Unit tests for the leak gate (`leakGate` in leak-gate.ts), the one
 * predicate memlab_verdict_table's Validate column and memlab_validate_finding
 * share.
 *
 *   npm run build-pkg && node scripts/check-leak-gate.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'leak-gate.js'))) {
  console.error('check-leak-gate: dist/leak-gate.js is missing; build first.');
  process.exit(1);
}
const {leakGate, gateCell, isAggregateClass, GATE_FAIL_RE} = await import(
  pathToFileURL(path.join(dist, 'leak-gate.js')).href
);
const {growthShape} = await import(
  pathToFileURL(path.join(dist, 'ladder-shape.js')).href
);

const base = (series, settle, over = {}) =>
  leakGate({
    kind: 'collection',
    shape: growthShape(series, {settle}),
    settle,
    ownerKind: 'production',
    artifact: null,
    family: null,
    ...over,
  });

test('linear, rising at the end, kept at settle, production: PASS', () => {
  const g = base([0, 40, 80, 120], 120);
  assert.equal(g.pass, true);
  assert.equal(g.classification, 'leak');
  assert.equal(gateCell(g), '**PASS**');
  assert.deepEqual(
    g.checks.map(c => c.id),
    [
      'last_interval',
      'settle',
      'shape',
      'production',
      'known_family',
      'artifact',
    ],
  );
});

test('a step then flat is one-time', () => {
  const g = base([0, 200, 200, 200], 200);
  assert.equal(g.pass, false);
  assert.equal(g.classification, 'one-time');
  assert.match(gateCell(g), /^FAIL one-time: Shape `step→flat` \(\+1\)$/);
});

test('drained at settle is transient; no settle rung is unknown', () => {
  assert.equal(base([0, 40, 80, 120], 2).classification, 'transient');
  const g = base([0, 40, 80, 120], null);
  assert.equal(g.classification, 'unknown');
  assert.ok(g.reasons.some(r => /no settle rung/.test(r.detail)));
});

test('a Shape forced to unknown still fails "survives settle" when nothing is kept', () => {
  // As validate_finding does for renumbered node ids.
  const shape = {
    ...growthShape([2, 4, 6, 8], {settle: 2}),
    shape: 'unknown',
    leakCandidate: false,
  };
  const g = leakGate({
    kind: 'ids',
    shape,
    settle: 2,
    ownerKind: 'production',
    artifact: null,
    family: null,
  });
  const settle = g.checks.find(c => c.id === 'settle');
  assert.equal(settle.ok, false);
  assert.match(settle.detail, /^0% of the growth kept at settle$/);
  const s2 = g.checks.find(c => c.id === 'shape');
  assert.doesNotMatch(s2.detail, /driven:/);
});

test('dev-only and a bounded family win over the shape', () => {
  assert.equal(
    base([0, 200, 200, 200], 200, {ownerKind: 'dev-only'}).classification,
    'dev',
  );
  const fam = {
    id: 'f',
    label: 'cache',
    shapes: [],
    verdict: 'bounded (LRU 500)',
  };
  const g = base([0, 40, 80, 120], 120, {family: fam});
  assert.equal(g.classification, 'bounded');
  assert.match(g.reasons[0].detail, /known family `cache`: bounded/);
  // A family that does not rule the row out leaves the gate open.
  const leak = {
    id: 'l',
    label: 'known leak',
    shapes: [],
    verdict: 'known leak',
  };
  assert.equal(base([0, 40, 80, 120], 120, {family: leak}).pass, true);
});

test('with no owner read, the Shape decides the class of a FAIL', () => {
  // No instance left on the last driven rung, so no example node to read.
  const gone = base([0, 100, 200, 0], 0, {ownerKind: 'unknown'});
  assert.equal(gone.classification, 'transient');
  assert.equal(gone.reasons[0].id, 'shape');
  assert.ok(gone.reasons.some(r => r.id === 'production'));
  assert.equal(
    base([0, 200, 200, 200], 200, {ownerKind: 'unknown'}).classification,
    'one-time',
  );
  // A row that passes every other check is still unknown without an owner.
  const linear = base([0, 40, 80, 120], 120, {ownerKind: 'unknown'});
  assert.equal(linear.classification, 'unknown');
  assert.equal(linear.reasons[0].id, 'production');
});

test('bound evidence fails the gate as bounded', () => {
  const g = base([0, 40, 80, 120], 120, {
    bound: {verdict: 'bounded-by-cap', detail: 'size check against 1000'},
  });
  assert.equal(g.classification, 'bounded');
  assert.equal(
    base([0, 40, 80, 120], 120, {
      bound: {verdict: 'no-bound-found', detail: ''},
    }).pass,
    true,
  );
});

test('aggregate engine classes are not a population', () => {
  for (const [type, name] of [
    ['array', 'system / PropertyArray'],
    ['concatenated string', '(concatenated string)'],
    ['hidden', 'system / Context / scope @1'],
    ['object', 'Object'],
    ['object', 'Promise'],
    ['closure', 'native_bind'],
    ['string', '/some/path.js'],
  ]) {
    assert.equal(isAggregateClass(type, name), true, name);
  }
  assert.equal(isAggregateClass('object', 'LeakItem'), false);
  assert.equal(isAggregateClass('closure', 'requestHandler'), false);
  const g = leakGate({
    kind: 'class',
    type: 'array',
    name: 'system / PropertyArray',
    shape: growthShape([0, 40, 80, 120], {settle: 120}),
    settle: 120,
    ownerKind: 'production',
    artifact: null,
    family: null,
  });
  assert.equal(g.classification, 'aggregate');
  assert.match(g.reasons[0].detail, /name a population\/owner instead/);
});

test('a cited FAIL is recognised in a draft', () => {
  assert.match('not_problem: FAIL one-time: Shape `step→flat`', GATE_FAIL_RE);
  assert.match('memlab_validate_finding says FAIL', GATE_FAIL_RE);
  assert.doesNotMatch('the test did not FAIL here', GATE_FAIL_RE);
});

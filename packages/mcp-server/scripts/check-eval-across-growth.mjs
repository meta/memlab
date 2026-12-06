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
 * Unit tests for `memlab_eval_across({compare: "growth"})`: `growthInput`,
 * `growthRows` and `rungCycles` (tools/eval-across.ts).
 *
 *   npm run build-pkg && node scripts/check-eval-across-growth.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'tools', 'eval-across.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-eval-across-growth: dist/tools/eval-across.js is missing; build first.',
  );
  process.exit(1);
}
const {growthInput, growthRows, rungCycles, perCycleText, rungWarnings} =
  await import(pathToFileURL(built).href);

test('growthRows: largest |Δ| first, per cycle, shape, no key cap', () => {
  const rungs = [
    {a: 10, b: 5, c: 7},
    {a: 20, b: 4, c: 9, d: 1},
    {a: 40, b: 3, c: 8, d: 2},
  ];
  const {rows, total, grew, shrank} = growthRows(rungs, [0, 50, 100], 30);
  assert.equal(total, 4);
  assert.equal(grew, 3);
  assert.equal(shrank, 1);
  assert.deepEqual(
    rows.map(r => [r.key, r.delta]),
    [
      ['a', 30],
      ['b', -2],
      ['d', 2],
      ['c', 1],
    ],
  );
  const a = rows[0];
  assert.equal(a.perCycle, 0.3);
  // 10 → 20 → 40 over 0/50/100 cycles: every interval grows, rates 0.2/0.4.
  assert.equal(a.shape.shape, 'linear');
  assert.equal(a.shape.lastDelta, 20);
  assert.deepEqual(a.shape.intervalRates, [0.2, 0.4]);
  assert.equal(rows[1].shape.shape, 'transient'); // falls every step
  assert.equal(rows.find(r => r.key === 'c').shape.leakCandidate, false);
  // A key missing from a rung counts as 0 there, and is shown as absent.
  assert.deepEqual(rows.find(r => r.key === 'd').values, [null, 1, 2]);
  const many = Object.fromEntries(
    Array.from({length: 500}, (_, i) => [`k${i}`, i]),
  );
  const big = growthRows([{}, many], [null, null], 30);
  assert.equal(big.total, 500);
  assert.equal(big.rows.length, 30);
  assert.equal(big.rows[0].key, 'k499');
  assert.equal(big.rows[0].perCycle, null);
  assert.equal(big.rows[0].shape.shape, 'unknown'); // two rungs
});

test('growthRows: an inherited name absent at a rung counts as 0, not NaN', () => {
  const {rows} = growthRows(
    [{constructor: 12, Foo: 3}, {Foo: 5}],
    [null, null],
    30,
  );
  const c = rows.find(r => r.key === 'constructor');
  assert.deepEqual(c.values, [12, null]);
  assert.equal(c.delta, -12);
  assert.equal(rows[0].key, 'constructor');
});

test('growthRows: a step then flat is not a leak candidate; settle is the end state', () => {
  const rungs = [{k: 327}, {k: 427}, {k: 427}, {k: 427}, {k: 427}];
  const {rows} = growthRows(rungs, [0, 25, 50, 75, null], 30, [
    false,
    false,
    false,
    false,
    true,
  ]);
  assert.equal(rows[0].shape.shape, 'step→flat');
  assert.equal(rows[0].shape.lastDelta, 0);
  assert.equal(rows[0].shape.leakCandidate, false);
  const drained = growthRows(
    [{k: 10}, {k: 20}, {k: 30}, {k: 11}],
    [0, 10, 20, null],
    30,
    [false, false, false, true],
  );
  assert.equal(drained.rows[0].shape.shape, 'drains-at-settle');
  assert.equal(drained.rows[0].shape.driven, 'linear');
});

test('growthInput: a number or {key: number}; anything else says why', () => {
  assert.deepEqual(growthInput(7), {values: {result: 7}, skipped: []});
  assert.deepEqual(growthInput({x: 1, y: 'no'}), {
    values: {x: 1},
    skipped: ['y'],
  });
  assert.deepEqual(growthInput(new Map([['m', 3]])), {
    values: {m: 3},
    skipped: [],
  });
  assert.match(growthInput([1, 2]).error, /got an array/);
  assert.match(growthInput({y: 'no'}).error, /`y` is not a number/);
});

test('a growth table leaves out the print-truncation note, not other warnings', () => {
  const body = [
    '{ "a": 1 }',
    '⚠️ truncated: true — the result exceeded 2,730 bytes, so the last 683,806 entries were dropped.',
    '⚠️ IMPLAUSIBLE TOTAL — `bytes` exceeds the whole snapshot.',
  ].join('\n');
  assert.deepEqual(rungWarnings(body, false, true), [
    '⚠️ IMPLAUSIBLE TOTAL — `bytes` exceeds the whole snapshot.',
  ]);
  assert.equal(rungWarnings(body, false, false).length, 2);
  assert.deepEqual(rungWarnings('Error: boom\n⚠️ x', true, true), [
    'Error: boom',
  ]);
});

test('a warning that opens the footer is repeated under the comparison', () => {
  const body = [
    '1503',
    '',
    '--- ⚠️ WALL-CLOCK TIMEOUT after 1,500ms — the value above is PARTIAL.',
    'nodes_visited: 1,502',
  ].join('\n');
  assert.deepEqual(rungWarnings(body, false, true), [
    '--- ⚠️ WALL-CLOCK TIMEOUT after 1,500ms — the value above is PARTIAL.',
  ]);
});

test('Δ/cycle keeps a slow rate visible', () => {
  assert.equal(perCycleText(0.3), '+0.30');
  assert.equal(perCycleText(3 / 1000), '+0.0030');
  assert.equal(perCycleText(-2), '−2.00');
  assert.equal(perCycleText(0), '+0.00');
});

test('rungCycles: run.json by file name, else _c<N>, else null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-cycles-'));
  try {
    const rungs = ['rung_00_c0', 'rung_01_c43'].map((n, i) => ({
      index: i,
      path: path.join(dir, 'snapshots', `${n}.heapsnapshot`),
      cycles: i === 0 ? 0 : 45,
    }));
    fs.writeFileSync(
      path.join(dir, 'run.json'),
      JSON.stringify({rungs, totals: {cycles: 45}}),
    );
    const files = [
      ...rungs.map(r => r.path),
      path.join(dir, 'snapshots', 'rung_99_settle.heapsnapshot'),
    ];
    assert.deepEqual(rungCycles(files, dir), [0, 45, null]);
    assert.deepEqual(rungCycles(files), [0, 43, null]);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

/**
 * Two segments of three rungs (a reload after rung 2), each with cycles
 * 0/10/20, and a settle rung captured after the last.
 */
function splitRun() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-across-split-'));
  const snaps = path.join(dir, 'snapshots');
  fs.mkdirSync(snaps);
  const rungs = [0, 10, 20, 0, 10, 20].map((c, i) => ({
    index: i,
    path: path.join(snaps, `rung_0${i}_c${c}.heapsnapshot`),
    cycles: c,
  }));
  const settle = path.join(snaps, 'rung_99_settle.heapsnapshot');
  for (const p of [...rungs.map(r => r.path), settle]) {
    fs.writeFileSync(p, '{}');
  }
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      ladder_splits_after_rung: [2],
      settle_rung: {path: settle, after_rung_index: 5},
    }),
  );
  return {dir, paths: rungs.map(r => r.path), settle};
}

test('evalAcrossRungPaths: a split run reads one segment with its own settle rung', async () => {
  const {evalAcrossRungPaths} = await import(pathToFileURL(built).href);
  const {dir, paths, settle} = splitRun();
  assert.throws(
    () => evalAcrossRungPaths(dir, undefined, {includeSettle: true}),
    /ladder is split.*Pass `segment: <n>`/s,
  );
  assert.deepEqual(evalAcrossRungPaths(dir, undefined, {segment: 0}), [
    ...paths.slice(0, 3),
  ]);
  // Segment 0 has no settle rung of its own: the round's is another isolate's.
  assert.deepEqual(
    evalAcrossRungPaths(dir, undefined, {segment: 0, includeSettle: true}),
    paths.slice(0, 3),
  );
  assert.deepEqual(
    evalAcrossRungPaths(dir, undefined, {segment: 1, includeSettle: true}),
    [...paths.slice(3), settle],
  );
  assert.deepEqual(evalAcrossRungPaths(dir, [3, 5], {segment: 1}), [
    paths[3],
    paths[5],
  ]);
  assert.throws(
    () => evalAcrossRungPaths(dir, [0, 5], {segment: 1}),
    /outside segment 1/,
  );
  assert.throws(() => evalAcrossRungPaths(dir, [0, 5]), /ladder is split/);
  // "settle" in `rungs` is the segment's own settle rung, never another's.
  assert.throws(
    () => evalAcrossRungPaths(dir, [0, 1, 2, 'settle'], {segment: 0}),
    /names "settle", but segment 0 .*has no settle rung of its own/,
  );
  assert.throws(
    () => evalAcrossRungPaths(dir, [0, 'rung_99_settle'], {segment: 0}),
    /`rung_99_settle\.heapsnapshot`, outside segment 0/,
  );
  assert.deepEqual(evalAcrossRungPaths(dir, [3, 'settle'], {segment: 1}), [
    paths[3],
    settle,
  ]);
  assert.deepEqual(
    evalAcrossRungPaths(dir, undefined, {segment: 'all', includeSettle: true}),
    [...paths, settle],
  );
});

test('evalAcrossRungPaths: an unsplit run reads its rungs still on disk', async () => {
  const {evalAcrossRungPaths} = await import(pathToFileURL(built).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-across-pruned-'));
  const rungs = [0, 10, 20, 30].map((c, i) => ({
    index: i,
    path: path.join(dir, `rung_0${i}_c${c}.heapsnapshot`),
    cycles: c,
  }));
  const settle = path.join(dir, 'rung_99_settle.heapsnapshot');
  for (const r of rungs) if (r.index !== 1) fs.writeFileSync(r.path, '{}');
  fs.writeFileSync(settle, '{}');
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({rungs, settle_rung: {path: settle, after_rung_index: 3}}),
  );
  assert.deepEqual(evalAcrossRungPaths(dir, undefined, {includeSettle: true}), [
    rungs[0].path,
    rungs[2].path,
    rungs[3].path,
    settle,
  ]);
  assert.throws(
    () => evalAcrossRungPaths(dir, undefined, {segment: 1}),
    /no segment 1/,
  );
});

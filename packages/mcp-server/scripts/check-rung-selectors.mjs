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
 * Unit tests for rung selectors (rung-select.ts): `run_dir` + `rungs` by
 * index, cycle count, first/last/settle or file name, and a "File not found"
 * that lists the rungs that do exist.
 *
 *   npm run build-pkg && npm run test-units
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
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'rung-select.js'))) {
  console.error('check-rung-selectors: dist/rung-select.js is missing.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {resolveRungSelectors, missingSnapshotMessage} =
  await load('rung-select.js');
const {translateAliases} = await load('param-aliases.js');
const {resolveRungs} = await load('snapshot-borrow.js');
const {z} = await import('zod');

/** rung_00_c0, rung_01_c50, rung_02_c100 (+ settle, + an A/B OFF settle). */
function makeRun({ab = false, dupCycles = false} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rung-selectors-'));
  const snaps = path.join(dir, 'snapshots');
  fs.mkdirSync(snaps);
  const cycles = dupCycles ? [0, 50, 50] : [0, 50, 100];
  const rungs = cycles.map((c, i) => ({
    index: i,
    path: path.join(snaps, `rung_0${i}_c${c}.heapsnapshot`),
    cycles: c,
  }));
  const settle = path.join(snaps, 'rung_99_settle.heapsnapshot');
  const off = path.join(snaps, 'rung_98_settle_off.heapsnapshot');
  for (const p of [...rungs.map(r => r.path), settle, ...(ab ? [off] : [])]) {
    fs.writeFileSync(p, '{}');
  }
  const run = {
    rungs,
    totals: {cycles: cycles[2]},
    settle_rung: {path: settle, after_rung_index: 2},
  };
  if (ab) {
    run.ab = {
      off: {rungs: [0, 1], settle_rung: {path: off, after_rung_index: 1}},
      on: {rungs: [2]},
    };
  }
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run));
  return {dir, paths: rungs.map(r => r.path), settle, off};
}

test('selectors: index, negative, numeric string, first/last, cycles, name', () => {
  const {dir, paths, settle} = makeRun();
  assert.deepEqual(resolveRungSelectors(dir, undefined), paths);
  assert.deepEqual(resolveRungSelectors(dir, [0, -1]), [paths[0], paths[2]]);
  assert.deepEqual(resolveRungSelectors(dir, ['1']), [paths[1]]);
  assert.deepEqual(resolveRungSelectors(dir, ['first', 'last']), [
    paths[0],
    paths[2],
  ]);
  assert.deepEqual(resolveRungSelectors(dir, ['c50', 'C100']), [
    paths[1],
    paths[2],
  ]);
  assert.deepEqual(resolveRungSelectors(dir, ['rung_01_c50']), [paths[1]]);
  assert.deepEqual(resolveRungSelectors(dir, ['settle']), [settle]);
  assert.deepEqual(resolveRungSelectors(dir, ['c0'], {includeSettle: true}), [
    paths[0],
    settle,
  ]);
});

test('a selector that names no rung lists the rungs and the closest', () => {
  const {dir} = makeRun();
  assert.throws(
    () => resolveRungSelectors(dir, ['c75']),
    /no rung is at 75 cycles in .*Its rungs: 0 rung_00_c0, 1 rung_01_c50, 2 rung_02_c100; "settle" rung_99_settle\. Closest: 1 \(rung_01_c50\)/,
  );
  assert.throws(
    () => resolveRungSelectors(dir, [7]),
    /there is no rung 7 \(3 driven rung\(s\), 0-2\)/,
  );
  assert.throws(
    () => resolveRungSelectors(dir, ['rung_01_c100']),
    /no rung is "rung_01_c100".*Closest: 1 \(rung_01_c50\)/,
  );
});

test('"settle" in an A/B round is the round\'s own settle rung; an arm picks its own', () => {
  const {dir, settle, off} = makeRun({ab: true});
  assert.deepEqual(resolveRungSelectors(dir, ['settle']), [settle]);
  assert.deepEqual(resolveRungSelectors(dir, ['settle_off']), [off]);
  // The round's settle followed the ON arm's last rung: it is the ON settle.
  assert.deepEqual(resolveRungSelectors(dir, ['settle_on']), [settle]);
  assert.throws(
    () => resolveRungSelectors(dir, ['c75']),
    /"settle" \/ "settle_on" rung_99_settle, "settle_off" rung_98_settle_off/,
  );
  assert.deepEqual(
    resolveRungSelectors(dir, [], {includeSettle: true}).slice(-2),
    [settle, off],
  );
  assert.match(
    missingSnapshotMessage(path.join(dir, 'snapshots', 'rung_99_setle')),
    /run\.json, rung_99_settle is rung "settle"\./,
  );
});

test('"settle" with only per-arm settle rungs is refused with the arms', () => {
  const {dir, settle, off} = makeRun({ab: true});
  const run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  delete run.settle_rung;
  run.ab.on.settle_rung = {path: settle, after_rung_index: 2};
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run));
  assert.throws(
    () => resolveRungSelectors(dir, ['settle']),
    /"settle" is ambiguous.*"settle_off" rung_98_settle_off, "settle_on" rung_99_settle\)\. Pass one of those/,
  );
  assert.deepEqual(resolveRungSelectors(dir, ['settle_on']), [settle]);
  assert.deepEqual(resolveRungSelectors(dir, ['settle_off']), [off]);
});

test('an exact file name wins over the names it is a prefix of', () => {
  const {dir, settle} = makeRun();
  const on = path.join(dir, 'snapshots', 'rung_99_settle_on.heapsnapshot');
  fs.writeFileSync(on, '{}');
  const run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  run.ab = {on: {rungs: [2], settle_rung: {path: on, after_rung_index: 2}}};
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run));
  assert.deepEqual(resolveRungSelectors(dir, ['rung_99_settle']), [settle]);
  assert.deepEqual(resolveRungSelectors(dir, ['rung_99_settle.heapsnapshot']), [
    settle,
  ]);
  assert.deepEqual(resolveRungSelectors(dir, ['rung_99_settle_on']), [on]);
  assert.throws(
    () => resolveRungSelectors(dir, ['rung_99_set']),
    /"rung_99_set" matches 2 rungs/,
  );
});

test('a cycle count two rungs share is refused with their indexes', () => {
  const {dir} = makeRun({dupCycles: true});
  assert.throws(
    () => resolveRungSelectors(dir, ['c50']),
    /"c50" names 2 rungs .*\(1 rung_01_c50, 2 rung_02_c50\): pass the index/,
  );
});

test('a missing rung path lists what exists, the closest, and its rung', () => {
  const {dir} = makeRun();
  const wrong = path.join(dir, 'snapshots', 'rung_01_c100.heapsnapshot');
  const msg = missingSnapshotMessage(wrong);
  assert.match(msg, /^File not found: .*rung_01_c100\.heapsnapshot\./);
  assert.match(
    msg,
    /has 4 snapshot\(s\): rung_00_c0, rung_01_c50, rung_02_c100, rung_99_settle/,
  );
  assert.match(msg, /Closest: rung_01_c50\.heapsnapshot\./);
  // Its rung, never a parameter the calling tool may not take.
  assert.match(msg, /run\.json, rung_01_c50 is rung 1 \(or "c50"\)\.$/);
  assert.doesNotMatch(msg, /rungs: \[/);
  assert.throws(() => resolveRungs([wrong]), /Closest: rung_01_c50/);
  assert.match(
    missingSnapshotMessage(path.join(dir, 'nope', 'x.heapsnapshot')),
    /no directory/,
  );
});

test('the guardrail reads cycle and settle selectors, and rungs on a run_dir tool without them', () => {
  const {dir, paths, settle} = makeRun();
  const str = () => z.string().optional();
  const bt = translateAliases(
    {run_dir: dir, rungs: ['c50', 'settle']},
    {baseline: str(), target: str()},
  );
  assert.deepEqual(bt.args, {baseline: paths[1], target: settle});
  const shape = {run_dir: str(), paths: z.array(z.string()).optional()};
  const r = translateAliases({run_dir: dir, rungs: ['first', 'c100']}, shape);
  assert.deepEqual(r.args, {paths: [paths[0], paths[2]]});
  assert.match(r.notes[0], /this tool has no `rungs`/);
  assert.match(
    translateAliases({run_dir: dir, rungs: ['c75']}, shape).error,
    /no rung is at 75 cycles.*Closest: 1/,
  );
  // A tool with its own `rungs` keeps both.
  assert.deepEqual(
    translateAliases({run_dir: dir, rungs: [1]}, {...shape, rungs: z.any()})
      .args,
    {run_dir: dir, rungs: [1]},
  );
});

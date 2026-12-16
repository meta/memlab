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
 * `memlab_verdict_table` reports a phase per rung census and one for the
 * owner and gate pass, naming the candidate rows per kind once the censuses
 * are done, so a long table on large rungs is not silent until it ends.
 *
 *   npm run build-pkg && node scripts/check-verdict-table-progress.mjs
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
 * process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {computeVerdictTable, candidateKinds} = await load(
  'tools/verdict-table.js',
);
const {runWithProgress} = await load('progress.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-progress-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class ProgressLeakFixture {}
const held = [];
const rungs = [0, 1, 2].map(i => {
  for (let k = 0; k < 40 * i; k++) held.push(new ProgressLeakFixture());
  globalThis.__progressFixture = held;
  return v8.writeHeapSnapshot(
    path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`),
  );
});
const settle = v8.writeHeapSnapshot(
  path.join(dir, 'rung_99_settle.heapsnapshot'),
);
delete globalThis.__progressFixture;

test('candidateKinds counts rows per kind', () => {
  assert.equal(
    candidateKinds([{kind: 'class'}, {kind: 'class'}, {kind: 'collection'}]),
    '3 row(s): class 2, collection 1',
  );
  assert.equal(candidateKinds([]), '0 row(s)');
});

test('a phase per rung census, then the owner and gate pass', async () => {
  const phases = [];
  await runWithProgress(
    {phase: (step, total, message) => phases.push({step, total, message})},
    () => computeVerdictTable({paths: [...rungs, settle], top: 5}),
  );
  assert.deepEqual(
    phases.map(p => [p.step, p.total]),
    [
      [1, 5],
      [2, 5],
      [3, 5],
      [4, 5],
      [5, 5],
    ],
  );
  assert.match(
    phases[0].message,
    /^census of rung_00_c0\.heapsnapshot \(rung 1 of 4\)/,
  );
  assert.match(phases[3].message, /rung_99_settle/);
  assert.match(
    phases[4].message,
    /^censuses done, \d+ row\(s\): .*class \d+.*; reading owners, families and the leak gate on rung_02_c20/,
  );
});

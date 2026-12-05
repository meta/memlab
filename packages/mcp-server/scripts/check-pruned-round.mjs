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
 * A round pruned to its first, last and settle rungs (run-manifest.ts
 * `resolveLadderInputs`, tools/verdict-table.ts): the ladder tools read the
 * rungs left and say which ones are gone, and a missing-file error never
 * suggests a parameter the tool may not take.
 *
 *   npm run build-pkg && node scripts/check-pruned-round.mjs
 *
 * Runs against the BUILT dist/, on heap snapshots of this process.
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
if (!fs.existsSync(path.join(dist, 'run-manifest.js'))) {
  console.error('check-pruned-round: dist/run-manifest.js is missing.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {missingRungsNote, resolveLadderInputs} = await load('run-manifest.js');
const {missingSnapshotMessage} = await load('rung-select.js');
const {registerVerdictTable} = await load('tools/verdict-table.js');
const {z} = await import('zod');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pruned-round-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));
const snaps = path.join(dir, 'snapshots');
fs.mkdirSync(snaps);

class PrunedFixtureItem {}
const held = [];
globalThis.__prunedFixture = held;
const names = ['rung_00_c0', 'rung_01_c10', 'rung_02_c20', 'rung_03_c30'];
const files = [];
for (const [i, n] of names.entries()) {
  for (let k = 0; k < 30 * i; k++) held.push(new PrunedFixtureItem());
  files.push(v8.writeHeapSnapshot(path.join(snaps, `${n}.heapsnapshot`)));
}
const settle = v8.writeHeapSnapshot(
  path.join(snaps, 'rung_99_settle.heapsnapshot'),
);
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: files.map((f, i) => ({index: i, path: f, cycles: i * 10})),
    settle_rung: {path: settle, after_rung_index: 3},
  }),
);
// What `--keep-rungs settle,first,last` leaves.
for (const f of [files[1], files[2]]) fs.unlinkSync(f);
fs.writeFileSync(
  path.join(dir, 'pruned.json'),
  JSON.stringify({mode: 'delete', removed: [files[1], files[2]]}),
);

test('the ladder is the rungs left, with the gone ones named', () => {
  const inputs = resolveLadderInputs({run_dir: dir});
  assert.deepEqual(inputs.paths, [files[0], files[3]]);
  assert.deepEqual(inputs.cyclesPerRung, [0, 30]);
  assert.deepEqual(inputs.missingRungs, [files[1], files[2]]);
});

test('a run_dir that names run.json finds pruned.json beside it', () => {
  const runJson = path.join(dir, 'run.json');
  const inputs = resolveLadderInputs({run_dir: runJson});
  assert.deepEqual(inputs.paths, [files[0], files[3]]);
  assert.match(
    missingRungsNote(runJson, inputs.missingRungs) ?? '',
    /gone from disk \(removed by a prune: pruned\.json\): rung_01_c10, rung_02_c20\./,
  );
});

test('a whole run whose first rung is gone spans the rungs left, in cycles and seconds', () => {
  const round = fs.mkdtempSync(path.join(dir, 'first-gone-'));
  const rungs = names.map(n => path.join(round, `${n}.heapsnapshot`));
  for (const f of rungs.slice(1)) fs.copyFileSync(files[0], f);
  fs.writeFileSync(
    path.join(round, 'run.json'),
    JSON.stringify({
      rungs: rungs.map((f, i) => ({
        index: i,
        path: f,
        cycles: i * 10,
        elapsed_s: i * 100,
      })),
      totals: {cycles: 30},
      elapsed_s: 300,
    }),
  );
  const inputs = resolveLadderInputs({run_dir: round});
  assert.deepEqual(inputs.missingRungs, [rungs[0]]);
  assert.deepEqual(inputs.cyclesPerRung, [10, 20, 30]);
  assert.equal(inputs.cycles, 20);
  assert.equal(inputs.spanSeconds, 200);
  // Nothing gone: the run's own totals.
  fs.copyFileSync(files[0], rungs[0]);
  const whole = resolveLadderInputs({run_dir: round});
  assert.equal(whole.cycles, 30);
  assert.equal(whole.spanSeconds, 300);
});

test('an interior rung gone keeps the run span when rungs record no elapsed_s', () => {
  const round = fs.mkdtempSync(path.join(dir, 'no-rung-elapsed-'));
  const rungs = names.map(n => path.join(round, `${n}.heapsnapshot`));
  for (const f of rungs) fs.copyFileSync(files[0], f);
  fs.writeFileSync(
    path.join(round, 'run.json'),
    JSON.stringify({
      rungs: rungs.map((f, i) => ({index: i, path: f, cycles: i * 10})),
      totals: {cycles: 30},
      elapsed_s: 300,
    }),
  );
  fs.unlinkSync(rungs[1]);
  const inputs = resolveLadderInputs({run_dir: round});
  assert.deepEqual(inputs.missingRungs, [rungs[1]]);
  assert.equal(inputs.spanSeconds, 300);
  // An endpoint gone: the run's span no longer covers the rungs read.
  fs.unlinkSync(rungs[0]);
  assert.equal(resolveLadderInputs({run_dir: round}).spanSeconds, null);
});

test('memlab_verdict_table reads a pruned round and says what is gone', async () => {
  let shape;
  let handler;
  registerVerdictTable({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(z.object(shape).parse({run_dir: dir}), {});
  const text = res.content.map(c => c.text).join('\n');
  assert.notEqual(res.isError, true, text);
  assert.match(
    text,
    /2 rung\(s\) listed in run\.json are gone from disk \(removed by a prune: pruned\.json\): rung_01_c10, rung_02_c20\. Only the rungs left are read\./,
  );
  assert.match(
    text,
    /2 rungs: rung_00_c0\.heapsnapshot → rung_03_c30\.heapsnapshot/,
  );
});

test('a missing rung error names its rung, not a parameter', () => {
  const msg = missingSnapshotMessage(files[1]);
  assert.match(msg, /^File not found: /);
  assert.doesNotMatch(msg, /rungs: \[/);
  assert.match(
    msg,
    /run\.json, rung_0[03]_c[03]0? is rung [03] \(or "c[03]0?"\)\./,
  );
});

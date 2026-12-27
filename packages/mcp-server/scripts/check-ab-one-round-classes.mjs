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
 * `memlab_ab_compare` on ONE A/B round (`run_dir`) compares the OFF arm's top
 * growing classes per cycle in each arm when `top_classes` is given, and the
 * analysis battery's A/B step passes it, so a fix that moves one class's
 * count while the heap totals barely move is visible in the battery table.
 *
 *   npm run build-pkg && node scripts/check-ab-one-round-classes.mjs
 *
 * Runs against the BUILT dist/.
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
const {abCompare} = await load('tools/ab-compare.js');
const {perArmPlan, digestFor} = await load('tools/analysis-battery.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-one-round-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class OneRoundLeakFixture {}

// OFF arm: rungs 0-3, the fixture grows 5 per cycle. ON arm: rungs 4-7, a
// fresh page where it stays flat.
const CYCLES = [0, 10, 20, 30];
const rungs = [];
for (const [arm, grows] of [
  ['off', true],
  ['on', false],
]) {
  const held = [];
  CYCLES.forEach(cycles => {
    const want = grows ? 60 + cycles * 5 : 60;
    while (held.length < want) held.push(new OneRoundLeakFixture());
    globalThis.__oneRoundFixture = held;
    const index = rungs.length;
    const file = path.join(dir, `rung_0${index}_${arm}.heapsnapshot`);
    v8.writeHeapSnapshot(file);
    rungs.push({
      index,
      path: file,
      cycles: arm === 'off' ? cycles : 30 + cycles,
    });
  });
}
delete globalThis.__oneRoundFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs,
    totals: {cycles: 60},
    ladder_splits_after_rung: [3],
    ab: {
      off: {prop: 'fix_gate', value: false, rungs: [0, 1, 2, 3]},
      on: {prop: 'fix_gate', value: true, rungs: [4, 5, 6, 7]},
    },
  }),
);

const textOf = res => res.content.map(c => c.text).join('\n');

// An OFF → ON → OFF round: the fixture grows 5 per cycle in both OFF arms
// and stays flat in ON, and unnamed closures grow 4 per cycle in every arm.
const abaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-one-round-aba-'));
after(() => fs.rmSync(abaDir, {recursive: true, force: true}));
const abaRungs = [];
for (const [arm, grows] of [
  ['off', true],
  ['on', false],
  ['off2', true],
]) {
  const held = [];
  const closures = [];
  CYCLES.forEach(cycles => {
    const want = grows ? 60 + cycles * 5 : 60;
    while (held.length < want) held.push(new OneRoundLeakFixture());
    while (closures.length < 40 + cycles * 4) {
      closures.push(
        (
          () => () =>
            closures.length
        )(),
      );
    }
    globalThis.__oneRoundFixture = held;
    globalThis.__oneRoundClosures = closures;
    const index = abaRungs.length;
    const file = path.join(
      abaDir,
      `rung_${String(index).padStart(2, '0')}_${arm}.heapsnapshot`,
    );
    v8.writeHeapSnapshot(file);
    abaRungs.push({index, path: file, cycles: abaRungs.length * 10});
  });
}
delete globalThis.__oneRoundFixture;
delete globalThis.__oneRoundClosures;
fs.writeFileSync(
  path.join(abaDir, 'run.json'),
  JSON.stringify({
    rungs: abaRungs,
    totals: {cycles: 110},
    ladder_splits_after_rung: [3, 7],
    ab: {
      order: 'ABA',
      off: {prop: 'fix_gate', value: false, rungs: [0, 1, 2, 3]},
      on: {prop: 'fix_gate', value: true, rungs: [4, 5, 6, 7]},
      off2: {prop: 'fix_gate', value: false, rungs: [8, 9, 10, 11]},
    },
  }),
);

test('one round: top_classes adds the OFF arm growers with each arm rate', async () => {
  const res = await abCompare({run_dir: dir, totals: true, top_classes: 5});
  const text = textOf(res);
  assert.ok(!res.isError, text);
  assert.match(text, /### Top \d+ growing classes of the OFF arm/);
  assert.match(text, /\| Class\s*\| OFF Δcount\/cycle\s*\| ON Δcount\/cycle/);
  const row =
    text.split('\n').find(l => l.startsWith('| `OneRoundLeakFixture`')) ?? '';
  assert.match(row, /\+5\.000/, text);
  assert.match(row, /FIX EFFECTIVE/, text);
});

test('one round: no class rows unless asked', async () => {
  const text = textOf(await abCompare({run_dir: dir, totals: true}));
  assert.doesNotMatch(text, /growing classes of the/);
});

test('an ABA round: the class table has an OFF-again column and names unnamed classes', async () => {
  const res = await abCompare({run_dir: abaDir, totals: true, top_classes: 10});
  const text = textOf(res);
  assert.ok(!res.isError, text);
  assert.match(
    text,
    /\| Class\s*\| OFF Δcount\/cycle\s*\| ON Δcount\/cycle\s*\| OFF again Δcount\/cycle\s*\| OFF Δ self size/,
  );
  const row =
    text.split('\n').find(l => l.startsWith('| `OneRoundLeakFixture`')) ?? '';
  const cells = row.split('|').map(c => c.trim());
  assert.match(cells[2], /^\+5\.000$/, text);
  assert.match(cells[4], /^\+5\.000$/, text);
  assert.match(
    row,
    /FIX EFFECTIVE.*\*\*reverses\*\* in the OFF-again arm/,
    text,
  );
  assert.ok(
    text.split('\n').some(l => l.startsWith('| (unnamed closure)')),
    text,
  );
  assert.doesNotMatch(text, /^\| `` /m);
});

test('an ABA round: an OFF arm that did not reproduce gets no verdict and no reversal', async () => {
  // The same rungs, with two in-page metrics per rung: `noisy` is r557's
  // production-only heap (OFF +12.5/cycle at r² 0.02 over the steady rungs,
  // ON falling, OFF again flat), `clean` a leak the fix stops.
  const noisy = [
    [100000, 100505, 99115, 100755],
    [101000, 97000, 93000, 89000],
    [90000, 90010, 89990, 90000],
  ];
  const clean = [
    [60, 110, 160, 210],
    [60, 60, 60, 60],
    [60, 110, 160, 210],
  ];
  const metricDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-off-floor-'));
  after(() => fs.rmSync(metricDir, {recursive: true, force: true}));
  const raw = JSON.parse(
    fs.readFileSync(path.join(abaDir, 'run.json'), 'utf8'),
  );
  raw.rungs = raw.rungs.map((r, i) => ({
    ...r,
    metrics: {
      noisy: noisy[Math.floor(i / 4)][i % 4],
      clean: clean[Math.floor(i / 4)][i % 4],
    },
  }));
  fs.writeFileSync(path.join(metricDir, 'run.json'), JSON.stringify(raw));
  const res = await abCompare({run_dir: metricDir, totals: true});
  const text = textOf(res);
  assert.ok(!res.isError, text);
  const rowOf = name =>
    text.split('\n').find(l => l.startsWith(`| rung metric: ${name} `)) ?? '';
  assert.match(
    rowOf('noisy'),
    /CANNOT JUDGE \(the leak did not reproduce in the OFF arm: r² 0\.02, slope \+12\.500 \[-1098\.876, \+1123\.876\]\)/,
    text,
  );
  assert.doesNotMatch(rowOf('noisy'), /FIX EFFECTIVE|reverse/, text);
  assert.match(
    rowOf('clean'),
    /FIX EFFECTIVE.*\*\*reverses\*\* in the OFF-again arm/,
    text,
  );
});

test('a two-arm round has no OFF-again class column', async () => {
  const text = textOf(
    await abCompare({run_dir: dir, totals: true, top_classes: 5}),
  );
  assert.doesNotMatch(text, /OFF again Δcount/);
});

test("the battery's A/B step asks for the top growing classes", () => {
  const plan = perArmPlan(
    [{tool: 'memlab_round_audit', args: {run_dir: dir}}],
    {
      off: {segment: 0, first: rungs[0].path, last: rungs[3].path},
      on: {segment: 1, first: rungs[4].path, last: rungs[7].path},
    },
    dir,
    null,
  );
  const step = plan.find(s => s.tool === 'memlab_ab_compare');
  assert.equal(step?.args.top_classes, 10);
});

test('the battery digest keeps all ten class rows next to a full metric table', () => {
  const metric = Array.from(
    {length: 12},
    (_, i) => `| m${i} | 1 | 0 | -100% |`,
  );
  const classes = Array.from(
    {length: 10},
    (_, i) => `| C${i} | 5 | 0 | -100% |`,
  );
  const text = [
    '## A/B comparison',
    '| Metric | OFF | ON | Change |',
    '|---|---|---|---|',
    ...metric,
    '| Class | OFF | ON | Change |',
    '|---|---|---|---|',
    ...classes,
  ].join('\n');
  const lines = digestFor('memlab_ab_compare', text);
  assert.ok(
    lines.some(l => l.startsWith('| C9 ')),
    lines.join('\n'),
  );
  assert.ok(
    lines.some(l => l.startsWith('| m11 ')),
    lines.join('\n'),
  );
  // The class rows are bare rates: their header comes with them.
  assert.ok(lines.includes('| Class | OFF | ON | Change |'), lines.join('\n'));
  assert.ok(!lines.some(l => l.startsWith('| Metric ')), lines.join('\n'));
});

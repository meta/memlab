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
 * Unit tests for `memlab_ab_compare` across two rounds (`control_run_dir` /
 * `fix_run_dir`): the arms come from each round's rungs, the setup checks
 * (build, browser, combos, target cycles, restarts, the gate read back in each
 * round, served revisions) and the per-class comparison and verdict.
 *
 *   npm run build-pkg && node scripts/check-ab-cross-run.mjs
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
if (!fs.existsSync(path.join(dist, 'tools', 'ab-compare.js'))) {
  console.error(
    'check-ab-cross-run: dist/tools/ab-compare.js is missing; build first.',
  );
  process.exit(1);
}
const {abCompare, crossRunChecks, gateState, readRunArm} = await import(
  pathToFileURL(path.join(dist, 'tools', 'ab-compare.js')).href
);
const {rungFilesOf} = await import(
  pathToFileURL(path.join(dist, 'auto-job.js')).href
);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-cross-run-'));
after(() => fs.rmSync(root, {recursive: true, force: true}));

const CYCLES = [0, 10, 20, 30];

/** A single-arm round's run.json; `rungs` are written by the caller. */
function writeRound(name, overrides = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, {recursive: true});
  const run = {
    started_epoch: 1_700_000_000,
    environment: {dev_build: false, browser_version: 'Browser/1.0'},
    config: {combos: ['open_list'], target_cycles: 30},
    gating_verified: {fix_gate: false, other_gate: true},
    served_revisions: [{at: 'bring-up', rev: 'abc123 main'}],
    rungs: CYCLES.map((cycles, index) => ({
      index,
      path: path.join(dir, `rung_0${index}.heapsnapshot`),
      cycles,
      post_gc_heap_mb: 50,
    })),
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run));
  return {dir, run};
}

test('gate values read as on or off', () => {
  for (const v of [true, 1, 'true', 'ON', 'enabled']) {
    assert.equal(gateState(v), 'on', String(v));
  }
  for (const v of [false, 0, null, 'false', 'off', '']) {
    assert.equal(gateState(v), 'off', String(v));
  }
  assert.equal(gateState('variant_b'), null);
  assert.equal(gateState(42), null);
});

test('an arm is every ladder rung of its round; an A/B round is refused', () => {
  const {dir} = writeRound('arm', {
    settle_rung: {path: 'rung_99_settle.heapsnapshot'},
  });
  const arm = readRunArm(dir, 'off');
  assert.equal(arm.name, 'off');
  assert.deepEqual(arm.cycles, CYCLES);
  assert.equal(arm.paths.length, 4);
  assert.ok(arm.paths.every(p => path.isAbsolute(p)));
  const {dir: ab} = writeRound('ab', {ab: {off: {rungs: [0, 1]}, on: {}}});
  assert.throws(() => readRunArm(ab, 'on'), /A\/B round.*`fix_run_dir`/);
  const {dir: short} = writeRound('short', {rungs: []});
  assert.throws(() => readRunArm(short, 'off'), /needs at least 2/);
});

test('a matching pair with the gate OFF then ON has no setup issue', () => {
  const control = writeRound('ok-control');
  const fix = writeRound('ok-fix', {
    started_epoch: 1_700_003_600,
    gating_verified: {fix_gate: true, other_gate: true},
  });
  const pair = (c, f, gate) =>
    crossRunChecks(
      {dir: c.dir, arm: readRunArm(c.dir, 'off')},
      {dir: f.dir, arm: readRunArm(f.dir, 'on')},
      gate,
    );
  const {issues, notes} = pair(control, fix, 'fix_gate');
  assert.deepEqual(issues, []);
  assert.ok(
    notes.some(n => /`fix_gate` false → true/.test(n)),
    notes.join('\n'),
  );
  assert.ok(notes.some(n => /started 1\.0 h after the control run/.test(n)));
  // Without `gate`, the gate that changed still shows the fix arm differs.
  assert.deepEqual(pair(control, fix).issues, []);
  // Same revision, same gates and no gate named: nothing shows the fix.
  const same = writeRound('same-fix');
  assert.match(
    pair(control, same).issues.join('\n'),
    /both runs served abc123 and read back the same gates/,
  );
});

test('a pair that differs in setup lists every difference', () => {
  const control = writeRound('bad-control');
  const fix = writeRound('bad-fix', {
    environment: {dev_build: true, browser_version: 'Browser/2.0'},
    config: {combos: ['open_list', 'scroll'], target_cycles: 60},
    gating_verified: {fix_gate: false},
    served_revisions: [
      {at: 'bring-up', rev: 'def456'},
      {at: 'rung 2', rev: 'fed654'},
    ],
    app: 'example-app',
  });
  const run = JSON.parse(fs.readFileSync(path.join(fix.dir, 'run.json')));
  run.rungs[2].isolate_restarted = true;
  fs.writeFileSync(path.join(fix.dir, 'run.json'), JSON.stringify(run));
  const {issues, notes} = crossRunChecks(
    {dir: control.dir, arm: readRunArm(control.dir, 'off')},
    {dir: fix.dir, arm: readRunArm(fix.dir, 'on')},
    'fix_gate',
  );
  const text = issues.join('\n');
  assert.match(text, /fix run: the V8 isolate restarted at rung 2/);
  assert.match(text, /fix run: the served checkout changed between its rungs/);
  assert.match(text, /a production-like build and the fix arm a dev build/);
  assert.match(text, /Browser\/1\.0 and the fix arm in Browser\/2\.0/);
  assert.match(text, /drove open_list and the fix run open_list, scroll/);
  assert.match(text, /targeted 30 cycles and the fix run 60/);
  assert.match(text, /`fix_gate` read back OFF in the control run and OFF/);
  assert.match(notes.join('\n'), /served abc123 and the fix run fed654/);
  // A gate one round never read back is an issue too.
  const unread = writeRound('unread-fix', {gating_verified: {}});
  assert.match(
    crossRunChecks(
      {dir: control.dir, arm: readRunArm(control.dir, 'off')},
      {dir: unread.dir, arm: readRunArm(unread.dir, 'on')},
      'fix_gate',
    ).issues.join('\n'),
    /`fix_gate` was not read back in the fix run/,
  );
});

test('the parameters name one A/B round or two rounds', async () => {
  const control = writeRound('param-control');
  const err = async args =>
    (await abCompare({totals: true, ...args})).content[0].text;
  assert.match(
    await err({control_run_dir: control.dir}),
    /Pass both `control_run_dir` and `fix_run_dir`/,
  );
  assert.match(
    await err({
      run_dir: control.dir,
      control_run_dir: control.dir,
      fix_run_dir: control.dir,
    }),
    /not both/,
  );
  assert.match(await err({}), /Pass `run_dir`/);
  assert.deepEqual(
    rungFilesOf({control_run_dir: control.dir, fix_run_dir: control.dir})
      .length,
    8,
  );
});

class CrossRunLeakFixture {}

function snapshotRound(name, grows, overrides) {
  const {dir} = writeRound(name, overrides);
  const held = [];
  CYCLES.forEach((cycles, index) => {
    const want = grows ? 60 + cycles * 5 : 60;
    while (held.length < want) held.push(new CrossRunLeakFixture());
    globalThis.__crossRunFixture = held;
    v8.writeHeapSnapshot(path.join(dir, `rung_0${index}.heapsnapshot`));
  });
  delete globalThis.__crossRunFixture;
  return dir;
}

test('two rounds are judged per class, with a verdict line and a test-plan table', async () => {
  const control = snapshotRound('e2e-control', true);
  const fix = snapshotRound('e2e-fix', false, {
    gating_verified: {fix_gate: true, other_gate: true},
  });
  const res = await abCompare({
    control_run_dir: control,
    fix_run_dir: fix,
    gate: 'fix_gate',
    totals: true,
    top_classes: 5,
  });
  const text = res.content.map(c => c.text).join('\n');
  assert.ok(!res.isError, text);
  assert.match(
    text,
    /^## A\/B across rounds: `e2e-control` \(control, OFF\) vs `e2e-fix` \(fix, ON\) behind `fix_gate`/,
  );
  assert.match(
    text,
    /\*\*Verdict:\*\* .* across \d+ metric\(s\); .*FIX EFFECTIVE/,
  );
  assert.doesNotMatch(text, /NOT COMPARABLE/);
  const row =
    text.split('\n').find(l => l.startsWith('| `CrossRunLeakFixture`')) ?? '';
  assert.match(row, /\+5\.000/, text);
  assert.match(row, /FIX EFFECTIVE/, text);
  assert.match(text, /### For the test plan/);
  assert.match(
    text,
    /\| Metric\s*\| Control Δ\/cycle\s*\| Fix Δ\/cycle\s*\| Verdict/,
  );
});

test('two rounds: a control round that did not reproduce the leak gets no FIX EFFECTIVE', async () => {
  // The previous test's snapshots, with in-page metrics per rung: `noisy` is
  // r557's production-only heap (+12.5 per cycle at r² 0.02 over the steady
  // rungs), `clean` a leak the fix stops. New snapshots here would hold the
  // parsed rungs before them and take minutes.
  const withMetrics = (from, noisy, clean) => ({
    rungs: CYCLES.map((cycles, index) => {
      const file = path.join(root, from, `rung_0${index}.heapsnapshot`);
      assert.ok(fs.existsSync(file), `${file} is written by the test above`);
      return {
        index,
        path: file,
        cycles,
        post_gc_heap_mb: 50,
        metrics: {noisy: noisy[index], clean: clean[index]},
      };
    }),
  });
  const control = writeRound(
    'floor-control',
    withMetrics(
      'e2e-control',
      [100000, 100505, 99115, 100755],
      [60, 110, 160, 210],
    ),
  ).dir;
  const fix = writeRound('floor-fix', {
    gating_verified: {fix_gate: true, other_gate: true},
    ...withMetrics('e2e-fix', [101000, 97000, 93000, 89000], [60, 60, 60, 60]),
  }).dir;
  const res = await abCompare({
    control_run_dir: control,
    fix_run_dir: fix,
    gate: 'fix_gate',
    totals: true,
    top_classes: 0,
  });
  const text = res.content.map(c => c.text).join('\n');
  assert.ok(!res.isError, text);
  const rowsOf = name =>
    text.split('\n').filter(l => l.startsWith(`| rung metric: ${name} `));
  const [noisy, noisyPlan] = rowsOf('noisy');
  assert.match(
    noisy,
    /CANNOT JUDGE \(the leak did not reproduce in the OFF arm: r² 0\.02, slope \+12\.500 \[-1098\.876, \+1123\.876\]\)/,
    text,
  );
  assert.match(noisyPlan, /\| CANNOT JUDGE\s*\|$/, text);
  const [clean, cleanPlan] = rowsOf('clean');
  assert.match(clean, /FIX EFFECTIVE/, text);
  assert.match(cleanPlan, /\| FIX EFFECTIVE\s*\|$/, text);
});

test('a gate value recognized in one run only is a setup issue', () => {
  const control = writeRound('half-control', {
    gating_verified: {fix_gate: true},
  });
  const fix = writeRound('half-fix', {
    gating_verified: {fix_gate: 'variant_b'},
  });
  const {issues} = crossRunChecks(
    {dir: control.dir, arm: readRunArm(control.dir, 'off')},
    {dir: fix.dir, arm: readRunArm(fix.dir, 'on')},
    'fix_gate',
  );
  assert.match(issues.join('\n'), /"variant_b" is neither on nor off/);
});

test('the test-plan table withholds verdicts when the pair is not comparable', async () => {
  const control = snapshotRound('nc-control', true);
  const fix = snapshotRound('nc-fix', false, {
    gating_verified: {fix_gate: true, other_gate: true},
    environment: {dev_build: false, browser_version: 'Browser/9.0'},
  });
  const res = await abCompare({
    control_run_dir: control,
    fix_run_dir: fix,
    gate: 'fix_gate',
    totals: true,
    top_classes: 5,
  });
  const text = res.content.map(c => c.text).join('\n');
  const plan = text.slice(text.indexOf('### For the test plan'));
  assert.match(plan, /\*\*NOT COMPARABLE:\*\*/);
  const tableRows = plan
    .split('\n')
    .filter(l => l.startsWith('|') && !/Metric|---/.test(l));
  assert.ok(tableRows.length > 0, plan);
  for (const r of tableRows) {
    assert.doesNotMatch(r, /FIX EFFECTIVE|NO EFFECT|PARTIAL/, r);
    assert.match(r, /NOT COMPARABLE/, r);
  }
});

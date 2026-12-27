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
 * Unit tests for OFF → ON → OFF rounds (tools/ab-compare.ts `readArms`,
 * `abaNote`, `abVerdict`'s OFF-arm floor, the per-arm warm-up skip `resolveSkip`; run-manifest.ts `settleRungForSegment`), and for the battery on
 * split rounds (tools/analysis-battery.ts `batterySegment`, `batteryRungs`,
 * `segmentPlan`).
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
if (!fs.existsSync(path.join(dist, 'tools', 'ab-compare.js'))) {
  console.error(
    'check-ab-order: dist/tools/ab-compare.js is missing; build first.',
  );
  process.exit(1);
}
const {
  readArms,
  abaNote,
  resolveSkip,
  firstIntervalBreak,
  rungMetricNames,
  abVerdict,
  ceilingReason,
  OFF_FIT_MIN_R2,
} = await import(pathToFileURL(path.join(dist, 'tools', 'ab-compare.js')).href);
const {fitSlope} = await import(
  pathToFileURL(path.join(dist, 'slope-stats.js')).href
);
const {loadRunManifest, ladderSegments, settleRungForSegment} = await import(
  pathToFileURL(path.join(dist, 'run-manifest.js')).href
);
const {
  abBatteryRungs,
  abSegments,
  batteryRungs,
  batterySegment,
  perArmPlan,
  segmentPlan,
} = await import(
  pathToFileURL(path.join(dist, 'tools', 'analysis-battery.js')).href
);

function abaRun(splits = [1, 3]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aba-'));
  const rung = (index, cycles) => ({
    index,
    path: path.join(dir, `rung_${index}.heapsnapshot`),
    cycles,
  });
  const rungs = [
    rung(0, 0),
    rung(1, 30),
    rung(2, 30),
    rung(3, 60),
    rung(4, 60),
    rung(5, 90),
  ];
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      totals: {cycles: 90},
      ladder_splits_after_rung: splits,
      settle_rung: {path: path.join(dir, 'rung_99_settle.heapsnapshot')},
      ab: {
        off: {
          prop: 'p',
          value: false,
          rungs: [0, 1],
          settle_rung: {path: path.join(dir, 'off.heapsnapshot')},
        },
        on: {
          prop: 'p',
          value: true,
          rungs: [2, 3],
          settle_rung: {path: path.join(dir, 'on.heapsnapshot')},
        },
        off2: {prop: 'p', value: false, rungs: [4, 5]},
      },
    }),
  );
  return dir;
}

test('an ABA round has three arms in order', () => {
  const arms = readArms(abaRun());
  assert.deepEqual(
    arms.map(a => [a.name, a.paths.length]),
    [
      ['off', 2],
      ['on', 2],
      ['off2', 2],
    ],
  );
});

test('each arm is scored against its own settle rung', () => {
  const m = loadRunManifest(abaRun());
  const segs = ladderSegments(m);
  assert.equal(segs.length, 3);
  const names = segs.map(s =>
    path.basename(settleRungForSegment(m, s, segs.length).path ?? 'none'),
  );
  assert.deepEqual(names, [
    'off.heapsnapshot',
    'on.heapsnapshot',
    'rung_99_settle.heapsnapshot',
  ]);
});

test('a ladder never spans two arms, even where no reload was recorded', () => {
  for (const splits of [[], [3], [1, 3]]) {
    const dir = abaRun(splits);
    const m = loadRunManifest(dir);
    assert.deepEqual(m.splitAfterRung, [1, 3], `splits ${splits}`);
    assert.deepEqual(
      ladderSegments(m).map(s => [s.firstRung, s.lastRung]),
      [
        [0, 1],
        [2, 3],
        [4, 5],
      ],
    );
    const ab = abSegments(dir, m);
    assert.equal(ab?.off.segment, 0);
    assert.equal(ab?.on.segment, 1);
    assert.equal(ab?.off2?.segment, 2);
    assert.deepEqual(
      [ab.off2.first, ab.off2.last].map(p => path.basename(p)),
      ['rung_4.heapsnapshot', 'rung_5.heapsnapshot'],
    );
  }
});

test("the battery runs each per-arm step on an ABA round's third arm too", () => {
  const dir = abaRun();
  const ab = abSegments(dir, loadRunManifest(dir));
  const plan = perArmPlan(
    [
      {tool: 'memlab_leak_report', args: {run_dir: dir}},
      {
        tool: 'memlab_census_diff',
        args: {baseline: 'rung_0', target: 'rung_5'},
      },
      {tool: 'memlab_round_audit', args: {run_dir: dir}},
    ],
    ab,
    dir,
    null,
  );
  const stems = plan.map(st => st.stem ?? st.tool);
  for (const tool of ['memlab_leak_report', 'memlab_census_diff']) {
    for (const arm of ['off', 'on', 'off2']) {
      assert.ok(stems.includes(`${tool}.${arm}`), `${tool}.${arm}: ${stems}`);
    }
  }
  const third = plan.find(st => st.stem === 'memlab_leak_report.off2');
  assert.equal(third.args.segment, 2);
  const pair = plan.find(st => st.stem === 'memlab_census_diff.off2');
  assert.deepEqual(
    [pair.args.baseline, pair.args.target].map(p => path.basename(p)),
    ['rung_4.heapsnapshot', 'rung_5.heapsnapshot'],
  );
});

test("an ABA round's deep dive reads the ON arm, not the round's last rung", () => {
  const dir = abaRun();
  const {baseRung, finalRung} = abBatteryRungs(
    abSegments(dir, loadRunManifest(dir)),
  );
  assert.deepEqual(
    [baseRung, finalRung].map(p => path.basename(p)),
    ['rung_2.heapsnapshot', 'rung_3.heapsnapshot'],
  );
});

test('an AB round without a third arm runs two', () => {
  const dir = abaRun();
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  delete raw.ab.off2;
  raw.rungs = raw.rungs.slice(0, 4);
  raw.ladder_splits_after_rung = [1];
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(raw));
  const ab = abSegments(dir, loadRunManifest(dir));
  assert.equal(ab.off2, null);
  const plan = perArmPlan(
    [{tool: 'memlab_leak_report', args: {run_dir: dir}}],
    ab,
    dir,
    null,
  );
  assert.deepEqual(
    plan.filter(st => st.tool === 'memlab_leak_report').map(st => st.stem),
    ['memlab_leak_report.off', 'memlab_leak_report.on'],
  );
});

test('the third arm says whether the effect reverses', () => {
  const fix = '**FIX EFFECTIVE** (−90%)';
  assert.match(abaNote(fix, 10, 1, 9), /\*\*reverses\*\*/);
  assert.match(abaNote(fix, 10, 1, 2), /does \*\*NOT\*\* reverse/);
  assert.equal(abaNote('NO EFFECT', 10, 9, 10), '');
  assert.match(abaNote(fix, 10, 1, null), /reversal is unchecked/);
  assert.equal(abaNote('NO EFFECT', 10, 9, null), '');
});

test('a shrinking ON arm does not make a flat OFF-again arm reverse', () => {
  const fix = '**FIX EFFECTIVE** (−100%)';
  // r557's heap self KB (production-only): OFF +12.5, ON −406.8, OFF2 −2.1.
  assert.match(abaNote(fix, 12.5, -406.8, -2.1), /does \*\*NOT\*\* reverse/);
  assert.match(abaNote(fix, 12.5, -406.8, 11), /\*\*reverses\*\*/);
});

test('FIX EFFECTIVE needs an OFF arm that reproduced the leak', () => {
  assert.equal(OFF_FIT_MIN_R2, 0.5);
  // r557's heap self KB (production-only): OFF +12.5/cycle at r² 0.02, ON
  // −406.8, OFF again −2.1. It read FIX EFFECTIVE.
  const r557 = fitSlope([0, 10, 20, 30], [100978, 99147, 99272, 101353]);
  assert.equal(r557.r2.toFixed(2), '0.02');
  const v = abVerdict(r557, -406.8, null);
  assert.equal(
    v,
    'CANNOT JUDGE (the leak did not reproduce in the OFF arm: r² 0.02, slope +12.500 [-253.658, +278.658])',
  );
  assert.equal(abaNote(v, r557.slope, -406.8, -2.1), '');

  // A clean OFF leak is still credited, in full or in part.
  const leak = fitSlope([0, 10, 20, 30], [60, 111, 159, 212]);
  assert.match(abVerdict(leak, 0, null), /^\*\*FIX EFFECTIVE\*\* \(−100%/);
  assert.match(abVerdict(leak, 0.5, null), /^\*\*FIX EFFECTIVE\*\* \(−90%\)/);
  assert.match(abVerdict(leak, 2.5, null), /^PARTIAL \(−50%\)/);
  assert.equal(abVerdict(leak, 4.5, null), 'NO EFFECT');

  // r² 0.92, but three points leave an interval from −2.7 to +4.7.
  const wide = fitSlope([0, 10, 20], [0, 5, 20]);
  assert.ok(wide.r2 >= OFF_FIT_MIN_R2 && wide.lo < 0);
  assert.equal(
    abVerdict(wide, 0, null),
    'CANNOT JUDGE (the leak did not reproduce in the OFF arm: r² 0.92, slope +1.000 [-2.668, +4.668])',
  );

  // Two points fit exactly and have no interval to show anything.
  assert.equal(
    abVerdict(fitSlope([0, 30], [60, 210]), 0, null),
    'CANNOT JUDGE (the leak did not reproduce in the OFF arm: r² 1.00, slope +5.000 [no interval from 2 points])',
  );
});

function reloadedRun(splits) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-'));
  const rungs = [0, 1, 2, 3, 4].map(index => ({
    index,
    path: path.join(dir, `rung_${index}.heapsnapshot`),
    cycles: index * 20,
  }));
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      totals: {cycles: 80},
      ladder_splits_after_rung: splits,
    }),
  );
  return dir;
}

test('a split round runs its ladder steps on the longest segment', () => {
  assert.equal(batterySegment(loadRunManifest(reloadedRun([]))), null);
  const longest = batterySegment(loadRunManifest(reloadedRun([0])));
  assert.deepEqual([longest.firstRung, longest.lastRung], [1, 4]);
  // On a tie, the later segment.
  const tie = batterySegment(loadRunManifest(reloadedRun([0, 2, 3])));
  assert.deepEqual([tie.firstRung, tie.lastRung], [1, 2]);

  const dir = reloadedRun([0]);
  const plan = segmentPlan(
    [
      {tool: 'memlab_leak_report', args: {run_dir: dir}},
      {tool: 'memlab_ladder_probe', args: {run_dir: dir, probes: 'p'}},
      {tool: 'memlab_positive_controls', args: {run_dir: dir, segment: 0}},
      {
        tool: 'memlab_census_diff',
        args: {baseline: 'rung_0', target: 'rung_4'},
      },
      {tool: 'memlab_round_audit', args: {run_dir: dir}},
    ],
    longest,
  );
  assert.equal(plan[0].args.segment, 1);
  assert.equal(plan[1].args.segment, 1);
  assert.equal(plan[2].args.segment, 0, 'an explicit segment is kept');
  assert.deepEqual(
    [plan[3].args.baseline, plan[3].args.target].map(p => path.basename(p)),
    ['rung_1.heapsnapshot', 'rung_4.heapsnapshot'],
  );
  assert.equal(plan[4].args.segment, undefined);
});

test('a split round deep-dives the last rung of its chosen segment', () => {
  // Rungs 0-2 | 3 | 4: the first segment is the longest, not the last.
  const m = loadRunManifest(reloadedRun([2, 3]));
  const seg = batterySegment(m);
  assert.deepEqual([seg.firstRung, seg.lastRung], [0, 2]);
  const {baseRung, finalRung} = batteryRungs(m, seg);
  assert.deepEqual(
    [baseRung, finalRung].map(p => path.basename(p)),
    ['rung_0.heapsnapshot', 'rung_2.heapsnapshot'],
  );
  const whole = batteryRungs(m, null);
  assert.equal(path.basename(whole.finalRung), 'rung_4.heapsnapshot');
});

const arm = (cycles, postGcMb, restarted) => ({cycles, postGcMb, restarted});

test('a reload drop in a 3-rung arm skips the first interval in both arms', () => {
  // The round that motivated it: OFF c0/c25/c40 fell 7.1% after the page
  // load, and the old every-arm-has-4-rungs rule skipped nothing.
  const off = arm([0, 25, 40], [259.8, 241.4, 243.0]);
  const on = arm([40, 59, 71, 80], [250, 252, 254, 256]);
  const plan = resolveSkip(undefined, [off, on]);
  assert.deepEqual(plan.skips, [1, 1]);
  assert.match(plan.reasons[0], /post-GC 259\.8 → 241\.4 MB, −7\.1%/);
  assert.match(plan.reasons[1], /warm-up after the page load/);
});

test('flat 3-rung arms keep every rung', () => {
  const plan = resolveSkip(undefined, [
    arm([0, 20, 40], [200, 201, 202]),
    arm([40, 60, 80], [202, 203, 204]),
  ]);
  assert.deepEqual(plan.skips, [0, 0]);
  assert.deepEqual(plan.reasons, [null, null]);
});

test('a new isolate, or a step against the later intervals, is a break', () => {
  assert.match(
    firstIntervalBreak(arm([0, 20, 40], [200, 201, 202], [false, true, false])),
    /new isolate/,
  );
  assert.match(
    firstIntervalBreak(arm([0, 20, 40, 60].slice(0, 3), [200, 196, 198])),
    /against every later interval/,
  );
  assert.equal(firstIntervalBreak(arm([0, 20, 40], [200, 202, 204])), null);
});

test('an arm too short to skip keeps its rungs and says so; the other still skips', () => {
  const plan = resolveSkip(undefined, [
    arm([0, 25], [259.8, 241.4]),
    arm([25, 40, 59, 71], [241, 243, 245, 247]),
  ]);
  assert.deepEqual(plan.skips, [0, 1]);
  assert.match(plan.reasons[0], /^kept: 2 rung\(s\) leave no room/);
});

test('an explicit skip_intervals applies per arm, as far as each keeps two rungs', () => {
  const plan = resolveSkip(2, [arm([0, 25, 40]), arm([40, 59, 71, 80])]);
  assert.deepEqual(plan.skips, [1, 2]);
  assert.deepEqual(resolveSkip(0, [arm([0, 1, 2, 3])]).skips, [0]);
});

test('readArms carries post-GC MB and isolate restarts from run.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-skip-'));
  const rungs = [0, 25, 40, 40, 59].map((c, i) => ({
    index: i,
    path: path.join(dir, `rung_0${i}_c${c}.heapsnapshot`),
    cycles: c,
    post_gc_heap_mb: 240 + i,
    isolate_restarted: i === 3,
  }));
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      ab: {off: {rungs: [0, 1, 2]}, on: {rungs: [3, 4]}},
    }),
  );
  const [off, on] = readArms(dir);
  assert.deepEqual(off.postGcMb, [240, 241, 242]);
  assert.deepEqual(on.restarted, [true, false]);
});

test('the in-page rung metrics of every arm become A/B rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-metrics-'));
  const series = [29, 1563, 2094, 53, 53, 53];
  const rungs = series.map((v, i) => ({
    index: i,
    path: path.join(dir, `rung_0${i}.heapsnapshot`),
    cycles: (i % 3) * 40,
    metrics: {beforeunload: v, label: 'x', ...(i < 3 ? {offOnly: 1} : {})},
  }));
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs,
      ab: {off: {rungs: [0, 1, 2]}, on: {rungs: [3, 4, 5]}},
    }),
  );
  const arms = readArms(dir);
  assert.deepEqual(rungMetricNames(arms), ['beforeunload']);
  assert.deepEqual(
    arms[0].rungMetrics.map(m => m.beforeunload),
    [29, 1563, 2094],
  );
  const clean = fitSlope([0, 40, 80], [29, 1061, 2093]);
  assert.match(abVerdict(clean, 0, null), /FIX EFFECTIVE/);
});

test('a counter pinned at a cap in one arm and reaching it in the other is not judged', () => {
  // OFF started full at the Resource Timing cap; ON's reload emptied it.
  assert.match(
    ceilingReason([2500, 2500, 2500], [900, 1800, 2500]),
    /^CANNOT JUDGE \(both arms stop at 2,500: a capped counter\)/,
  );
  assert.match(ceilingReason([400, 900, 2500], [2500, 2500]), /capped counter/);
  // Flat in one arm, but the other never reaches it: a real reading.
  assert.equal(ceilingReason([2500, 2500, 2500], [900, 1800, 2400]), null);
  // Both flat at zero is "no growth", judged elsewhere.
  assert.equal(ceilingReason([0, 0, 0], [0, 0]), null);
  assert.equal(ceilingReason([2500], [2500]), null);
  // Both arms stable at the same positive value: nothing climbs to a cap.
  assert.equal(ceilingReason([3, 3, 3], [3, 3, 3]), null);
});

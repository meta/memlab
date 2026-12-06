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
 * Unit tests for the shared ladder Shape (`growthShape` in ladder-shape.ts),
 * the one helper every ladder table prints its Shape column from.
 *
 *   npm run build-pkg && node scripts/check-growth-shape.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import os from 'os';
import v8 from 'v8';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const built = path.join(here, '..', 'dist', 'ladder-shape.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-growth-shape: dist/ladder-shape.js is missing; build first.',
  );
  process.exit(1);
}
const {
  growthShape,
  intervalRatesCell,
  isSettleLabel,
  lastDeltaCell,
  shapeCell,
  SHAPE_RULE,
} = await import(pathToFileURL(built).href);

test('a step in the first interval that then stays flat is step→flat, not a candidate', () => {
  // An idle control: +100 listener keys before the mid rung, then 18 idle
  // cycles and the settle rung without a change.
  const r = growthShape([327, 427, 427, 427], {
    cycles: [0, 6, 15, 24],
    settle: 427,
  });
  assert.equal(r.shape, 'step→flat');
  assert.equal(r.lastDelta, 0);
  assert.equal(r.leakCandidate, false);
  assert.equal(lastDeltaCell(r), '0');
  assert.equal(intervalRatesCell(r), '+16.67 · 0 · 0');
});

test('every interval growing at a similar rate per cycle is linear', () => {
  const r = growthShape([100, 200, 290, 410], {
    cycles: [0, 10, 20, 30],
    settle: 405,
  });
  assert.equal(r.shape, 'linear');
  assert.equal(r.leakCandidate, true);
  assert.equal(r.lastDelta, 120);
  assert.equal(shapeCell(r, true), 'linear');
  // Uneven rung spacing: the rate is per cycle, not per interval.
  const uneven = growthShape([0, 100, 150, 400], {cycles: [0, 20, 30, 80]});
  assert.equal(uneven.shape, 'linear');
  assert.equal(uneven.perCycle, true);
});

test('growth only in a later interval is late-step', () => {
  assert.equal(growthShape([50, 50, 50, 300]).shape, 'late-step');
  assert.equal(growthShape([50, 50, 300, 300]).shape, 'late-step');
});

test('growth that the settle rung gives back is drains-at-settle', () => {
  const r = growthShape([10, 40, 70, 100], {settle: 12});
  assert.equal(r.shape, 'drains-at-settle');
  assert.equal(r.driven, 'linear');
  assert.equal(r.leakCandidate, false);
  assert.equal(shapeCell(r, true), 'drains-at-settle (driven: linear)');
});

test('rose and fell back within the ladder is transient; no change is flat', () => {
  assert.equal(growthShape([10, 80, 15, 12]).shape, 'transient');
  assert.equal(growthShape([40, 30, 20, 10]).shape, 'transient');
  assert.equal(growthShape([7, 7, 7, 7]).shape, 'flat');
});

test('two readings cannot tell a rate from a step', () => {
  const r = growthShape([327, 427], {cycles: [0, 24]});
  assert.equal(r.shape, 'unknown');
  assert.equal(r.leakCandidate, false);
  assert.equal(r.lastDelta, 100);
  assert.equal(growthShape([5, 5]).shape, 'flat');
  assert.equal(growthShape([5]).shape, 'unknown');
});

test('without a settle rung a linear row is a candidate, marked unverified', () => {
  const r = growthShape([0, 10, 20, 30]);
  assert.equal(r.shape, 'linear');
  assert.equal(r.leakCandidate, true);
  assert.equal(r.settleKept, null);
  assert.equal(shapeCell(r, false), 'linear (no settle)');
  assert.equal(r.perCycle, false, 'per interval when cycles are unknown');
});

test('a growing series with an idle interval in the middle is not linear', () => {
  const r = growthShape([0, 100, 100, 200]);
  assert.notEqual(r.shape, 'linear');
  assert.equal(r.leakCandidate, false);
});

test('an unread rung is skipped, not read as zero', () => {
  const r = growthShape([0, null, 20, 30], {cycles: [0, 10, 20, 30]});
  assert.equal(r.shape, 'linear');
  assert.deepEqual(r.intervalRates, [1, 1]);
});

test('without cycles an unread rung keeps its place on the rung axis', () => {
  const r = growthShape([0, null, null, null, 100, 120, 140]);
  assert.equal(r.shape, 'linear');
  assert.deepEqual(r.intervalRates, [25, 20, 20]);
  assert.equal(r.perCycle, false);
});

test('a cycle axis that does not increase is read by rung position', () => {
  const repeated = growthShape([0, 10, 20, 30], {cycles: [0, 10, 10, 20]});
  assert.equal(repeated.perCycle, false);
  assert.deepEqual(repeated.intervalRates, [10, 10, 10]);
  assert.equal(repeated.shape, 'linear');
  const idle = growthShape([0, 10, 20], {cycles: [0, 0, 0]});
  assert.equal(idle.perCycle, false);
  assert.deepEqual(idle.intervalRates, [10, 10]);
});

test('growth that appears only at the settle rung is a late step', () => {
  const r = growthShape([0, 0, 0, 0], {settle: 7416});
  assert.equal(r.shape, 'late-step');
  assert.equal(r.leakCandidate, false);
  // A settle rung a little above the last driven one does not change it.
  assert.equal(growthShape([0, 10, 20, 30], {settle: 31}).shape, 'linear');
});

test('a settle step on a large growing row is a late step, not hidden by the noise floor', () => {
  const r = growthShape([1_000_000, 1_000_300, 1_000_600, 1_000_900], {
    settle: 1_010_000,
  });
  assert.equal(r.shape, 'late-step');
  assert.equal(r.leakCandidate, false);
  // The same row with a settle rung that keeps its rate stays linear.
  assert.equal(
    growthShape([1_000_000, 1_000_300, 1_000_600, 1_000_900], {
      settle: 1_001_200,
    }).shape,
    'linear',
  );
});

test('a one-unit settle blip on a flat or shrinking row is not a late step', () => {
  assert.equal(growthShape([427, 427, 427, 427], {settle: 428}).shape, 'flat');
  assert.equal(growthShape([40, 30, 20, 10], {settle: 11}).shape, 'transient');
  // A real rise above the start at settle still is.
  assert.equal(growthShape([40, 30, 20, 10], {settle: 90}).shape, 'late-step');
});

test('drift on a large flat row keeps the whole settle noise floor', () => {
  const r = growthShape([1_000_000, 1_000_000, 1_000_000, 1_000_001], {
    settle: 1_000_003,
  });
  assert.equal(r.driven, 'flat');
  assert.equal(r.shape, 'flat');
  // A settle rise above the 5% floor on the same row still is a late step.
  assert.equal(
    growthShape([1_000_000, 1_000_000, 1_000_000, 1_000_001], {
      settle: 1_100_000,
    }).shape,
    'late-step',
  );
});

test('a transient or barely growing driven row keeps the settle noise floor', () => {
  const t = growthShape([1_000_000, 1_060_000, 1_000_000, 1_000_001], {
    settle: 1_000_004,
  });
  assert.equal(t.driven, 'transient');
  assert.equal(t.shape, 'transient');
  // +1 per interval on a million is a rate, but +5 at settle is drift.
  const slow = growthShape([1_000_000, 1_000_001, 1_000_002, 1_000_003], {
    settle: 1_000_008,
  });
  assert.equal(slow.driven, 'linear');
  assert.notEqual(slow.shape, 'late-step');
  // A transient row whose settle rung rises past the whole floor still is.
  assert.equal(
    growthShape([1_000_000, 1_060_000, 1_000_000, 1_000_001], {
      settle: 1_200_000,
    }).shape,
    'late-step',
  );
});

test('steady growth on a large population is linear, not flat', () => {
  const r = growthShape([1_000_000, 1_000_300, 1_000_600, 1_000_900], {
    settle: 1_000_900,
  });
  assert.equal(r.shape, 'linear');
  assert.equal(r.leakCandidate, true);
  assert.equal(r.lastDelta, 300);
  // The same range without a rate is still flat.
  assert.equal(
    growthShape([1_000_000, 1_000_300, 1_000_100, 1_000_200]).shape,
    'flat',
  );
});

test('accelerating growth is linear; slowing growth is not', () => {
  const up = growthShape([0, 10, 50, 200], {settle: 200});
  assert.equal(up.shape, 'linear');
  assert.equal(up.leakCandidate, true);
  assert.notEqual(growthShape([0, 100, 150, 170]).shape, 'linear');
  assert.match(SHAPE_RULE, /similar or rising rate/);
});

test('growth that doubles every interval is linear, however small its first steps', () => {
  const doubling = growthShape([1, 2, 4, 8, 16, 32, 64], {settle: 64});
  assert.equal(doubling.shape, 'linear');
  assert.equal(doubling.leakCandidate, true);
  assert.equal(growthShape([0, 2, 10, 50, 250]).shape, 'linear');
  // One late jump over a quiet ladder is still a step, even though no rate fell.
  assert.equal(growthShape([0, 1, 2, 100]).shape, 'late-step');
});

test('leak_report excludes a linear-driven row whose growth arrives late at settle', async () => {
  const {registerLeakReport} = await import(
    pathToFileURL(path.join(here, '..', 'dist', 'tools', 'leak-report.js')).href
  );
  const {z} = await import('zod');
  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  class LateSettleGrowth {}
  class SteadyGrowth {}
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-shape-report-'));
  try {
    const paths = [0, 50, 100, 150, 450].map((count, i) => {
      globalThis.__growthShapeFixture = {
        late: Array.from({length: count}, () => new LateSettleGrowth()),
        steady: Array.from(
          {length: Math.min(count, 150)},
          () => new SteadyGrowth(),
        ),
      };
      return v8.writeHeapSnapshot(path.join(dir, `rung_${i}.heapsnapshot`));
    });
    fs.writeFileSync(
      path.join(dir, 'run.json'),
      JSON.stringify({
        rungs: paths
          .slice(0, 4)
          .map((p, i) => ({index: i, path: p, cycles: i * 10})),
        settle_rung: {path: paths[4], after_rung_index: 3},
      }),
    );
    const result = await handler(
      schema.parse({
        run_dir: dir,
        auto_baseline: false,
        compact: false,
        limit: 100,
      }),
      {},
    );
    const text = result.content.map(c => c.text ?? '').join('\n');
    assert.notEqual(result.isError, true, text);
    const row = name =>
      text.split('\n').find(l => l.startsWith(`| ${name}`)) ?? '';
    const late = row('LateSettleGrowth');
    assert.match(late, /late-step/);
    assert.match(late, /every step but late-step .*not a leak candidate/);
    assert.doesNotMatch(late, /LEAK candidate/);
    assert.match(row('SteadyGrowth'), /survived settle — LEAK candidate/);
    // The same ladder with its settle rung not read: nothing is a candidate.
    for (const args of [{include_settle: false}, {}]) {
      if (Object.keys(args).length === 0) {
        fs.writeFileSync(
          path.join(dir, 'run.json'),
          JSON.stringify({
            rungs: paths
              .slice(0, 4)
              .map((p, i) => ({index: i, path: p, cycles: i * 10})),
          }),
        );
      }
      const unsettled = await handler(
        schema.parse({
          run_dir: dir,
          auto_baseline: false,
          compact: false,
          limit: 100,
          ...args,
        }),
        {},
      );
      const t = unsettled.content.map(c => c.text ?? '').join('\n');
      const steady =
        t.split('\n').find(l => l.startsWith('| SteadyGrowth')) ?? '';
      assert.match(steady, /UNSETTLED, no settle rung was read/, t);
      assert.doesNotMatch(t, /LEAK candidate/, t);
      assert.match(t, /\*\*0 leak candidate\(s\)\*\*/, t);
    }
  } finally {
    delete globalThis.__growthShapeFixture;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('settle rung names', () => {
  assert.equal(isSettleLabel('rung_99_settle.heapsnapshot'), true);
  assert.equal(isSettleLabel('settle_on'), true);
  assert.equal(isSettleLabel('rung_03_c100'), false);
  assert.equal(isSettleLabel('unsettled'), false);
  assert.match(SHAPE_RULE, /only `linear`/);
});

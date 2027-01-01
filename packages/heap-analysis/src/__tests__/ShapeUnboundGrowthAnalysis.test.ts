/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {config} from '@memlab/core';
import ShapeUnboundGrowthAnalysis from '../plugins/ShapeUnboundGrowthAnalysis';

beforeEach(() => {
  config.isTest = true;
});

type Population = Record<
  string,
  {shape: string; n: number; examples: number[]; size: number}
>;
type Summary = Array<{shape: string; counts: number[]}>;

function summarize(counts: Record<string, Array<number | null>>): Summary {
  const snapshotCount = Object.values(counts)[0].length;
  const populations: Population[] = [];
  for (let i = 0; i < snapshotCount; ++i) {
    const population: Population = Object.create(null);
    for (const [shape, series] of Object.entries(counts)) {
      const n = series[i];
      if (n != null) {
        population[shape] = {shape, n, examples: [i + 1], size: n * 16};
      }
    }
    populations.push(population);
  }
  const analysis = new ShapeUnboundGrowthAnalysis() as unknown as {
    getSummary(list: Population[]): Summary;
  };
  return analysis.getSummary(populations);
}

test('a shape that drops to 0 objects in one snapshot does not grow', () => {
  const summary = summarize({
    GapItem: [1200, null, 1300, 1400],
    SteadyGrowth: [1200, 1250, 1300, 1400],
  });
  expect(summary.map(item => item.shape)).toEqual(['SteadyGrowth']);
});

test('a shape that first appears in a later snapshot can still grow', () => {
  const summary = summarize({LateItem: [null, 1500, 2500, 3000]});
  expect(summary).toEqual([
    expect.objectContaining({shape: 'LateItem', counts: [1500, 2500, 3000]}),
  ]);
});

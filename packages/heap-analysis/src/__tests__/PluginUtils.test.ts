/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapNode} from '@memlab/core';

import {config} from '@memlab/core';
import pluginUtils from '../PluginUtils';

beforeEach(() => {
  config.isTest = true;
});

type FakeNode = {
  id: number;
  retainedSize: number;
  dominatorNode: FakeNode | null;
};

function chain(sizes: number[]): FakeNode[] {
  const nodes: FakeNode[] = [];
  sizes.forEach((retainedSize, idx) => {
    nodes.push({
      id: idx + 1,
      retainedSize,
      dominatorNode: idx === 0 ? null : nodes[idx - 1],
    });
  });
  return nodes;
}

test('filterOutDominators drops a listed dominator two levels up', () => {
  // A dominates B, B dominates C; only A and C are listed
  const [a, , c] = chain([1_100_000, 1_050_000, 1_000_000]);
  const kept = pluginUtils.filterOutDominators([
    a,
    c,
  ] as unknown as IHeapNode[]);
  expect(kept.map(node => node.id)).toEqual([c.id]);
});

test('filterOutDominators keeps a dominator that retains much more', () => {
  const [a, , c] = chain([5_000_000, 1_050_000, 1_000_000]);
  const kept = pluginUtils.filterOutDominators([
    a,
    c,
  ] as unknown as IHeapNode[]);
  expect(kept.map(node => node.id)).toEqual([a.id, c.id]);
});

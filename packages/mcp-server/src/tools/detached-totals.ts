/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapSnapshot} from '@memlab/core';
import memlabCore from '@memlab/core';
import {tickAnalysis} from '../analysis-budget.js';
import {boundedDominatorRetainedSize} from '../utils.js';
import {classifyDevOnly} from './dev-artifacts.js';
import {
  detachedDevReach,
  findBrowserOwnedContexts,
  isBrowserOwned,
  isDetachedDOMNode,
  isPinned,
} from './detached-dom.js';
const {NumericSet} = memlabCore;

/**
 * The detached-DOM totals `memlab_detached_dom` leads with, as numbers: the
 * dominator-deduped figures, and the plain per-node sum that double-counts
 * nested subtrees (kept only so a quoted sum can be recognized as one).
 */
export interface DetachedTotals {
  /** Every detached DOM node. */
  detached: number;
  /** Detached nodes with a retainer path to a GC root. */
  pinned: number;
  /** Sum of retained sizes over the pinned nodes: double-counts nesting. */
  naiveSum: number;
  /** Dominator-deduped retained size of every pinned node. */
  dedupedPinned: number;
  /** Deduped, without dev-only and detached-browsing-context nodes. */
  production: number;
  productionCount: number;
  /** False when a dominator walk was cut short (the figure is an upper bound). */
  exact: boolean;
}

export function detachedTotals(s: IHeapSnapshot): DetachedTotals {
  const {devRoots, reached} = detachedDevReach(s);
  const contexts = findBrowserOwnedContexts(s);
  const pinnedIds: number[] = [];
  const productionIds: number[] = [];
  let detached = 0;
  let naiveSum = 0;
  s.nodes.forEach(node => {
    tickAnalysis();
    if (!isDetachedDOMNode(node)) return;
    detached++;
    if (!isPinned(node)) return;
    pinnedIds.push(node.id);
    naiveSum += node.retainedSize;
    if (classifyDevOnly(node, devRoots, reached).devOnly) return;
    if (isBrowserOwned(node, contexts)) return;
    productionIds.push(node.id);
  });
  const all = boundedDominatorRetainedSize(new NumericSet(pinnedIds), s);
  const production =
    productionIds.length === pinnedIds.length
      ? all
      : boundedDominatorRetainedSize(new NumericSet(productionIds), s);
  return {
    detached,
    pinned: pinnedIds.length,
    naiveSum,
    dedupedPinned: all.retained,
    production: production.retained,
    productionCount: productionIds.length,
    exact: all.exact && production.exact,
  };
}

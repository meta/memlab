/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import memlabCore from '@memlab/core';
import {ScanTimeoutError, tickAnalysis} from '../analysis-budget.js';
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
  /**
   * With `partial`: the budget ran out while deduping, after `done` of `of`
   * production nodes (largest first). Both figures are then lower bounds.
   */
  partial?: {done: number; of: number};
  /**
   * With `partial`: the production dedup finished but the one over every
   * pinned node did not, after `done` of `of`; only `dedupedPinned` is then
   * a lower bound.
   */
  pinnedPartial?: {done: number; of: number};
}

/**
 * Dominator-deduped retained size of `ids`: a node counts unless another of
 * them dominates it. Largest first, so a sum cut short by the budget is as
 * close to the whole as it can be; `partial` returns that sum instead of
 * throwing.
 */
function dedupedRetained(
  ids: readonly number[],
  s: IHeapSnapshot,
  partial: boolean,
): {retained: number; exact: boolean; done: number; of: number} {
  const set = new NumericSet(ids);
  const nodes = ids
    .map(id => s.getNodeById(id))
    .filter((n): n is IHeapNode => n != null)
    .sort((a, b) => b.retainedSize - a.retainedSize);
  let retained = 0;
  let exact = nodes.length === ids.length;
  let done = 0;
  try {
    for (const node of nodes) {
      let cur = node.dominatorNode ?? null;
      let dominated = false;
      for (let steps = 0; cur != null && cur.id !== node.id; steps++) {
        tickAnalysis();
        if (steps >= 500) {
          exact = false;
          break;
        }
        if (set.has(cur.id)) {
          dominated = true;
          break;
        }
        const next: IHeapNode | null = cur.dominatorNode ?? null;
        if (next == null || next.id === cur.id) break;
        cur = next;
      }
      if (!dominated) retained += node.retainedSize;
      done++;
    }
  } catch (e) {
    if (!partial || !(e instanceof ScanTimeoutError)) throw e;
  }
  return {retained, exact, done, of: nodes.length};
}

/**
 * The totals. The scan for detached nodes runs under the active budget and
 * throws when it runs out; with `partial`, the dedup after it stops early
 * and says so instead.
 */
export function detachedTotals(
  s: IHeapSnapshot,
  opts: {partial?: boolean} = {},
): DetachedTotals {
  const partialOk = opts.partial === true;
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
  const production = dedupedRetained(productionIds, s, partialOk);
  const all =
    production.done < production.of || productionIds.length === pinnedIds.length
      ? production
      : dedupedRetained(pinnedIds, s, partialOk);
  return {
    detached,
    pinned: pinnedIds.length,
    naiveSum,
    dedupedPinned: Math.max(all.retained, production.retained),
    production: production.retained,
    productionCount: productionIds.length,
    exact: all.exact && production.exact,
    ...(production.done < production.of
      ? {partial: {done: production.done, of: production.of}}
      : all.done < all.of
        ? {pinnedPartial: {done: all.done, of: all.of}}
        : {}),
  };
}

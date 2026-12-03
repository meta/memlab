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
 * Who owns the NEWEST instances of a class.
 *
 * The growth of a class is its newest instances: V8 hands out heap-object ids
 * in increasing order, so the highest ids are the cohort a ladder added. For
 * each one this takes its owner (the nearest dominator with a class identity,
 * skipping V8 containers, as `helpers.owner` does), labels the owner by its
 * shortest-path owner (`module:<Name>.<export>`, `global:<name>`, … as
 * `helpers.pathLabel` does) and tallies the labels. A vote over three
 * instances named a generic holder (`Object .map`) where a few hundred name
 * the collection that grew.
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import {cachedPathLabeler, ownerLabelKind} from './heap-families.js';
import {pathLabelWithSource} from './path-source-label.js';

/** V8 containers and system objects: never an owner. */
const CONTAINER_OWNER = /^(Object|Array|system(\s*\/.*)?|\(.*\))$/;
const GLOBAL_OBJECT = /^(Window\b|global\b|globalThis$)/;

/**
 * The nearest dominator carrying a class identity, or the furthest node
 * reached when there are only containers above.
 */
export function nearestOwner(
  node: IHeapNode,
  maxHops = 50,
): {node: IHeapNode; named: boolean} | null {
  let cur: IHeapNode | null = node.dominatorNode ?? null;
  let last: IHeapNode | null = null;
  for (let hops = 1; cur != null && cur.id > 3 && hops <= maxHops; hops++) {
    last = cur;
    if (!CONTAINER_OWNER.test(cur.name)) return {node: cur, named: true};
    const next: IHeapNode | null = cur.dominatorNode ?? null;
    if (next == null || next.id === cur.id) break;
    cur = next;
  }
  return last != null ? {node: last, named: false} : null;
}

export type OwnerKind = 'harness' | 'dev' | null;

export interface CohortOwnerRow {
  /** The owner's shortest-path label. */
  label: string;
  /** Instances of the cohort under this label. */
  count: number;
  /** Distinct owner nodes under this label. */
  owners: number;
  /** Summed retained size of those owners. */
  ownerBytes: number;
  example: {id: number; name: string};
  /**
   * Harness wrapper/state, a dev-only module, or `dev` when EVERY owner under
   * the label is held only by dev roots.
   */
  kind: OwnerKind;
  /** Owners under the label held only by dev roots (0 when not known). */
  devOwners: number;
}

export interface CohortOwners {
  rows: CohortOwnerRow[];
  /** Instances tallied (all of `nodes` unless the deadline cut it short). */
  sampled: number;
  timedOut: boolean;
}

/**
 * Tally the owners of `nodes` (the cohort, newest first). `reached` is the
 * production-reachability bitmap, when known: an owner only dev roots hold is
 * `dev`. Stops at `deadline` (a `Date.now()` value) with what it has.
 */
export function cohortOwners(
  snapshot: IHeapSnapshot,
  nodes: readonly IHeapNode[],
  opts: {top?: number; reached?: Uint8Array | null; deadline?: number} = {},
): CohortOwners {
  const labeler = cachedPathLabeler(snapshot);
  const byLabel = new Map<
    string,
    {count: number; owners: Map<number, IHeapNode>; example: IHeapNode}
  >();
  let sampled = 0;
  let timedOut = false;
  for (const node of nodes) {
    if (
      opts.deadline != null &&
      (sampled & 15) === 0 &&
      Date.now() > opts.deadline
    ) {
      timedOut = true;
      break;
    }
    sampled++;
    const found = nearestOwner(node);
    // An owner that is only the global object, or above every label, says
    // nothing: the instance's own path label does.
    const owner =
      found != null && found.named && !GLOBAL_OBJECT.test(found.node.name)
        ? found.node
        : null;
    let label = owner != null ? labeler.labelOf(owner) : 'root';
    if (label === 'root') label = pathLabelWithSource(snapshot, node);
    const e = byLabel.get(label);
    const holder = owner ?? node;
    if (e == null) {
      byLabel.set(label, {
        count: 1,
        owners: new Map([[holder.id, holder]]),
        example: holder,
      });
    } else {
      e.count++;
      e.owners.set(holder.id, holder);
    }
  }
  const rows: CohortOwnerRow[] = [...byLabel].map(([label, e]) => {
    let ownerBytes = 0;
    let devOwners = 0;
    for (const o of e.owners.values()) {
      ownerBytes += o.retainedSize;
      if (opts.reached != null && opts.reached[o.nodeIndex] === 0) {
        devOwners++;
      }
    }
    // One dev-held owner among production-reachable ones does not make the
    // label a dev artifact: the others are still the app's.
    const devOnly = devOwners > 0 && devOwners === e.owners.size;
    return {
      label,
      count: e.count,
      owners: e.owners.size,
      ownerBytes,
      example: {id: e.example.id, name: e.example.name},
      kind: ownerLabelKind(label) ?? (devOnly ? 'dev' : null),
      devOwners,
    };
  });
  rows.sort((a, b) => b.count - a.count || b.ownerBytes - a.ownerBytes);
  return {rows: rows.slice(0, opts.top ?? rows.length), sampled, timedOut};
}

/** The `n` highest-id nodes of `nodes`, newest first. */
export function newestFirst(
  nodes: readonly IHeapNode[],
  n: number,
): IHeapNode[] {
  return [...nodes].sort((a, b) => b.id - a.id).slice(0, n);
}

/**
 * `⚙ harness` / `dev-only` marker for a row, `<k> of <n> owners dev-held`
 * when only some of its owners are, or ''.
 */
export function ownerKindCell(
  kind: OwnerKind,
  devOwners = 0,
  owners = 0,
): string {
  if (kind === 'harness') return '⚙ harness';
  if (kind === 'dev') return 'dev-only';
  return devOwners > 0 && devOwners < owners
    ? `${devOwners} of ${owners} owners dev-held`
    : '';
}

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
/**
 * Buffer wrappers: never an owner either. The owner of a backing store
 * (`system / JSArrayBufferData`) is its `ArrayBuffer`, and that buffer's is
 * a typed array view; neither says who keeps the bytes.
 */
const BUFFER_WRAPPER =
  /^(ArrayBuffer|SharedArrayBuffer|DataView|Buffer|FastBuffer|(Big)?(Int|Uint|Float)(8|16|32|64)(Clamped)?Array)$/;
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
    if (!CONTAINER_OWNER.test(cur.name) && !BUFFER_WRAPPER.test(cur.name)) {
      return {node: cur, named: true};
    }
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
  /**
   * Summed retained size of the instances under this label (an instance
   * inside another one counts in both).
   */
  instanceBytes: number;
  /** The most common `Class.edge` the instances hang off (`heldVia`). */
  heldVia: string;
  /** Other distinct `heldVia` values under this label. */
  moreHolders: number;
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
  /** Summed retained size of the tallied instances. */
  sampledBytes: number;
  timedOut: boolean;
}

/**
 * Tally the owners of `nodes` (the cohort, newest first). `reached` is the
 * production-reachability bitmap, when known: an owner only dev roots hold is
 * `dev`. Stops at `deadline` (a `Date.now()` value) with what it has.
 */
/**
 * An owner label with a numbered `__<digits>` suffix on any part read as
 * `__<n>`: one registration per instance (`global:__weakRef__Name__7`,
 * `…__8`, …) is one owner, not a row each.
 */
export function collapseNumberedLabel(label: string): string {
  return label.replace(/__\d+(?=$|[.:/\s\])])/g, '__<n>');
}

export function cohortOwners(
  snapshot: IHeapSnapshot,
  nodes: readonly IHeapNode[],
  opts: {
    top?: number;
    reached?: Uint8Array | null;
    deadline?: number;
    /** Rank rows by instance count (default) or by instance retained bytes. */
    order?: 'count' | 'bytes';
  } = {},
): CohortOwners {
  const labeler = cachedPathLabeler(snapshot);
  const byLabel = new Map<
    string,
    {
      count: number;
      bytes: number;
      owners: Map<number, IHeapNode>;
      example: IHeapNode;
      /** Per holding edge: instances and their retained bytes. */
      via: Map<string, {count: number; bytes: number}>;
    }
  >();
  let sampled = 0;
  let sampledBytes = 0;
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
    sampledBytes += node.retainedSize;
    const found = nearestOwner(node);
    // An owner that is only the global object, or above every label, says
    // nothing: the instance's own path label does.
    const owner =
      found != null && found.named && !GLOBAL_OBJECT.test(found.node.name)
        ? found.node
        : null;
    let label = owner != null ? labeler.labelOf(owner) : 'root';
    if (label === 'root') label = pathLabelWithSource(snapshot, node);
    label = collapseNumberedLabel(label);
    const e = byLabel.get(label);
    const holder = owner ?? node;
    const via = heldVia(node);
    if (e == null) {
      byLabel.set(label, {
        count: 1,
        bytes: node.retainedSize,
        owners: new Map([[holder.id, holder]]),
        example: holder,
        via: new Map([[via, {count: 1, bytes: node.retainedSize}]]),
      });
    } else {
      e.count++;
      e.bytes += node.retainedSize;
      e.owners.set(holder.id, holder);
      const v = e.via.get(via);
      if (v == null) e.via.set(via, {count: 1, bytes: node.retainedSize});
      else {
        v.count++;
        v.bytes += node.retainedSize;
      }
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
    // The edge named is the one holding the most of what the rows rank by.
    let topVia = '';
    let topViaScore = -1;
    for (const [via, v] of e.via) {
      const score = opts.order === 'bytes' ? v.bytes : v.count;
      if (score > topViaScore) {
        topVia = via;
        topViaScore = score;
      }
    }
    return {
      label,
      count: e.count,
      owners: e.owners.size,
      ownerBytes,
      instanceBytes: e.bytes,
      heldVia: topVia,
      moreHolders: e.via.size - 1,
      example: {id: e.example.id, name: e.example.name},
      kind: ownerLabelKind(label) ?? (devOnly ? 'dev' : null),
      devOwners,
    };
  });
  if (opts.order === 'bytes') {
    rows.sort((a, b) => b.instanceBytes - a.instanceBytes || b.count - a.count);
  } else {
    rows.sort((a, b) => b.count - a.count || b.ownerBytes - a.ownerBytes);
  }
  return {
    rows: rows.slice(0, opts.top ?? rows.length),
    sampled,
    sampledBytes,
    timedOut,
  };
}

const clip = (s: string, n: number): string =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

/** Edges V8 adds to every object, not a name the program gave. */
const ENGINE_EDGE = /^(__proto__|prototype|constructor)$/;

/**
 * The nearest NAMED hop on `node`'s shortest path, as `Class.edge`: the first
 * property or closure variable walking back from the node, past V8 storage
 * (`elements`, Map tables), buffer views and index slots. A backing store
 * held as `cache.buffers[3]` reads `Cache.buffers`; a closure variable reads
 * `(closure scope).name`. Class-level, so it aggregates across instances.
 */
export function heldVia(node: IHeapNode, maxHops = 40): string {
  let cur: IHeapNode = node;
  for (let i = 0; i < maxHops; i++) {
    const e = cur.pathEdge ?? null;
    if (e == null) break;
    const from = e.fromNode;
    if (from.id <= 3) break;
    const name = String(e.name_or_index);
    if (
      (e.type === 'property' || e.type === 'context') &&
      !/^\d+$/.test(name) &&
      !ENGINE_EDGE.test(name)
    ) {
      const cls =
        e.type === 'context'
          ? '(closure scope)'
          : GLOBAL_OBJECT.test(from.name)
            ? from.name.split(' ')[0]
            : from.name.replace(/ @\d+$/, '') || `(${from.type})`;
      return `${clip(cls, 40)}.${clip(name, 40)}`;
    }
    cur = from;
  }
  return '(no named holder)';
}

/** The `n` largest nodes of `nodes` by retained size, largest first. */
export function largestFirst(
  nodes: readonly IHeapNode[],
  n: number,
): IHeapNode[] {
  return [...nodes]
    .sort((a, b) => b.retainedSize - a.retainedSize || b.id - a.id)
    .slice(0, n);
}

/**
 * Every node when there are at most `n`, else `n` spread evenly over the
 * heap-id order (oldest to newest), so the tally is not biased to one end.
 */
export function spreadSample(
  nodes: readonly IHeapNode[],
  n: number,
): IHeapNode[] {
  const byId = [...nodes].sort((a, b) => a.id - b.id);
  if (byId.length <= n) return byId;
  const out: IHeapNode[] = [];
  const step = byId.length / n;
  for (let i = 0; i < n; i++) out.push(byId[Math.floor(i * step)]);
  return out;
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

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
 * Short names for where a node sits: the edge it hangs off (a property, an
 * index, or the key of the Map entry it is the value of), and where two
 * nodes' dominator chains meet.
 */

import type {IHeapNode} from '@memlab/core';
import {mapSlotOf} from './tools/node-server-pins.js';

const clip = (s: string, n: number): string =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

/**
 * The edge `node` hangs off on its shortest path: `.name`, `[3]`, or
 * `["key"]` when it is the value of a Map entry. Null without a path edge.
 */
export function incomingLabel(node: IHeapNode): string | null {
  const e = node.pathEdge ?? null;
  if (e == null) return null;
  const from = e.fromNode;
  if (e.type === 'element' || e.type === 'internal' || e.type === 'hidden') {
    const slot = mapSlotOf(from, node);
    if (slot != null) return `[${JSON.stringify(clip(slot.key, 60))}]`;
  }
  if (e.type === 'property' || e.type === 'context' || e.type === 'shortcut') {
    return `.${clip(String(e.name_or_index), 60)}`;
  }
  if (e.type === 'element') return `[${String(e.name_or_index)}]`;
  return null;
}

/** `node`, its dominator, its dominator's dominator, … up to the root. */
function dominatorChain(node: IHeapNode, maxHops: number): IHeapNode[] {
  const out: IHeapNode[] = [node];
  let cur: IHeapNode | null = node.dominatorNode ?? null;
  for (let i = 0; cur != null && i < maxHops; i++) {
    const last = out[out.length - 1];
    if (cur.id === last.id) break;
    out.push(cur);
    cur = cur.dominatorNode ?? null;
  }
  return out;
}

export interface DominatorMeet {
  /** The nearest node that dominates both. */
  meet: IHeapNode;
  /** The child of `meet` on each side's dominator chain. */
  sides: [IHeapNode, IHeapNode];
}

/** Where the dominator chains of `a` and `b` meet, or null. */
export function dominatorMeet(
  a: IHeapNode,
  b: IHeapNode,
  maxHops = 200,
): DominatorMeet | null {
  const ca = dominatorChain(a, maxHops);
  const cb = dominatorChain(b, maxHops);
  const at = new Map(ca.map((n, i) => [n.id, i]));
  for (let j = 1; j < cb.length; j++) {
    const i = at.get(cb[j].id);
    if (i == null || i === 0) continue;
    return {meet: cb[j], sides: [ca[i - 1], cb[j - 1]]};
  }
  return null;
}

/**
 * Property edges V8 adds, not a name the program gave. Its storage links
 * (`table`, `elements`, `properties`, `map`) are internal edges, so a
 * property of one of those names is the program's own.
 */
const STORAGE_EDGE = /^(__proto__|prototype)$/;

/**
 * The named hops nearest `node` on its shortest path, root-first: the key of
 * each Map entry it is held under (`["parsed_zip"]`) and each property or
 * variable that holds it (`Registry.entries`), up to `max`. Null when the
 * path names nothing (a minified holder reached through storage only).
 */
export function namedHolderPath(
  node: IHeapNode,
  max = 3,
  maxHops = 40,
): string | null {
  const hops: string[] = [];
  let cur: IHeapNode = node;
  for (let i = 0; i < maxHops && hops.length < max; i++) {
    const e = cur.pathEdge ?? null;
    if (e == null) break;
    const from = e.fromNode;
    if (from.id <= 3) break;
    const name = String(e.name_or_index);
    if (e.type === 'element' || e.type === 'internal' || e.type === 'hidden') {
      const slot = mapSlotOf(from, cur);
      if (slot != null) hops.push(`[${JSON.stringify(clip(slot.key, 60))}]`);
    } else if (
      (e.type === 'property' || e.type === 'context') &&
      !/^\d+$/.test(name) &&
      !STORAGE_EDGE.test(name)
    ) {
      hops.push(`${clip(from.name || from.type, 40)}.${clip(name, 60)}`);
    }
    cur = from;
  }
  return hops.length > 0 ? hops.reverse().join(' → ') : null;
}

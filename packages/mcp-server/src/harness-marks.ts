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
 * Functions and state a measurement harness installs in the page.
 *
 * A harness that counts timer, listener or storage calls replaces
 * `globalThis.setTimeout` (and friends) with a pass-through wrapper. Those
 * wrappers are not the app, but they sit on the app's own paths: the shortest
 * path to the app's timer registry now runs `global.clearInterval (wrapper) ->
 * context.orig -> the app's own clearInterval`, so owner labels read
 * `global:clearInterval.orig` and the wrapper's scope counts as app memory.
 *
 * Two ways to recognise a wrapper:
 *   - the MARKER: an own property `__memlabHarness` on the function, which the
 *     harness sets on every function it installs. An optional `__memlabOrig`
 *     property names the function it wraps.
 *   - the SHAPE (fallback, for harnesses that do not mark): a closure without
 *     a script URL whose context holds exactly the variables
 *     `{self, key, orig}`.
 * And any global whose name starts with `__memlab` is harness state.
 *
 * The wrapped function is treated as what the binding would hold without the
 * harness: it, and whatever it keeps alive, stays app memory. Only the
 * wrapper's own scope is harness memory.
 */

import type {IHeapEdge, IHeapNode, IHeapSnapshot} from '@memlab/core';

export const HARNESS_MARKER_PROP = '__memlabHarness';
export const HARNESS_ORIG_PROP = '__memlabOrig';
export const HARNESS_GLOBAL_PREFIX = '__memlab';

const SHAPE_VARS: ReadonlySet<string> = new Set(['self', 'key', 'orig']);

export interface HarnessWrapper {
  fn: IHeapNode;
  context: IHeapNode | null;
  /** The function the wrapper passes through to, when found. */
  orig: IHeapNode | null;
  by: 'marker' | 'shape';
}

/** `MEMLAB_HARNESS_AS_APP=1` counts harness wrappers as app memory again. */
export function harnessClassifyEnabled(): boolean {
  return process.env.MEMLAB_HARNESS_AS_APP !== '1';
}

function edgeTo(node: IHeapNode, name: string): IHeapNode | null {
  for (const e of node.references) {
    if (e.name_or_index === name) return e.toNode;
  }
  return null;
}

function scriptless(fn: IHeapNode): boolean {
  const shared = edgeTo(fn, 'shared');
  const script = shared != null ? edgeTo(shared, 'script') : null;
  if (script == null) return true;
  // `system / Script / <url>` in a browser, a bare name in Node; an evaluated
  // snippet has no URL.
  return /^(system \/ Script \/)?\s*$/.test(script.name);
}

/** The wrapper record for a closure, or null when it is not one. */
export function asHarnessWrapper(fn: IHeapNode): HarnessWrapper | null {
  if (fn.type !== 'closure') return null;
  let marked = false;
  let origProp: IHeapNode | null = null;
  let context: IHeapNode | null = null;
  for (const e of fn.references) {
    const key = e.name_or_index;
    if (key === HARNESS_MARKER_PROP) marked = true;
    else if (key === HARNESS_ORIG_PROP) origProp = e.toNode;
    else if (key === 'context' && e.type === 'internal') context = e.toNode;
  }
  let origVar: IHeapNode | null = null;
  let vars = 0;
  let shapeMatch = context != null;
  if (context != null) {
    for (const e of context.references) {
      if (e.type !== 'context') continue;
      vars++;
      const name = String(e.name_or_index);
      if (name === 'orig') origVar = e.toNode;
      if (!SHAPE_VARS.has(name)) shapeMatch = false;
    }
  }
  shapeMatch = shapeMatch && vars === SHAPE_VARS.size;
  if (!marked && !(shapeMatch && scriptless(fn))) return null;
  const orig = origProp ?? origVar;
  return {
    fn,
    context,
    orig: orig != null && orig.id > 3 ? orig : null,
    by: marked ? 'marker' : 'shape',
  };
}

const cache = new WeakMap<IHeapSnapshot, Map<number, HarnessWrapper>>();

/** Every harness wrapper in the snapshot, by the closure's node index. */
export function harnessWrappers(
  snapshot: IHeapSnapshot,
): Map<number, HarnessWrapper> {
  const cached = cache.get(snapshot);
  if (cached != null) return cached;
  const out = new Map<number, HarnessWrapper>();
  snapshot.nodes.forEach(node => {
    if (node.type !== 'closure') return;
    const w = asHarnessWrapper(node);
    if (w != null) out.set(node.nodeIndex, w);
  });
  cache.set(snapshot, out);
  return out;
}

/** Node indexes of every wrapper closure and wrapper context. */
export function harnessWrapperParts(snapshot: IHeapSnapshot): Set<number> {
  const out = new Set<number>();
  for (const w of harnessWrappers(snapshot).values()) {
    out.add(w.fn.nodeIndex);
    if (w.context != null) out.add(w.context.nodeIndex);
  }
  return out;
}

/** True for the edge from a wrapper (or its scope) to the function it wraps. */
export function isPassThroughEdge(edge: IHeapEdge): boolean {
  const key = edge.name_or_index;
  return key === 'orig' || key === HARNESS_ORIG_PROP;
}

/** A global property name that holds harness state. */
export function isHarnessGlobalName(name: string): boolean {
  return name.startsWith(HARNESS_GLOBAL_PREFIX);
}

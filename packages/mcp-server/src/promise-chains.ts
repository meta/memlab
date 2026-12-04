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
 * Unsettled promises and the length of their reaction chains.
 *
 * A promise that never settles keeps every `.then` callback attached to it,
 * each a `system / PromiseReaction` linked to the next. Counting unsettled
 * promises misses the case that matters: ONE promise with a thousand
 * reactions, growing by a few per interaction, among thousands of short-lived
 * ones. The chain is followed by node type rather than by edge name — V8 names
 * the link by its slot index, and walking the wrong slot reads a length of 1.
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';

const REACTION = 'system / PromiseReaction';
const DEFAULT_CAP = 1_000_000;

function firstReaction(promise: IHeapNode): IHeapNode | null {
  for (const e of promise.references) {
    if (e.toNode.name === REACTION) return e.toNode;
  }
  return null;
}

export function isPendingPromise(node: IHeapNode): boolean {
  return (
    node.type === 'object' &&
    node.name === 'Promise' &&
    firstReaction(node) != null
  );
}

/** The reactions attached to an unsettled promise (none when it settled). */
export function promiseReactions(
  promise: IHeapNode,
  cap = DEFAULT_CAP,
): {count: number; ids: number[]; truncated: boolean} {
  const ids: number[] = [];
  const seen = new Set<number>();
  let cur = firstReaction(promise);
  while (cur != null && !seen.has(cur.id)) {
    if (ids.length >= cap) return {count: ids.length, ids, truncated: true};
    seen.add(cur.id);
    ids.push(cur.id);
    let next: IHeapNode | null = null;
    for (const e of cur.references) {
      if (e.toNode.name === REACTION && !seen.has(e.toNode.id)) {
        next = e.toNode;
        break;
      }
    }
    cur = next;
  }
  return {count: ids.length, ids, truncated: false};
}

/** Every unsettled promise with its chain length, longest first. */
export function pendingPromises(
  snapshot: IHeapSnapshot,
): Array<{node: IHeapNode; reactions: number}> {
  const out: Array<{node: IHeapNode; reactions: number}> = [];
  snapshot.nodes.forEach(node => {
    if (node.type !== 'object' || node.name !== 'Promise') return;
    if (firstReaction(node) == null) return;
    out.push({node, reactions: promiseReactions(node).count});
  });
  out.sort((a, b) => b.reactions - a.reactions);
  return out;
}

/**
 * Native (Blink) memory a promise's reactions keep alive.
 *
 * Chrome stores task-attribution state on every reaction:
 * `PromiseReaction -> CppHeapExternal -> blink::TaskAttributionInfoImpl`,
 * which holds a `blink::SoftNavigationContext` with its LCP calculator and
 * text records (about 1 KB on a real round). A promise that never settles
 * therefore costs more per `.then` than its JS closures, and none of it is on
 * a JS-side retainer path. Counted once per distinct native object.
 */
export function reactionNativeCost(
  promise: IHeapNode,
  cap = 100_000,
): {attributions: number; softNavContexts: number; bytes: number} {
  const natives = new Set<number>();
  const softNav = new Set<number>();
  const visited = new Set<number>();
  let bytes = 0;
  let cur = firstReaction(promise);
  while (cur != null && !visited.has(cur.id) && visited.size < cap) {
    visited.add(cur.id);
    let next: IHeapNode | null = null;
    for (const e of cur.references) {
      const t = e.toNode;
      if (t.name === REACTION) {
        if (next == null && !visited.has(t.id)) next = t;
        continue;
      }
      if (t.name !== 'system / CppHeapExternal') continue;
      for (const ce of t.references) {
        const n = ce.toNode;
        if (!n.name.startsWith('blink::') || natives.has(n.id)) continue;
        natives.add(n.id);
        bytes += n.retainedSize;
        for (const se of n.references) {
          if (se.toNode.name === 'blink::SoftNavigationContext') {
            softNav.add(se.toNode.id);
          }
        }
      }
    }
    cur = next;
  }
  return {attributions: natives.size, softNavContexts: softNav.size, bytes};
}

/**
 * The handler closures of a promise's first `limit` reactions, each once:
 * the `.then` callbacks a never-settling promise keeps alive.
 */
export function reactionHandlers(promise: IHeapNode, limit = 20): IHeapNode[] {
  const out: IHeapNode[] = [];
  const seen = new Set<number>();
  const visited = new Set<number>();
  let cur = firstReaction(promise);
  while (cur != null && !visited.has(cur.id) && visited.size < limit) {
    visited.add(cur.id);
    let next: IHeapNode | null = null;
    for (const e of cur.references) {
      const t = e.toNode;
      if (t.name === REACTION) {
        if (next == null && !visited.has(t.id)) next = t;
        continue;
      }
      if (t.type === 'closure' && !seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    }
    cur = next;
  }
  return out;
}

/**
 * One chain of pending promises: promises linked because one settles when
 * another does.
 *
 * A recursive `step().then(() => step())` retry or poll loop never settles
 * its first promise: each turn returns a NEW pending promise that the previous
 * one waits on, so the chain gains one promise (with one reaction) per turn.
 * Ranking single promises by reaction count misses it — every link has one
 * reaction. The links followed are a reaction's derived promise (`.then`'s
 * return value) and the promise a reaction's resolving functions settle (a
 * thenable resolution); both are found by node type, not by edge name.
 */
export interface PromiseChain {
  /** The promise the chain settles last: nothing waits downstream of it. */
  root: IHeapNode;
  /** The promise waiting on real work: the far end from the root. */
  head: IHeapNode;
  /** Promises in the chain. */
  promises: number;
  /** Longest link path from a head to the root, in promises. */
  depth: number;
  /** Reactions attached across the chain. */
  reactions: number;
  memberIds: number[];
}

/** The promises a reaction settles: its derived promise, its resolvers'. */
function settledBy(reaction: IHeapNode): IHeapNode[] {
  const out: IHeapNode[] = [];
  for (const e of reaction.references) {
    const t = e.toNode;
    if (t.type === 'object' && t.name === 'Promise') {
      out.push(t);
    } else if (t.type === 'closure' && t.name === '') {
      // Built-in resolving functions are anonymous and keep their promise in
      // a hidden context slot; an app closure's variables are `context` edges.
      for (const ce of t.references) {
        if (ce.name_or_index !== 'context') continue;
        for (const pe of ce.toNode.references) {
          if (pe.type === 'context') continue;
          const p = pe.toNode;
          if (p.type === 'object' && p.name === 'Promise') out.push(p);
        }
      }
    }
  }
  return out;
}

/** The sink farthest (in links) from `start` over `down`; ties to the lowest id. */
function farthestSink(
  start: number,
  down: Map<number, number[]>,
  idOf: (i: number) => number,
): number | null {
  const dist = new Map<number, number>([[start, 0]]);
  const queue = [start];
  let best: number | null = null;
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q];
    const next = down.get(i) ?? [];
    if (next.length === 0) {
      const d = dist.get(i) as number;
      const b = best == null ? -1 : (dist.get(best) as number);
      if (d > b || (d === b && best != null && idOf(i) < idOf(best))) best = i;
    }
    for (const j of next) {
      if (dist.has(j)) continue;
      dist.set(j, (dist.get(i) as number) + 1);
      queue.push(j);
    }
  }
  return best;
}

/**
 * Every chain of two or more linked pending promises, deepest first. A
 * promise with no link is not a chain; `pendingPromises` ranks those.
 */
export function promiseChains(
  snapshot: IHeapSnapshot,
  opts: {maxReactions?: number} = {},
): PromiseChain[] {
  const maxReactions = opts.maxReactions ?? 10_000;
  // Downstream links by node index, over pending promises and what they settle.
  const down = new Map<number, number[]>();
  const up = new Map<number, number[]>();
  const reactionsOf = new Map<number, number>();
  const nodeAt = new Map<number, IHeapNode>();
  const link = (from: IHeapNode, to: IHeapNode) => {
    if (from.nodeIndex === to.nodeIndex) return;
    nodeAt.set(from.nodeIndex, from);
    nodeAt.set(to.nodeIndex, to);
    const d = down.get(from.nodeIndex) ?? [];
    if (!d.includes(to.nodeIndex)) d.push(to.nodeIndex);
    down.set(from.nodeIndex, d);
    const u = up.get(to.nodeIndex) ?? [];
    if (!u.includes(from.nodeIndex)) u.push(from.nodeIndex);
    up.set(to.nodeIndex, u);
  };
  snapshot.nodes.forEach((node: IHeapNode) => {
    if (node.type !== 'object' || node.name !== 'Promise') return;
    const first = firstReaction(node);
    if (first == null) return;
    const {ids} = promiseReactions(node, maxReactions);
    reactionsOf.set(node.nodeIndex, ids.length);
    for (const id of ids) {
      const r = snapshot.getNodeById(id);
      if (r == null) continue;
      for (const p of settledBy(r)) link(node, p);
    }
  });
  // Connected components (links either way).
  const comp = new Map<number, number>();
  const members: number[][] = [];
  for (const start of nodeAt.keys()) {
    if (comp.has(start)) continue;
    const c = members.length;
    const list: number[] = [];
    const stack = [start];
    comp.set(start, c);
    while (stack.length > 0) {
      const i = stack.pop() as number;
      list.push(i);
      for (const j of [...(down.get(i) ?? []), ...(up.get(i) ?? [])]) {
        if (comp.has(j)) continue;
        comp.set(j, c);
        stack.push(j);
      }
    }
    members.push(list);
  }
  // Depth: the longest path down to a sink, in promises, from the sinks up
  // (Kahn's order on the downstream links). A promise on a cycle keeps the
  // deepest value reached before the cycle.
  const depthOf = new Map<number, number>();
  // Promises whose depth is final: every link down from them was counted.
  const done = new Set<number>();
  const pendingDown = new Map<number, number>();
  const queue: number[] = [];
  for (const i of nodeAt.keys()) {
    const n = (down.get(i) ?? []).length;
    pendingDown.set(i, n);
    if (n === 0) {
      depthOf.set(i, 1);
      queue.push(i);
    }
  }
  while (queue.length > 0) {
    const i = queue.pop() as number;
    done.add(i);
    const d = depthOf.get(i) ?? 1;
    for (const u of up.get(i) ?? []) {
      depthOf.set(u, Math.max(depthOf.get(u) ?? 1, d + 1));
      const left = (pendingDown.get(u) ?? 1) - 1;
      pendingDown.set(u, left);
      if (left === 0) queue.push(u);
    }
  }
  const depth = (i: number): number => depthOf.get(i) ?? 1;
  const out: PromiseChain[] = [];
  for (const list of members) {
    if (list.length < 2) continue;
    const sinks = list.filter(i => (down.get(i) ?? []).length === 0);
    const sources = list.filter(i => (up.get(i) ?? []).length === 0);
    let head = sources[0] ?? list[0];
    let deepest = 0;
    for (const s of sources.length > 0 ? sources : list) {
      const d = depth(s);
      if (d > deepest) {
        deepest = d;
        head = s;
      }
    }
    // The root the head drains into, along the path that defines `depth`:
    // each step to a link whose depth is final and one less, ties to the
    // oldest promise (lowest id), so registration order does not move the
    // root between rungs. A depth was set by such a link, and a final one
    // never leads into a cycle, so the walk ends on a sink `depth` promises
    // down.
    const idOf = (i: number) => (nodeAt.get(i) as IHeapNode).id;
    let root = head;
    for (;;) {
      let next: number | null = null;
      for (const j of down.get(root) ?? []) {
        if (
          done.has(j) &&
          depth(j) === depth(root) - 1 &&
          (next == null || idOf(j) < idOf(next))
        ) {
          next = j;
        }
      }
      if (next == null) break;
      root = next;
    }
    if (sinks.length > 0 && (down.get(root) ?? []).length > 0) {
      // No depth reached the head (every path down runs through a cycle):
      // the farthest sink it reaches.
      const far = farthestSink(head, down, idOf);
      if (far != null) root = far;
    }
    let reactions = 0;
    for (const i of list) reactions += reactionsOf.get(i) ?? 0;
    out.push({
      root: nodeAt.get(root) as IHeapNode,
      head: nodeAt.get(head) as IHeapNode,
      promises: list.length,
      depth: deepest,
      reactions,
      memberIds: list.map(i => (nodeAt.get(i) as IHeapNode).id),
    });
  }
  out.sort((a, b) => b.depth - a.depth || b.promises - a.promises);
  return out;
}

const CAPABILITY = 'system / PromiseCapability';
const DEFAULT_REACH_CAP = 200_000;

function isPromise(n: IHeapNode): boolean {
  return n.type === 'object' && n.name === 'Promise';
}

/**
 * The promises one reaction leads to: its derived promise
 * (`promise_or_capability`, directly or through a capability), and the
 * promises its handler closures hold in their own scope, which is where a
 * retry or poll step keeps the promise of its next attempt.
 */
function nextPromises(reaction: IHeapNode, out: IHeapNode[]): void {
  for (const e of reaction.references) {
    const t = e.toNode;
    if (isPromise(t)) out.push(t);
    else if (t.name === CAPABILITY) {
      for (const ce of t.references)
        if (isPromise(ce.toNode)) out.push(ce.toNode);
    } else if (t.type === 'closure') {
      for (const ce of t.references) {
        if (ce.name_or_index !== 'context') continue;
        for (const ve of ce.toNode.references) {
          if (ve.type !== 'context' && ve.type !== 'internal') continue;
          if (isPromise(ve.toNode)) out.push(ve.toNode);
        }
      }
    }
  }
}

/**
 * The reaction chain of one or more pending promises: every reaction reached
 * by walking from them to their reactions, from each reaction to the next
 * pending promise (derived promise, capability, or a promise in its handler's
 * scope), and on. A loop whose single root promise has one `.then` while each
 * failed attempt parks another pending step behind it reads `1` as a reaction
 * count and its true backlog here. `visited` lets several roots share one
 * walk (a group's union).
 */
export function reactionChain(
  roots: Iterable<IHeapNode>,
  opts: {cap?: number; visited?: Set<number>} = {},
): {reactions: number; promises: number; truncated: boolean} {
  const cap = opts.cap ?? DEFAULT_REACH_CAP;
  const seen = opts.visited ?? new Set<number>();
  const queue: IHeapNode[] = [];
  for (const r of roots) {
    if (!seen.has(r.id)) {
      seen.add(r.id);
      queue.push(r);
    }
  }
  let reactions = 0;
  let promises = 0;
  const next: IHeapNode[] = [];
  for (let q = 0; q < queue.length; q++) {
    if (reactions >= cap) return {reactions, promises, truncated: true};
    const p = queue[q];
    if (firstReaction(p) == null) continue;
    promises++;
    const {ids} = promiseReactions(p, cap);
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      reactions++;
      const r = p.snapshot.getNodeById(id);
      if (r == null) continue;
      next.length = 0;
      nextPromises(r, next);
      for (const n of next) {
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        queue.push(n);
      }
    }
  }
  return {reactions, promises, truncated: false};
}

/**
 * Every pending promise no other pending promise's chain reaches, with the
 * length of its reaction chain, longest first: the roots a ladder tracks.
 */
export function reactionChainRoots(
  snapshot: IHeapSnapshot,
  cap = DEFAULT_REACH_CAP,
): Array<{
  node: IHeapNode;
  reactions: number;
  chain: number;
  truncated: boolean;
}> {
  const pending: IHeapNode[] = [];
  snapshot.nodes.forEach((n: IHeapNode) => {
    if (isPromise(n) && firstReaction(n) != null) pending.push(n);
  });
  const reached = new Set<number>();
  const next: IHeapNode[] = [];
  for (const p of pending) {
    for (const id of promiseReactions(p, cap).ids) {
      const r = snapshot.getNodeById(id);
      if (r == null) continue;
      next.length = 0;
      nextPromises(r, next);
      for (const n of next) if (n.id !== p.id) reached.add(n.id);
    }
  }
  const out = pending
    .filter(p => !reached.has(p.id))
    .map(node => {
      const c = reactionChain([node], {cap});
      return {
        node,
        reactions: promiseReactions(node, cap).count,
        chain: c.reactions,
        truncated: c.truncated,
      };
    });
  out.sort((a, b) => b.chain - a.chain);
  return out;
}

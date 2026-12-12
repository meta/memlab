/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapEdge, IHeapNode, IHeapSnapshot} from '@memlab/core';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {
  partialReserveMs,
  phaseBudget,
  ScanTimeoutError,
  tickAnalysis,
} from '../analysis-budget.js';
import {
  getCurrentHandle,
  getSnapshot,
  getSnapshotByHandle,
  snapshotRefHelpText,
} from '../heap-state.js';
import {populationParam, resolveSavedNodeIds} from '../result-handles.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  parseEphemeronEdge,
  toolResult,
} from '../utils.js';
import {collectDevRoots, type DevRoots} from './dev-artifacts.js';
import {devModuleNodes, devStepReason, isDevCutSink} from '../dev-edges.js';
import {NodeIndexSet} from '../node-index-set.js';

/**
 * A live -> island edge: one reason the island is still reachable, and one
 * reference a fix has to remove.
 */
interface Door {
  /**
   * Up to `MAX_HOLDER_SAMPLES` distinct holder ids behind this row.
   *
   * Rows are keyed by holder class + edge + target class, so several distinct
   * objects can collapse into one. A fix has to name the holders it closes, and
   * one `@id` out of an unknown number is not enough to find the rest.
   */
  holderIds: number[];
  holderName: string;
  holderType: string;
  edgeName: string;
  targetId: number;
  targetName: string;
  isBlink: boolean;
  count: number;
  /** Which island the door leads into, when one walk serves several. */
  island: number;
}

/** Crossings that exist in the graph but do NOT retain, kept so the reasoning is visible. */
interface Excluded {
  devOnly: number;
  weak: number;
  deadKeyEphemeron: number;
}

/**
 * Holders that are part of the browser's own C++ bookkeeping rather than
 * application state. They cannot be fixed from JS, and listing them beside real
 * app references buries the actionable rows.
 */
const BLINK_HOLDER_RE =
  /^(blink::|C\+\+ |WindowProperties$|system \/ (Native)?Context)|cppgc/;

/**
 * The dead browsing context's own globals.
 */
const DEAD_CONTEXT_HOLDER_RE = /^Window \[JSGlobalObject\]|^WindowProperties$/;

/** Distinct holder ids kept per row — enough to go and look, not a second table. */
const MAX_HOLDER_SAMPLES = 4;

/**
 * V8 realm machinery rather than application state.
 *
 * A closed window's own builtins — `toString`, `keys`, `toJSON`, every accessor
 * on every prototype — are closures whose `context` edge points at that window's
 * detached `NativeContext`. There are hundreds of them, they are reachable from
 * the live graph through V8's shared structures, and none of them is a reference
 * an application can remove. Left in the app bucket they drowned the real doors
 * 300 to 1 on the first capture this ran against, which would have made the tool
 * worse than the single trace it replaces.
 */
function targetIsRealmMachinery(name: string): boolean {
  return /^(Detached )?system \//.test(name);
}

function isSyntheticRoot(node: IHeapNode): boolean {
  return node.type === 'synthetic' || node.id <= 3;
}

/**
 * The connected component of DETACHED nodes containing `seeds`, walked in both
 * directions. Direction matters: a detached subtree is reached from its root by
 * references, but the document is reached from a child by referrers, and a
 * one-directional walk silently returns a fraction of the island.
 */
function buildIsland(
  snapshot: IHeapSnapshot,
  seeds: IHeapNode[],
): NodeIndexSet {
  const island = new NodeIndexSet(snapshot.nodes.length);
  const stack: IHeapNode[] = [];
  for (const seed of seeds) {
    if (island.add(seed)) stack.push(seed);
  }
  while (stack.length > 0) {
    const node = stack.pop() as IHeapNode;
    tickAnalysis();
    node.forEachReference((edge: IHeapEdge) => {
      const to = edge.toNode;
      if (to == null || island.has(to)) return;
      if (!to.is_detached && !to.name.startsWith('Detached ')) return;
      island.add(to);
      stack.push(to);
    });
    for (const edge of node.referrers) {
      const from = edge.fromNode;
      if (from == null || island.has(from)) continue;
      if (!from.is_detached && !from.name.startsWith('Detached ')) continue;
      island.add(from);
      stack.push(from);
    }
  }
  return island;
}

/**
 * Everything reachable FORWARD from the seeds, seeds included.
 *
 * The island definition for a LIVE accumulator. "What are all the independent
 * references into this Map's value set?" is the same question `island_doors`
 * answers for a detached subtree — several holders, and fixing the nearest one
 * reclaims nothing — but the detached definition cannot express it.
 *
 * Referrers are deliberately NOT walked: the seeds' own retainers are what we
 * are trying to enumerate, and pulling them into the island would make every
 * door disappear.
 *
 * Capped, because a live object graph is not an island: a value that points
 * back at the app reaches most of the heap. Hitting the cap is reported as a
 * failure of the premise, not truncated silently.
 */
function buildReachableIsland(
  snapshot: IHeapSnapshot,
  seeds: IHeapNode[],
  maxNodes: number,
): {island: NodeIndexSet; capped: boolean} {
  const island = new NodeIndexSet(snapshot.nodes.length);
  const stack: IHeapNode[] = [];
  for (const seed of seeds) {
    if (island.add(seed)) stack.push(seed);
  }
  let capped = false;
  while (stack.length > 0) {
    if (island.size >= maxNodes) {
      capped = true;
      break;
    }
    const node = stack.pop() as IHeapNode;
    tickAnalysis();
    node.forEachReference((edge: IHeapEdge) => {
      const to = edge.toNode;
      if (to == null || island.has(to) || to.id <= 3) return;
      if (edge.type === 'weak') return;
      if (!isDataEdge(edge, to)) return;
      island.add(to);
      stack.push(to);
    });
  }
  return {island, capped};
}

/**
 * Structural edges that leave the object's DATA and enter the realm.
 *
 * Without this filter the forward walk escapes immediately: one `__proto__`
 * hop reaches the prototype chain, then the constructor, then every builtin.
 * Measured on 403 seed objects, the unfiltered closure was 49,435 nodes and
 * produced 20,942 "doors" — `system / DescriptorArray`, `system / PropertyCell`,
 * `(shared function info)` — not one of which an application can remove.
 */
const STRUCTURAL_EDGE_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'map',
  'code',
  'shared',
  'feedback_cell',
  'function_data',
  'name_or_scope_info',
]);

/** V8 bookkeeping rather than application data. */
function isRealmNode(node: IHeapNode): boolean {
  return (
    node.type === 'code' ||
    node.type === 'synthetic' ||
    node.type === 'hidden' ||
    node.name.startsWith('system /') ||
    node.name.startsWith('(shared function info)') ||
    node.name.startsWith('(compiled code)')
  );
}

function isDataEdge(edge: IHeapEdge, to: IHeapNode): boolean {
  if (STRUCTURAL_EDGE_NAMES.has(String(edge.name_or_index))) return false;
  return !isRealmNode(to);
}

/**
 * The dominator subtree of the seeds: what they EXCLUSIVELY own.
 *
 * Every node here is reachable only through a seed, so the door list collapses
 * to the references into the seeds themselves — which is the right answer when
 * the question is "who holds this accumulator" rather than "what else touches
 * its contents".
 */
function buildDominatedIsland(
  snapshot: IHeapSnapshot,
  seeds: IHeapNode[],
): NodeIndexSet {
  // Dominator children as compressed rows over node indexes: `first[d]` ..
  // `first[d + 1]` slice `children`. A Map of child lists overflows on large
  // heaps.
  const n = snapshot.nodes.length;
  const dominatorOf = new Int32Array(n).fill(-1);
  const first = new Int32Array(n + 1);
  snapshot.nodes.forEach(node => {
    tickAnalysis();
    if (node.id <= 3) return;
    const dom = node.dominatorNode;
    if (dom == null || dom.nodeIndex === node.nodeIndex) return;
    dominatorOf[node.nodeIndex] = dom.nodeIndex;
    first[dom.nodeIndex + 1]++;
  });
  for (let i = 0; i < n; i++) first[i + 1] += first[i];
  const children = new Int32Array(first[n]);
  const fill = first.slice(0, n);
  for (let i = 0; i < n; i++) {
    const d = dominatorOf[i];
    if (d >= 0) children[fill[d]++] = i;
  }
  const island = new NodeIndexSet(n);
  const stack: number[] = [];
  for (const seed of seeds) {
    if (island.add(seed)) stack.push(seed.nodeIndex);
  }
  while (stack.length > 0) {
    const i = stack.pop() as number;
    tickAnalysis();
    for (let c = first[i]; c < first[i + 1]; c++) {
      if (island.addIndex(children[c])) stack.push(children[c]);
    }
  }
  return island;
}

/**
 * The population's OWNERS: the distinct immediate dominators of the seeds that
 * are not seeds themselves. A live population of hundreds of components is
 * not an island — everything it reaches is most of the heap — but its owners
 * are a bounded set, and the references into THEM are the doors that keep the
 * population alive. Dev-only owners (a devtools module, a Fast Refresh
 * registry) are dropped; capped by owner count, not by graph size.
 */
function populationOwners(
  snapshot: IHeapSnapshot,
  seeds: IHeapNode[],
  maxOwners: number,
): {owners: IHeapNode[]; byClass: Map<string, number>; capped: boolean} {
  const seedIds = new Set(seeds.map(s => s.id));
  const devModules = devModuleNodes(snapshot);
  const owners = new Map<number, IHeapNode>();
  const byClass = new Map<string, number>();
  let capped = false;
  for (const seed of seeds) {
    let dom = seed.dominatorNode;
    // Climb out of the population: a seed dominated by another seed shares
    // that seed's owner. A chain of seeds deeper than the climb is skipped
    // rather than reported with a seed as its own owner.
    for (let i = 0; dom != null && seedIds.has(dom.id) && i < 64; i++) {
      dom = dom.dominatorNode;
    }
    if (dom == null || seedIds.has(dom.id)) continue;
    if (dom.id <= 3 || isSyntheticRoot(dom)) continue;
    if (devModules.has(dom.nodeIndex)) continue;
    if (owners.has(dom.id)) continue;
    if (owners.size >= maxOwners) {
      capped = true;
      continue;
    }
    owners.set(dom.id, dom);
    // Distinct OWNERS per class, matching the "N distinct owner(s)" headline.
    const label = dom.name || `(${dom.type})`;
    byClass.set(label, (byClass.get(label) ?? 0) + 1);
  }
  return {owners: [...owners.values()], byClass, capped};
}

/**
 * Walk forward from the GC roots, refusing to enter the island, and record
 * every edge that crosses into it. Those crossings are the complete set of
 * reasons the island is still alive.
 *
 * Three kinds of edge are refused, and each refusal is counted rather than
 * silently dropped — a reader has to be able to tell "no doors" from "the
 * filter hid them":
 *
 *  - **weak** edges do not retain;
 *  - **dev/automation roots** are treated as sinks, and **dev edges**
 *    (`_owner` on a DEV element, `_debug*`, Fast Refresh, dev-only modules)
 *    are not followed, so anything reachable only through them is not counted
 *    as production retention;
 *  - **WeakMap ephemeron** key->value edges are followed ONLY once the key is
 *    known reachable. This is conditional on purpose. Refusing them outright is
 *    wrong — a WeakMap value IS retained when its key is live — and a blanket
 *    exclusion hides exactly the case where a live key holds a value that points
 *    back into the island.
 */
export function findDoors(
  snapshot: IHeapSnapshot,
  island: NodeIndexSet,
  devRoots: DevRoots,
  islandIdOf: (node: IHeapNode) => number = () => 0,
  islandCount = 1,
): {
  doors: Map<string, Door>;
  excluded: Excluded;
  liveNodes: number;
  /** Set when the budget stopped the walks through the other islands. */
  throughIslands: {done: number; of: number} | null;
} {
  const reached = new NodeIndexSet(snapshot.nodes.length);
  const isReachedId = (id: number): boolean => {
    const node = snapshot.getNodeById(id);
    return node != null && reached.has(node);
  };
  const doors = new Map<string, Door>();
  const excluded: Excluded = {devOnly: 0, weak: 0, deadKeyEphemeron: 0};
  const stack: IHeapNode[] = [];
  // Targets of refused dev edges, where the dev-only walk below starts.
  const devEdgeTargets: IHeapNode[] = [];
  const devModules = devModuleNodes(snapshot);
  // Ephemeron edges whose key was not yet known reachable when we met them.
  let deferred: Deferred[] = [];
  // With several islands: the members the walk above crossed into, where the
  // per-island walks below start.
  const entered = new NodeIndexSet(islandCount > 1 ? snapshot.nodes.length : 0);
  const enteredList: IHeapNode[] = [];

  snapshot.nodes.forEach(node => {
    if (!isSyntheticRoot(node)) return;
    if (!reached.add(node)) return;
    if (!isDevCutSink(devRoots, node.id)) stack.push(node);
  });

  const recordDoor = (from: IHeapNode, edge: IHeapEdge, to: IHeapNode) => {
    // V8 leaves backing stores and anonymous objects unnamed, and an empty
    // cell reads as a formatting bug rather than as "this holder has no
    // class".
    const holderName =
      from.name.length > 0 ? from.name : `(anonymous ${from.type})`;
    if (DEAD_CONTEXT_HOLDER_RE.test(holderName)) return;
    // A numeric index is per-ENTRY, so one accumulating container becomes one
    // row per element and the door list is just the population size. Measured
    // on a 400-entry Map: 400 rows of count 1, with the one real door (a
    // global holding a single value) buried among them. Collapsed, it is two
    // rows.
    const rawEdgeName = String(edge.name_or_index);
    const edgeName = /^\d+$/.test(rawEdgeName) ? '[i]' : rawEdgeName;
    // Raw NUL bytes used to separate these three fields. They are an
    // invisible character in a source file, and Sapling classifies the
    // whole file as BINARY because of them, so every diff that touches this
    // file renders as an unreviewable blob. `\u0000` is the same byte with
    // the same collision-proof property, spelled so it can be read.
    const which = islandIdOf(to);
    const key = `${which}\u0000${holderName}\u0000${edgeName}\u0000${to.name}`;
    const existing = doors.get(key);
    if (existing != null) {
      existing.count++;
      if (
        existing.holderIds.length < MAX_HOLDER_SAMPLES &&
        !existing.holderIds.includes(from.id)
      ) {
        existing.holderIds.push(from.id);
      }
      return;
    }
    doors.set(key, {
      holderIds: [from.id],
      holderName,
      holderType: from.type,
      edgeName,
      targetId: to.id,
      targetName: to.name,
      isBlink:
        BLINK_HOLDER_RE.test(holderName) ||
        edgeName === 'cppgc_object' ||
        targetIsRealmMachinery(to.name) ||
        // Any `system /` holder, compiled code or shared function info. None
        // of these is a reference an application can remove, and on a LIVE
        // island they outnumber the real doors by orders of magnitude.
        isRealmNode(from),
      count: 1,
      island: which,
    });
  };

  const visit = (from: IHeapNode, edge: IHeapEdge): void => {
    const to = edge.toNode;
    if (to == null) return;
    if (edge.type === 'weak') {
      if (island.has(to)) excluded.weak++;
      return;
    }
    if (devStepReason(edge, from, devModules) != null) {
      if (island.has(to)) excluded.devOnly++;
      else devEdgeTargets.push(to);
      return;
    }
    const eph = parseEphemeronEdge(String(edge.name_or_index));
    if (eph != null && !isReachedId(eph.keyId)) {
      deferred.push({from, edge, keyId: eph.keyId});
      return;
    }
    if (island.has(to)) {
      recordDoor(from, edge, to);
      if (islandCount > 1 && entered.add(to)) enteredList.push(to);
      return;
    }
    if (!reached.add(to)) return;
    if (!isDevCutSink(devRoots, to.id)) stack.push(to);
  };

  const drain = (): void => {
    while (stack.length > 0) {
      const node = stack.pop() as IHeapNode;
      tickAnalysis();
      node.forEachReference((edge: IHeapEdge) => visit(node, edge));
    }
  };

  drain();
  // Fixpoint: a key can become reachable only after the edge that mentions it
  // was already walked past, so replay the deferred ephemerons until a full
  // pass adds nothing.
  for (;;) {
    const pending = deferred;
    deferred = [];
    let progressed = false;
    for (const item of pending) {
      tickAnalysis();
      if (!isReachedId(item.keyId)) {
        deferred.push(item);
        continue;
      }
      progressed = true;
      visit(item.from, item.edge);
    }
    drain();
    if (!progressed || deferred.length === 0) break;
  }
  // Crossings into the island from anything reachable only through a dev root
  // or dev edge. Counting only the dev root's DIRECT pointers reported 0 for a
  // Fast Refresh path (`$RefreshSig$ -> allSignaturesByType -> getCustomHooks
  // -> ... -> div`), which read as "no dev retention" next to an empty door
  // list.
  const devVisited = new NodeIndexSet(snapshot.nodes.length);
  const devStack: IHeapNode[] = [];
  const pushDev = (n: IHeapNode) => {
    if (reached.has(n) && !isDevCutSink(devRoots, n.id)) return;
    if (island.has(n) || devVisited.has(n)) return;
    devVisited.add(n);
    devStack.push(n);
  };
  for (const [rootId] of devRoots.byId) {
    const root = snapshot.getNodeById(rootId);
    if (root != null) pushDev(root);
  }
  for (const n of devEdgeTargets) pushDev(n);
  while (devStack.length > 0) {
    tickAnalysis();
    const node = devStack.pop() as IHeapNode;
    node.forEachReference((edge: IHeapEdge) => {
      const to = edge.toNode;
      if (to == null || edge.type === 'weak') return;
      if (island.has(to)) excluded.devOnly++;
      else pushDev(to);
    });
  }

  // The walks above refuse every island at once, so they miss a door into
  // island B whose holder is reachable only THROUGH island A (A's div ->
  // listener closure -> B's span). For each island, continue from the members
  // of the other islands the shared walk crossed into, entering them and
  // refusing only this island. Nodes the shared walk reached are not walked
  // again, and a deferred WeakMap edge is replayed only when its key is
  // entered. This runs last and keeps everything found so far when the
  // budget runs out: it only adds doors.
  let throughIslands: {done: number; of: number} | null = null;
  const doorFromDeferred = new Set<Deferred>();
  if (islandCount > 1) {
    const sharedByKey = new Map<number, Deferred[]>();
    for (const item of deferred) {
      const list = sharedByKey.get(item.keyId) ?? [];
      list.push(item);
      sharedByKey.set(item.keyId, list);
    }
    // Which island's walk last entered each node, as k + 1 (at most 50).
    const mark = new Uint8Array(snapshot.nodes.length);
    let k = 0;
    try {
      for (; k < islandCount; k++) {
        const stamp = k + 1;
        const isLive = (n: IHeapNode) =>
          reached.has(n) || mark[n.nodeIndex] === stamp;
        const isMine = (n: IHeapNode) => island.has(n) && islandIdOf(n) === k;
        const local: IHeapNode[] = [];
        const ready: Deferred[] = [];
        const waitingByKey = new Map<number, Deferred[]>();
        const enter = (n: IHeapNode) => {
          mark[n.nodeIndex] = stamp;
          ready.push(...(sharedByKey.get(n.id) ?? []));
          const waiting = waitingByKey.get(n.id);
          if (waiting != null) {
            ready.push(...waiting);
            waitingByKey.delete(n.id);
          }
          if (!isDevCutSink(devRoots, n.id)) local.push(n);
        };
        /** Returns true when the edge is a door into island k. */
        const step = (from: IHeapNode, edge: IHeapEdge): boolean => {
          const to = edge.toNode;
          if (to == null) return false;
          if (edge.type === 'weak') {
            if (isMine(to)) excluded.weak++;
            return false;
          }
          if (devStepReason(edge, from, devModules) != null) {
            if (isMine(to)) excluded.devOnly++;
            return false;
          }
          const eph = parseEphemeronEdge(String(edge.name_or_index));
          if (eph != null) {
            const key = snapshot.getNodeById(eph.keyId);
            if (key == null || !isLive(key)) {
              const list = waitingByKey.get(eph.keyId) ?? [];
              list.push({from, edge, keyId: eph.keyId});
              waitingByKey.set(eph.keyId, list);
              return false;
            }
          }
          if (isMine(to)) {
            recordDoor(from, edge, to);
            return true;
          }
          if (!isLive(to)) enter(to);
          return false;
        };
        for (const n of enteredList) {
          if (!isMine(n) && mark[n.nodeIndex] !== stamp) enter(n);
        }
        while (local.length > 0 || ready.length > 0) {
          const item = ready.pop();
          if (item != null) {
            tickAnalysis();
            if (step(item.from, item.edge)) doorFromDeferred.add(item);
            continue;
          }
          const node = local.pop() as IHeapNode;
          tickAnalysis();
          node.forEachReference((edge: IHeapEdge) => {
            step(node, edge);
          });
        }
      }
    } catch (err) {
      if (!(err instanceof ScanTimeoutError)) throw err;
      throughIslands = {done: k, of: islandCount};
    }
  }
  // A WeakMap edge whose key no walk reached, unless a walk through another
  // island reached its key and recorded it as a door.
  for (const item of deferred) {
    const to = item.edge.toNode;
    if (to != null && island.has(to) && !doorFromDeferred.has(item)) {
      excluded.deadKeyEphemeron++;
    }
  }

  return {doors, excluded, liveNodes: reached.size, throughIslands};
}

/** A WeakMap key->value edge met before its key was known reachable. */
interface Deferred {
  from: IHeapNode;
  edge: IHeapEdge;
  keyId: number;
}

/** One detached island found by `top_islands`, sized without a census. */
interface RankedIsland {
  /** Node index of the member with the largest retained size: the seed. */
  seedIndex: number;
  nodes: number;
  self: number;
  /** Retained size of members with no other member among their dominators. */
  retained: number;
  /** The most common member names, most frequent first. */
  names: Array<[string, number]>;
}

function isDetachedNode(node: IHeapNode): boolean {
  return node.is_detached || node.name.startsWith('Detached ');
}

/**
 * The `top_islands` mode: the N largest detached islands and the doors into
 * each, with no seed and no detached-DOM census.
 *
 * The census that `memlab_detached_dom` runs resolves an owner, a dev-only
 * verdict and a module per detached node, which is what runs out of time on
 * a heap with tens of thousands of detached elements. This needs one pass to
 * find the detached nodes, a walk of the detached subgraph to split it into
 * islands, and ONE forward walk of the live graph for the doors into all N
 * of them, continued past each island only into what hangs off the others
 * (a door into one island can be held through another). Each step is
 * bounded (a node cap and shares of the time budget), and the reply says
 * which bound, if any, cut it short.
 */
function topIslandsReport(
  snapshot: IHeapSnapshot,
  opts: {
    top: number;
    maxDetached: number;
    rowsPerIsland: number;
    includeBlink: boolean;
  },
): string {
  const budget = phaseBudget();
  const reserveMs = partialReserveMs(budget.totalMs);
  const total = snapshot.nodes.length;

  // 1. Find the detached nodes.
  budget.arm(0.3, reserveMs);
  const detached: number[] = [];
  let scanned = 0;
  let scanStopped = false;
  try {
    snapshot.nodes.forEach(node => {
      scanned++;
      if (node.id > 3 && isDetachedNode(node)) detached.push(node.nodeIndex);
    });
  } catch (err) {
    if (!(err instanceof ScanTimeoutError)) throw err;
    scanStopped = true;
  }

  // 2. Split them into islands: connected components of detached nodes,
  // walked both ways as `buildIsland` does.
  budget.arm(0.4, reserveMs);
  const islandOf = new Int32Array(total).fill(-1);
  const islands: RankedIsland[] = [];
  const membersOf: number[][] = [];
  let grouped = 0;
  let capped = false;
  let groupStopped = false;
  try {
    for (const start of detached) {
      if (islandOf[start] >= 0) continue;
      if (grouped >= opts.maxDetached) {
        capped = true;
        break;
      }
      const id = islands.length;
      const members: number[] = [start];
      islandOf[start] = id;
      const stack = [start];
      while (stack.length > 0) {
        const node = snapshot.nodes.get(stack.pop() as number);
        tickAnalysis();
        if (node == null) continue;
        const visit = (other: IHeapNode | null | undefined) => {
          if (other == null || islandOf[other.nodeIndex] >= 0) return;
          if (other.id <= 3 || !isDetachedNode(other)) return;
          islandOf[other.nodeIndex] = id;
          members.push(other.nodeIndex);
          stack.push(other.nodeIndex);
        };
        node.forEachReference((edge: IHeapEdge) => visit(edge.toNode));
        for (const edge of node.referrers) visit(edge.fromNode);
      }
      grouped += members.length;
      let self = 0;
      let seedIndex = start;
      let seedRetained = -1;
      const names = new Map<string, number>();
      for (const i of members) {
        const n = snapshot.nodes.get(i);
        if (n == null) continue;
        self += n.self_size;
        if (n.retainedSize > seedRetained) {
          seedRetained = n.retainedSize;
          seedIndex = i;
        }
        names.set(n.name, (names.get(n.name) ?? 0) + 1);
      }
      membersOf.push(members);
      islands.push({
        seedIndex,
        nodes: members.length,
        self,
        retained: 0,
        names: [...names].sort((a, b) => b[1] - a[1]).slice(0, 3),
      });
    }
  } catch (err) {
    if (!(err instanceof ScanTimeoutError)) throw err;
    groupStopped = true;
  }

  // 3. Size each island once every island is known: a member counts only
  // when no member of its own island is among its dominators, even through
  // live nodes that are not members. The nearest grouped member at or above
  // each chain node is cached for every island at once, so a chain is walked
  // once, and a lookup jumps from member to member.
  budget.arm(0.3, reserveMs);
  const nearestCache = new Map<number, number>();
  const domOf = (n: IHeapNode): IHeapNode | null => {
    const d = n.dominatorNode ?? null;
    return d == null || d.nodeIndex === n.nodeIndex ? null : d;
  };
  const nearestMember = (start: IHeapNode | null): number => {
    const path: number[] = [];
    let found = -1;
    for (let cur = start; cur != null; cur = domOf(cur)) {
      tickAnalysis();
      const i = cur.nodeIndex;
      if (islandOf[i] >= 0) {
        found = i;
        break;
      }
      const cached = nearestCache.get(i);
      if (cached !== undefined) {
        found = cached;
        break;
      }
      path.push(i);
    }
    for (const i of path) nearestCache.set(i, found);
    return found;
  };
  const hasMemberAbove = (node: IHeapNode, id: number): boolean => {
    for (let m = nearestMember(domOf(node)); m >= 0;) {
      if (islandOf[m] === id) return true;
      const member = snapshot.nodes.get(m);
      m = member == null ? -1 : nearestMember(domOf(member));
    }
    return false;
  };
  let sized = 0;
  let sizeStopped = false;
  try {
    for (; sized < islands.length; sized++) {
      let retained = 0;
      for (const i of membersOf[sized]) {
        const n = snapshot.nodes.get(i);
        if (n != null && !hasMemberAbove(n, sized)) retained += n.retainedSize;
      }
      islands[sized].retained = retained;
    }
  } catch (err) {
    if (!(err instanceof ScanTimeoutError)) throw err;
    sizeStopped = true;
  }
  const unsized = islands.length - sized;
  islands.length = sized;
  membersOf.length = sized;

  // The island ids of the top N, by retained then self size.
  const ranked = islands
    .map((isl, id) => ({isl, id}))
    .sort(
      (a, b) =>
        b.isl.retained - a.isl.retained ||
        b.isl.self - a.isl.self ||
        a.isl.seedIndex - b.isl.seedIndex,
    )
    .slice(0, opts.top);
  const rankOf = new Map(ranked.map((r, k) => [r.id, k]));

  // 4. One walk for the doors into all of them. An island the budget cut
  // off mid-walk in step 2 was never added, so every ranked one is whole.
  budget.arm(1, reserveMs);
  const inTop = new NodeIndexSet(total);
  for (const {id} of ranked) {
    for (const i of membersOf[id]) inTop.addIndex(i);
  }
  let doors: Door[] | null = null;
  let doorsWhy: string | null = null;
  if (ranked.length > 0) {
    try {
      const found = findDoors(
        snapshot,
        inTop,
        collectDevRoots(snapshot),
        node => rankOf.get(islandOf[node.nodeIndex]) ?? -1,
        ranked.length,
      );
      doors = [...found.doors.values()];
      if (found.throughIslands != null) {
        const {done, of} = found.throughIslands;
        doorsWhy = `the walks through the other islands ran out of the budget after ${formatNumber(done)} of ${formatNumber(of)} island(s), so a door held only through another island may be missing from the rest`;
      }
    } catch (err) {
      if (!(err instanceof ScanTimeoutError)) throw err;
      doorsWhy =
        'the walk of the live graph for the doors did not finish within the budget';
    }
  }
  budget.arm(1);

  const nodeAt = (i: number) => snapshot.nodes.get(i);
  const lines: string[] = [
    '## Largest detached islands',
    '',
    `**${formatNumber(ranked.length)} largest of ${formatNumber(islands.length)} detached island(s)**, ranked by retained size: what freeing each island frees, counting its own nodes and what they dominate once each.`,
    '',
  ];
  const bounds: string[] = [];
  if (scanStopped) {
    bounds.push(
      `the scan for detached nodes ran out of its share of the budget after ${formatNumber(scanned)} of ${formatNumber(total)} nodes (${((scanned / Math.max(1, total)) * 100).toFixed(1)}%), so islands in the rest of the heap are not seen`,
    );
  }
  if (capped) {
    bounds.push(
      `islands were built from the first ${formatNumber(grouped)} of ${formatNumber(detached.length)} detached nodes (\`max_detached_nodes\`); the rest are not ranked`,
    );
  }
  if (groupStopped) {
    bounds.push(
      `splitting the detached nodes into islands ran out of its share of the budget after ${formatNumber(grouped)} of ${formatNumber(detached.length)}; the rest are not ranked`,
    );
  }
  if (sizeStopped) {
    bounds.push(
      `sizing the islands by retained size ran out of its share of the budget after ${formatNumber(sized)} of ${formatNumber(sized + unsized)}; the rest are not ranked`,
    );
  }
  if (doorsWhy != null) bounds.push(doorsWhy);
  lines.push(
    bounds.length > 0
      ? `> ⚠️ **PARTIAL — a lower bound.** ${bounds.join('; ')}. Pass a larger \`timeout_ms\` (0 = no limit) or \`max_detached_nodes\` to see more.`
      : `_Bounded work, and none of it ran out: ${formatNumber(total)} nodes scanned, ${formatNumber(detached.length)} detached node(s) split into islands (cap \`max_detached_nodes\`: ${formatNumber(opts.maxDetached)}), and one walk of the live graph for the doors of all ${formatNumber(ranked.length)}, continued through the other islands for each. No per-node owner, dev-only or module check — \`memlab_detached_dom\` does those._`,
    '',
  );
  if (ranked.length === 0) {
    lines.push(
      detached.length > 0
        ? `${formatNumber(detached.length)} detached node(s) found, but none was split into a whole island within the budget: pass a larger \`timeout_ms\`, or seed one with \`memlab_island_doors({seed_node_ids: [${nodeAt(detached[0])?.id ?? '?'}]})\`.`
        : scanStopped
          ? 'No detached node in the part of the heap scanned.'
          : 'No detached DOM nodes found.',
    );
    return lines.join('\n');
  }

  const byIsland = new Map<number, Door[]>();
  for (const d of doors ?? []) {
    if (d.island < 0) continue;
    if (!opts.includeBlink && d.isBlink) continue;
    const list = byIsland.get(d.island) ?? [];
    list.push(d);
    byIsland.set(d.island, list);
  }
  const appDoorCount = (k: number) =>
    (doors ?? []).filter(d => d.island === k && !d.isBlink).length;
  lines.push(
    markdownTable(
      ['#', 'Island', 'Nodes', 'Self', 'Retained', 'App doors', 'Seed'],
      ranked.map(({isl}, k) => [
        String(k + 1),
        isl.names
          .map(
            ([n, c]) =>
              `${n.slice(0, 32)}${c > 1 ? ` ×${formatNumber(c)}` : ''}`,
          )
          .join(', '),
        formatNumber(isl.nodes),
        formatBytes(isl.self),
        formatBytes(isl.retained),
        doors == null ? '—' : formatNumber(appDoorCount(k)),
        `@${nodeAt(isl.seedIndex)?.id ?? '?'}`,
      ]),
      new Set([0, 2, 3, 4, 5]),
    ),
    '',
  );
  if (doors != null) {
    ranked.forEach(({isl}, k) => {
      const seedId = nodeAt(isl.seedIndex)?.id ?? '?';
      const list = (byIsland.get(k) ?? []).sort((a, b) => b.count - a.count);
      const app = appDoorCount(k);
      lines.push(
        `### #${k + 1}: ${formatNumber(isl.nodes)} nodes, ${formatBytes(isl.retained)} — \`memlab_island_doors({seed_node_ids: [${seedId}]})\``,
        '',
        app === 0
          ? '_No application-side door: what holds it is browser/V8 bookkeeping or a dev-only edge; the seed call above has the refused crossings._'
          : app === 1
            ? '**One application-side door holds it**: closing that reference frees the island.'
            : `**A fix must close all ${formatNumber(app)} application-side doors**; closing one frees nothing while another remains.`,
      );
      if (list.length > 0) {
        lines.push(
          '',
          markdownTable(
            ['Holder', 'Edge', 'Into', 'Kind', 'Edges'],
            list
              .slice(0, opts.rowsPerIsland)
              .map(d => [
                `\`${d.holderName.slice(0, 46)}\` ` +
                  d.holderIds.map(h => `@${h}`).join(', ') +
                  (d.count > d.holderIds.length ? ', …' : ''),
                `\`${d.edgeName.slice(0, 34)}\``,
                d.targetName.slice(0, 40),
                d.isBlink ? 'internal' : 'app',
                formatNumber(d.count),
              ]),
            new Set([4]),
          ),
        );
        if (list.length > opts.rowsPerIsland) {
          lines.push(
            '',
            `_${formatNumber(list.length - opts.rowsPerIsland)} more door(s) — raise \`limit\`, or run the seed call above._`,
          );
        }
      }
      lines.push('');
    });
  }
  lines.push(
    '_Sizes come from the dominator tree computed when the snapshot was loaded, not from a census: **Retained** is what freeing the whole island frees. Each **Seed** (the member that retains the most) is the input to `memlab_island_doors({seed_node_ids})` for the refused crossings, or `memlab_retainer_trace` for one path._',
  );
  return lines.join('\n');
}

export function registerIslandDoors(server: McpServer): void {
  server.tool(
    'memlab_island_doors',
    'List EVERY production-reachable reference into an island, not just the shortest one. `memlab_retainer_trace` answers "why is this object alive by ONE path"; an island normally has several independent holders, and fixing whichever happens to be nearest a GC root reclaims nothing because the next one still pins it.\n\n' +
      'The island can be a DETACHED subtree (`island_mode: "detached"`, the default) or a LIVE one: `"reachable"` takes everything the seeds reach, which is how to ask "what are all the independent references into this accumulator\'s value set?", and `"dominated"` takes what the seeds exclusively own, which answers "who holds this accumulator". Walks forward from the GC roots refusing to enter the island, so each edge that crosses in is one reference a fix must remove. Refuses weak edges, dev/automation roots (DevTools console, a11y cache, dev globals) and dev edges (React DEV `_owner`/`_debug*`, Fast Refresh, devtools modules), and follows a WeakMap key->value edge only when the key is itself reachable — conditionally, because a WeakMap value IS retained while its key is live. Every refusal is counted, so "no doors" is distinguishable from "the filter hid them". Run this BEFORE writing a fix, and again after, to show each door is closed.\n\n' +
      'With `top_islands: N` and no seed, it finds the N largest detached DOM islands itself and lists the doors into each: one pass for the detached nodes, one walk to split them into islands, one walk of the live graph for all N door lists, continued through the other islands so a door held through one of them still counts. No detached-DOM census runs, so it answers on heaps where `memlab_detached_dom` runs out of time; each step is bounded, and the reply says which bound cut it short.',
    {
      top_islands: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe(
          'Find the N largest DETACHED DOM islands (by retained size) and list the doors into each, with no seed. Bounded by `max_detached_nodes` and by shares of the time budget; the reply names any bound that cut it short. `limit` is then the door rows per island (default 5). Not combinable with a seed or another `island_mode`.',
        ),
      max_detached_nodes: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(1_000_000)
        .describe(
          'With `top_islands`: the most detached nodes split into islands (default 1,000,000). Nodes past the cap are not ranked, and the reply says so.',
        ),
      seed_class: z
        .string()
        .optional()
        .describe(
          'Class name to seed the island from, e.g. "Detached HTMLDocument". The island is the connected component of detached nodes containing the seeds.',
        ),
      seed_node_ids: z
        .array(z.number())
        .optional()
        .describe(
          'Explicit seed node ids, when the island is not identified by a class. LIVE nodes are allowed with `island_mode: "reachable"` or `"dominated"`.',
        ),
      population: populationParam(),
      island_mode: z
        .enum(['detached', 'reachable', 'dominated', 'owners'])
        .optional()
        .default('detached')
        .describe(
          '"detached" (default): the connected component of DETACHED nodes around the seeds — the classic detached-DOM island, and the only mode that accepts a detached seed class. ' +
            '"reachable": everything reachable FORWARD from the seeds, which makes the same "close every door" analysis work on a LIVE accumulator — "what are all the independent references into this Map\'s value set?". Referrers are not walked, because the seeds\' own retainers are exactly what is being enumerated. ' +
            '"dominated": the seeds\' dominator subtree, i.e. what they EXCLUSIVELY own; every path in goes through a seed, so the doors collapse to the references into the seeds themselves — the right mode for "who holds this accumulator". ' +
            '"owners": for a LIVE POPULATION (hundreds of components, records, stores) — the island is the subtrees of the seeds\' immediate dominators, so the doors are the references into those OWNERS, grouped. Bounded by owner count (`max_owners`), not graph size, which is what makes it usable where "reachable" runs into its cap.',
        ),
      max_owners: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(1000)
        .describe(
          'Cap on distinct owners for `island_mode: "owners"` (default 1,000).',
        ),
      max_island_nodes: z
        .number()
        .optional()
        .default(200000)
        .describe(
          'Cap for `island_mode: "reachable"` (default 200,000). A live object graph is not an island: a value that points back at the app reaches most of the heap. Hitting the cap is reported as a failure of the premise rather than silently truncated.',
        ),
      include_blink: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Include crossings that are browser/V8 bookkeeping rather than application state: blink::*/cppgc holders, and the dead realm's own builtins, whose `context` edge points at its detached NativeContext (default false). None can be closed from JS; when the app-side list is empty they are the answer, and the summary says so either way.",
        ),
      limit: z
        .number()
        .optional()
        .describe('Maximum door rows to list (default 25).'),
      handle: z
        .string()
        .optional()
        .describe('Snapshot to analyze (defaults to the active one).'),
    },
    async ({
      top_islands,
      max_detached_nodes,
      seed_class,
      seed_node_ids,
      population,
      island_mode,
      max_island_nodes,
      max_owners,
      include_blink,
      limit,
      handle,
    }) => {
      try {
        const snapshot =
          handle != null ? getSnapshotByHandle(handle) : getSnapshot();
        if (snapshot == null) {
          return errorResult(
            new Error(
              handle != null
                ? `Snapshot "${handle}" is not resident. ${snapshotRefHelpText()}`
                : 'No snapshot loaded. Use memlab_load_snapshot first.',
            ),
          );
        }
        const maxRows = limit ?? 25;
        if (top_islands != null) {
          const seeded =
            (seed_class != null && seed_class !== '') ||
            (seed_node_ids?.length ?? 0) > 0 ||
            population != null;
          if (seeded || island_mode !== 'detached') {
            return errorResult(
              new Error(
                '`top_islands` finds its own seeds among the detached DOM islands: drop `seed_class` / `seed_node_ids` / `population` and `island_mode`, or drop `top_islands` to analyze the island you named.',
              ),
            );
          }
          return toolResult(
            topIslandsReport(snapshot, {
              top: top_islands,
              maxDetached: max_detached_nodes,
              rowsPerIsland: limit ?? 5,
              includeBlink: include_blink === true,
            }),
          );
        }

        const seeds: IHeapNode[] = [];
        const seedIds = [
          ...(seed_node_ids ?? []),
          ...(population != null
            ? resolveSavedNodeIds(
                population,
                handle != null ? handle : getCurrentHandle(),
              )
            : []),
        ];
        if (seedIds.length > 0) {
          for (const id of seedIds) {
            const node = snapshot.getNodeById(id);
            if (node != null) seeds.push(node);
          }
        }
        if (seed_class != null && seed_class !== '') {
          snapshot.nodes.forEach(node => {
            tickAnalysis();
            if (node.name === seed_class) seeds.push(node);
          });
        }
        if (seeds.length === 0) {
          return errorResult(
            new Error(
              'No seed nodes found. Pass `seed_class` (e.g. "Detached HTMLDocument"), `seed_node_ids` or a saved `population`, or `top_islands: 10` for the largest detached islands. Use memlab_detached_dom to find a starting point.',
            ),
          );
        }
        // In `detached` mode a live seed silently produces a large,
        // meaningless island: the seed joins the set, every detached
        // neighbour is pulled in behind it, and the result reads as a
        // confident measurement of nothing. Seeding on a live class returned a
        // 209,173-node "island" before this check. The other two modes DEFINE
        // the island from the seeds themselves, so a live seed is the point.
        const detachedSeeds = seeds.filter(
          n => n.is_detached || n.name.startsWith('Detached '),
        );
        if (island_mode === 'detached' && detachedSeeds.length === 0) {
          return errorResult(
            new Error(
              `All ${formatNumber(seeds.length)} seed(s) are LIVE, not detached. In \`island_mode: "detached"\` a live seed drags the whole detached graph in behind it and reports a large island that means nothing.\n\n` +
                'Either seed on a detached class (e.g. "Detached HTMLDocument") or on ids from `memlab_detached_dom`, or — if you meant to close every door into a LIVE accumulator — pass `island_mode: "reachable"` (everything the seeds reach) or `"dominated"` (what they exclusively own).',
            ),
          );
        }
        const usedSeeds = island_mode === 'detached' ? detachedSeeds : seeds;
        const skippedLiveSeeds =
          island_mode === 'detached' ? seeds.length - detachedSeeds.length : 0;

        let islandCapped = false;
        let island: NodeIndexSet;
        let ownersInfo: ReturnType<typeof populationOwners> | null = null;
        if (island_mode === 'reachable') {
          const built = buildReachableIsland(
            snapshot,
            usedSeeds,
            max_island_nodes,
          );
          island = built.island;
          islandCapped = built.capped;
        } else if (island_mode === 'dominated') {
          island = buildDominatedIsland(snapshot, usedSeeds);
        } else if (island_mode === 'owners') {
          ownersInfo = populationOwners(snapshot, usedSeeds, max_owners);
          if (ownersInfo.owners.length === 0) {
            return errorResult(
              new Error(
                'None of the seeds has an application owner below the GC roots (every immediate dominator is a root, a seed or dev-only). Use `island_mode: "dominated"` instead.',
              ),
            );
          }
          island = buildDominatedIsland(snapshot, ownersInfo.owners);
        } else {
          island = buildIsland(snapshot, usedSeeds);
        }
        let islandSelf = 0;
        for (const i of island.indexes()) {
          islandSelf += snapshot.nodes.get(i)?.self_size ?? 0;
        }

        const devRoots = collectDevRoots(snapshot);
        const {doors, excluded, liveNodes} = findDoors(
          snapshot,
          island,
          devRoots,
        );

        const all = [...doors.values()].sort((a, b) => b.count - a.count);
        const appDoors = all.filter(d => !d.isBlink);
        const blinkDoors = all.filter(d => d.isBlink);
        const shown = include_blink === true ? all : appDoors;

        const lines: string[] = [
          '## Island doors',
          '',
          `Island (\`${island_mode}\`): **${formatNumber(island.size)} nodes / ${formatBytes(islandSelf)}** self, seeded from ${formatNumber(usedSeeds.length)} ${island_mode === 'detached' ? 'detached ' : ''}node(s)` +
            (skippedLiveSeeds > 0
              ? ` (${formatNumber(skippedLiveSeeds)} live seed(s) ignored)`
              : '') +
            '. ' +
            `Live graph walked: ${formatNumber(liveNodes)} nodes.`,
          '',
          ...(islandCapped
            ? [
                `> ⚠️ **The forward walk hit the ${formatNumber(max_island_nodes)}-node cap, so this is NOT a bounded island** and the door list below is incomplete. ` +
                  'That is usually the answer rather than a limit: the seeds reach back into the application, so "everything they reach" is most of the heap. ' +
                  'Narrow the seeds (the accumulator\'s VALUES rather than the accumulator), use `island_mode: "dominated"` for what they exclusively own, `island_mode: "owners"` for a live population of many instances, or raise `max_island_nodes` if you believe the structure really is that large.',
                '',
              ]
            : []),
          ...(ownersInfo != null
            ? [
                `**${formatNumber(usedSeeds.length)} seed(s) have ${formatNumber(ownersInfo.owners.length)} distinct owner(s)** (immediate dominators outside the population${ownersInfo.capped ? `; capped at ${formatNumber(max_owners)}` : ''}): ` +
                  [...ownersInfo.byClass]
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 6)
                    .map(([c, n]) => `\`${c}\` ×${formatNumber(n)}`)
                    .join(', ') +
                  '. The doors below are the references into those owners — close them and the population goes with them.',
                '',
              ]
            : []),
          ...(island_mode === 'dominated'
            ? [
                '_Dominator subtree: every path into this set goes through a seed, so the doors below are the references into the SEEDS themselves — "who holds this accumulator", not "what else touches its contents". Use `island_mode: "reachable"` for the second question._',
                '',
              ]
            : []),
          `**${formatNumber(appDoors.length)} application-side door(s)**` +
            (blinkDoors.length > 0
              ? ` and ${formatNumber(blinkDoors.length)} browser/V8-internal one(s) (\`include_blink: true\` to list).`
              : '.'),
          '',
        ];

        if (shown.length > 0) {
          lines.push(
            markdownTable(
              ['Holder', 'Edge', 'Into', 'Kind', 'Edges'],
              shown
                .slice(0, maxRows)
                .map(d => [
                  `\`${d.holderName.slice(0, 46)}\` ` +
                    d.holderIds.map(id => `@${id}`).join(', ') +
                    (d.count > d.holderIds.length ? ', …' : ''),
                  `\`${d.edgeName.slice(0, 34)}\``,
                  d.targetName.slice(0, 40),
                  d.isBlink ? 'internal' : 'app',
                  formatNumber(d.count),
                ]),
              new Set([4]),
            ),
            '',
          );
          if (shown.length > maxRows) {
            lines.push(
              `_${formatNumber(shown.length - maxRows)} more door(s) not shown — raise \`limit\`._`,
              '',
            );
          }
        }

        if (appDoors.length === 0) {
          lines.push(
            blinkDoors.length > 0
              ? '> **No application-side doors.** Every remaining reference is browser/V8 bookkeeping ' +
                  '(pass `include_blink: true` to list them). JavaScript cannot close these — the ' +
                  'browsing context itself has not been torn down. Confirm by driving several cycles: if the ' +
                  'population stays at one rather than growing, this is one lingering context, not an accumulating leak.'
              : excluded.devOnly > 0
                ? `> **Dev-only: no production door.** All ${formatNumber(excluded.devOnly)} crossing(s) into the island ` +
                  'come through a dev/automation root or a dev edge (React DEV `_owner`/`_debug*`, Fast Refresh, a ' +
                  'devtools module). The island does not exist in a production build — do not write a product fix for it.'
                : '> **No doors found at all**, which means the island is not reachable from the GC roots ' +
                  'through any strong non-dev edge. Before reading that as "already collectable", check the ' +
                  'exclusion counts below — a zero here is far more often a filter that is too aggressive than ' +
                  'a genuinely unreachable island.',
            '',
          );
        } else {
          lines.push(
            `> **A fix must close all ${formatNumber(appDoors.length)} application-side door(s).** ` +
              'Closing one and re-measuring will show no change while any other remains, which reads ' +
              'like "the fix does not work" rather than "the fix is incomplete". Re-run this tool after ' +
              'the fix and expect the app-side list to be empty.',
            '',
          );
        }

        lines.push(
          '### Crossings that were refused',
          '',
          markdownTable(
            ['Reason', 'Crossings', 'Why it does not retain'],
            [
              [
                'weak edge',
                formatNumber(excluded.weak),
                'weak references never keep an object alive',
              ],
              [
                'dev/automation root or dev edge',
                formatNumber(excluded.devOnly),
                'DevTools console, a11y cache, dev globals, React DEV edges (`_owner`, `_debug*`), Fast Refresh and dev-only modules are absent in production',
              ],
              [
                'WeakMap, key unreachable',
                formatNumber(excluded.deadKeyEphemeron),
                'the value dies with the key; V8 collects value→key cycles',
              ],
            ],
            new Set([1]),
          ),
          '',
          '_Ephemerons are followed when the key IS reachable — a live key genuinely retains its ' +
            'value, and refusing the edge outright would hide that door._',
        );

        return toolResult(lines.join('\n'));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

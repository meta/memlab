/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapEdge, IHeapNode, IHeapSnapshot} from '@memlab/core';
import memlabCore from '@memlab/core';
import {z} from 'zod';
import {
  fromResultParam,
  populationParam,
  resolveSavedNodeIds,
} from '../result-handles.js';
import {tickAnalysis} from '../analysis-budget.js';
import {isContext} from '../context-analysis.js';
import {getSnapshot, getSnapshotMetadata} from '../heap-state.js';
import {
  boundedDominatorRetainedSize,
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  toolResult,
  typenameOf,
} from '../utils.js';
import {matchesShape} from './unit-cost.js';
import {collectDevRoots} from './dev-artifacts.js';
import {classInstances} from './eval.js';

const {NumericSet} = memlabCore;

/**
 * Second-order collectability: what ELSE dies when this population goes away.
 *
 * The dominator-deduped figure is a floor by construction — it counts only what
 * the population exclusively dominates. An object reachable by two paths, both
 * of which run through the population, is dominated by neither member and so is
 * counted by neither, yet it becomes garbage the moment they do. On a graph with
 * shared substructure that is not a rounding error.
 *
 * Answering it properly means recomputing reachability, which is what this does:
 * a BFS from the GC roots with the population's edges removed, compared against
 * the same BFS with them present. It is O(N+E) twice rather than a dominator
 * pass, so it is affordable, but it is a real graph walk and not a heuristic.
 */
function scopeInfoOf(node: IHeapNode): IHeapNode | null {
  for (const e of node.references) {
    if (String(e.name_or_index) === 'scope_info') return e.toNode;
  }
  return null;
}

/**
 * The ScopeInfo `scope_of` names: the node itself when it is one, else the
 * scope of the context it is (or, for a closure, the context it closes over).
 */
function resolveScope(node: IHeapNode): IHeapNode | null {
  if (node.name === 'system / ScopeInfo') return node;
  let ctx: IHeapNode | null = node;
  if (node.type === 'closure') {
    ctx = null;
    for (const e of node.references) {
      if (String(e.name_or_index) === 'context') ctx = e.toNode;
    }
  }
  return ctx != null && isContext(ctx) ? scopeInfoOf(ctx) : null;
}

export function findRootIds(snapshot: IHeapSnapshot): number[] {
  const roots: number[] = [];
  snapshot.nodes.forEach(node => {
    if (roots.length > 0) return;
    if (node.type === 'synthetic' && node.name.includes('GC roots')) {
      roots.push(node.id);
    }
  });
  if (roots.length === 0) {
    // Fall back to every node V8 marks as unreachable-from-nothing: the first
    // node in a V8 snapshot is the root by convention.
    snapshot.nodes.forEach(node => {
      if (roots.length === 0) roots.push(node.id);
    });
  }
  return roots;
}

/**
 * Reachability marking uses a flat byte array indexed by node id, not a Set.
 * A Set of ids throws "Set maximum size exceeded" on a large server heap
 * (observed on a 9.9M-node Node.js capture), and the failure lands in the
 * middle of an otherwise-complete analysis. The array costs one byte per id
 * slot — tens of MB on the largest heaps that load at all — and cannot hit a
 * collection limit.
 */
function maxNodeId(snapshot: IHeapSnapshot): number {
  let max = 0;
  snapshot.nodes.forEach(node => {
    if (node.id > max) max = node.id;
  });
  return max;
}

/** One holder's reference, by the holder's id and the edge's name or index. */
export interface EdgeRef {
  from: number;
  name: string;
}

function reachableFrom(
  snapshot: IHeapSnapshot,
  rootIds: number[],
  removed: Uint8Array,
  maxId: number,
  skipEdge?: EdgeRef,
): Uint8Array {
  const seen = new Uint8Array(maxId + 1);
  const stack: number[] = [];
  for (const id of rootIds) {
    if (id > maxId || removed[id] === 1) continue;
    seen[id] = 1;
    stack.push(id);
  }
  while (stack.length > 0) {
    tickAnalysis();
    const id = stack.pop() as number;
    const node = snapshot.getNodeById(id);
    if (node == null) continue;
    for (const edge of node.references) {
      // A weak edge does not keep its target alive, so following it would
      // report objects as surviving that a real GC would collect.
      if (edge.type === 'weak') continue;
      if (
        skipEdge != null &&
        id === skipEdge.from &&
        String(edge.name_or_index) === skipEdge.name
      ) {
        continue;
      }
      const toId = edge.toNode.id;
      if (toId > maxId || removed[toId] === 1 || seen[toId] === 1) continue;
      seen[toId] = 1;
      stack.push(toId);
    }
  }
  return seen;
}

/**
 * Self bytes that become unreachable when every edge INTO `ids` is cut, the
 * nodes themselves included: what releasing those objects frees, however many
 * holders they have.
 */
export interface Reachability {
  roots: number[];
  maxId: number;
  before: Uint8Array;
}

/**
 * Everything reachable from the GC roots with nothing removed. One walk per
 * snapshot, shared by every `freedByReleasing` call against it.
 */
export function reachabilityOf(snapshot: IHeapSnapshot): Reachability {
  const maxId = maxNodeId(snapshot);
  const roots = findRootIds(snapshot);
  return {
    roots,
    maxId,
    before: reachableFrom(snapshot, roots, new Uint8Array(maxId + 1), maxId),
  };
}

export function freedByReleasing(
  snapshot: IHeapSnapshot,
  ids: readonly number[],
  reach: Reachability = reachabilityOf(snapshot),
): {bytes: number; nodes: number} {
  const {roots, maxId, before} = reach;
  const removed = new Uint8Array(maxId + 1);
  for (const id of ids) if (id <= maxId) removed[id] = 1;
  const after = reachableFrom(snapshot, roots, removed, maxId);
  let bytes = 0;
  let nodes = 0;
  for (let id = 0; id <= maxId; id++) {
    if (before[id] !== 1 || after[id] === 1) continue;
    nodes++;
    bytes += snapshot.getNodeById(id)?.self_size ?? 0;
  }
  return {bytes, nodes};
}

/**
 * Self bytes freed by releasing `ids` together with `devIds` that neither set
 * frees alone: what the population and the tooling roots hold between them
 * and nothing else does.
 */
export function heldOnlyWithTooling(
  snapshot: IHeapSnapshot,
  ids: readonly number[],
  devIds: readonly number[],
  reach: Reachability,
): number {
  const {roots, maxId, before} = reach;
  const walk = (cut: readonly number[]) => {
    const removed = new Uint8Array(maxId + 1);
    for (const id of cut) if (id <= maxId) removed[id] = 1;
    return reachableFrom(snapshot, roots, removed, maxId);
  };
  // 1 = not counted: it survives the joint cut, or one cut alone frees it.
  const skip = walk([...ids, ...devIds]);
  for (const cut of [ids, devIds]) {
    const after = walk(cut);
    for (let id = 0; id <= maxId; id++) if (after[id] !== 1) skip[id] = 1;
  }
  let bytes = 0;
  for (let id = 0; id <= maxId; id++) {
    if (before[id] === 1 && skip[id] !== 1) {
      bytes += snapshot.getNodeById(id)?.self_size ?? 0;
    }
  }
  return bytes;
}

/**
 * `{from, name}`, `"123.items"`, `"@123[3]"` or a retainer_trace-style
 * `"Registry @123 .items"`, as the holder id and the edge name; null when the
 * string names no edge.
 */
export function parseEdgeRef(
  spec: {from: number; name: string | number} | string,
): EdgeRef | null {
  if (typeof spec !== 'string') {
    return {from: spec.from, name: String(spec.name)};
  }
  // The holder is the LAST `@<id>` (a retainer-trace label can hold digits
  // and dots before it, as in a script URL), else a bare id at the start.
  const text = spec.trim();
  const m =
    /.*@(\d+)\s*(?:\.(.+)|\[([^\]]+)\])\s*$/.exec(text) ??
    /^(\d+)\s*(?:\.(.+)|\[([^\]]+)\])\s*$/.exec(text);
  if (m == null) return null;
  return {from: Number(m[1]), name: (m[2] ?? m[3]).trim()};
}

export interface EdgeCut {
  /** The holder's references with that name (normally one). */
  edges: IHeapEdge[];
  bytes: number;
  nodes: number;
  /** Targets of the cut edge(s) still reachable with them cut. */
  stillHeld: IHeapNode[];
  /** 1 = reachable from a GC root with the edge cut, by node id. */
  reachableAfter: Uint8Array;
}

/**
 * Self bytes and nodes that become unreachable from the GC roots when the one
 * reference `ref` names is cut, and which of its targets other references
 * keep alive. Null when the holder has no such reference.
 */
export function freedByCuttingEdge(
  snapshot: IHeapSnapshot,
  ref: EdgeRef,
  reach: Reachability = reachabilityOf(snapshot),
): EdgeCut | null {
  const holder = snapshot.getNodeById(ref.from);
  if (holder == null) return null;
  const edges = holder.references.filter(
    e => String(e.name_or_index) === ref.name,
  );
  if (edges.length === 0) return null;
  const {roots, maxId, before} = reach;
  const after = reachableFrom(
    snapshot,
    roots,
    new Uint8Array(maxId + 1),
    maxId,
    ref,
  );
  let bytes = 0;
  let nodes = 0;
  for (let id = 0; id <= maxId; id++) {
    if (before[id] !== 1 || after[id] === 1) continue;
    nodes++;
    bytes += snapshot.getNodeById(id)?.self_size ?? 0;
  }
  const stillHeld = edges
    .map(e => e.toNode)
    .filter(t => t.id <= maxId && after[t.id] === 1);
  return {edges, bytes, nodes, stillHeld, reachableAfter: after};
}

/** Whether `target` is on `node`'s dominator chain: `node` lives under it. */
function dominatedBy(node: IHeapNode, target: IHeapNode): boolean {
  let cur: IHeapNode | null = node.dominatorNode ?? null;
  for (let hops = 0; cur != null && hops < 10_000; hops++) {
    if (cur.id === target.id) return true;
    const next: IHeapNode | null = cur.dominatorNode ?? null;
    if (next == null || next.id === cur.id) return false;
    cur = next;
  }
  return false;
}

/**
 * The other strong references that keep `target` alive with the edge cut,
 * labelled `Class.edge` (at most `max`): their holder is still reachable from
 * a GC root, and is not part of `target`'s own subtree (a back-pointer).
 */
export function otherHolders(
  target: IHeapNode,
  ref: EdgeRef,
  reachableAfter: Uint8Array,
  max = 5,
): Array<{label: string; id: number}> {
  const out: Array<{label: string; id: number}> = [];
  for (const r of target.referrers) {
    if (r.type === 'weak' || r.type === 'shortcut') continue;
    const from = r.fromNode;
    if (from.id === ref.from && String(r.name_or_index) === ref.name) continue;
    if (from.id >= reachableAfter.length || reachableAfter[from.id] !== 1) {
      continue;
    }
    if (dominatedBy(from, target)) continue;
    out.push({label: holderLabel(from, r), id: from.id});
    if (out.length >= max) break;
  }
  return out;
}

function renderEdgeCut(
  snapshot: IHeapSnapshot,
  ref: EdgeRef,
  reach: Reachability,
): string {
  const holder = snapshot.getNodeById(ref.from);
  if (holder == null) {
    throw new Error(
      `@${ref.from} is not in the active snapshot. Node ids are per-capture — take the holder from a retainer trace on this snapshot.`,
    );
  }
  const cut = freedByCuttingEdge(snapshot, ref, reach);
  if (cut == null) {
    const names = holder.references
      .slice(0, 12)
      .map(e => `\`${String(e.name_or_index)}\``)
      .join(', ');
    throw new Error(
      `@${ref.from} \`${holder.name}\` has no reference named \`${ref.name}\`. Its references include: ${names}.`,
    );
  }
  const shown = /^\d+$/.test(ref.name) ? `[${ref.name}]` : `.${ref.name}`;
  const targets = cut.edges.map(
    e =>
      `\`${holder.name || `(${holder.type})`} @${holder.id}\` ${shown} → \`${e.toNode.name || `(${e.toNode.type})`} @${e.toNode.id}\` (${e.type}, retains ${formatBytes(e.toNode.retainedSize)})`,
  );
  const lines = [
    `## What if the edge @${ref.from} ${shown} were cut?`,
    '',
    ...targets.map(t => `- ${t}`),
    '',
  ];
  if (reach.before[holder.id] !== 1) {
    lines.push(
      `**Cutting it frees nothing**: the holder @${holder.id} is not reachable from a GC root itself, so this edge keeps nothing alive.`,
    );
    return lines.join('\n');
  }
  if (cut.edges.every(e => e.type === 'weak')) {
    lines.push(
      '**Cutting it frees nothing**: a weak reference does not keep its target alive.',
    );
    return lines.join('\n');
  }
  if (cut.stillHeld.length === 0) {
    lines.push(
      `**Sole door: cutting it frees ${formatBytes(cut.bytes)}** (${formatNumber(cut.nodes)} node(s) become unreachable; a reachability walk from ${formatNumber(reach.roots.length)} GC root(s)). Nothing else keeps the target reachable, so this edge is a sufficient fix on its own.`,
    );
    return lines.join('\n');
  }
  lines.push(
    cut.bytes > 0
      ? `**Co-held: cutting it frees only ${formatBytes(cut.bytes)}** (${formatNumber(cut.nodes)} node(s)).`
      : '**Co-held: cutting it frees 0 B.**',
  );
  for (const t of cut.stillHeld) {
    const others = otherHolders(t, ref, cut.reachableAfter);
    lines.push(
      '',
      `@${t.id} \`${t.name || `(${t.type})`}\` stays reachable through other references` +
        (others.length > 0
          ? `, e.g. ${others.map(o => `\`${o.label}\` (@${o.id})`).join(', ')}`
          : ' further up its retainer paths') +
        '. The hypothesis that this edge alone retains it is wrong; cut those too, or list every door with `memlab_island_doors({seed_node_ids: [' +
        t.id +
        ']})`.',
    );
  }
  return lines.join('\n');
}

const STRUCTURAL = new Set(['__proto__', 'map', 'constructor', 'prototype']);
const GENERIC_CONTAINERS = new Set(['Array', 'Object', 'Map', 'Set']);
const NOT_PAYLOAD_TYPES = new Set(['code', 'hidden', 'synthetic', 'native']);
/** A holder group this small is a cut someone can make (a cache, a console). */
const CUTTABLE_HOLDERS = 100;

interface CoHolder {
  label: string;
  holders: Set<number>;
  children: number;
  bytes: number;
}

function edgeLabel(e: IHeapEdge): string {
  const raw = String(e.name_or_index);
  return /^\d+$/.test(raw) ? '[i]' : `.${raw}`;
}

/** `Owner.field[i]` for a generic container, `Class.field` otherwise. */
function holderLabel(from: IHeapNode, e: IHeapEdge): string {
  if (GENERIC_CONTAINERS.has(from.name)) {
    for (const up of from.referrers) {
      if (up.type === 'weak' || up.type === 'shortcut') continue;
      const owner = up.fromNode;
      if (NOT_PAYLOAD_TYPES.has(owner.type) || owner.name.startsWith('(')) {
        continue;
      }
      return `${owner.name}${edgeLabel(up)}${edgeLabel(e)}`;
    }
  }
  return `${from.name || `(${from.type})`}${edgeLabel(e)}`;
}

/**
 * When a population points at far more than it frees, who else holds what it
 * points at: the referrers of its direct children that are not in it, grouped
 * by `holder.edge`, ranked by the bytes of the children they share.
 */
export function coHoldersOf(
  snapshot: IHeapSnapshot,
  ids: readonly number[],
  maxChildren = 200,
): {payload: number; groups: CoHolder[]} {
  const pop = new Set(ids);
  const children = new Map<number, IHeapNode>();
  for (const id of ids) {
    const n = snapshot.getNodeById(id);
    if (n == null) continue;
    for (const e of n.references) {
      if (e.type === 'weak' || e.type === 'shortcut') continue;
      if (STRUCTURAL.has(String(e.name_or_index))) continue;
      const c = e.toNode;
      if (c.id <= 3 || pop.has(c.id)) continue;
      if (NOT_PAYLOAD_TYPES.has(c.type) || c.name.startsWith('system /')) {
        continue;
      }
      children.set(c.id, c);
    }
  }
  const top = [...children.values()]
    .sort((a, b) => b.retainedSize - a.retainedSize)
    .slice(0, maxChildren);
  // A child, or anything a member dominates, goes with the population.
  const underPop = new Map<number, boolean>();
  const dominatedByPop = (n: IHeapNode): boolean => {
    const chain: number[] = [];
    let cur = n;
    let hit = false;
    for (;;) {
      const known = underPop.get(cur.id);
      if (known != null) {
        hit = known;
        break;
      }
      chain.push(cur.id);
      const d: IHeapNode | null = cur.dominatorNode ?? null;
      if (d == null || d.id === cur.id) break;
      if (pop.has(d.id)) {
        hit = true;
        break;
      }
      cur = d;
    }
    for (const id of chain) underPop.set(id, hit);
    return hit;
  };
  const ownedByPop = (n: IHeapNode): boolean =>
    children.has(n.id) || dominatedByPop(n);
  let payload = 0;
  const groups = new Map<string, CoHolder>();
  for (const c of top) {
    payload += c.retainedSize;
    const counted = new Set<string>();
    for (const r of c.referrers) {
      if (r.type === 'weak' || r.type === 'shortcut') continue;
      const from = r.fromNode;
      if (pop.has(from.id) || from.id === c.id || ownedByPop(from)) continue;
      if (NOT_PAYLOAD_TYPES.has(from.type) || from.name.startsWith('(')) {
        continue;
      }
      const label = holderLabel(from, r);
      let g = groups.get(label);
      if (g == null) {
        g = {label, holders: new Set(), children: 0, bytes: 0};
        groups.set(label, g);
      }
      g.holders.add(from.id);
      if (!counted.has(label)) {
        counted.add(label);
        g.children++;
        g.bytes += c.retainedSize;
      }
    }
  }
  return {
    payload,
    groups: [...groups.values()].sort((a, b) => b.bytes - a.bytes),
  };
}

export function registerWhatIf(server: McpServer): void {
  server.tool(
    'memlab_what_if',
    'If this set of objects were freed, how many bytes would actually come back? Reports the dominator-deduped retained size of a population — the bytes that go away when it does, with nothing double-counted and nothing counted that is also reachable another way.\n\n' +
      'This is the number every fix decision needs and the one that is easiest to get wrong by hand. Summing per-object retained sizes double-counts every nested object; quoting the class total counts memory that other live code still holds; quoting a container\'s retained size includes internals that survive. `memlab_detached_dom` already reports it for detached subtrees as "Owner Frees" — this makes the same question askable about any set.\n\n' +
      'Specify the population by ids, class name, property shape, or `scope_of` (every context of one function scope, which frees a whole scope chain). Or pass `edge` to cut a single reference: the bytes it frees, and whether it is the sole door to its target or co-held.',
    {
      node_ids: z
        .array(z.number())
        .optional()
        .describe(
          'Explicit node ids to free (from any tool that reports ids).',
        ),
      from_result: fromResultParam(),
      population: populationParam(),
      typename: z
        .string()
        .optional()
        .describe(
          'GraphQL `__typename` an instance must carry, e.g. "CIXLoggerOutput". On a normalised Relay/Apollo store this is the real class name — `class_name` there is a bare `Object` matching everything. Matches `helpers.byTypename`.',
        ),
      class_name: z
        .string()
        .optional()
        .describe('Free every instance of this class (exact name match).'),
      shape: z
        .array(z.string())
        .optional()
        .describe(
          'Free every object carrying ALL of these properties — the usable selector on a minified heap.',
        ),
      scope_of: z
        .number()
        .optional()
        .describe(
          'Free every context of one function scope: a context id (a chain head from `memlab_scope_chains`), a closure id (its context), or a `system / ScopeInfo` id. Frees whole same-scope chains, every call of that function that is still held.',
        ),
      edge: z
        .union([
          z.object({
            from: z.number().describe('The holder node id.'),
            name: z
              .union([z.string(), z.number()])
              .describe('The edge name, or the element index.'),
          }),
          z.string(),
        ])
        .optional()
        .describe(
          'Cut ONE reference instead of freeing objects: `{from: 123, name: "items"}`, or `"123.items"`, `"@123[3]"`, `"Registry @123 .items"` as a retainer trace prints it. Reports the bytes that become unreachable (a reachability walk from the GC roots) and whether the edge is the sole door to its target or co-held by other references, naming them. Use it to check that a hypothesised root cause actually frees the memory.',
        ),
      breakdown: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Also report what the freed bytes consist of, grouped by the class of the dominated nodes (default true). Answers "am I freeing the records, or the data they point at?".',
        ),
      limit: z
        .number()
        .optional()
        .default(12)
        .describe('Rows in the breakdown table (default 12).'),
      cascade: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Also compute the SECOND-ORDER effect: objects that become unreachable because the population was their last live referrer, even though no member dominated them. Recomputes reachability from the GC roots with the population removed (two O(N+E) walks — seconds on a multi-million-node heap, not instant). Off by default because the dominator figure alone is the conservative answer.',
        ),
    },
    async ({
      node_ids: listedIds,
      from_result: fromResult,
      population: savedPopulation,
      class_name,
      typename,
      shape,
      scope_of,
      breakdown,
      limit,
      cascade,
      edge,
    }) => {
      try {
        const snapshot = getSnapshot();
        const from_result = fromResult ?? savedPopulation;
        if (edge != null) {
          if (
            (listedIds?.length ?? 0) > 0 ||
            from_result != null ||
            class_name != null ||
            typename != null ||
            (shape?.length ?? 0) > 0 ||
            scope_of != null
          ) {
            return errorResult(
              new Error(
                'Pass edge on its own: it cuts one reference, while the other selectors free a population.',
              ),
            );
          }
          const ref = parseEdgeRef(edge);
          if (ref == null) {
            return errorResult(
              new Error(
                `Could not read an edge from "${String(edge)}": pass {from, name}, "123.items", "@123[3]" or "Registry @123 .items".`,
              ),
            );
          }
          return toolResult(
            renderEdgeCut(snapshot, ref, reachabilityOf(snapshot)),
          );
        }
        if (
          (fromResult != null && savedPopulation != null) ||
          (from_result != null && listedIds != null && listedIds.length > 0)
        ) {
          return errorResult(
            new Error('Pass one of node_ids, from_result or population.'),
          );
        }
        const node_ids =
          from_result != null ? resolveSavedNodeIds(from_result) : listedIds;
        const selectors = [
          node_ids != null && node_ids.length > 0,
          class_name != null,
          typename != null,
          shape != null && shape.length > 0,
          scope_of != null,
        ].filter(Boolean).length;
        if (selectors === 0) {
          return errorResult(
            new Error(
              'Pass node_ids (or from_result), class_name, typename, shape or scope_of to select what to free, or edge to cut one reference.',
            ),
          );
        }
        if (selectors > 1) {
          return errorResult(
            new Error(
              'Pass exactly one of node_ids / class_name / typename / shape / scope_of — combining them would make the reported population ambiguous.',
            ),
          );
        }

        const ids: number[] = [];
        let scopeLabel: string | null = null;
        if (scope_of != null) {
          const start = snapshot.getNodeById(scope_of);
          const scope = start != null ? resolveScope(start) : null;
          if (scope == null) {
            return errorResult(
              new Error(
                `@${scope_of} is not a context, a closure or a ScopeInfo in the active snapshot. Node ids are per-capture — take a head from \`memlab_scope_chains\` on this snapshot.`,
              ),
            );
          }
          snapshot.nodes.forEach(node => {
            if (isContext(node) && scopeInfoOf(node)?.id === scope.id) {
              ids.push(node.id);
            }
          });
          scopeLabel = `every context of scope \`@${scope.id}\` (${formatNumber(ids.length)} context(s))`;
        } else if (node_ids != null && node_ids.length > 0) {
          for (const id of node_ids) {
            if (snapshot.getNodeById(id) != null) ids.push(id);
          }
          if (ids.length === 0) {
            return errorResult(
              new Error(
                'None of those ids exist in the active snapshot. Node ids are per-capture — check the handle with memlab_snapshots.',
              ),
            );
          }
        } else {
          const named: IHeapNode[] = [];
          snapshot.nodes.forEach(node => {
            if (node.id <= 3) return;
            if (class_name != null) {
              if (node.name === class_name) named.push(node);
              return;
            } else if (typename != null) {
              if (typenameOf(node) !== typename) return;
            } else if (shape != null && !matchesShape(node, shape)) {
              return;
            }
            ids.push(node.id);
          });
          if (class_name != null) {
            for (const n of classInstances(named, class_name)) ids.push(n.id);
          }
        }

        if (ids.length === 0) {
          return toolResult(
            `Nothing matched, so there is nothing to free. Check the class name with \`memlab_class_histogram\` or the shape with \`memlab_shape_histogram\`.`,
          );
        }

        const idSet = new NumericSet(ids);
        const {retained, exact} = boundedDominatorRetainedSize(idSet, snapshot);
        const meta = getSnapshotMetadata();
        const heapTotal = meta?.totalSize ?? 0;
        const share = heapTotal > 0 ? (retained / heapTotal) * 100 : 0;

        let selfTotal = 0;
        for (const id of ids) {
          selfTotal += snapshot.getNodeById(id)?.self_size ?? 0;
        }

        const label =
          scopeLabel != null
            ? scopeLabel
            : class_name != null
              ? `class \`${class_name}\``
              : typename != null
                ? `typename \`${typename}\``
                : shape != null
                  ? `shape \`{${shape.join(', ')}}\``
                  : `${formatNumber(ids.length)} explicit id(s)`;

        const lines: string[] = [
          `## What if ${label} were freed?`,
          '',
          `**${formatBytes(retained)} would be reclaimed**${exact ? '' : ' (upper bound — the dominator walk hit its depth cap)'}` +
            `${heapTotal > 0 ? `, ${share.toFixed(1)}% of the ${formatBytes(heapTotal)} heap` : ''}.`,
          '',
          `- Population: ${formatNumber(ids.length)} object(s)`,
          `- Their own bytes (self size): ${formatBytes(selfTotal)}`,
          `- Everything they exclusively dominate: ${formatBytes(retained)}`,
          '',
          retained > selfTotal * 2
            ? `Most of the win is in what these objects HOLD, not in the objects themselves (${formatBytes(retained - selfTotal)} of the total). Freeing them is worth it only if nothing else references that payload — which is exactly what dominator-deduped means, so this figure already accounts for it.`
            : "Nearly all of the win is the objects' own bytes; they hold little exclusively.",
        ];

        if (breakdown) {
          // What the reclaimed bytes actually consist of. "Freeing 26 MB" reads
          // very differently once you know 90% of it is one payload class.
          const byClass = new Map<string, {count: number; bytes: number}>();
          const seen = new Set<number>();
          for (const id of ids) {
            const start = snapshot.getNodeById(id);
            if (start == null) continue;
            const stack: IHeapNode[] = [start];
            while (stack.length > 0) {
              const n = stack.pop() as IHeapNode;
              if (seen.has(n.id)) continue;
              seen.add(n.id);
              const key = `${n.name} (${n.type})`;
              const e = byClass.get(key) ?? {count: 0, bytes: 0};
              e.count++;
              e.bytes += n.self_size;
              byClass.set(key, e);
              for (const edge of n.references) {
                const child = edge.toNode;
                if (
                  child.id > 3 &&
                  !seen.has(child.id) &&
                  child.dominatorNode?.id === n.id
                ) {
                  stack.push(child);
                }
              }
            }
          }
          const rows = [...byClass.entries()]
            .sort((a, b) => b[1].bytes - a[1].bytes)
            .slice(0, limit)
            .map(([name, e]) => [
              name.length > 50 ? name.slice(0, 47) + '…' : name,
              formatNumber(e.count),
              formatBytes(e.bytes),
            ]);
          lines.push(
            '',
            '### What the reclaimed bytes are',
            '',
            markdownTable(
              ['Class', 'Nodes', 'Self size'],
              rows,
              new Set([1, 2]),
            ),
          );
        }

        if (cascade) {
          const maxId = maxNodeId(snapshot);
          const removed = new Uint8Array(maxId + 1);
          for (const id of ids) if (id <= maxId) removed[id] = 1;
          const none = new Uint8Array(maxId + 1);
          const roots = findRootIds(snapshot);
          const before = reachableFrom(snapshot, roots, none, maxId);
          const after = reachableFrom(snapshot, roots, removed, maxId);
          let cascadeBytes = 0;
          let cascadeNodes = 0;
          for (let id = 0; id <= maxId; id++) {
            if (before[id] !== 1) continue;
            // The population's own bytes are already counted; this walk is
            // about what ELSE dies with it.
            if (after[id] === 1 || removed[id] === 1) continue;
            cascadeNodes++;
            cascadeBytes += snapshot.getNodeById(id)?.self_size ?? 0;
          }
          // The dominator figure splits into the population's own bytes plus
          // what it exclusively dominates. Only the second part is comparable
          // to the cascade walk, which excludes the population itself.
          const dominatedNonSelf = Math.max(0, retained - selfTotal);
          const extra = cascadeBytes - dominatedNonSelf;
          const totalFreed = selfTotal + cascadeBytes;
          lines.push(
            '',
            '### Second-order effect (cascade)',
            '',
            `Recomputing reachability from ${formatNumber(roots.length)} GC root(s) with this population removed: **${formatNumber(cascadeNodes)} node(s) outside the population / ${formatBytes(cascadeBytes)} become unreachable**, against ${formatBytes(dominatedNonSelf)} that the population exclusively dominates.`,
            '',
            extra > 0
              ? `**${formatBytes(extra)} of that is second-order** — objects no member dominated (they were reachable by several paths, all of which ran through the population) but which nothing else keeps alive. Total freed including the population's own ${formatBytes(selfTotal)}: **${formatBytes(totalFreed)}**, against the ${formatBytes(retained)} dominator figure.`
              : extra === 0
                ? 'No second-order effect: the exclusively-dominated set is exactly what becomes unreachable.'
                : `The cascade walk found ${formatBytes(-extra)} LESS than the dominator figure claims is exclusively dominated. That is a discrepancy, not a saving — it means part of the dominated set stays reachable in this walk, most likely through an edge type the walk skips (weak) or a root the walk did not start from (${formatNumber(roots.length)} found). Trust the dominator figure and treat this cascade run as inconclusive.`,
            '',
            '_Reachability only. It does not model finalizers, and it treats weak edges as non-retaining (which is correct for collectability but means a WeakMap value shown as freed is freed only if its key also dies)._',
          );
        }

        const co = coHoldersOf(snapshot, ids);
        if (co.payload >= 64 * 1024 && retained < 0.1 * co.payload) {
          const top = co.groups.slice(0, 3);
          const cuttable = top.filter(g => g.holders.size <= CUTTABLE_HOLDERS);
          const devIds = [...collectDevRoots(snapshot).byId.keys()];
          const reach =
            cuttable.length > 0 || devIds.length > 0
              ? reachabilityOf(snapshot)
              : null;
          const joint =
            reach != null && cuttable.length > 0
              ? freedByReleasing(
                  snapshot,
                  [...ids, ...cuttable.flatMap(g => [...g.holders])],
                  reach,
                )
              : null;
          const toolingOnly =
            reach != null && devIds.length > 0
              ? heldOnlyWithTooling(snapshot, ids, devIds, reach)
              : 0;
          lines.push(
            '',
            '### Why so little comes back',
            '',
            `The population points at **${formatBytes(co.payload)}** (the retained size of its largest direct children) but frees ${formatBytes(retained)}: other objects hold the same children. Do not write "frees 0 B" or "pins ${formatBytes(co.payload)}" from either number alone.`,
            '',
            top.length > 0
              ? markdownTable(
                  [
                    'Other holder (class.edge)',
                    'Holders',
                    'Children co-held',
                    'Their retained',
                  ],
                  top.map(g => [
                    g.label.length > 60 ? `${g.label.slice(0, 57)}…` : g.label,
                    formatNumber(g.holders.size),
                    formatNumber(g.children),
                    formatBytes(g.bytes),
                  ]),
                  new Set([1, 2, 3]),
                )
              : '_No other holder found among the direct children: the bytes are held further down._',
            '',
            joint != null
              ? `**Cutting the population and the ${cuttable.length} small holder group(s) above together frees ${formatBytes(joint.bytes)}** (${formatNumber(joint.nodes)} nodes, a reachability walk). That joint cut is the fix to size.`
              : top.length > 0
                ? `Every holder group above has more than ${CUTTABLE_HOLDERS} holders, so no single joint cut is measured: the children are shared widely, not pinned by one owner.`
                : '',
            ...(toolingOnly >= 64 * 1024
              ? [
                  `Releasing the DevTools / automation roots with the population frees another ${formatBytes(toolingOnly)} that neither frees alone: that is held only by the population and tooling a production page would not have.`,
                ]
              : []),
          );
        }

        lines.push(
          '',
          '_Counts only what this population EXCLUSIVELY dominates: anything also reachable from elsewhere stays and is not included. Second-order effects — objects that become collectable because a freed one was their last referrer without dominating them — are not in this figure, so treat it as a floor; pass `cascade: true` to measure them._',
        );
        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

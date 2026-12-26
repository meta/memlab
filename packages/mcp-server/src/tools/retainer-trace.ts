/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {moduleHeadOf, RAW_PATH_DESCRIPTION} from '../module-labels.js';
import {closurePosition, originalClosureName} from '../source-position.js';
import {sourceOfNode} from './module-attribution.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapNode, IHeapEdge, IHeapSnapshot} from '@memlab/core';
import {realmNotice} from '../realm-tags.js';
import {z} from 'zod';
import {
  edgeStrengthTag,
  nonStrongEdgeKind,
  retainerTree,
  strongRetainerPath,
  type RetainerBranch,
  type RetainerTree,
  type StrongPathStep,
} from '../node-distance.js';
import {fixPatternPointer, pathFixPattern} from '../fix-knowledge.js';
import {nodeRef, structuredResult} from '../structured.js';
import {populationParam, resolveSavedNodeIds} from '../result-handles.js';
import {getSnapshot, isTerse} from '../heap-state.js';
import {
  classifyRetainerRoot,
  formatBytes,
  formatNumber,
  formatNodeInline,
  pathNodeName,
  truncateNodeName,
  capPathMiddle,
  collapsePeriodicRuns,
  collapseRepeatedRuns,
  formatRetainerTree,
  isNodeWorthInspecting,
  instrumentationRetainerNote,
  errorResult,
  toolResult,
  capEdgeName,
  parseEphemeronEdge,
  ephemeronCaveat,
} from '../utils.js';
import type {EphemeronEdge, RetainerTreeStep} from '../utils.js';
import {
  firstDevHop,
  formatProductionPath,
  DEV_SHORTEST_LABEL,
  shortestPathAvoidingDevEdges,
  shortestPathDevHop,
} from '../dev-edges.js';
import {noteRecord, recordLabel, recordPath} from '../session-record.js';

// async/await desugars to a repeating retainer ladder: each suspended `await`
// frame is a `Promise → system / Context → Generator` triplet, and a deep async
// stack repeats it dozens of times with identical retained sizes. Folding the
// run keeps the signal (how much it retains) without the noise (Feedback round 5
// §10). We only fold runs of 3+ so a lone closure `system / Context` — which is
// frequently the actual leak owner — stays visible.
const ASYNC_CONTINUATION_NAMES = new Set([
  'Promise',
  'system / Context',
  'Generator',
  'AsyncGenerator',
  'AsyncGeneratorFunction',
  'AsyncFunction',
]);

function isAsyncContinuationFrame(node: IHeapNode): boolean {
  return ASYNC_CONTINUATION_NAMES.has(node.name);
}

/**
 * How many DISTINCT references could be keeping this node alive, beyond the one
 * path the trace shows.
 *
 * `retainer_trace` returns a single shortest path, and a reader reasonably takes
 * it for "the reason" the object is alive. For anything in a detached island
 * that is usually wrong: several independent holders exist, the shortest is
 * whichever happens to sit nearest a GC root, and a fix aimed at it frees
 * nothing while the others remain.
 *
 * Deliberately cheap — referrers only, no reachability pass — because it runs on
 * every trace. Within that budget it over-counts: a referrer that is itself
 * unreachable still counts here.
 *
 * The one direction it can UNDER-count is the ephemeron. A `part of key -> value
 * pair in WeakMap` edge retains only while the KEY is reachable, and deciding
 * that needs the reachability pass this function is defined not to do — so
 * ephemerons are counted separately and reported separately, rather than folded
 * into a number the caller would read as "definite holders". `memlab_island_doors`
 * runs the fixpoint that resolves them; the point of this count is to send the
 * caller there.
 */
function countIndependentHolders(node: IHeapNode): {
  strong: number;
  ephemeron: number;
} {
  const targetIsDetached =
    node.is_detached || node.name.startsWith('Detached ');
  let strong = 0;
  let ephemeron = 0;
  for (const edge of node.referrers) {
    const from = edge.fromNode;
    if (from == null || from.id <= 3) continue;
    if (edge.type === 'weak') continue;
    // Other members of the same detached island are wreckage, not holders.
    if (
      targetIsDetached &&
      (from.is_detached || from.name.startsWith('Detached '))
    ) {
      continue;
    }
    if (parseEphemeronEdge(String(edge.name_or_index)) != null) {
      ephemeron++;
      continue;
    }
    strong++;
  }
  return {strong, ephemeron};
}

/** Variables listed for a traced scope (`system / Context`). */
const CONTEXT_VARS_SHOWN = 5;

/**
 * A scope's variables by what each retains, largest first. A trace that ends
 * at a module or closure scope names the scope, not which of its variables
 * holds the memory; this names it without a closure_inspection call.
 */
export function contextVariables(
  node: IHeapNode,
  limit = CONTEXT_VARS_SHOWN,
): Array<{name: string; node: IHeapNode}> {
  if (node.name !== 'system / Context') return [];
  const vars: Array<{name: string; node: IHeapNode}> = [];
  node.forEachReference(e => {
    if (e.type !== 'context') return;
    vars.push({name: String(e.name_or_index), node: e.toNode});
  });
  return vars
    .sort((a, b) => b.node.retainedSize - a.node.retainedSize)
    .slice(0, limit);
}

/** One step of a displayed path; `edgeName` is the edge to the NEXT step. */
interface PathStep {
  node: IHeapNode;
  edgeName?: string | number;
  edgeType?: string;
}

/** A hop of the compact trace: a node and the edges into it, joined. */
export interface CompactHop {
  node: IHeapNode;
  /** `.registry`, `.items[3]`, … ('' for the first hop, or internal only). */
  via: string;
  /** `via` for the path line: each edge name past 40 characters clipped. */
  viaShown: string;
  /** The last named edge into it is a closure variable. */
  viaClosure: boolean;
}

const COMPACT_SKIP_TYPES = new Set([
  'synthetic',
  'hidden',
  'code',
  'array',
  'number',
]);

/**
 * Whether a path node means something to the app: not a synthetic root, not
 * a `system / …` or `(…)` V8 internal, not V8 storage (`array`, `hidden`,
 * `code`), and not a plain `Array` whose index the next hop already names.
 */
export function isAppMeaningful(node: IHeapNode): boolean {
  if (node.id <= 3 || COMPACT_SKIP_TYPES.has(node.type)) return false;
  const name = node.name;
  return !(
    name.startsWith('system /') ||
    /^\(.*\)$/.test(name) ||
    name === 'Array'
  );
}

/**
 * Whether the app can cut a reference held by this node: an app-meaningful
 * node or a plain `Array`, but no root, `system / …` node or V8 storage.
 */
function isCuttableHolder(node: IHeapNode): boolean {
  return isAppMeaningful(node) || (node.name === 'Array' && node.id > 3);
}

/** The type of the `from → to` edge named `name`, when the path lost it. */
function edgeTypeOf(
  from: IHeapNode,
  to: IHeapNode,
  name: string | number,
): string | undefined {
  let type: string | undefined;
  from.forEachReference(e => {
    if (e.toNode.id === to.id && String(e.name_or_index) === String(name)) {
      type = e.type;
      return {stop: true};
    }
  });
  return type;
}

/**
 * The app-meaningful nodes of a root-first path, each with the edges into
 * it from the previous kept node joined (`.items[3]`); V8 storage edges
 * (`elements`, `table`, `context`, …) are dropped from the label. The target
 * is always kept and, when nothing else is, so is the nearest holder above it
 * that the app could cut; a root, `system / …` or V8-storage holder is not.
 */
export function compactRetainerHops(steps: readonly PathStep[]): CompactHop[] {
  const last = steps.length - 1;
  if (last < 0) return [];
  const keep = steps.map((st, i) => i === last || isAppMeaningful(st.node));
  if (keep.filter(Boolean).length === 1) {
    for (let i = last - 1; i >= 0; i--) {
      if (isCuttableHolder(steps[i].node)) {
        keep[i] = true;
        break;
      }
    }
  }
  const out: CompactHop[] = [];
  let via = '';
  let viaShown = '';
  let viaClosure = false;
  for (let i = 0; i <= last; i++) {
    if (keep[i]) {
      out.push({
        node: steps[i].node,
        via: out.length > 0 ? via : '',
        viaShown: out.length > 0 ? viaShown : '',
        viaClosure,
      });
      via = '';
      viaShown = '';
      viaClosure = false;
    }
    const st = steps[i];
    if (i === last || st.edgeName == null) continue;
    const name = String(st.edgeName);
    const type =
      st.edgeType ?? edgeTypeOf(st.node, steps[i + 1].node, st.edgeName);
    if (type === 'internal' || type === 'hidden' || type === 'weak') {
      const tag = edgeStrengthTag(type, name);
      if (tag !== '') viaShown += viaShown === '' ? tag : ` ${tag}`;
      continue;
    }
    const shown = capEdgeName(name);
    if (type === 'element' || /^\d+$/.test(name)) {
      via += `[${name}]`;
      viaShown += `[${shown}]`;
    } else {
      via += `.${name}`;
      viaShown += `.${shown}`;
      viaClosure = type === 'context';
    }
  }
  return out;
}

function compactNodeName(n: IHeapNode): string {
  const name =
    n.name === ''
      ? `(anonymous ${n.type})`
      : pathNodeName(n.name, n.type, n.self_size, 40);
  const original = originalClosureName(n);
  return original != null ? `${name} (${original})` : name;
}

/** `Window @5 .registry → Registry @9 .items[3] → Foo @123`. */
export function formatCompactHops(hops: readonly CompactHop[]): string {
  return hops
    .map(
      (h, i) =>
        (i > 0 ? `${h.viaShown || '(internal)'} → ` : '') +
        `${compactNodeName(h.node)} @${h.node.id}`,
    )
    .join(' ');
}

/**
 * The hop whose incoming edge a fix cuts: the nearest NAMED edge toward the
 * target. An internal hop (a typed array's buffer, a buffer's backing store)
 * is not one the app can cut.
 */
export function cutHopIndex(hops: readonly CompactHop[]): number {
  let k = hops.length - 1;
  while (k > 1 && hops[k].via === '') k--;
  return k;
}

/**
 * One sentence naming the holder and the edge to cut, in the style of
 * `memlab_island_doors`' door summary. `otherHolders` counts the other
 * references to the node whose edge is cut (`hops[cutHopIndex(hops)]`).
 */
export function retainerFixSentence(
  hops: readonly CompactHop[],
  opts: {otherHolders?: number; devOnly?: boolean} = {},
): string {
  const target = hops[hops.length - 1]?.node;
  if (target == null) return '';
  const what = `@${target.id} \`${compactNodeName(target)}\` (${formatBytes(target.retainedSize)} retained)`;
  if (opts.devOnly) {
    return `> **Dev-only: no production fix.** Every path to ${what} runs through a dev edge, so a production build does not retain it.`;
  }
  if (hops.length < 2) {
    return `> **No holder on this path.** ${what} hangs directly off a root.`;
  }
  const k = cutHopIndex(hops);
  const held = hops[k].node;
  const holder = hops[k - 1].node;
  const {via, viaClosure} = hops[k];
  const holderName = compactNodeName(holder);
  const through =
    k < hops.length - 1
      ? `@${hops[k].node.id} \`${compactNodeName(hops[k].node)}\`, which keeps `
      : '';
  const cut = via
    ? viaClosure
      ? `closure variable \`${(via.split('.').pop() ?? via).replace(/\[.*$/, '')}\` of \`${holderName}\` @${holder.id}`
      : `\`${holderName}${via}\` (@${holder.id})`
    : `the internal reference from \`${holderName}\` @${holder.id} (\`expand: true\` shows it)`;
  const others =
    (opts.otherHolders ?? 0) > 0
      ? ` This is one of ${formatNumber((opts.otherHolders ?? 0) + 1)} references to @${held.id}: close the others too (\`memlab_island_doors({seed_node_ids: [${held.id}]})\` lists them).`
      : '';
  return `> **Fix: cut ${cut}.** It holds ${through}${what}; delete that entry or clear the reference once the object is no longer needed.${others}`;
}

/** The edge label followed by its `[weak]` / `[ephemeron key=@id]` tag. */
function taggedEdge(
  name: string | undefined,
  type: string | undefined,
): string | undefined {
  if (name == null) return name;
  const tag = edgeStrengthTag(type, name);
  return tag !== '' ? `${name} ${tag}` : name;
}

/**
 * A production path's steps as trace items. The cut graph names a weak edge
 * `name (weak)` for its own printers; here the edge type carries it, and the
 * trace adds `[weak]` itself, so the suffix is dropped.
 */
export function productionPathItems(
  steps: ReadonlyArray<{node: IHeapNode; edgeName: string; edgeType?: string}>,
): PathStep[] {
  return steps.map((st, i) => ({
    node: st.node,
    ...(i < steps.length - 1
      ? {
          edgeName:
            st.edgeType === 'weak'
              ? st.edgeName.replace(/ \(weak\)$/, '')
              : st.edgeName,
          edgeType: st.edgeType,
        }
      : {}),
  }));
}

/** memlab's shortest path to `node` (the `pathEdge` chain), root first. */
export function pathEdgeSteps(node: IHeapNode): PathStep[] {
  const visited = new Set<number>([node.id]);
  const steps: PathStep[] = [{node}];
  let cur: IHeapNode = node;
  while (cur.hasPathEdge) {
    const edge: IHeapEdge | null = cur.pathEdge;
    if (!edge) break;
    const fromNode: IHeapNode = edge.fromNode;
    if (visited.has(fromNode.id)) break;
    visited.add(fromNode.id);
    steps.push({
      node: fromNode,
      edgeName: edge.name_or_index,
      edgeType: edge.type,
    });
    cur = fromNode;
  }
  return steps.reverse();
}

/** The WeakMap key→value hop nearest the target end of a path. */
function lastEphemeron(steps: readonly PathStep[]): EphemeronEdge | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const eph = parseEphemeronEdge(
      steps[i].edgeName != null ? String(steps[i].edgeName) : null,
    );
    if (eph != null) return eph;
  }
  return null;
}

/** `formatProductionPath`, with the unnamed synthetic root called `root`. */
function rootedPath(steps: Array<{node: IHeapNode; edgeName: string}>): string {
  const text = formatProductionPath(steps);
  return steps[0]?.node.name === '' ? `root${text}` : text;
}

function strongPathDevHop(
  snapshot: IHeapSnapshot,
  path: readonly StrongPathStep[],
) {
  return firstDevHop(
    snapshot,
    path
      .map(st => st.edge)
      .filter((e): e is IHeapEdge => e != null)
      .reverse(),
  );
}

const NO_STRONG_PRODUCTION_PATH = 'No strong path avoids DEV edges.';

/** Nesting of "key alive because" traces when a key is itself an ephemeron value. */
const KEY_TRACE_DEPTH = 3;

/**
 * Why the key of a WeakMap entry is alive: its strong path or, when it too
 * hangs off an ephemeron, the same explanation for that key, nested.
 */
function ephemeronKeyLines(
  snapshot: IHeapSnapshot,
  eph: EphemeronEdge,
  excludeDev: boolean,
  depth = 0,
  seen = new Set<number>(),
): string[] {
  const pad = '  '.repeat(depth);
  const name = eph.keyName !== '' ? ` \`${eph.keyName}\`` : '';
  const head = `${pad}retained only via ephemeron; key @${eph.keyId}${name} alive because:`;
  const key = snapshot.getNodeById(eph.keyId);
  if (key == null) return [head, `${pad}  the key is not in this snapshot.`];
  seen.add(key.id);
  const strong = strongRetainerPath(snapshot, key);
  if (strong != null) {
    const devHop = strongPathDevHop(snapshot, strong);
    const production =
      devHop != null && excludeDev
        ? shortestPathAvoidingDevEdges(snapshot, key, true)
        : null;
    if (production?.kind === 'found') {
      return [
        head,
        `${pad}  ${rootedPath(production.steps)} (strong path with DEV edges removed)`,
      ];
    }
    const keyPath = rootedPath(
      strong.map(st => ({
        node: st.node,
        edgeName: String(st.edge?.name_or_index ?? ''),
      })),
    );
    const caveat =
      devHop == null
        ? ''
        : ` (DEV edge \`.${devHop.edgeName}\`${production != null ? `; ${NO_STRONG_PRODUCTION_PATH}` : ''})`;
    return [head, `${pad}  ${keyPath}${caveat}`];
  }
  const chain = pathEdgeSteps(key);
  const inner = lastEphemeron(chain);
  if (inner != null && depth + 1 < KEY_TRACE_DEPTH && !seen.has(inner.keyId)) {
    return [
      head,
      ...ephemeronKeyLines(snapshot, inner, excludeDev, depth + 1, seen),
    ];
  }
  if (chain.length <= 1) {
    return [
      head,
      `${pad}  nothing retains the key, so the entry is collectable.`,
    ];
  }
  return [
    head,
    `${pad}  no strong path; shortest path: ${rootedPath(
      chain.map(st => ({
        node: st.node,
        edgeName: taggedEdge(
          st.edgeName != null ? String(st.edgeName) : '',
          st.edgeType,
        ) as string,
      })),
    )}`,
  ];
}

function ephemeronHolderWarning(
  node: IHeapNode,
  shownKeyId: number,
): string | null {
  const otherKeys = new Set<number>();
  for (const edge of node.referrers) {
    const keyId = parseEphemeronEdge(String(edge.name_or_index))?.keyId;
    if (keyId != null && keyId !== shownKeyId) otherKeys.add(keyId);
  }
  const {strong} = countIndependentHolders(node);
  if (otherKeys.size === 0 && strong === 0) return null;
  return `⚠ **Other possible holders of @${node.id}:** ${[
    ...(strong > 0
      ? [`${formatNumber(strong)} direct strong reference(s)`]
      : []),
    ...(otherKeys.size > 0
      ? [`WeakMap entries with ${formatNumber(otherKeys.size)} other key(s)`]
      : []),
  ].join(
    ' and ',
  )}. Check their reachability before writing a fix: \`memlab_island_doors({seed_node_ids: [${node.id}]})\`.`;
}

function branchData(b: RetainerBranch): Record<string, unknown> {
  return {
    edge: b.edgeName,
    edge_type: b.edgeType,
    node: nodeRef(b.node),
    distance: b.distance,
    ...(b.joins ? {joins: true} : {}),
    ...(b.heldBy != null ? {held_by: b.heldBy.id} : {}),
    retainers: b.retainers.map(branchData),
  };
}

function nodeLabel(n: IHeapNode): string {
  return `@${n.id} ${pathNodeName(n.name, n.type, n.self_size, 60)} (${n.type})`;
}

/** Branches a limit stopped before they reached a root. */
function countTruncated(branches: RetainerBranch[]): number {
  let n = 0;
  for (const b of branches) {
    if (b.truncated) n++;
    n += countTruncated(b.retainers);
  }
  return n;
}

function treeHeadline(tree: RetainerTree): string {
  const truncated = countTruncated(tree.branches);
  const cut =
    truncated > 0
      ? `${formatNumber(truncated)} branch(es) below were cut short by a limit before reaching a root (marked "not followed further"); raise the limit named at the end to see where they lead.`
      : '';
  if (tree.pathCount > 0) {
    return (
      `**${formatNumber(tree.pathCount)} path(s) to a root or a global**, nearest-root retainers first. Each branch is a separate owner: cutting one leaves the object reachable through the others (\`memlab_retainer_layers\` counts the independent ones).` +
      (cut ? ` In addition, ${cut}` : '')
    );
  }
  return cut
    ? `No complete path to a root within the limits: ${cut}`
    : 'No path to a root within the limits.';
}

function tagSuffix(b: RetainerBranch): string {
  const tag = edgeStrengthTag(b.edgeType, b.edgeName);
  return tag !== '' ? ` ${tag}` : '';
}

function renderRetainerTree(
  target: IHeapNode,
  tree: RetainerTree,
  showSizes: boolean,
): string {
  const lines = [
    `## Retaining paths to ${nodeLabel(target)}`,
    '',
    treeHeadline(tree),
    '',
    nodeLabel(target) +
      (showSizes ? ` — retains ${formatBytes(target.retainedSize)}` : ''),
  ];
  const walk = (branches: RetainerBranch[], prefix: string): void => {
    branches.forEach((b, i) => {
      const last = i === branches.length - 1;
      const root =
        b.retainers.length > 0
          ? ''
          : b.joins
            ? ' — joins a path shown above'
            : b.truncated
              ? ' — not followed further (limits reached)'
              : b.heldBy != null && b.heldBy.nodeIndex !== 0
                ? ` — held by ${nodeLabel(b.heldBy)}`
                : ' — root';
      lines.push(
        `${prefix}${last ? '└─' : '├─'} ${b.edgeName} (${b.edgeType})${tagSuffix(b)} ← ${nodeLabel(b.node)}` +
          (showSizes && root === ''
            ? ` · retains ${formatBytes(b.node.retainedSize)}`
            : '') +
          root,
      );
      walk(b.retainers, prefix + (last ? '   ' : '│  '));
    });
  };
  walk(tree.branches, '');
  const hit = [
    tree.limits.depth ? 'depth (raise `max_depth`)' : '',
    tree.limits.nodes ? 'nodes visited (raise `max_nodes`)' : '',
    tree.limits.siblings ? 'retainers per node (raise `max_siblings`)' : '',
  ].filter(Boolean);
  if (hit.length > 0) {
    lines.push(
      '',
      `_Limits reached: ${hit.join(', ')}. Paths beyond them are not shown._`,
    );
  }
  return lines.join('\n');
}

function strongData(
  strongPath: boolean,
  ephemeronOnly: EphemeronEdge | null,
): Record<string, unknown> {
  return {
    ...(strongPath ? {strong_path: true} : {}),
    ...(ephemeronOnly != null
      ? {retained_only_via_ephemeron: {key: ephemeronOnly.keyId}}
      : {}),
  };
}

/** `result` with `note` in front of its first text block. */
function withLeadNote<T>(result: T, note: string): T {
  const r = result as {content?: Array<{type: string; text?: string}>};
  const first = r?.content?.find(c => c.type === 'text');
  if (first != null) first.text = `${note}\n\n${first.text ?? ''}`;
  return result;
}

export function registerRetainerTrace(server: McpServer): void {
  server.tool(
    'memlab_retainer_trace',
    'Get the shortest path from a GC root to a specific heap node. This shows why the object is retained in memory by walking the pathEdge chain. Use memlab_retainer_summary to trace multiple instances of a class and group by common retainer patterns. Use memlab_get_referrers / memlab_get_references to explore incoming/outgoing edges from a node. When the shortest path crosses an edge only a DEV build has (React `_owner`/`_debug*`, Fast Refresh, a devtools module or console handle), it shows the shortest PRODUCTION path instead (`exclude_dev`, default true) and names the dev edge, or says that no production path exists. Likewise, when the shortest path crosses a weak edge or a WeakMap key→value pair, it shows the shortest path of STRONG references (`strong_only`, default true), or says the node is retained only via an ephemeron and traces why the key is alive. When the node is a scope (`system / Context`, a module or closure scope), it also lists the top variables of that scope by retained size, so the variable holding the memory is named in the same call.',
    {
      node_id: z
        .number()
        .optional()
        .describe(
          'The numeric ID of the heap node. Or pass `from_result` / `population`.',
        ),
      from_result: z
        .string()
        .optional()
        .describe(
          'A saved node-id set (`save_as`, helpers.save, a verdict-table `vt:` row population): traces its newest node (highest id) and says which; memlab_retainer_summary groups every one.',
        ),
      population: populationParam(),
      mode: z
        .enum(['shortest', 'tree'])
        .optional()
        .default('shortest')
        .describe(
          '"shortest" (default): the one shortest path. "tree": EVERY retaining path up to a GC root as a tree, bounded by `max_depth`, `max_nodes` and `max_siblings` — use it when an object may have more than one owner, since the shortest path alone suggests cutting it frees the object.',
        ),
      max_depth: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Shortest mode: show only the first N nodes from the GC root. Tree mode: the deepest path to follow (default 20).',
        ),
      max_nodes: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(200)
        .describe('Tree mode: nodes to visit in total (default 200).'),
      max_siblings: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(5)
        .describe(
          'Tree mode: retainers followed per node, nearest-root first (default 5).',
        ),
      show_sizes: z
        .boolean()
        .optional()
        .describe(
          'Show retained size at each node in the trace. Makes it easy to see where memory concentrates along the path. Default true, or false when the session is terse (`memlab_snapshots({terse: true})`), for a trace read only for who holds what.',
        ),
      raw: z.boolean().optional().describe(RAW_PATH_DESCRIPTION),
      expand: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Expand the elided middle: show every node on the path instead of collapsing consecutive V8/internal runs, repeating async-continuation ladders (Promise → Context → Generator), repeating multi-hop patterns (a scope chain `closure → context → closure → context`, printed once with its repeat count) and, past 41 steps, everything but the first and last 20. Use when the interesting library/application boundary is hidden inside a "… N internal node(s) …" or "… N async continuation frames …" gap. Implies `compact: false`: with both passed, the full expanded trace is printed.',
        ),
      exclude_dev: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'When the shortest path crosses a dev-only edge, trace the shortest PRODUCTION path instead (default true). Pass false to see the raw shortest path, dev edges included.',
        ),
      strong_only: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Shortest mode: when the shortest path crosses a weak edge or a WeakMap key→value pair (an ephemeron, which retains the value only while its key is alive), show the shortest path of STRONG references instead (default true). When no strong path exists, say the object is retained only via an ephemeron and trace why its key is alive. Pass false for the shortest path as memlab computes it; non-strong hops are marked `[weak]` / `[ephemeron key=@id]` either way.',
        ),
      compact: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Shortest mode: print only the app-meaningful nodes on one line (root → … → holder → object; `system /` internals, `(…)` and synthetic nodes, V8 storage and plain `Array` hops skipped, their edges joined as `.items[3]`), then one "Fix: cut …" sentence naming the holder and the edge to cut, or "No holder on this path" when only roots and V8 internals hold it. Default false (the full trace). Ignored when `expand: true` is passed.',
        ),
    },
    async ({
      node_id,
      from_result,
      population,
      mode,
      max_depth,
      max_nodes,
      max_siblings,
      show_sizes: showSizesArg,
      expand,
      raw,
      exclude_dev,
      strong_only,
      compact,
    }) => {
      let savedNote: string | null = null;
      const saved = from_result ?? population;
      if (node_id == null) {
        if (saved == null) {
          return errorResult(
            new Error(
              'Pass `node_id`, or a saved set as `from_result` / `population`.',
            ),
          );
        }
        let ids: number[];
        try {
          ids = resolveSavedNodeIds(saved);
        } catch (err) {
          return errorResult(err);
        }
        if (ids.length === 0) {
          return errorResult(
            new Error(`Saved set "${saved}" holds no node ids.`),
          );
        }
        node_id = ids.reduce((a, b) => (b > a ? b : a));
        savedNote =
          `_Tracing @${node_id}, the newest of ${formatNumber(ids.length)} node(s) in \`${saved}\`; ` +
          `\`memlab_retainer_summary({from_result: ${JSON.stringify(saved)}})\` groups every one by retainer._`;
      }
      const traced = node_id;
      const run = async () => {
        const show_sizes = showSizesArg ?? !isTerse();
        try {
          const snapshot = getSnapshot();
          const node = snapshot.getNodeById(traced);
          if (!node) {
            return errorResult(`Node with id ${traced} not found`);
          }
          if (mode === 'tree') {
            const tree = retainerTree(
              snapshot,
              node,
              max_depth ?? 20,
              max_nodes,
              max_siblings,
            );
            return structuredResult(
              renderRetainerTree(node, tree, show_sizes),
              {
                mode: 'tree',
                target: nodeRef(node),
                path_count: tree.pathCount,
                truncated_branches: countTruncated(tree.branches),
                retainers: tree.branches.map(branchData),
                limits_reached: tree.limits,
              },
            );
          }

          if (!node.hasPathEdge) {
            const isRoot =
              node.id <= 3 ||
              node.name === '(GC roots)' ||
              node.name === '(Strong roots)';
            const hasReferrers = node.numOfReferrers > 0;
            if (isRoot) {
              return toolResult(
                `@${traced} is a GC root node (${node.name}) — it has no retainer because it is itself a root of the object graph.`,
              );
            }
            if (hasReferrers) {
              return toolResult(
                `@${traced} (${node.name}, ${node.type}) has ${node.numOfReferrers} referrer(s) but no computed shortest path to a GC root. ` +
                  `This can happen when the dominator tree was computed with a different root set, or when the node is reachable only through weak references. ` +
                  `Use \`memlab_get_referrers\` with node_id ${traced} to manually trace its incoming edges.`,
              );
            }
            return toolResult(
              `@${traced} (${node.name}, ${node.type}) has no retainer path and no referrers — it is likely eligible for garbage collection ` +
                `and retained only because a GC cycle hasn't reclaimed it yet. It is safe to ignore for leak investigation.`,
            );
          }

          let reverseItems = pathEdgeSteps(node);

          // A weak or ephemeron hop does not keep anything alive by itself; a
          // fix aimed at the WeakMap (or at whatever the path shows above it)
          // frees nothing while the key, or another strong holder, remains.
          const shortestLength = reverseItems.length;
          const nonStrongKinds = new Set<string>();
          for (const it of reverseItems) {
            const kind = nonStrongEdgeKind(
              it.edgeType,
              it.edgeName,
              it.node.nodeIndex,
            );
            if (kind === 'weak' || kind === 'ephemeron')
              nonStrongKinds.add(kind);
          }
          const strongPath =
            strong_only && nonStrongKinds.size > 0
              ? strongRetainerPath(snapshot, node)
              : null;
          if (strongPath != null) {
            reverseItems = strongPath.map(st => ({
              node: st.node,
              ...(st.edge != null
                ? {edgeName: st.edge.name_or_index, edgeType: st.edge.type}
                : {}),
            }));
          }
          // The shortest path is not the production path when it runs through
          // an edge only a DEV build has. Measured: detached islands traced
          // `children -> _owner -> _debugStack -> ChatImpl`, and attach-media
          // Files traced through Fast Refresh, and were read as dev artifacts
          // or misattributed production leaks.
          const devHop =
            strongPath != null
              ? strongPathDevHop(snapshot, strongPath)
              : shortestPathDevHop(snapshot, node);
          const strictReroute = strong_only && exclude_dev;
          const strongProduction =
            devHop != null && strictReroute
              ? shortestPathAvoidingDevEdges(snapshot, node, true)
              : null;
          const prod =
            devHop == null || strongProduction?.kind === 'found'
              ? strongProduction
              : shortestPathAvoidingDevEdges(snapshot, node);
          const production = strictReroute ? strongProduction : prod;
          const devShortest = reverseItems;
          const rerouted = exclude_dev && production?.kind === 'found';
          if (exclude_dev && production?.kind === 'found') {
            reverseItems = productionPathItems(production.steps);
          }
          const ephemeronOnly =
            strong_only &&
            nonStrongKinds.size > 0 &&
            strongPath == null &&
            !rerouted
              ? lastEphemeron(reverseItems)
              : null;
          const strongReplacement =
            strongPath != null ||
            (strong_only && rerouted && nonStrongKinds.size > 0);
          const strongLines: string[] = [];
          if (strongReplacement) {
            strongLines.push(
              `Strong references only: the shortest path (${formatNumber(shortestLength)} nodes) crosses ${[...nonStrongKinds].map(k => (k === 'weak' ? 'a weak' : 'a WeakMap key→value (ephemeron)')).join(' and ')} hop, which keeps nothing alive by itself, so ${rerouted ? 'the shortest production path of strong references' : 'the shortest path of strong references'} is shown. \`strong_only: false\` shows the other.`,
            );
          }
          if (ephemeronOnly != null) {
            strongLines.push(
              `⚠ **No path of strong references reaches @${traced}: it is retained only via ephemeron** (the \`[ephemeron key=@${ephemeronOnly.keyId}]\` hop below). A WeakMap holds a value only while its key is alive, so whatever holds the key is what holds @${traced}:`,
              ...ephemeronKeyLines(snapshot, ephemeronOnly, exclude_dev),
            );
            const otherHolders = ephemeronHolderWarning(
              node,
              ephemeronOnly.keyId,
            );
            if (otherHolders != null) strongLines.push(otherHolders);
          }
          const noStrongProductionPath =
            devHop != null &&
            prod?.kind === 'found' &&
            strictReroute &&
            !rerouted;
          if (noStrongProductionPath) {
            strongLines.push(
              `⚠ **${NO_STRONG_PRODUCTION_PATH}** The trace still passes the DEV edge \`.${devHop.edgeName}\` and does not establish production retention.`,
            );
          }
          const nonRetainingPath = reverseItems.some(
            it => edgeStrengthTag(it.edgeType, it.edgeName) !== '',
          );

          // On a minified build, the module registry hops above the module that
          // holds the object are one fact: "module X holds this".
          const head =
            raw === true
              ? null
              : moduleHeadOf(
                  snapshot,
                  reverseItems.map(it => it.node.id),
                );
          const headLine =
            head != null
              ? `**Held by \`module:${head.module}\`** as \`.${reverseItems[head.index]?.edgeName ?? '?'}\`. The ${head.index} hop(s) above it (the module registry, names mangled) are not shown; \`raw: true\` shows them.`
              : null;
          if (head != null) {
            reverseItems = reverseItems.slice(head.index);
          }

          const displayItems = reverseItems.map(item => ({
            ...item,
            edgeName: item.edgeName != null ? String(item.edgeName) : undefined,
          }));

          if (compact && !expand) {
            const hops = compactRetainerHops(reverseItems);
            const holders = countIndependentHolders(
              hops.length >= 2 ? hops[cutHopIndex(hops)].node : node,
            );
            const devOnly =
              devHop != null && prod != null && prod.kind === 'none';
            const fix =
              nonRetainingPath || noStrongProductionPath
                ? ''
                : retainerFixSentence(hops, {
                    otherHolders: Math.max(0, holders.strong - 1),
                    devOnly,
                  });
            const realm = realmNotice(snapshot, node);
            const compactLines = [
              `${rerouted ? 'Production retainer trace' : 'Retainer trace'} for @${traced}, compact (${formatNumber(hops.length)} of ${formatNumber(reverseItems.length)} nodes; internals skipped, \`compact: false\` prints every hop):`,
              ...(realm != null ? [realm] : []),
              ...strongLines,
              (head != null ? `module:${head.module} → ` : 'root → ') +
                formatCompactHops(hops),
              ...(fix !== '' ? ['', fix] : []),
            ];
            const recordedCompact = recordPath(reverseItems);
            noteRecord('memlab_retainer_trace', 'retainer_trace', {
              class: recordLabel(node.name, node.type),
              type: node.type,
              path: recordedCompact.path,
              ...(recordedCompact.elided > 0
                ? {path_elided: recordedCompact.elided}
                : {}),
              production_path: rerouted,
            });
            return structuredResult(compactLines.join('\n'), {
              mode: 'shortest',
              compact: true,
              path: hops.map(h => ({
                ...nodeRef(h.node),
                ...(h.via !== '' ? {via: h.via} : {}),
              })),
              ...(fix !== '' ? {fix: fix.replace(/^> /, '')} : {}),
              ...strongData(strongReplacement, ephemeronOnly),
            });
          }

          // Collapse consecutive internal/V8 nodes for readability, unless the
          // caller asked to expand the full path (Feedback §3c).
          const collapsed: Array<{
            node: IHeapNode;
            edgeName?: string;
            edgeType?: string;
            collapsedCount?: number;
            collapsedNote?: string;
          }> = [];
          if (expand) {
            collapsed.push(...displayItems);
          } else {
            let internalRun = 0;
            const lastAt = displayItems.length - 1;
            // The target and its direct holder are always shown: a native
            // target (`PerformanceEventTiming`) under a native holder (the
            // `Performance` buffer) was folded into the hop above them, so the
            // trace ended a few hops short of the node it was asked about.
            const shown = (item: (typeof displayItems)[number], i: number) =>
              i >= lastAt - 1 || isNodeWorthInspecting(item.node);
            for (const [i, item] of displayItems.entries()) {
              if (!shown(item, i) && collapsed.length > 0) {
                internalRun++;
              } else {
                if (internalRun > 0) {
                  collapsed.push({
                    node: item.node,
                    edgeName: item.edgeName,
                    edgeType: item.edgeType,
                    collapsedCount: internalRun,
                  });
                  internalRun = 0;
                } else {
                  collapsed.push(item);
                }
              }
            }
            if (internalRun > 0 && collapsed.length > 0) {
              const last = collapsed[collapsed.length - 1];
              last.collapsedCount = (last.collapsedCount ?? 0) + internalRun;
            }

            // Second pass: fold repeating async-continuation ladders that the
            // internal-node collapse leaves expanded (they're "worth inspecting"
            // object/closure nodes). Replace a run of 3+ consecutive async frames
            // with a single elision note on the node that follows it, carrying a
            // representative retained size (Feedback round 5 §10).
            const folded: typeof collapsed = [];
            let i = 0;
            while (i < collapsed.length) {
              let j = i;
              while (
                j < collapsed.length &&
                isAsyncContinuationFrame(collapsed[j].node)
              ) {
                j++;
              }
              const runLen = j - i;
              if (runLen >= 3 && j < collapsed.length) {
                // Sum the frames elided within the run (each may already carry its
                // own internal-collapse count) and attach the note to the next
                // kept node, whose incoming edge stays valid.
                const elided = collapsed
                  .slice(i, j)
                  .reduce((n, it) => n + 1 + (it.collapsedCount ?? 0), 0);
                const retained = collapsed[i].node.retainedSize;
                const next = collapsed[j];
                const priorCount = next.collapsedCount ?? 0;
                const asyncNote = `${elided} async continuation frames, all retaining ~${formatBytes(retained)}`;
                folded.push({
                  ...next,
                  collapsedCount: priorCount + elided,
                  // Compose with any elision the first-pass internal-node collapse
                  // already attached to `next` so the rendered note describes the
                  // FULL collapsedCount — the renderer shows collapsedNote verbatim
                  // in place of the "N internal node(s)" default, so a bare async
                  // note would silently drop the prior internal-node count.
                  collapsedNote: next.collapsedNote
                    ? `${asyncNote}; ${next.collapsedNote}`
                    : priorCount > 0
                      ? `${asyncNote}; ${priorCount} internal node(s)`
                      : asyncNote,
                });
                i = j + 1;
              } else {
                folded.push(collapsed[i]);
                i++;
              }
            }
            collapsed.length = 0;
            collapsed.push(...folded);
          }

          // Highlight the application/library boundary: the node closest to the
          // target that has a source location (i.e. user/app code, not a V8
          // internal). Helps when the boundary is otherwise buried in the path.
          let appFrame: IHeapNode | null = null;
          for (let i = reverseItems.length - 1; i >= 0; i--) {
            const n = reverseItems[i].node;
            if (n.location && isNodeWorthInspecting(n)) {
              appFrame = n;
              break;
            }
          }
          // With no module on the path (a minified build), the script file of
          // the nearest closure, and its position when V8 recorded one, names
          // the code holding the target.
          let codeFrame: {node: IHeapNode; where: string} | null = null;
          for (let i = reverseItems.length - 1; head == null && i >= 0; i--) {
            const n = reverseItems[i].node;
            if (n.type !== 'closure') continue;
            if (sourceOfNode(snapshot, n, 0).module != null) break;
            const where = closurePosition(n);
            if (where != null) {
              codeFrame = {node: n, where};
              break;
            }
          }

          const fullLength = reverseItems.length;
          const truncated =
            max_depth != null && max_depth > 0 && max_depth < fullLength;
          const items = truncated ? collapsed.slice(0, max_depth) : collapsed;

          const folded = collapsed.reduce(
            (n, it) => n + (it.collapsedCount ?? 0),
            0,
          );
          const depthNote = truncated
            ? `, showing first ${max_depth} of ${fullLength}`
            : folded > 0
              ? `; ${formatNumber(fullLength - folded)} shown, ${formatNumber(folded)} internal folded where marked, \`expand: true\` prints every hop`
              : '';
          const lines = [
            `${rerouted ? 'Production retainer trace' : 'Retainer trace'} for @${traced} (${fullLength} nodes${depthNote}):`,
            ...(headLine != null ? [headLine] : []),
            ...strongLines,
          ];
          const realm = realmNotice(snapshot, node);
          if (realm != null) lines.push(realm);
          if (show_sizes) {
            lines.push(
              head != null
                ? "(top = the module's exports object; each node is retained by the one above it)"
                : '(top = GC root; each node is retained by the one above it)',
            );
          }
          const rootNote = classifyRetainerRoot(displayItems);
          if (rootNote != null) {
            lines.push('');
            lines.push(rootNote);
          }
          const holders = countIndependentHolders(node);
          if (
            ephemeronOnly == null &&
            (holders.strong > 1 || holders.ephemeron > 0)
          ) {
            const ephemeronNote =
              holders.ephemeron > 0
                ? ` Another ${holders.ephemeron} reference(s) reach it through a WeakMap ` +
                  "entry, which retains only while that entry's KEY is reachable — not counted above, " +
                  'and not dismissable either without checking the key.'
                : '';
            lines.push(
              '',
              `⚠ **This is ONE path of ${holders.strong} independent reference(s) to @${traced}.**` +
                ` Removing the holder shown here will not free the object while the others remain, ` +
                'and the re-measurement then reads as "the fix does not work" rather than "the fix is ' +
                `incomplete".${ephemeronNote} Enumerate all of them before writing a fix: ` +
                `\`memlab_island_doors({seed_node_ids: [${traced}]})\`.`,
            );
          }
          lines.push('');
          const scopeVars = contextVariables(node);
          if (scopeVars.length > 0) {
            lines.push(
              `**@${traced} is a scope (\`system / Context\`); its variables by retained size:** ` +
                scopeVars
                  .map(
                    v =>
                      `\`${v.name}\` → ${formatBytes(v.node.retainedSize)} (@${v.node.id} ${truncateNodeName(v.node.name, v.node.type, v.node.self_size, 40)})`,
                  )
                  .join(', ') +
                '. `memlab_closure_inspection` lists every one.',
              '',
            );
          }
          if (appFrame) {
            const loc = appFrame.location;
            const where = closurePosition(appFrame);
            lines.push(
              `First source-located (app) frame: @${appFrame.id} ${formatNodeInline(appFrame.id, appFrame.name, appFrame.type, appFrame.self_size)}` +
                (where != null
                  ? ` — ${where}`
                  : loc
                    ? ` — script ${loc.script_id}:${loc.line + 1}:${loc.column + 1}`
                    : ''),
              '',
            );
          }
          if (codeFrame != null && codeFrame.node.id !== appFrame?.id) {
            lines.push(
              `Nearest closure on the path: @${codeFrame.node.id} ${formatNodeInline(codeFrame.node.id, codeFrame.node.name, codeFrame.node.type, codeFrame.node.self_size)} — code in ${codeFrame.where}`,
              '',
            );
          }

          // Flag paths that only reach this node through instrumentation
          // (patched console / OTel context), which misleads "who owns it"
          // (Feedback §3a).
          const instrNote = instrumentationRetainerNote(
            displayItems.map(it => ({
              name: it.node.name,
              edgeName: it.edgeName,
            })),
          );
          if (instrNote) {
            lines.push(`⚠ ${instrNote}`, '');
          }

          // A hop through a WeakMap key→value pair does not explain retention.
          // Checked from the TARGET end backwards, because the last hop is the
          // one that invalidates the conclusion outright.
          for (let i = reverseItems.length - 1; i >= 0; i--) {
            if (ephemeronOnly != null) break;
            const eph = parseEphemeronEdge(displayItems[i].edgeName);
            if (!eph) continue;
            lines.push(ephemeronCaveat(eph, i === reverseItems.length - 1), '');
            break;
          }

          if (!noStrongProductionPath && devHop != null && prod != null) {
            const hop = `\`${devHop.holder.name}\` → \`.${devHop.edgeName}\` (${devHop.reason})`;
            if (rerouted) {
              lines.push(
                `⚠ **The shortest path (${devShortest.length} nodes) passes a DEV edge**: ${hop}, which a production build does not have, so @${traced} is **${DEV_SHORTEST_LABEL}**. ` +
                  `Shown below is the shortest ${strong_only ? 'strong ' : ''}path that avoids every dev edge; pass \`exclude_dev: false\` for the raw one.`,
                `Dev (shortest) path: ${formatProductionPath(
                  devShortest.map(it => ({
                    node: it.node,
                    edgeName: String(it.edgeName ?? ''),
                  })),
                )}`,
                '',
              );
            } else {
              const prodLine =
                prod.kind === 'found'
                  ? `**${DEV_SHORTEST_LABEL}** — production path (${prod.steps.length} nodes, no dev edges): ` +
                    formatProductionPath(prod.steps)
                  : prod.kind === 'undecided'
                    ? '**Production path: undecided.** The analysis budget ran out before the search finished (raise `MEMLAB_ANALYSIS_TIMEOUT_MS` to settle it).'
                    : `**Production path: none — @${traced} is DEV-ONLY.** Every path to it runs through a dev edge, so it does not exist in a production build. The dev path is shown below.`;
              lines.push(
                `⚠ **This path passes a DEV edge**: ${hop}, which a production build does not have.`,
                prodLine,
                '',
              );
            }
          }

          if (show_sizes) {
            // Top-down indented tree: GC root at the top, each node retained by
            // the one above it. Single, unambiguous reading direction (no mixing
            // of ← and → on one line).
            // `item.edgeName` is the OUTGOING edge (item -> next), so the edge
            // pointing INTO item is the previous item's edgeName. The helper wants
            // each node's incoming edge.
            const treeSteps: RetainerTreeStep[] = items.map((item, i) => {
              const edgeTag =
                i > 0
                  ? edgeStrengthTag(
                      items[i - 1].edgeType,
                      items[i - 1].edgeName,
                    )
                  : '';
              return {
                ...(i === 0 && head != null
                  ? {rootLabel: `module:${head.module} (exports)`}
                  : {}),
                id: item.node.id,
                name: item.node.name,
                type: item.node.type,
                retainedSize: item.node.retainedSize,
                selfSize: item.node.self_size,
                edgeName: i > 0 ? items[i - 1].edgeName : undefined,
                ...(edgeTag !== '' ? {edgeTag} : {}),
                collapsedBefore: item.collapsedCount,
                collapsedNote: item.collapsedNote,
              };
            });
            if (truncated && max_depth != null) {
              const target = reverseItems[reverseItems.length - 1].node;
              treeSteps.push({
                id: target.id,
                name: target.name,
                type: target.type,
                retainedSize: target.retainedSize,
                selfSize: target.self_size,
                // The target's real incoming edge is one of the elided middle
                // nodes' edges and isn't available here. `items[last].edgeName`
                // is the edge into the FIRST elided node, not into the target, so
                // using it would misattribute an unrelated property to the target.
                // Leave it undefined so no bogus `└─ .prop →` label is rendered.
                edgeName: undefined,
                collapsedBefore: fullLength - max_depth,
              });
            }
            // Fold runs of identical hops (linked lists / intrusive chains)
            // unless the caller explicitly asked to see every node.
            lines.push(
              formatRetainerTree(
                expand
                  ? treeSteps
                  : capPathMiddle(
                      collapsePeriodicRuns(collapseRepeatedRuns(treeSteps)),
                    ),
                {showSizes: true},
              ),
            );
          } else {
            // Compact inline chain format
            const parts: string[] = [];
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              parts.push(
                formatNodeInline(
                  item.node.id,
                  item.node.name,
                  item.node.type,
                  item.node.self_size,
                ),
              );
              if (item.edgeName != null && i < items.length - 1) {
                parts.push(
                  ` --${taggedEdge(item.edgeName, item.edgeType)}--> `,
                );
              }
            }
            if (truncated && max_depth != null) {
              parts.push(
                ` --...--> (${fullLength - max_depth} more nodes) --...--> `,
              );
              const target = reverseItems[reverseItems.length - 1];
              parts.push(
                formatNodeInline(
                  target.node.id,
                  target.node.name,
                  target.node.type,
                  target.node.self_size,
                ),
              );
            }
            lines.push(parts.join(''));
          }

          const family = pathFixPattern(
            reverseItems.map(it => String(it.edgeName ?? '')).join(' '),
          );
          if (family != null && !nonRetainingPath && !noStrongProductionPath) {
            lines.push('', fixPatternPointer(family));
          }

          const recorded = recordPath(reverseItems);
          noteRecord('memlab_retainer_trace', 'retainer_trace', {
            class: recordLabel(node.name, node.type),
            type: node.type,
            path: recorded.path,
            ...(recorded.elided > 0 ? {path_elided: recorded.elided} : {}),
            production_path: rerouted,
          });

          // Root first, target last; `edge` is the edge into the next node.
          const pathRefs = displayItems.map(it => ({
            ...nodeRef(it.node),
            ...(it.edgeName != null
              ? {edge: it.edgeName, edge_type: it.edgeType}
              : {}),
          }));
          // Bounded like the text: a 1,739-hop chain made the structured copy
          // alone larger than the client's output cap.
          const STRUCTURED_PATH_MAX = 200;
          return structuredResult(lines.join('\n'), {
            mode: 'shortest',
            ...strongData(strongReplacement, ephemeronOnly),
            ...(scopeVars.length > 0
              ? {
                  context_variables: scopeVars.map(v => ({
                    variable: v.name,
                    ...nodeRef(v.node),
                  })),
                }
              : {}),
            path:
              expand || pathRefs.length <= STRUCTURED_PATH_MAX
                ? pathRefs
                : [
                    ...pathRefs.slice(0, STRUCTURED_PATH_MAX / 2),
                    ...pathRefs.slice(-STRUCTURED_PATH_MAX / 2),
                  ],
            ...(expand || pathRefs.length <= STRUCTURED_PATH_MAX
              ? {}
              : {path_elided: pathRefs.length - STRUCTURED_PATH_MAX}),
          });
        } catch (err) {
          return errorResult(err);
        }
      };
      const result = await run();
      return savedNote == null ? result : withLeadNote(result, savedNote);
    },
  );
}

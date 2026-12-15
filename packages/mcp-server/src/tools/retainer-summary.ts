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
import type {IHeapNode, IHeapSnapshot, IHeapEdge} from '@memlab/core';
import {z} from 'zod';
import {getSnapshot} from '../heap-state.js';
import {populationParam, resolveSavedNodeIds} from '../result-handles.js';
import {
  abbreviateBlinkTypeName,
  capEdgeName,
  collapseRepeatedLabels,
  errorResult,
  filterLargestObjectsCounted,
  newestOfPopulation,
  sampleAcrossPopulation,
  formatBytes,
  toolResult,
  truncateDomToTag,
} from '../utils.js';
import {moduleHeadOf, RAW_PATH_DESCRIPTION} from '../module-labels.js';
import {
  shortestPathAvoidingDevEdges,
  shortestPathDevHop,
} from '../dev-edges.js';

export interface TraceStep {
  name: string;
  type: string;
  edgeName?: string;
  /** The node's id, so a step can be resolved again (module labels). */
  id?: number;
}

/**
 * The steps with their module-registry prefix replaced by one `module:<Name>`
 * step (see `moduleHeadOf`). Unchanged on a non-minified build.
 */
export function withModuleHead(
  snapshot: IHeapSnapshot,
  steps: TraceStep[],
): TraceStep[] {
  const head = moduleHeadOf(
    snapshot,
    steps.map(st => st.id),
  );
  if (head == null) return steps;
  const at = steps[head.index];
  return [
    {
      name: `module:${head.module}`,
      type: 'module',
      edgeName: at.edgeName,
      id: at.id,
    },
    ...steps.slice(head.index + 1),
  ];
}

const FRAMEWORK_PATTERNS = new Set([
  'system / Context',
  'system / PromiseReaction',
  'system / NativeContext',
  'system / ScriptContext',
  'system / FunctionContext',
  'system / BlockContext',
  'system / CatchContext',
  'system / WithContext',
  'system / EvalContext',
  'system / ModuleContext',
  'system / Oddball',
  '(GC roots)',
  '(Strong roots)',
  '(Builtins)',
  '(Startup object cache)',
]);

function isFrameworkStep(step: TraceStep): boolean {
  if (FRAMEWORK_PATTERNS.has(step.name)) return true;
  if (step.name.startsWith('system / ')) return true;
  if (step.type === 'hidden' || step.type === 'synthetic') return true;
  if (step.name === 'require' && step.type === 'closure') return true;
  if (step.edgeName === 'cache' && step.name === 'Object') return true;
  return false;
}

export function getRetainerTrace(node: IHeapNode): TraceStep[] | null {
  if (!node.hasPathEdge) return null;

  const visited = new Set<number>([node.id]);
  let curNode: IHeapNode | null = node;
  const reverseSteps: TraceStep[] = [
    {name: curNode.name, type: curNode.type, id: curNode.id},
  ];

  while (curNode && curNode.hasPathEdge) {
    const edge: IHeapEdge | null = curNode.pathEdge;
    if (!edge) break;
    const fromNode: IHeapNode = edge.fromNode;
    if (visited.has(fromNode.id)) break;
    visited.add(fromNode.id);
    reverseSteps.push({
      name: fromNode.name,
      type: fromNode.type,
      edgeName: String(edge.name_or_index),
      id: fromNode.id,
    });
    curNode = fromNode;
  }

  reverseSteps.reverse();
  return reverseSteps;
}

/**
 * How a trace was chosen under `exclude_dev`:
 * - `shortest`: the shortest path has no dev edge, so it IS the production path;
 * - `production`: the shortest path crossed a dev edge and this is the
 *   shortest path that avoids every dev edge;
 * - `dev-only`: every path crosses a dev edge — the object does not exist in a
 *   production build (the returned steps are the dev shortest path);
 * - `undecided`: the analysis budget ran out before that was settled.
 */
export type TraceRoute = 'shortest' | 'production' | 'dev-only' | 'undecided';

/**
 * The retainer trace a production build would have.
 *
 * On a dev build the shortest path is routinely a Fast Refresh or React DEV
 * path (`$RefreshSig$ -> allSignaturesByType -> …`, `helpersByRoot ->
 * FiberRootNode`) even when a production retainer exists. Measured on WhatsApp
 * Web: File, AbortController and the attach-media collection all traced
 * through Fast Refresh, and the real holder (`WAWebAttachMediaGetters ->
 * $$cache`) only showed on a prod-like re-drive.
 */
export function getProductionTrace(
  snapshot: IHeapSnapshot,
  node: IHeapNode,
): {steps: TraceStep[] | null; route: TraceRoute} {
  const steps = getRetainerTrace(node);
  if (steps == null || shortestPathDevHop(snapshot, node) == null) {
    return {steps, route: 'shortest'};
  }
  const prod = shortestPathAvoidingDevEdges(snapshot, node);
  if (prod.kind === 'none') return {steps, route: 'dev-only'};
  if (prod.kind === 'undecided') return {steps, route: 'undecided'};
  return {
    steps: prod.steps.map((st, i) => ({
      name: st.node.name,
      type: st.node.type,
      id: st.node.id,
      ...(i < prod.steps.length - 1 ? {edgeName: st.edgeName} : {}),
    })),
    route: 'production',
  };
}

/** One line accounting for what `exclude_dev` did to a population. */
export function devRouteNote(counts: {
  production: number;
  devOnly: number;
  undecided: number;
}): string | null {
  const parts: string[] = [];
  if (counts.production > 0) {
    parts.push(
      `${counts.production} grouped by their PRODUCTION path (their shortest path crossed a React DEV / Fast Refresh / devtools edge)`,
    );
  }
  if (counts.devOnly > 0) {
    parts.push(
      `**${counts.devOnly} have NO production path** — retained only through dev edges, so they do not exist in a production build (shown as DEV-ONLY)`,
    );
  }
  if (counts.undecided > 0) {
    parts.push(
      `${counts.undecided} undecided (the analysis budget ran out; their dev shortest path is shown)`,
    );
  }
  if (parts.length === 0) return null;
  return `_exclude_dev: ${parts.join('; ')}. Pass \`exclude_dev: false\` for raw shortest paths._`;
}

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export function normalizeEdgeName(name: string): string {
  if (/^\d+$/.test(name)) return '*';
  // Per-instance property KEYS: Backbone-style listen ids (`l931`) and cids
  // (`c42`). Left in, `trace_all` on 300 Files reported 300 paths that
  // differed only in `_listeningTo.l931`.
  if (/^[lc]\d+$/.test(name)) return `${name[0]}*`;
  // A WeakMap entry edge is named by its table SLOT plus the key and value
  // node ids — `467499 / part of key (_s6_$0 @9088921) -> value (Object
  // @9458491) pair in WeakMap (table @7527325)` — all of which differ per
  // entry. Left in the key, 40 samples of ONE path through one WeakMap
  // reported "40 distinct retainer patterns" and ~16 KB of near-identical
  // paths.
  return (
    name
      .replace(/^\d+ \/ /, '* / ')
      .replace(/ @\d+\b/g, ' @…')
      // Keys carrying an entity id (e.g. `120363024@g.us`, collapsed by the
      // digit-run rule) or a UUID (collapsed by UUID_RE).
      .replace(UUID_RE, '<uuid>')
      .replace(/\d{5,}/g, '#')
  );
}

// V8 suffixes per-instance node ids onto some internal names (e.g.
// "system / Context / scope @2548323"). Those ids differ per instance, so two
// traces through the SAME structural path produce different keys and are
// reported as separate "distinct retainer patterns" whose rendered paths are
// byte-for-byte identical — observed as "6 distinct retainer patterns found"
// followed by six indistinguishable blocks. Normalize the id out of the
// grouping key so structurally identical paths collapse into one row with a
// real N/M count. Display still uses the concrete name from a representative
// instance, so nothing is lost.
function normalizeStepName(name: string): string {
  return name.replace(/ @\d+\b/g, ' @…');
}

/** Hop separator used by the compact single-line path rendering. */
const PATH_SEP = ' → ';

/**
 * For each path, the earlier path it shares the longest head with, when that
 * head is at least `min` segments: printed as "same as #j for the first k
 * steps", then only the rest. A prefix shared by ALL paths is elided
 * already; this catches the paths that share a long head with SOME of the
 * others, which each printed in full. `shared` stays below the path's own
 * length, so every path keeps at least its last segment.
 */
export function priorSharedHeads(
  paths: ReadonlyArray<ReadonlyArray<string>>,
  min = 3,
): Array<{ref: number; shared: number} | null> {
  return paths.map((segs, i) => {
    let best: {ref: number; shared: number} | null = null;
    for (let j = 0; j < i; j++) {
      const other = paths[j];
      let k = 0;
      while (k < segs.length - 1 && k < other.length && segs[k] === other[k])
        k++;
      if (k >= min && (best == null || k > best.shared))
        best = {ref: j, shared: k};
    }
    return best;
  });
}

/** Marker a rendered body carries when a shared head was already elided. */
const ELISION = '… → ';

/**
 * The leading segments every pattern shares, when factoring them out is worth
 * the extra paragraph.
 *
 * Counted in RENDERED segments, not retainer hops. A segment of the compact form
 * can be a gap marker standing in for framework frames the display filtered out,
 * or a collapsed run of repeats, so the count is what the reader sees on the
 * line rather than a number of graph edges — which is why the output says
 * "segments" and not "hops".
 *
 * Returns null unless there are at least three patterns, every body is a single
 * line in the compact form, and the shared prefix is at least four segments and
 * leaves each pattern with something of its own to show. Those thresholds exist
 * so the factoring never costs more than it saves: two patterns, or a prefix of
 * one segment, is cheaper printed in full.
 */
function commonPathPrefix(
  bodies: string[],
): {prefix: string; segments: number} | null {
  const MIN_PATTERNS = 3;
  const MIN_SHARED_SEGMENTS = 4;
  if (bodies.length < MIN_PATTERNS) return null;
  if (bodies.some(b => b.includes('\n') || !b.includes(PATH_SEP))) return null;
  // A body may already carry a leading `… → ` from the common-prefix elision
  // applied when the patterns were rendered. Factoring again would count that
  // `…` as a shared segment (inflating the reported count by one, and starting
  // the shared prefix with a stray marker) and then re-prefix each body with a
  // second `… → `. The upstream elision already removed the shared head, so
  // there is nothing left here to factor.
  if (bodies.some(b => b.startsWith(ELISION))) return null;

  const split = bodies.map(b => b.split(PATH_SEP));
  const shortest = Math.min(...split.map(s => s.length));
  let segments = 0;
  while (
    segments < shortest &&
    split.every(s => s[segments] === split[0][segments])
  ) {
    segments++;
  }
  // Every pattern must keep at least one distinguishing segment; a prefix that
  // swallows a whole pattern would render it as an empty suffix.
  if (segments >= shortest) segments = shortest - 1;
  if (segments < MIN_SHARED_SEGMENTS) return null;
  return {prefix: split[0].slice(0, segments).join(PATH_SEP), segments};
}

export function traceToKey(
  steps: TraceStep[],
  frameworkFilter: boolean,
): string {
  const filtered = frameworkFilter
    ? steps.filter(
        (s, i) => i === 0 || i === steps.length - 1 || !isFrameworkStep(s),
      )
    : steps;
  return filtered
    .map(s => {
      const edge =
        s.edgeName != null ? `--${normalizeEdgeName(s.edgeName)}-->` : '';
      return `${normalizeStepName(s.name)}(${s.type})${edge}`;
    })
    .join(' ');
}

/**
 * Hard ceiling on ONE hop's label.
 *
 * Blink template names are the reason this exists. A single Oilpan collection
 * node renders as ~600 characters of nested template arguments and write-barrier
 * policies, e.g.
 * `blink::HeapHashTableBacking<blink::HashTable<cppgc::internal::BasicMember<
 * blink::SVGSVGElement, cppgc::internal::StrongMemberTag, …>>>`. A sampled
 * summary is dozens of hops across dozens of paths, so this is not a cosmetic
 * problem: `memlab_retainer_summary` at `sample: 8, compact: true` produced
 * **86,700 characters** and exceeded the tool-result limit outright, i.e. the
 * tool could not be used at the sample size it is meant for.
 */
const MAX_STEP_NAME_LEN = 90;

/**
 * Shorten one hop's label without changing which node it names.
 *
 * Order matters: elide C++ template arguments FIRST (that is where the bytes
 * are and the elision is information-preserving about the outer type), and only
 * then fall back to a blunt truncation.
 */
export function shortenPath(name: string): string {
  const isDomLike =
    name.includes('class="') ||
    name.includes('aria-') ||
    name.startsWith('<') ||
    name.startsWith('Detached <');
  if (isDomLike) return truncateDomToTag(name);
  const abbreviated = abbreviateBlinkTypeName(name);
  if (abbreviated.length <= 40) return abbreviated;
  const parts = abbreviated.split('/');
  if (parts.length > 2) {
    const fileName = parts[parts.length - 1];
    const dir = parts[parts.length - 2];
    const short = `…/${dir}/${fileName}`;
    return short.length <= MAX_STEP_NAME_LEN
      ? short
      : `${short.slice(0, MAX_STEP_NAME_LEN)}…`;
  }
  return abbreviated.length <= MAX_STEP_NAME_LEN
    ? abbreviated
    : `${abbreviated.slice(0, MAX_STEP_NAME_LEN)}…`;
}

export function formatTraceChain(steps: TraceStep[]): string {
  // Fold runs of identical `Name (type) --edge-->` hops. A linked structure
  // (e.g. a React update queue's `.next` chain) otherwise renders hundreds of
  // byte-identical hops, which is pure token cost.
  const hops: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const edge =
      s.edgeName != null && i < steps.length - 1
        ? ` --${capEdgeName(s.edgeName)}--> `
        : '';
    // Same ceiling as the compact formatter: the full chain is the FATTER of
    // the two renderings, so leaving it unbounded means the non-compact path
    // blows the result limit even sooner than the compact one did.
    hops.push(`${shortenPath(s.name)} (${s.type})${edge}`);
  }
  return collapseRepeatedLabels(hops).join('');
}

// Marks hops the framework filter removed between two rendered nodes, so a
// compacted chain never implies that two nodes are directly connected when they
// are not.
export const COMPACT_GAP_MARKER = '⋯';

/** Hops of each pattern's end that compact mode always prints. */
const COMPACT_TAIL_HOPS = 6;

/**
 * Compact retainer chain.
 *
 * Compact mode used to render node names ONLY and drop every edge name. That is
 * backwards: the edge name is usually the finding. A measured case collapsed to
 * `Object ×3` and silently discarded `.memoizedState` and `.undoStack` — the two
 * properties that identified the leak — and recovering them cost a full snapshot
 * reload. So edge names are never elided here; repetition is collapsed on the
 * NODE+edge pair instead, which still folds a genuinely repetitive `.next ×12`
 * linked-list walk while keeping two different properties distinct.
 */
export function formatTraceChainCompact(
  steps: TraceStep[],
  frameworkFilter: boolean,
): string {
  const keep: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (
      !frameworkFilter ||
      i === 0 ||
      i === steps.length - 1 ||
      !isFrameworkStep(steps[i])
    ) {
      keep.push(i);
    }
  }
  const parts: string[] = [];
  for (let k = 0; k < keep.length; k++) {
    const i = keep[k];
    const s = steps[i];
    const name = shortenPath(s.name);
    const isEnd = k === 0 || k === keep.length - 1;
    const suffix = isEnd && s.type === 'closure' ? '()' : '';
    // The property on THIS node that holds the next hop.
    const edge =
      k < keep.length - 1 && s.edgeName != null
        ? `.${capEdgeName(s.edgeName)}`
        : '';
    parts.push(`${name}${suffix}${edge}`);
    // A filtered-out run between this hop and the next is an elision and must
    // be visible; it also stops a run-collapse from spanning the gap.
    if (k < keep.length - 1 && keep[k + 1] !== i + 1) {
      parts.push(COMPACT_GAP_MARKER);
    }
  }
  return collapseRepeatedLabels(parts).join(' → ');
}

export function registerRetainerSummary(server: McpServer): void {
  server.tool(
    'memlab_retainer_summary',
    'Trace retainer paths for multiple instances of a class (or a specific set of node IDs) and group by common patterns. Instead of tracing one node at a time, this samples N instances and shows how many share each retainer path pattern. Essential for confirming whether leaked objects share a single root cause. Use node_ids to cluster retainer patterns for specific nodes (e.g., example_node_ids from duplicated_strings). Set compact=true for abbreviated paths that use 50-70% fewer tokens; a compact pattern whose line is elided down to a few hops also prints its last 6 hops, so it always names the holder.',
    {
      class_name: z
        .string()
        .optional()
        .describe(
          'The constructor/class name to analyze. Supports exact match and substring match (e.g., "Detached <div>" will match V8\'s detached DOM naming). Required if node_ids and name_prefix are not provided.',
        ),
      name_prefix: z
        .string()
        .optional()
        .describe(
          'Match nodes whose name starts with this prefix (e.g., "Detached" matches all detached DOM nodes regardless of element type). Use instead of class_name when the exact name varies.',
        ),
      shape: z
        .array(z.string())
        .optional()
        .describe(
          'Find objects by property shape — objects that have ALL of these property names. ' +
            'Use instead of class_name when constructor is "Object" and you know the property ' +
            'structure (e.g., ["callback", "context"]). Matches the {prop1, prop2} naming ' +
            'from shape_histogram output.',
        ),
      from_result: z
        .string()
        .optional()
        .describe(
          'Read the node ids from a result saved by memlab_eval ({save_as} / helpers.save) instead of listing them.',
        ),
      population: populationParam(),
      node_ids: z
        .array(z.number())
        .optional()
        .describe(
          'Specific node IDs to analyze instead of searching by class name. Use this with example_node_ids from duplicated_strings or other tools.',
        ),
      sample_strategy: z
        .enum(['by-size', 'stratified', 'newest', 'spread'])
        .optional()
        .default('by-size')
        .describe(
          'How to choose the sampled instances. `by-size` (default) takes the N largest by retained size — right for "what is big", biased for "is this one root cause?", because it draws from whichever subtree is largest and so returns a uniform answer routinely. `stratified` (or `spread`) spreads the sample across the id range (oldest → newest, which separates the growth cohort from the static population) and across retained-size deciles. Use it whenever you are about to conclude that a population has a single root cause. `newest` takes the N highest heap-object ids: allocated last, so on a growing population the cohort that grew. The same values as memlab_trace_all\'s `sample_order`, which is read as this.',
        ),
      sample: z
        .number()
        .optional()
        .default(10)
        .describe(
          'Number of instances to sample (default 10), picked by `sample_strategy` (the largest by retained size unless set). Applies to class_name, name_prefix and shape.',
        ),
      max_depth: z
        .number()
        .optional()
        .describe(
          'Truncate each retainer trace to this many nodes from the GC root before grouping. Useful for grouping traces that diverge only in the last few hops.',
        ),
      compact: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Use compact retainer path format with abbreviated names and → arrows. Reduces token usage by 50-70%.',
        ),
      format: z
        .enum(['full', 'compact'])
        .optional()
        .describe(
          "`compact` is `compact: true`, `full` is `compact: false`; the same values as memlab_trace_all's `format`. Wins over `compact` when both are passed.",
        ),
      raw: z.boolean().optional().describe(RAW_PATH_DESCRIPTION),
      framework_filter: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Exclude known V8/Node.js framework internals (system / Context, PromiseReaction, module cache patterns) from retainer paths. Helps surface application-level retention.',
        ),
      include_properties: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'For each sampled node, also show its direct property edges (name -> target type/name). ' +
            'Combines "where is it retained?" with "what does it contain?" in one call. ' +
            'Saves a follow-up memlab_object_shape call per node.',
        ),
      exclude_dev: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Group each instance by its shortest PRODUCTION path — one that crosses no React DEV (`_owner`/`_debug*`), Fast Refresh or devtools edge — instead of its raw shortest path (default true). Costs nothing on a production build. Instances with no production path are reported as DEV-ONLY. Pass false for the raw shortest paths.',
        ),
    },
    async ({
      class_name,
      name_prefix,
      shape,
      node_ids,
      sample,
      sample_strategy,
      max_depth,
      compact: compactArg,
      format,
      raw,
      framework_filter,
      include_properties,
      from_result: fromResult,
      population: savedPopulation,
      exclude_dev,
    }) => {
      const compact = format != null ? format === 'compact' : compactArg;
      // One switch so every selection path below honours the strategy; three
      // call sites drifting apart is how a flag silently applies to only one.
      const pickNodes = (
        snap: IHeapSnapshot,
        filter: (n: IHeapNode) => boolean,
        limit: number,
      ) =>
        sample_strategy === 'stratified' || sample_strategy === 'spread'
          ? sampleAcrossPopulation(snap, filter, limit)
          : sample_strategy === 'newest'
            ? newestOfPopulation(snap, filter, limit)
            : filterLargestObjectsCounted(snap, filter, limit);

      try {
        const snapshot = getSnapshot();

        let nodes: IHeapNode[];
        let label: string;
        // How many nodes MATCHED, as opposed to how many were traced. Without
        // it, a verdict drawn from the top 5 reads the same whether the
        // population was 5 or 23,918.
        let population = 0;

        // A saved result stands in for an explicit id list (see
        // result-handles.ts): same code path, ids never printed.
        const from_result = fromResult ?? savedPopulation;
        const effectiveNodeIds =
          node_ids && node_ids.length > 0
            ? node_ids
            : from_result != null
              ? resolveSavedNodeIds(from_result)
              : null;
        if (effectiveNodeIds && effectiveNodeIds.length > 0) {
          nodes = [];
          for (const id of effectiveNodeIds) {
            const node = snapshot.getNodeById(id);
            if (node) nodes.push(node);
          }
          // Explicit ids ARE the population; nothing was sampled away.
          population = nodes.length;
          label = `${nodes.length} specified node(s)`;
        } else if (shape && shape.length > 0) {
          const requiredProps = new Set(shape);
          ({nodes, matched: population} = pickNodes(
            snapshot,
            node => {
              if (node.type !== 'object' || node.id <= 3) return false;
              const foundProps = new Set<string>();
              for (const edge of node.references) {
                if (edge.type === 'property') {
                  const name = String(edge.name_or_index);
                  if (requiredProps.has(name)) foundProps.add(name);
                }
              }
              return foundProps.size === requiredProps.size;
            },
            sample,
          ));
          label = `shape {${shape.join(', ')}}`;
        } else if (name_prefix) {
          ({nodes, matched: population} = pickNodes(
            snapshot,
            node => node.name.startsWith(name_prefix),
            sample,
          ));
          label = `prefix "${name_prefix}"`;
        } else if (class_name) {
          // Try exact match first
          ({nodes, matched: population} = pickNodes(
            snapshot,
            node => node.name === class_name,
            sample,
          ));
          // Fall back to substring match (handles V8 detached DOM names
          // like "Detached <div>" which contain angle brackets)
          if (nodes.length === 0) {
            ({nodes, matched: population} = pickNodes(
              snapshot,
              node => node.name.includes(class_name),
              sample,
            ));
          }
          label = `"${class_name}"`;
        } else {
          return errorResult(
            new Error(
              'Either class_name, name_prefix, shape, node_ids, from_result or population must be provided.',
            ),
          );
        }

        if (nodes.length === 0) {
          const suggestions: string[] = [`No objects found for ${label}.`, ''];
          if (class_name) {
            suggestions.push(
              `**Possible reasons:**`,
              `- The class name may not match exactly — V8 uses constructor names, not class declarations`,
              `- For DOM nodes, try \`name_prefix: "Detached"\` instead of class_name`,
              `- For shape-based queries, use \`memlab_find_by_shape\` with property names instead`,
              '',
              `**Try instead:**`,
              `- \`memlab_search_nodes\` with a regex pattern to find partial matches`,
              `- \`memlab_class_histogram\` to see all class names in the snapshot`,
              `- \`memlab_find_by_property\` if you know a property name on the target objects`,
            );
          }
          return toolResult(suggestions.join('\n'));
        }

        const patterns = new Map<
          string,
          {
            steps: TraceStep[];
            count: number;
            example_ids: number[];
            total_retained: number;
            devOnly: boolean;
          }
        >();
        let noTrace = 0;
        const routes = {production: 0, devOnly: 0, undecided: 0};
        let earlyStop = false;
        const EARLY_STOP_THRESHOLD = 5;

        for (let ni = 0; ni < nodes.length; ni++) {
          const node = nodes[ni];
          const {steps: rawTrace, route} = exclude_dev
            ? getProductionTrace(snapshot, node)
            : {steps: getRetainerTrace(node), route: 'shortest'};
          const trace =
            rawTrace != null && raw !== true
              ? withModuleHead(snapshot, rawTrace)
              : rawTrace;
          if (!trace) {
            noTrace++;
            continue;
          }
          if (route === 'production') routes.production++;
          else if (route === 'dev-only') routes.devOnly++;
          else if (route === 'undecided') routes.undecided++;
          const devOnly = route === 'dev-only';

          const steps =
            max_depth != null && max_depth > 0 && max_depth < trace.length
              ? trace.slice(0, max_depth)
              : trace;
          const key = `${devOnly ? 'dev-only|' : ''}${traceToKey(steps, framework_filter)}`;

          const existing = patterns.get(key);
          if (existing) {
            existing.count++;
            if (existing.example_ids.length < 3) {
              existing.example_ids.push(node.id);
            }
            existing.total_retained += node.retainedSize;
          } else {
            patterns.set(key, {
              steps,
              count: 1,
              example_ids: [node.id],
              total_retained: node.retainedSize,
              devOnly,
            });
          }

          const tracedSoFar = ni + 1 - noTrace;
          if (
            tracedSoFar >= EARLY_STOP_THRESHOLD &&
            patterns.size === 1 &&
            ni < nodes.length - 1
          ) {
            earlyStop = true;
            break;
          }
        }

        const sorted = [...patterns.values()].sort((a, b) => b.count - a.count);
        let patternHeaderIndex = -1;
        const totalSampled = sorted.reduce((s, p) => s + p.count, 0) + noTrace;

        const modifiers: string[] = [];
        if (max_depth) modifiers.push(`depth limited to ${max_depth}`);
        if (compact) modifiers.push('compact');
        if (framework_filter) modifiers.push('framework filtered');
        if (earlyStop) modifiers.push('early termination — high confidence');
        const modStr = modifiers.length > 0 ? `, ${modifiers.join(', ')}` : '';

        // The fraction, not the count, is what licenses a conclusion. Below
        // this the tool states what it saw and refuses to generalize from it.
        const REPRESENTATIVE_FRACTION = 0.2;
        const coverage = population > 0 ? totalSampled / population : 1;
        const representative =
          population <= totalSampled || coverage >= REPRESENTATIVE_FRACTION;
        const ofPopulation =
          population > totalSampled
            ? ` of ${population} matching — ${(coverage * 100).toFixed(1)}% sampled`
            : '';

        const lines = [
          `Retainer summary for ${label} (${totalSampled} sampled${ofPopulation}${modStr})`,
          '',
        ];
        const routeNote = devRouteNote(routes);
        if (routeNote != null) lines.push(routeNote, '');

        // One or two listed ids "share a pattern" trivially: the path of an
        // instance is not evidence about its class.
        const fewListed =
          effectiveNodeIds != null &&
          effectiveNodeIds.length > 0 &&
          totalSampled < 3;
        if (sorted.length === 1) {
          const conf = earlyStop
            ? ' (early termination — all samples matched)'
            : '';
          if (fewListed) {
            const cls = nodes[0]?.name ?? '<class>';
            lines.push(
              `**${totalSampled} listed instance${totalSampled === 1 ? '' : 's'}, one retainer path.** That is the path of ${totalSampled === 1 ? 'this object' : 'these objects'}, not of the class. ` +
                `To survey the class, cluster many instances: \`memlab_trace_all({class_name: ${JSON.stringify(cls)}, sample_target: 200, sample_order: "newest"})\` (the newest, i.e. the growth cohort) or \`sample_order: "spread"\`.`,
              '',
            );
          } else if (representative) {
            lines.push(
              `**All ${sorted[0].count} sampled instances share the same retainer pattern** — likely a single root cause.${conf}`,
              '',
            );
          } else {
            // Refusing the "single root cause" phrasing here is the point. A
            // measured case reported it from 5 samples where the full
            // population held 1,468 distinct paths, the largest covering 2.2%
            // — and a dismissal written from that verdict names the wrong
            // artifact family.
            lines.push(
              `**All ${sorted[0].count} sampled instances share the same retainer pattern**, but they are ` +
                `only ${(coverage * 100).toFixed(1)}% of the ${population} matching nodes.${conf}`,
              '',
              `> ⚠️ **This does NOT establish a single root cause.** The sample is picked by retained ` +
                `size, so it is biased toward whichever subtree is largest, and a uniform top-${totalSampled} ` +
                `is routine in populations that hold thousands of distinct paths. Run ` +
                `\`memlab_trace_all\` over the full population before making that claim, or re-run with \`sample_strategy: "stratified"\` (spreads the sample across the id range and the retained-size deciles instead of taking the largest), or raise \`sample\`.`,
              '',
            );
          }
        } else {
          // Filled in after the render-dedup pass below, so the count reflects
          // what is actually printed rather than the raw trace-key count.
          patternHeaderIndex = lines.length;
          lines.push('', '');
        }

        const filterSteps = (steps: TraceStep[]): TraceStep[] =>
          framework_filter
            ? steps.filter(
                (s, i) =>
                  i === 0 || i === steps.length - 1 || !isFrameworkStep(s),
              )
            : steps;
        const formatFn = compact
          ? (steps: TraceStep[]) =>
              formatTraceChainCompact(steps, framework_filter)
          : (steps: TraceStep[]) => formatTraceChain(filterSteps(steps));

        const getDisplaySteps = (p: {steps: TraceStep[]}) =>
          compact ? filterSteps(p.steps) : p.steps;

        let commonPrefixLen = 0;
        if (sorted.length > 1) {
          const allSteps = sorted.map(getDisplaySteps);
          const minLen = Math.min(...allSteps.map(s => s.length));
          for (let ci = 0; ci < minLen - 1; ci++) {
            const ref = allSteps[0][ci];
            const refKey = `${ref.name}(${ref.type})${ref.edgeName ?? ''}`;
            if (
              allSteps.every(s => {
                const step = s[ci];
                return (
                  `${step.name}(${step.type})${step.edgeName ?? ''}` === refKey
                );
              })
            ) {
              commonPrefixLen = ci + 1;
            } else {
              break;
            }
          }
        }

        if (commonPrefixLen >= 2) {
          const prefixSteps = getDisplaySteps(sorted[0]).slice(
            0,
            commonPrefixLen,
          );
          lines.push(`**Common prefix** (${commonPrefixLen} nodes):`);
          lines.push(formatFn(prefixSteps));
          lines.push('');
        }

        // Second dedup pass, on the RENDERED path. Grouping by trace key is not
        // sufficient: the display elides a common prefix, so two patterns whose
        // keys differ only upstream of that prefix render byte-identically and
        // were printed as separate "distinct patterns" — measured as 10 patterns
        // with 1 distinct body. Merge on what the caller actually sees.
        const rendered = sorted.map(p => {
          const displaySteps =
            commonPrefixLen >= 2
              ? getDisplaySteps(p).slice(commonPrefixLen)
              : p.steps;
          const body =
            commonPrefixLen >= 2
              ? `… → ${formatFn(displaySteps)}`
              : formatFn(displaySteps);
          return p.devOnly ? `[DEV-ONLY — no production path] ${body}` : body;
        });
        const merged: Array<{
          body: string;
          count: number;
          total_retained: number;
          example_ids: number[];
          steps: TraceStep[];
        }> = [];
        const mergedByBody = new Map<string, (typeof merged)[number]>();
        for (let i = 0; i < sorted.length; i++) {
          const body = rendered[i];
          const existing = mergedByBody.get(body);
          if (existing) {
            existing.count += sorted[i].count;
            existing.total_retained += sorted[i].total_retained;
            for (const id of sorted[i].example_ids) {
              if (existing.example_ids.length < 3)
                existing.example_ids.push(id);
            }
          } else {
            const entry = {
              body,
              count: sorted[i].count,
              total_retained: sorted[i].total_retained,
              example_ids: [...sorted[i].example_ids],
              steps: getDisplaySteps(sorted[i]),
            };
            mergedByBody.set(body, entry);
            merged.push(entry);
          }
        }
        merged.sort((a, b) => b.count - a.count);

        // A linked list of varying length renders as N patterns that are
        // identical except for one repeat count — `.next → ×26 Object`,
        // `×27`, `×28`, … Measured: one call with `sample: 60` produced 13
        // such patterns, thirteen screens of near-identical chain whose entire
        // content was "this is ONE list and its length varies from 26 to 38".
        // Collapsing them to a range is both cheaper and a clearer statement of
        // the finding — the varying length IS the leak.
        const repeatCollapsedFrom = merged.length;
        const byRepeatShape = new Map<string, (typeof merged)[number]>();
        const repeatRanges = new Map<string, {min: number; max: number}>();
        const shapeOf = (body: string): string => body.replace(/×\d+/g, '×N');
        const collapsedByRepeat: typeof merged = [];
        for (const entry of merged) {
          const shape = shapeOf(entry.body);
          const counts = [...entry.body.matchAll(/×(\d+)/g)].map(m =>
            Number(m[1]),
          );
          const existing = byRepeatShape.get(shape);
          const range = repeatRanges.get(shape);
          const lo = counts.length > 0 ? Math.min(...counts) : 0;
          const hi = counts.length > 0 ? Math.max(...counts) : 0;
          if (existing != null && counts.length > 0) {
            existing.count += entry.count;
            existing.total_retained += entry.total_retained;
            for (const id of entry.example_ids) {
              if (existing.example_ids.length < 3)
                existing.example_ids.push(id);
            }
            if (range != null) {
              range.min = Math.min(range.min, lo);
              range.max = Math.max(range.max, hi);
            }
          } else {
            byRepeatShape.set(shape, entry);
            if (counts.length > 0) repeatRanges.set(shape, {min: lo, max: hi});
            collapsedByRepeat.push(entry);
          }
        }
        // Rewrite each collapsed body to show the RANGE it now stands for.
        for (const entry of collapsedByRepeat) {
          const range = repeatRanges.get(shapeOf(entry.body));
          if (range == null || range.min === range.max) continue;
          let seen = false;
          entry.body = entry.body.replace(/×\d+/g, m => {
            if (seen) return m;
            seen = true;
            return `×${range.min}–${range.max}`;
          });
        }
        merged.length = 0;
        merged.push(...collapsedByRepeat);
        merged.sort((a, b) => b.count - a.count);
        const repeatNote =
          merged.length < repeatCollapsedFrom
            ? ` _(${repeatCollapsedFrom} patterns collapsed to ${merged.length}: they are the same chain at different repeat lengths, shown as a range — a chain whose length VARIES across instances is the signature of an unbounded linked list, not of distinct retainers.)_`
            : '';

        if (patternHeaderIndex >= 0) {
          const collapsedNote =
            merged.length < sorted.length
              ? ` _(${sorted.length} trace keys collapsed to ${merged.length}: they differ only above the common prefix and are identical as shown.)_`
              : '';
          lines[patternHeaderIndex] =
            merged.length === 1
              ? representative
                ? `**All ${totalSampled} sampled instances share ONE retainer path** — a single root cause:${collapsedNote}`
                : `**All ${totalSampled} sampled instances share ONE retainer path**, but that is only ` +
                  `${(coverage * 100).toFixed(1)}% of the ${population} matching nodes — NOT evidence of a ` +
                  `single root cause. Confirm with \`memlab_trace_all\` over the full population.${collapsedNote}`
              : `**${merged.length} distinct retainer patterns found**${collapsedNote}${repeatNote}`;
        }

        // Patterns that diverge only at the very end still print their whole
        // path each. Measured: one call with 12 sampled nodes produced nine
        // patterns whose first thirteen hops were identical and which differed
        // in ONE edge name (`feedQueryReference` / `megaphoneQueryReference` /
        // `storiesTrayQueryReference` / …), for several thousand tokens of
        // near-duplicate text. Print the shared prefix once and let each pattern
        // show only where it actually diverges.
        //
        // Only for single-line bodies: the multi-line rendering has its own
        // structure and re-flowing it here would fight that, for no gain — the
        // duplication this targets is a property of the compact form.
        const sharedPrefix = commonPathPrefix(merged.map(p => p.body));
        if (sharedPrefix != null) {
          lines.push(
            `**All ${merged.length} patterns share these first ${sharedPrefix.segments} steps, as shown:**`,
            '',
            `    ${sharedPrefix.prefix}`,
            '',
            '_Each pattern below shows only the part AFTER that prefix — the steps where they actually differ. ' +
              'A step here is a segment of the line above, which may stand in for several filtered frames._',
            '',
          );
        }

        // Compact bodies are ` → `-separated; full ones are one hop per
        // `--edge--> `.
        const compactBody = (body: string): boolean => body.includes(PATH_SEP);
        const segsOf = (body: string): string[] =>
          compactBody(body)
            ? body.split(PATH_SEP).slice(sharedPrefix?.segments ?? 0)
            : body.split(/(?<=--> )/);
        const joinSegs = (body: string, segs: string[]): string =>
          segs.join(compactBody(body) ? PATH_SEP : '');
        const heads = priorSharedHeads(merged.map(p => segsOf(p.body)));
        for (let i = 0; i < merged.length; i++) {
          const p = merged[i];
          const pct = ((p.count / totalSampled) * 100).toFixed(0);
          lines.push(
            `### Pattern ${i + 1}: ${p.count}/${totalSampled} instances (${pct}%), ${formatBytes(p.total_retained)} retained`,
          );
          lines.push('');
          const head = heads[i];
          const shownSegs =
            head != null ? segsOf(p.body).slice(head.shared) : segsOf(p.body);
          if (head != null) {
            lines.push(
              `_Same as Pattern ${head.ref + 1} for its first ${head.shared} steps, then:_ … ${compactBody(p.body) ? '→ ' : ''}${joinSegs(p.body, shownSegs)}`,
            );
          } else {
            lines.push(
              sharedPrefix != null && compactBody(p.body)
                ? `… → ${joinSegs(p.body, segsOf(p.body))}`
                : p.body,
            );
          }
          // An elided compact line can be one hop (`… → Item`): the holder
          // is in the elided part. The tail is printed whole so every
          // pattern names what holds its instances.
          const tailLen = Math.min(COMPACT_TAIL_HOPS, p.steps.length);
          if (
            compact &&
            shownSegs.filter(seg => seg !== COMPACT_GAP_MARKER && seg !== '…')
              .length < tailLen
          ) {
            lines.push(
              `Tail (last ${tailLen} hops): ${tailLen < p.steps.length ? '… → ' : ''}${formatTraceChainCompact(p.steps.slice(-tailLen), false)}`,
            );
          }
          lines.push('');
          lines.push(
            `Example nodes: ${p.example_ids.map(id => `@${id}`).join(', ')}`,
          );

          if (include_properties) {
            for (const exId of p.example_ids.slice(0, 2)) {
              const exNode = snapshot.getNodeById(exId);
              if (!exNode) continue;
              const props: string[] = [];
              for (const edge of exNode.references) {
                if (
                  edge.type === 'property' ||
                  edge.type === 'element' ||
                  edge.type === 'context'
                ) {
                  const target = edge.toNode;
                  if (target.id <= 3) continue;
                  let valPreview: string;
                  if (target.isString) {
                    const strNode = target.toStringNode();
                    const sv = strNode?.stringValue ?? target.name;
                    valPreview = `"${sv.length > 30 ? sv.slice(0, 27) + '...' : sv}"`;
                  } else {
                    valPreview = `${target.name} (${target.type})`;
                  }
                  props.push(`${String(edge.name_or_index)}: ${valPreview}`);
                  if (props.length >= 8) break;
                }
              }
              if (props.length > 0) {
                lines.push(`  @${exId} properties: {${props.join(', ')}}`);
              }
            }
          }

          lines.push('');
        }

        if (noTrace > 0) {
          const noTraceNodes = nodes.filter(n => !n.hasPathEdge);
          const withReferrers = noTraceNodes.filter(
            n => n.numOfReferrers > 0,
          ).length;
          const noReferrers = noTrace - withReferrers;
          const parts: string[] = [
            `${noTrace} instance(s) had no retainer path:`,
          ];
          if (noReferrers > 0) {
            parts.push(
              `${noReferrers} with no referrers (GC-eligible, safe to ignore)`,
            );
          }
          if (withReferrers > 0) {
            parts.push(
              `${withReferrers} with referrers but no GC root path (possibly weak-only retention — use \`memlab_get_referrers\` to inspect)`,
            );
          }
          lines.push(`(${parts.join('; ')})`);
        }

        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

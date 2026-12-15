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
import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import memlabCore from '@memlab/core';
import {z} from 'zod';
import {
  fromResultParam,
  populationParam,
  resolveSavedNodeIds,
} from '../result-handles.js';
import {getSnapshot, getSnapshotMetadata} from '../heap-state.js';
import {
  devRouteNote,
  formatTraceChain,
  formatTraceChainCompact,
  getProductionTrace,
  getRetainerTrace,
  traceToKey,
  priorSharedHeads,
  type TraceStep,
} from './retainer-summary.js';
import {
  boundedDominatorRetainedSize,
  capEdgeName,
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  newestNodes,
  stratifyNodes,
  toolResult,
} from '../utils.js';
import {classInstances} from './eval.js';
import {resolveClassName, resolvedNote} from '../class-name-resolve.js';

const {NumericSet} = memlabCore;

// Tracing is a pointer walk per node, so the whole population is affordable at
// heap scale — but not without a bound, because a pathological graph turns it
// into the load-time dominator pass all over again.
const DEFAULT_MAX_TRACE = 200000;

export interface TraceCluster {
  key: string;
  steps: TraceStep[];
  count: number;
  selfSize: number;
  exampleIds: number[];
  // Member ids, capped: retained-size accounting needs the set, but holding
  // every id of a million-member cluster costs more than the answer is worth.
  ids: number[];
  idsTruncated: boolean;
  // Every member has no production path (see `getProductionTrace`).
  devOnly?: boolean;
}

const MAX_IDS_PER_CLUSTER = 50000;
/** Clusters past `limit` listed one line each, and the hops each shows. */
const SHAPE_ROWS = 15;
const SHAPE_TAIL_HOPS = 4;

/**
 * Render a cluster's chain. When a path was truncated for grouping, its last
 * step still carries the edge leading to the next hop, and that edge IS part
 * of the grouping key — so suppressing it (which is correct for a complete
 * path, whose last node is the target) renders two distinct clusters
 * byte-identically. Show it, with a marker for the hops beyond.
 */
export function renderClusterChain(
  steps: TraceStep[],
  compact?: {frameworkFilter: boolean},
): string {
  const last = steps[steps.length - 1];
  const edge = last?.edgeName != null ? capEdgeName(last.edgeName) : null;
  if (compact != null) {
    const base = formatTraceChainCompact(steps, compact.frameworkFilter);
    return edge != null ? `${base}.${edge} → ⋯` : base;
  }
  const base = formatTraceChain(steps);
  return edge != null ? `${base} --${edge}--> ⋯` : base;
}

/**
 * The nodes `sel` names. `instancesOnly`: a `className` selects the class's
 * instances, not the constructor, code or string V8 names after it.
 */
export function selectPopulation(
  snapshot: IHeapSnapshot,
  sel: {
    nodeIds?: number[];
    className?: string;
    shape?: string[];
    instancesOnly?: boolean;
  },
): IHeapNode[] {
  const out: IHeapNode[] = [];
  if (sel.nodeIds != null && sel.nodeIds.length > 0) {
    for (const id of sel.nodeIds) {
      const n = snapshot.getNodeById(id);
      if (n != null) out.push(n);
    }
    return out;
  }
  const want = sel.shape != null ? new Set(sel.shape) : null;
  snapshot.nodes.forEach(node => {
    if (node.id <= 3) return;
    if (sel.className != null) {
      if (node.name !== sel.className) return;
    } else if (want != null) {
      const remaining = new Set(want);
      for (const e of node.references) {
        if (e.type !== 'property') continue;
        remaining.delete(String(e.name_or_index));
        if (remaining.size === 0) break;
      }
      if (remaining.size > 0) return;
    }
    out.push(node);
  });
  return sel.className != null && sel.instancesOnly === true
    ? classInstances(out, sel.className)
    : out;
}

export {newestNodes};

/**
 * The id range a `newestNodes` cohort spans: its odd (aged) ids, plus how
 * many even ids filled it. The cohort is not one descending list then.
 */
export function cohortIdRange(nodes: IHeapNode[]): string {
  let lo = Infinity;
  let hi = -Infinity;
  let even = 0;
  for (const n of nodes) {
    if (n.id % 2 === 0) {
      even++;
      continue;
    }
    lo = Math.min(lo, n.id);
    hi = Math.max(hi, n.id);
  }
  const range = hi >= lo ? `ids @${lo}–@${hi}` : 'no odd ids';
  return even > 0
    ? `${range}, plus ${formatNumber(even)} even-id node(s), which have no age`
    : range;
}

export function clusterByRetainerPath(
  nodes: IHeapNode[],
  frameworkFilter: boolean,
  maxTrace: number,
  // Hops from the GC root to key on. Paths are root-first, so truncating keeps
  // the owner side and collapses per-instance leaves — the difference between
  // "one owner, 40,000 objects" and 26,000 one-object paths that differ only
  // in which array index they sit at.
  maxDepth?: number,
  // When set, group each node by its production path instead of its raw
  // shortest path.
  excludeDevIn?: IHeapSnapshot,
): {
  clusters: TraceCluster[];
  traced: number;
  noPath: number;
  truncated: boolean;
  routes: {production: number; devOnly: number; undecided: number};
} {
  const byKey = new Map<string, TraceCluster>();
  let traced = 0;
  let noPath = 0;
  let truncated = false;
  const routes = {production: 0, devOnly: 0, undecided: 0};
  for (const node of nodes) {
    if (traced + noPath >= maxTrace) {
      truncated = true;
      break;
    }
    const {steps, route} =
      excludeDevIn != null
        ? getProductionTrace(excludeDevIn, node)
        : {steps: getRetainerTrace(node), route: 'shortest'};
    if (steps == null) {
      noPath++;
      continue;
    }
    traced++;
    if (route === 'production') routes.production++;
    else if (route === 'dev-only') routes.devOnly++;
    else if (route === 'undecided') routes.undecided++;
    const devOnly = route === 'dev-only';
    const keySteps =
      maxDepth != null && maxDepth > 0 && maxDepth < steps.length
        ? steps.slice(0, maxDepth)
        : steps;
    const key = `${devOnly ? 'dev-only|' : ''}${traceToKey(keySteps, frameworkFilter)}`;
    const existing = byKey.get(key);
    if (existing != null) {
      existing.count++;
      existing.selfSize += node.self_size;
      if (existing.exampleIds.length < 3) existing.exampleIds.push(node.id);
      if (existing.ids.length < MAX_IDS_PER_CLUSTER) existing.ids.push(node.id);
      else existing.idsTruncated = true;
    } else {
      byKey.set(key, {
        key,
        steps: keySteps,
        count: 1,
        selfSize: node.self_size,
        exampleIds: [node.id],
        ids: [node.id],
        idsTruncated: false,
        devOnly,
      });
    }
  }
  const clusters = [...byKey.values()].sort((a, b) => b.count - a.count);
  return {clusters, traced, noPath, truncated, routes};
}

export function registerTraceAll(server: McpServer): void {
  server.tool(
    'memlab_trace_all',
    'Retainer-trace an ENTIRE population and cluster the paths server-side, instead of sampling a handful and hoping they are representative.\n\n' +
      '`memlab_retainer_summary` samples ~10 instances and stops early once they agree, which is the right default for a quick read but is structurally unable to find a minority path: a cluster holding 3% of the objects and 60% of the bytes is invisible to it, and that cluster is very often the leak. This traces every member (bounded, and it says so when the bound is hit), groups by structural path signature, and reports each cluster with its share of the population — so the output cost is the number of DISTINCT paths, not the size of the population.\n\n' +
      'Select by class, shape or explicit ids. Use it when a population is large enough that "are they all retained the same way?" is the question, and when a sampled answer has already been used to justify a conclusion.\n\n' +
      'On a population too large to trace whole, pass `sample_target` rather than skipping the tool: it traces a STRATIFIED sample spread across the id range and retained-size deciles, which still finds a 3% minority cluster, where the default bound truncates off the top of the id order and keeps only the oldest instances.\n\n' +
      'This is also the retainer SURVEY: `{class_name, sample_target: 200, sample_order: "newest"}` traces the 200 newest instances (the growth cohort) and clusters them by path signature (edge names and class names, indexes collapsed), each cluster with its count, share and example id. `n` and `sample` are read as `sample_target`.',
    {
      class_name: z
        .string()
        .optional()
        .describe(
          'Trace every instance of this class (exact name match; a name absent from the snapshot resolves to its only near miss, such as `system / JSArrayBufferData` for `JSArrayBufferData`, and the reply says so).',
        ),
      shape: z
        .array(z.string())
        .optional()
        .describe(
          'Trace every object carrying ALL of these properties — the usable selector on a minified heap.',
        ),
      node_ids: z
        .array(z.number())
        .optional()
        .describe('Trace exactly these node ids.'),
      from_result: fromResultParam(),
      population: populationParam(),
      framework_filter: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Collapse V8/framework internals (system / Context, PromiseReaction, …) out of the grouping key so structurally identical application paths cluster together (default true).',
        ),
      limit: z
        .number()
        .optional()
        .default(8)
        .describe('Clusters to render in full (default 8).'),
      exact_bytes: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Compute dominator-deduped retained bytes for each rendered cluster (default true). Turn off on very large populations if the walk is slow; self size is always reported.',
        ),
      max_depth: z
        .number()
        .optional()
        .describe(
          'Group on the first N hops from the GC ROOT instead of the whole path. Defaults to the whole path, which is exact but fragments when the leaf hop is per-instance — a per-chat property edge or a per-event listener array gives nearly one path per object. Try 5-7 to see owners rather than instances.',
        ),
      max_trace: z
        .number()
        .optional()
        .default(DEFAULT_MAX_TRACE)
        .describe(
          `Safety bound on how many nodes to trace (default ${formatNumber(DEFAULT_MAX_TRACE)}). Truncation is always reported — a partial sweep is never presented as a complete one.`,
        ),
      sample_target: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'Trace a STRATIFIED sample of this many objects instead of the first `max_trace`, spread across the id range and retained-size deciles. Hitting `max_trace` truncates off the TOP of the population, which is id order — the oldest instances, which is the cohort least likely to contain the leak, and the report then says "partial sweep" without saying partial in which direction. This tool exists to find minority paths a 10-instance sample misses, and on a population too big to trace whole it was simply avoided instead. A stratified 5,000 still finds a 3% cluster; the first 5,000 by id may not contain one.',
        ),
      sample_order: z
        .enum(['spread', 'newest', 'stratified'])
        .optional()
        .default('spread')
        .describe(
          'With `sample_target`: `spread` (default; `stratified` is the same) is the stratified sample; `newest` takes the `sample_target` instances with the highest heap-object ids — allocated last, so on a growing population the cohort that grew. Compare the two when the newest instances may be retained differently from the old ones. `sample_strategy` is read as this, as memlab_retainer_summary names it.',
        ),
      format: z
        .enum(['full', 'compact'])
        .optional()
        .default('full')
        .describe(
          '`compact`: one line per rendered path, `#k ×objects (share, retained): Name.edge → Name.edge → …` (abbreviated names, framework frames folded to ⋯ when `framework_filter` is on), a head shared with an earlier path printed as `= #j for N hops`, and no cluster table. `full` (default): the table, then a block per path.',
        ),
      exclude_dev: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "Cluster on each object's shortest PRODUCTION path — one that crosses no React DEV (`_owner`/`_debug*`), Fast Refresh or devtools edge — instead of its raw shortest path (default true). On a dev build the raw shortest path is often a Fast Refresh path that hides the real retainer. Costs nothing on a production build. Objects with no production path form DEV-ONLY clusters. Pass false for raw shortest paths.",
        ),
    },
    async ({
      class_name: requestedClassName,
      shape,
      node_ids: listedIds,
      from_result: fromResult,
      population: savedPopulation,
      framework_filter,
      limit,
      exact_bytes,
      max_depth,
      max_trace,
      sample_target,
      sample_order,
      format,
      exclude_dev,
    }) => {
      const compact =
        format === 'compact' ? {frameworkFilter: framework_filter} : undefined;
      try {
        const snapshot = getSnapshot();
        const from_result = fromResult ?? savedPopulation;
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
        let class_name = requestedClassName;
        let resolvedLine: string | null = null;
        if (class_name != null) {
          const r = resolveClassName(snapshot, class_name);
          if (r.resolved) {
            resolvedLine = resolvedNote(class_name, r.name);
            class_name = r.name;
          }
        }
        const selectors = [
          class_name != null,
          shape != null && shape.length > 0,
          node_ids != null && node_ids.length > 0,
        ].filter(Boolean).length;
        if (selectors !== 1) {
          return errorResult(
            new Error(
              'Pass exactly one of class_name / shape / node_ids (or from_result) — combining them would make the reported population ambiguous.',
            ),
          );
        }

        const nodes = selectPopulation(snapshot, {
          nodeIds: node_ids,
          className: class_name,
          shape,
          instancesOnly: true,
        });
        if (nodes.length === 0) {
          return toolResult(
            'Nothing matched. Check the class name with `memlab_class_histogram` or the shape with `memlab_shape_histogram`.',
          );
        }

        const population = nodes.length;
        const newest = sample_order === 'newest';
        const sampled =
          sample_target != null && population > sample_target
            ? newest
              ? newestNodes(nodes, sample_target)
              : stratifyNodes(nodes, sample_target)
            : nodes;
        const {clusters, traced, noPath, truncated, routes} =
          clusterByRetainerPath(
            sampled,
            framework_filter,
            // A stratified sample must not then be truncated by the safety bound,
            // or the spread is thrown away and only the low ids survive.
            sampled === nodes ? max_trace : Math.max(max_trace, sampled.length),
            max_depth,
            exclude_dev ? snapshot : undefined,
          );
        if (clusters.length === 0) {
          return toolResult(
            `All ${formatNumber(nodes.length)} matched objects have no retainer path — they are unreachable and awaiting collection, not retained. Nothing to trace.`,
          );
        }

        const label =
          class_name != null
            ? `class \`${class_name}\``
            : shape != null
              ? `shape \`{${shape.join(', ')}}\``
              : `${formatNumber(nodes.length)} explicit id(s)`;

        const meta = getSnapshotMetadata();
        const rendered = clusters.slice(0, limit);
        const bytesByKey = new Map<
          string,
          {retained: number; exact: boolean}
        >();
        if (exact_bytes) {
          for (const c of rendered) {
            // Only the rendered clusters get the dominator walk: it is the
            // expensive part, and a cluster nobody sees does not need a number
            // attached to it. Member ids were collected during the single
            // clustering pass, so this does not re-walk the population.
            const bytes = boundedDominatorRetainedSize(
              new NumericSet(c.ids),
              snapshot,
            );
            bytesByKey.set(c.key, {
              retained: bytes.retained,
              exact: bytes.exact && !c.idsTruncated,
            });
          }
        }

        const totalTraced = traced;
        const rows = rendered.map((c, i) => {
          const bytes = bytesByKey.get(c.key);
          return [
            String(i + 1),
            formatNumber(c.count),
            `${((c.count / totalTraced) * 100).toFixed(1)}%`,
            formatBytes(c.selfSize),
            bytes != null
              ? `${formatBytes(bytes.retained)}${bytes.exact ? '' : ' (ub)'}`
              : '—',
            `@${c.exampleIds[0]}`,
          ];
        });

        const lines: string[] = [
          `## Retainer paths for ${label}`,
          '',
          ...(resolvedLine != null ? [resolvedLine, ''] : []),
          `**${formatNumber(traced)} of ${formatNumber(population)} traced** into **${formatNumber(clusters.length)} distinct path${clusters.length === 1 ? '' : 's'}**` +
            `${noPath > 0 ? `; ${formatNumber(noPath)} had no retainer path (unreachable, awaiting collection)` : ''}` +
            `${truncated ? `. ⚠ Stopped at the ${formatNumber(max_trace)}-node bound, so this is a partial sweep — raise max_trace, or pass sample_target to spread the budget across the population instead of taking it off the top` : ''}.`,
          '',
          ...(sampled !== nodes && newest
            ? [
                `_Newest ${formatNumber(sampled.length)} of ${formatNumber(population)} by heap-object id ` +
                  `(${cohortIdRange(sampled)}; same isolate only). Shares below are ` +
                  `shares of this cohort; re-run with \`sample_order: "spread"\` to compare it with the whole population._`,
                '',
              ]
            : []),
          ...(sampled !== nodes && !newest
            ? [
                `_Stratified sample: ${formatNumber(sampled.length)} of ${formatNumber(population)} ` +
                  `(${((sampled.length / population) * 100).toFixed(1)}%), spread across the id range and ` +
                  `retained-size deciles. Shares below are shares OF THE SAMPLE — a cluster's real population is ` +
                  `about ${(population / sampled.length).toFixed(1)}x its count here. A path absent from a sample ` +
                  `this size is unlikely but not impossible; re-run without \`sample_target\` to make the ` +
                  `claim exhaustive._`,
                '',
              ]
            : []),
          ...(compact == null
            ? [
                markdownTable(
                  ['#', 'Objects', 'Share', 'Self size', 'Retained', 'Example'],
                  rows,
                  new Set([1, 2, 3, 4]),
                ),
              ]
            : []),
        ];
        const routeNote = devRouteNote(routes);
        if (routeNote != null) lines.push('', routeNote);

        // A path count close to the population count means the signature is
        // keying on something per-instance, and every cluster is a single
        // object wearing a path. That reads as "no dominant owner" when the
        // truth may be one owner and a per-instance leaf hop.
        if (max_depth == null && clusters.length > totalTraced * 0.5) {
          lines.push(
            '',
            `⚠ ${formatNumber(clusters.length)} paths for ${formatNumber(totalTraced)} objects — the full-depth signature is keying on a per-instance hop (a per-chat property edge, a per-event listener array), so almost every object is its own "path". Re-run with \`max_depth: 5\` (or 6-7) to group on the owner side of the chain instead. Shares below are computed over this fragmented grouping and should not be read as "no dominant owner".`,
          );
        }

        if (clusters.length > rendered.length) {
          const rest = clusters.slice(rendered.length);
          const restCount = rest.reduce((a, c) => a + c.count, 0);
          lines.push(
            '',
            `_${formatNumber(clusters.length - rendered.length)} further path(s) hold ${formatNumber(restCount)} object(s) (${((restCount / totalTraced) * 100).toFixed(1)}%); raise \`limit\` to render them._`,
          );
          // The rare shapes are where a new leak class shows up first, so
          // each gets one line: its count and the hops nearest the object.
          const shapes = rest.slice(0, SHAPE_ROWS);
          lines.push(
            '',
            `**Further path shapes** (${shapes.length < rest.length ? `the ${formatNumber(shapes.length)} largest of ${formatNumber(rest.length)}` : 'all'}; last ${SHAPE_TAIL_HOPS} hops):`,
            '',
            markdownTable(
              ['Objects', 'Share', 'Example', 'Path end'],
              shapes.map(c => [
                formatNumber(c.count),
                `${((c.count / totalTraced) * 100).toFixed(1)}%`,
                `@${c.exampleIds[0]}`,
                (c.steps.length > SHAPE_TAIL_HOPS ? '… ' : '') +
                  renderClusterChain(c.steps.slice(-SHAPE_TAIL_HOPS), compact),
              ]),
              new Set([0, 1]),
            ),
          );
        }

        // The whole point of a full sweep is that it can see what sampling
        // cannot, so say when it did.
        const minority = clusters.filter(
          c => c.count / totalTraced < 0.1 && c.count > 0,
        );
        if (clusters.length > 1) {
          const dominant = clusters[0];
          const dominantShare = (dominant.count / totalTraced) * 100;
          lines.push(
            '',
            dominantShare >= 95
              ? `**One path dominates** (${dominantShare.toFixed(1)}%): a single retention mechanism, and a fix at that owner addresses effectively the whole population.`
              : `**Retention is split across ${formatNumber(clusters.length)} paths**, the largest holding ${dominantShare.toFixed(1)}%. A fix aimed at one owner leaves the rest — size it against the cluster, not the class total.`,
          );
          if (minority.length > 0) {
            const minCount = minority.reduce((a, c) => a + c.count, 0);
            lines.push(
              '',
              `⚠ ${formatNumber(minority.length)} path(s) below 10% share, holding ${formatNumber(minCount)} object(s) in total. A 10-instance sample would very likely have missed every one of them; check whether any is the interesting one before concluding the population is homogeneous.`,
            );
          }
        }

        // A long head shared with an earlier path is named, not reprinted.
        const heads = priorSharedHeads(
          rendered.map(c =>
            c.steps.map(
              st => `${st.name}\u0000${st.type}\u0000${st.edgeName ?? ''}`,
            ),
          ),
        );
        if (compact != null) lines.push('');
        rendered.forEach((c, i) => {
          const bytes = bytesByKey.get(c.key);
          const head = heads[i];
          if (compact != null) {
            const share = `${((c.count / totalTraced) * 100).toFixed(1)}%`;
            lines.push(
              `**#${i + 1}** ×${formatNumber(c.count)} (${share}${bytes != null ? `, ${formatBytes(bytes.retained)}` : ''})${c.devOnly ? ' DEV-ONLY' : ''}: ` +
                (head != null
                  ? `= #${head.ref + 1} for ${head.shared} hops, then … → ${renderClusterChain(c.steps.slice(head.shared - 1), compact)}`
                  : renderClusterChain(c.steps, compact)) +
                ` · e.g. @${c.exampleIds[0]}`,
            );
            return;
          }
          lines.push(
            '',
            `### Path ${i + 1}${c.devOnly ? ' — DEV-ONLY (no production path)' : ''} — ${formatNumber(c.count)} object(s), ${((c.count / totalTraced) * 100).toFixed(1)}%${bytes != null ? `, ${formatBytes(bytes.retained)} retained` : ''}`,
            '',
            head != null
              ? `_Same as Path ${head.ref + 1} for its first ${head.shared} hops, then:_ … ${renderClusterChain(c.steps.slice(head.shared - 1))}`
              : renderClusterChain(c.steps),
            '',
            `Examples: ${c.exampleIds.map(id => `@${id}`).join(', ')}`,
          );
        });

        lines.push(
          '',
          `_Paths are grouped by structural signature${framework_filter ? ' with framework internals collapsed' : ''}; per-instance node ids in V8 internal names are normalized out, so two rows are never byte-identical. Retained bytes are dominator-deduped within a cluster and do not add up across clusters when one cluster dominates another._`,
          '',
          `Next: \`memlab_what_if\` to size a fix at one owner, \`memlab_identify\` to name the population, \`memlab_retainer_diff\` to see whether these paths are the ones that grew.${meta != null ? '' : ''}`,
        );
        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

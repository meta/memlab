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
 * `memlab_cohort_owners`: per growing class, who owns its newest instances
 * (or its largest ones, or all of them). See `cohort-owners.ts` for the
 * method.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import {z} from 'zod';
import {
  cohortOwners,
  largestFirst,
  newestFirst,
  ownerKindCell,
  spreadSample,
} from '../cohort-owners.js';
import {getFilePath, getSnapshot} from '../heap-state.js';
import {loadRunManifest} from '../run-manifest.js';
import {resolveRoundDir} from '../round-index.js';
import {withSnapshotAt} from '../snapshot-borrow.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';
import {resolveClassName, resolvedNote} from '../class-name-resolve.js';
import {
  growthShape,
  shapeCell,
  SHAPE_RULE,
  type GrowthShapeResult,
} from '../ladder-shape.js';
import {cachedDevReach} from './dev-artifacts.js';
import {normalizeClassName} from './sequence-analysis.js';

const STRING_TYPES = new Set([
  'string',
  'concatenated string',
  'sliced string',
]);
// Types whose instances are not an app population an owner explains.
const SKIP_TYPES = new Set([...STRING_TYPES, 'code', 'hidden', 'synthetic']);

/**
 * A node's class as `memlab_leak_report` prints it: an unnamed node reads
 * `(unnamed <type>)`, and a per-instance `@<id>` suffix is dropped.
 */
export function cohortClassLabel(node: {name: string; type: string}): string {
  const name = normalizeClassName(node.name).replace(/ @…$/, '');
  return name === '' ? `(unnamed ${node.type})` : name;
}

/**
 * A class name as a caller passes it (as the leak report or verdict table
 * prints it, or a `type::name` key), in `cohortClassLabel`'s form.
 */
export function canonicalClassLabel(label: string): string {
  let s = label.trim();
  const typed = /^([a-z ]+)::(.*)$/s.exec(s);
  if (typed != null) {
    s = typed[2] === '' ? `(unnamed ${typed[1]})` : typed[2];
  }
  return s.replace(/ @(\d+|…)$/, '');
}

/** Instances per class an owner-shape rung tallies before it samples. */
const SHAPE_SAMPLE = 20000;

/** A class's traceable instances in a snapshot, by class label. */
function instancesByClass(
  snap: IHeapSnapshot,
  names: Iterable<string>,
): Map<string, IHeapNode[]> {
  const byClass = new Map<string, IHeapNode[]>();
  const byValue = new Map<string, IHeapNode[]>();
  const classSeen = new Set<string>();
  for (const name of names) {
    byClass.set(name, []);
    byValue.set(name, []);
  }
  snap.nodes.forEach((node: IHeapNode) => {
    if (node.id <= 3) return;
    const isString = STRING_TYPES.has(node.type);
    const key = isString ? node.name : cohortClassLabel(node);
    const list = (isString ? byValue : byClass).get(key);
    if (list == null) return;
    if (!isString) classSeen.add(key);
    if (node.hasPathEdge) list.push(node);
  });
  // A string row's class is its value, matched whole: a leak report's string
  // row names one, and the owners of its copies are the question. It is
  // used only for a name no object has, since V8 also keeps each class
  // name as a string.
  for (const name of byClass.keys()) {
    if (!classSeen.has(name)) byClass.set(name, byValue.get(name) ?? []);
  }
  return byClass;
}

/**
 * Per class, the instances under each owner label in one rung: every
 * instance, or a spread sample scaled up to the class's population.
 */
function ownerCountsAt(
  snap: IHeapSnapshot,
  names: Iterable<string>,
): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const [name, nodes] of instancesByClass(snap, names)) {
    const tally = cohortOwners(snap, spreadSample(nodes, SHAPE_SAMPLE));
    const scale = tally.sampled > 0 ? nodes.length / tally.sampled : 0;
    out.set(
      name,
      new Map(
        tally.rows.map(row => [row.label, Math.round(row.count * scale)]),
      ),
    );
  }
  return out;
}

/** `step→flat (600 → 600 → 600)`: the shape and the count at each rung. */
export function ownerShapeCell(
  r: GrowthShapeResult,
  counts: readonly number[],
  hasSettle: boolean,
): string {
  return `${shapeCell(r, hasSettle)} (${counts.map(formatNumber).join(' → ')})`;
}

/** Instance counts by class label, for picking the growers. */
function classCounts(snapshot: IHeapSnapshot): Map<string, number> {
  const out = new Map<string, number>();
  snapshot.nodes.forEach((node: IHeapNode) => {
    if (node.id <= 3 || SKIP_TYPES.has(node.type)) return;
    const key = cohortClassLabel(node);
    out.set(key, (out.get(key) ?? 0) + 1);
  });
  return out;
}

/** The classes that gained the most instances from `base` to `target`. */
export function topGrowers(
  base: Map<string, number>,
  target: Map<string, number>,
  n: number,
): Array<{name: string; delta: number}> {
  const out: Array<{name: string; delta: number}> = [];
  for (const [name, count] of target) {
    const delta = count - (base.get(name) ?? 0);
    if (delta > 0) out.push({name, delta});
  }
  out.sort((a, b) => b.delta - a.delta);
  return out.slice(0, n);
}

type Selection = 'newest' | 'largest' | 'all';

/** The intro's description of which instances were tallied. */
function selectionPhrase(select: Selection, n: number): string {
  if (select === 'largest') {
    return `the ${formatNumber(n)} largest instances by retained size`;
  }
  if (select === 'all') {
    return `every instance, up to ${formatNumber(n)} (above that, ${formatNumber(n)} spread evenly over the heap ids)`;
  }
  return `the ${formatNumber(n)} newest instances (highest heap ids)`;
}

/** A class heading's `<k> newest of <N>` part. */
function sampleHeading(
  select: Selection,
  sampled: number,
  population: number,
): string {
  if (select === 'largest') {
    return `${formatNumber(sampled)} largest of ${formatNumber(population)}`;
  }
  if (select === 'all') {
    return sampled >= population
      ? `all ${formatNumber(population)}`
      : `${formatNumber(sampled)} of ${formatNumber(population)}, spread evenly — capped at \`n\`; raise it to tally every instance`;
  }
  return `${formatNumber(sampled)} newest of ${formatNumber(population)}`;
}

export function registerCohortOwners(server: McpServer): void {
  server.tool(
    'memlab_cohort_owners',
    "Per growing class, WHO OWNS ITS NEWEST INSTANCES: takes the `n` highest-id instances of each class (V8 hands out heap ids in increasing order, so they are the cohort a ladder added), maps each to its owner (nearest dominator with a class identity, as `helpers.owner`) and tallies the owners by shortest-path label (`module:<Name>.<export>`, `global:<name>`, as `helpers.pathLabel`), with the owners' retained size and whether the owner is the measurement harness or a dev-only module. " +
      "Each row also names the `Class.edge` the instances hang off (the nearest named hop on their shortest path) and the instances' own retained bytes and share. " +
      'TOP HOLDERS OF A CLASS by bytes ("who holds these buffers?") in one call: `classes: ["system / JSArrayBufferData"], select: "largest", order: "bytes"` — native backing stores included; buffer views (`ArrayBuffer`, typed arrays) are skipped as owners. ' +
      'Replaces the hand-written newest → owner → pathLabel eval loop. With `run_dir` it reads the settle rung (else the last rung) and, without `classes`, picks the top growers from the first rung to it.',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          'A hunt round directory: reads its settle rung (the last rung when there is none), and picks the growers against its first rung.',
        ),
      snapshot: z
        .string()
        .optional()
        .describe(
          'Snapshot path to read instead (default: the active snapshot).',
        ),
      baseline: z
        .string()
        .optional()
        .describe(
          'Earlier snapshot path for picking the growers when `classes` is not given (default with `run_dir`: its first rung).',
        ),
      classes: z
        .array(z.string())
        .optional()
        .describe(
          "Class names to explain, as the leak report prints them: `(unnamed array)` / `(unnamed closure)` for unnamed nodes, `system / Context / scope` with or without its `@<id>`, and a string row's whole value (its copies are tallied by owner; a clipped name matches nothing). A name absent from the snapshot resolves to its only near miss (case, spacing around `/`, or a missing `system / ` style prefix: `JSArrayBufferData` → `system / JSArrayBufferData`), and the reply says so. Default: the top growers by instance count (needs `run_dir` or `baseline`).",
        ),
      n: z
        .number()
        .int()
        .min(1)
        .max(50000)
        .optional()
        .default(400)
        .describe(
          'Instances per class to tally (default 400): the newest, the largest, or (`select: "all"`) every instance up to this many.',
        ),
      select: z
        .enum(['newest', 'largest', 'all'])
        .optional()
        .default('newest')
        .describe(
          'Which instances to tally: `newest` (default; the highest heap ids, the cohort a ladder added), `largest` (by retained size; for "who holds the bytes of class X"), or `all` (every instance when the class has at most `n`, else `n` spread evenly over the heap ids, and the header says so).',
        ),
      order: z
        .enum(['count', 'bytes'])
        .optional()
        .default('count')
        .describe(
          'Rank owner rows by instance count (default) or by the retained bytes of the instances under them.',
        ),
      top: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(6)
        .describe('Owner rows per class (default 6).'),
      max_classes: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(6)
        .describe(
          'Growers to explain when `classes` is not given (default 6).',
        ),
      shape: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'With `run_dir`: count each owner row\'s instances on every rung and add its growth Shape (`linear`, `step→flat`, `late-step`, … as `memlab_eval_across` compare "growth"). A table built once, lazily, owns the newest instances as surely as a leak does; only a `linear` owner grows every cycle. Costs one parse per rung.',
        ),
    },
    async ({
      run_dir,
      snapshot,
      baseline,
      classes,
      n,
      select,
      order,
      top,
      max_classes,
      shape,
    }) => {
      try {
        let targetPath: string | null = snapshot ?? null;
        let basePath: string | null = baseline ?? null;
        const manifest =
          run_dir != null && run_dir !== ''
            ? loadRunManifest(resolveRoundDir(run_dir))
            : null;
        if (manifest != null) {
          targetPath ??=
            manifest.settleRungPath ??
            manifest.paths[manifest.paths.length - 1];
          basePath ??= manifest.paths[0] ?? null;
        }
        if (shape && manifest == null) {
          return errorResult(
            new Error(
              '`shape: true` reads every rung of a round: pass `run_dir`.',
            ),
          );
        }
        const named: Array<{name: string; delta: number | null}> | null =
          classes != null && classes.length > 0
            ? [...new Set(classes.map(canonicalClassLabel))].map(name => ({
                name,
                delta: null,
              }))
            : null;
        if (named == null && basePath == null) {
          return errorResult(
            new Error(
              'Pass `classes`, or `run_dir` / `baseline` so the growers can be picked.',
            ),
          );
        }
        // The baseline is read first, so the target is borrowed (parsed)
        // once: its class counts, the growers and the cohort tally all run
        // in that one borrow.
        const baseCounts =
          named == null && basePath != null
            ? await withSnapshotAt(basePath, classCounts)
            : null;
        let wanted = new Map<string, {name: string; delta: number | null}>();
        // Requested name by resolved name, for the "Resolved …" line.
        const resolvedFrom = new Map<string, string>();
        const run = (snap: IHeapSnapshot) => {
          const resolvedNamed = named?.map(g => {
            const r = resolveClassName(snap, g.name, cohortClassLabel);
            if (!r.resolved) return g;
            resolvedFrom.set(r.name, g.name);
            return {...g, name: r.name};
          });
          const growers =
            resolvedNamed ??
            topGrowers(baseCounts ?? new Map(), classCounts(snap), max_classes);
          wanted = new Map(growers.map(g => [g.name, g]));
          const byClass = instancesByClass(snap, wanted.keys());
          const {reached} = cachedDevReach(snap);
          const pick =
            select === 'largest'
              ? largestFirst
              : select === 'all'
                ? spreadSample
                : newestFirst;
          return [...byClass].map(([name, nodes]) => {
            let populationBytes = 0;
            for (const node of nodes) populationBytes += node.retainedSize;
            return {
              name,
              population: nodes.length,
              populationBytes,
              result: cohortOwners(snap, pick(nodes, n), {
                top,
                reached,
                order,
              }),
            };
          });
        };
        const results =
          targetPath != null
            ? await withSnapshotAt(targetPath, run)
            : run(getSnapshot());
        // Owner counts per rung: the driven rungs, then the settle rung.
        let shapeCounts: Array<Map<string, Map<string, number>>> | null = null;
        if (shape && manifest != null) {
          const rungPaths = [
            ...manifest.paths,
            ...(manifest.settleRungPath != null
              ? [manifest.settleRungPath]
              : []),
          ];
          shapeCounts = [];
          for (const p of rungPaths) {
            shapeCounts.push(
              await withSnapshotAt(p, snap =>
                ownerCountsAt(snap, wanted.keys()),
              ),
            );
          }
        }
        const hasSettle = manifest?.settleRungPath != null;
        const ownerShapeText = (name: string, label: string): string => {
          if (shapeCounts == null || manifest == null) return '—';
          const counts = shapeCounts.map(m => m.get(name)?.get(label) ?? 0);
          const result = growthShape(counts.slice(0, manifest.paths.length), {
            cycles: manifest.cyclesPerRung,
            settle: hasSettle ? counts[counts.length - 1] : null,
          });
          return ownerShapeCell(result, counts, hasSettle);
        };
        const where = targetPath ?? getFilePath() ?? 'the active snapshot';
        const lines: string[] = [
          `## Cohort owners — ${where.split('/').pop()}`,
          '',
          ...(shapeCounts != null
            ? [
                '',
                `_Shape: each owner row's instances of the class counted on every rung (${hasSettle ? 'driven rungs, then settle' : 'no settle rung'}); above ${formatNumber(SHAPE_SAMPLE)} instances a rung's count is scaled from an even sample. A \`step→flat\` owner was built once (a lazily filled table), not grown per cycle._`,
                SHAPE_RULE,
              ]
            : []),
          `_Per class: ${selectionPhrase(select, n)}, each mapped to its owner and tallied by the owner's shortest-path label${order === 'bytes' ? ', rows ranked by instance bytes' : ''}. "Held via" is the \`Class.edge\` most of the row's instances${order === 'bytes' ? ' by bytes' : ''} hang off (the nearest named hop on their shortest path). "Instance retained" sums the instances' own retained sizes (one inside another counts in both); "Share" is that over the tallied instances. "Owner retained" sums the distinct owners' retained sizes. ⚙ harness = the measurement harness's own wrappers or state; dev-only = a devtools module, or every owner under the label held only by dev roots._`,
        ];
        for (const r of results) {
          const g = wanted.get(r.name);
          const sampledShare =
            r.populationBytes > 0
              ? ` (${((r.result.sampledBytes / r.populationBytes) * 100).toFixed(0)}%)`
              : '';
          lines.push(
            '',
            `### \`${r.name}\` — ${sampleHeading(select, r.result.sampled, r.population)}` +
              (g?.delta != null
                ? ` (+${formatNumber(g.delta)} since baseline)`
                : ''),
            '',
          );
          const requested = resolvedFrom.get(r.name);
          if (requested != null) {
            lines.push(resolvedNote(requested, r.name), '');
          }
          if (r.population > 0) {
            lines.push(
              `Tallied instances retain ${formatBytes(r.result.sampledBytes)} of the class's ${formatBytes(r.populationBytes)}${sampledShare}.`,
              '',
            );
          }
          if (r.population === 0) {
            lines.push(
              /…/.test(r.name)
                ? '_No instance: this name is clipped (it ends in `…`), and a clipped name matches nothing. Pass the whole name (`structuredContent.rows[].class` of `memlab_leak_report`)._'
                : '_No instance of this class in the snapshot._',
            );
            continue;
          }
          if (r.result.rows.length === 0) {
            lines.push('_No traceable instances._');
            continue;
          }
          lines.push(
            markdownTable(
              [
                'Owner (path label)',
                ...(shapeCounts != null ? ['Shape (instances per rung)'] : []),
                'Held via',
                'Instances',
                'Instance retained',
                'Share',
                'Owners',
                'Owner retained',
                'Example owner',
                '',
              ],
              r.result.rows.map(row => [
                `\`${row.label}\``,
                ...(shapeCounts != null
                  ? [ownerShapeText(r.name, row.label)]
                  : []),
                `\`${row.heldVia}\`` +
                  (row.moreHolders > 0 ? ` +${row.moreHolders} more` : ''),
                `${formatNumber(row.count)} (${((row.count / r.result.sampled) * 100).toFixed(0)}%)`,
                formatBytes(row.instanceBytes),
                r.result.sampledBytes > 0
                  ? `${((row.instanceBytes / r.result.sampledBytes) * 100).toFixed(0)}%`
                  : '—',
                formatNumber(row.owners),
                formatBytes(row.ownerBytes),
                `${row.example.name.slice(0, 40)} @${row.example.id}`,
                ownerKindCell(row.kind, row.devOwners, row.owners),
              ]),
              new Set(shapeCounts != null ? [3, 4, 5, 6, 7] : [2, 3, 4, 5, 6]),
            ),
          );
        }
        return toolResult(lines.join('\n'));
      } catch (e: unknown) {
        return errorResult(e);
      }
    },
  );
}

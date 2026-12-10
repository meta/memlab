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
 * `memlab_cohort_owners`: per growing class, who owns its newest instances.
 * See `cohort-owners.ts` for the method.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import {z} from 'zod';
import {cohortOwners, newestFirst, ownerKindCell} from '../cohort-owners.js';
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

export function registerCohortOwners(server: McpServer): void {
  server.tool(
    'memlab_cohort_owners',
    "Per growing class, WHO OWNS ITS NEWEST INSTANCES: takes the `n` highest-id instances of each class (V8 hands out heap ids in increasing order, so they are the cohort a ladder added), maps each to its owner (nearest dominator with a class identity, as `helpers.owner`) and tallies the owners by shortest-path label (`module:<Name>.<export>`, `global:<name>`, as `helpers.pathLabel`), with the owners' retained size and whether the owner is the measurement harness or a dev-only module. " +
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
          'Class names to explain, as the leak report prints them: `(unnamed array)` / `(unnamed closure)` for unnamed nodes, and `system / Context / scope` with or without its `@<id>`. Default: the top growers by instance count (needs `run_dir` or `baseline`).',
        ),
      n: z
        .number()
        .int()
        .min(1)
        .max(5000)
        .optional()
        .default(400)
        .describe('Newest instances per class (default 400).'),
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
    },
    async ({run_dir, snapshot, baseline, classes, n, top, max_classes}) => {
      try {
        let targetPath: string | null = snapshot ?? null;
        let basePath: string | null = baseline ?? null;
        if (run_dir != null && run_dir !== '') {
          const m = loadRunManifest(resolveRoundDir(run_dir));
          targetPath ??= m.settleRungPath ?? m.paths[m.paths.length - 1];
          basePath ??= m.paths[0] ?? null;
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
        const run = (snap: IHeapSnapshot) => {
          const growers =
            named ??
            topGrowers(baseCounts ?? new Map(), classCounts(snap), max_classes);
          wanted = new Map(growers.map(g => [g.name, g]));
          const byClass = new Map<string, IHeapNode[]>();
          for (const name of wanted.keys()) byClass.set(name, []);
          snap.nodes.forEach((node: IHeapNode) => {
            if (node.id <= 3 || STRING_TYPES.has(node.type)) return;
            const list = byClass.get(cohortClassLabel(node));
            if (list != null && node.hasPathEdge) list.push(node);
          });
          const {reached} = cachedDevReach(snap);
          return [...byClass].map(([name, nodes]) => ({
            name,
            population: nodes.length,
            result: cohortOwners(snap, newestFirst(nodes, n), {top, reached}),
          }));
        };
        const results =
          targetPath != null
            ? await withSnapshotAt(targetPath, run)
            : run(getSnapshot());
        const where = targetPath ?? getFilePath() ?? 'the active snapshot';
        const lines: string[] = [
          `## Cohort owners — ${where.split('/').pop()}`,
          '',
          `_Per class: the ${formatNumber(n)} newest instances (highest heap ids), each mapped to its owner and tallied by the owner's shortest-path label. "Owner retained" sums the distinct owners' retained sizes. ⚙ harness = the measurement harness's own wrappers or state; dev-only = a devtools module, or every owner under the label held only by dev roots._`,
        ];
        for (const r of results) {
          const g = wanted.get(r.name);
          lines.push(
            '',
            `### \`${r.name}\` — ${formatNumber(r.result.sampled)} newest of ${formatNumber(r.population)}` +
              (g?.delta != null
                ? ` (+${formatNumber(g.delta)} since baseline)`
                : ''),
            '',
          );
          if (r.result.rows.length === 0) {
            lines.push('_No traceable instances._');
            continue;
          }
          lines.push(
            markdownTable(
              [
                'Owner (path label)',
                'Instances',
                'Owners',
                'Owner retained',
                'Example owner',
                '',
              ],
              r.result.rows.map(row => [
                `\`${row.label}\``,
                `${formatNumber(row.count)} (${((row.count / r.result.sampled) * 100).toFixed(0)}%)`,
                formatNumber(row.owners),
                formatBytes(row.ownerBytes),
                `${row.example.name.slice(0, 40)} @${row.example.id}`,
                ownerKindCell(row.kind, row.devOwners, row.owners),
              ]),
              new Set([1, 2, 3]),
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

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
  getCurrentHandle,
  getMetadataByHandle,
  getSnapshot,
  getSnapshotByHandle,
  snapshotRefHelpText,
} from '../heap-state.js';
import {
  boundedDominatorRetainedSize,
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  toolResult,
  typenameOf,
} from '../utils.js';

const {NumericSet} = memlabCore;

interface Population {
  count: number;
  retained: number;
  exact: boolean;
}

/** Does `node` carry every name in `shape` as a `property` edge? Never for an empty shape. */
export function matchesShape(node: IHeapNode, shape: string[]): boolean {
  if (shape.length === 0) return false;
  const want = new Set(shape);
  for (const e of node.references) {
    if (e.type !== 'property') continue;
    want.delete(String(e.name_or_index));
    if (want.size === 0) return true;
  }
  return false;
}

function measure(
  snapshot: IHeapSnapshot,
  opts: {
    className?: string;
    typename?: string;
    shape?: string[];
    containerId?: number;
  },
): Population {
  const ids: number[] = [];
  // Sizing a cap needs the per-entry cost of THAT cache, not of a class that
  // happens to include its entries alongside thousands of unrelated objects.
  // The entries of one container are the population the cap actually bounds.
  if (opts.containerId != null) {
    const container = snapshot.getNodeById(opts.containerId);
    if (container == null) return {count: 0, retained: 0, exact: true};
    const seen = new Set<number>();
    for (const edge of container.references) {
      if (edge.type !== 'element' && edge.type !== 'property') continue;
      const name = String(edge.name_or_index);
      // Structural properties are not entries; counting them inflates the
      // denominator and understates the per-entry cost.
      if (
        edge.type === 'property' &&
        (name === 'length' ||
          name === 'size' ||
          name === '__proto__' ||
          name.startsWith('_'))
      ) {
        continue;
      }
      const target = edge.toNode;
      if (target.id <= 3 || seen.has(target.id)) continue;
      seen.add(target.id);
      ids.push(target.id);
    }
    if (ids.length === 0) return {count: 0, retained: 0, exact: true};
    const {retained, exact} = boundedDominatorRetainedSize(
      new NumericSet(ids),
      snapshot,
    );
    return {count: ids.length, retained, exact};
  }
  snapshot.nodes.forEach(node => {
    if (node.id <= 3) return;
    if (opts.className != null) {
      if (node.name !== opts.className) return;
    } else if (opts.typename != null) {
      if (typenameOf(node) !== opts.typename) return;
    } else if (opts.shape != null) {
      if (!matchesShape(node, opts.shape)) return;
    }
    ids.push(node.id);
  });
  if (ids.length === 0) return {count: 0, retained: 0, exact: true};
  const {retained, exact} = boundedDominatorRetainedSize(
    new NumericSet(ids),
    snapshot,
  );
  return {count: ids.length, retained, exact};
}

export function registerUnitCost(server: McpServer): void {
  server.tool(
    'memlab_unit_cost',
    'How much memory does ONE of these actually cost? Reports dominator-deduped retained bytes per instance for a class or an object shape, ' +
      'and — given two snapshots — separates the AVERAGE from the MARGINAL cost.\n\n' +
      'That distinction decides fixes. A population whose first instances drag in shared structure has a high average and a low marginal cost, ' +
      'so capping it saves far less than the average implies; a population with a flat per-instance cost scales linearly and a cap saves exactly ' +
      'what the arithmetic says. Sizing an LRU, an undo-stack cap, an eviction policy or a "is this worth interning?" decision all need the ' +
      'marginal number, and computing it by hand means four calls and a subtraction that is easy to get backwards.\n\n' +
      'With one snapshot you get the average and a projection table. With `baseline_handle` you also get the marginal cost between the two rungs.',
    {
      class_name: z
        .string()
        .optional()
        .describe(
          'Class/constructor name as reported by memlab_class_histogram (exact match). Use this OR typename OR shape.',
        ),
      typename: z
        .string()
        .optional()
        .describe(
          'GraphQL `__typename` an instance must carry, e.g. "CIXLoggerOutput". The selector a normalised Relay/Apollo store is actually organised by, and the one `helpers.byTypename` uses — on those heaps the class name is a bare `Object` and tells you nothing. Use this OR class_name OR shape.',
        ),
      shape: z
        .array(z.string())
        .optional()
        .describe(
          'Property names an instance must ALL carry, e.g. ["callback","context"]. Use for minified heaps where the class name is meaningless. Use this OR class_name.',
        ),
      handle: z
        .string()
        .optional()
        .describe('Snapshot to measure (defaults to the active one).'),
      baseline_handle: z
        .string()
        .optional()
        .describe(
          'Earlier snapshot. When given, the marginal cost is (retained_now − retained_baseline) / (count_now − count_baseline) — what one MORE instance costs, which is the number a cap or eviction policy is sized against.',
        ),
      container_id: z
        .number()
        .optional()
        .describe(
          'Measure the ENTRIES of this container (a Map, Set, Array or plain-object cache from memlab_cache_analysis) instead of a class or shape. This is the population an LRU cap actually bounds, so it is the right denominator when sizing one — a class-wide average mixes in instances the cache does not hold. Structural properties (length, size, _-prefixed) are excluded from the entry count.',
        ),
      project_caps: z
        .array(z.number())
        .optional()
        .describe(
          'Instance counts to project retained size for, e.g. [100, 500, 2000] when choosing a cache cap. Uses the marginal cost when available, otherwise the average (and says which).',
        ),
    },
    async ({
      class_name,
      typename,
      shape,
      container_id,
      handle,
      baseline_handle,
      project_caps,
    }) => {
      try {
        if (
          container_id == null &&
          class_name == null &&
          typename == null &&
          (shape == null || shape.length === 0)
        ) {
          return errorResult(
            new Error(
              'Pass class_name, typename, shape or container_id. On a minified heap prefer shape — class names like "t"/"e" match thousands of unrelated objects — prefer typename on a normalised GraphQL store, and prefer container_id when sizing a cap for one specific cache.',
            ),
          );
        }
        const selectors = [
          class_name != null,
          typename != null,
          shape != null && shape.length > 0,
        ].filter(Boolean).length;
        if (selectors > 1) {
          return errorResult(
            new Error('Pass exactly ONE of class_name, typename or shape.'),
          );
        }

        const target =
          handle != null ? getSnapshotByHandle(handle) : getSnapshot();
        if (target == null) {
          return errorResult(
            new Error(
              `Snapshot "${handle}" is not resident. ${snapshotRefHelpText()}`,
            ),
          );
        }
        const targetLabel = handle ?? getCurrentHandle() ?? '(active)';

        if (container_id != null && baseline_handle != null) {
          return errorResult(
            new Error(
              'container_id cannot be combined with baseline_handle: unless both captures come from one isolate, the same id in the baseline is a different object (or nothing) and the marginal cost would be computed from two unrelated populations. Select the container in each snapshot separately, or use a shape.',
            ),
          );
        }
        const now = measure(target, {
          className: class_name,
          typename,
          shape,
          containerId: container_id,
        });
        if (now.count === 0) {
          return toolResult(
            `No instances found for ${container_id != null ? `the entries of @${container_id}` : class_name != null ? `class \`${class_name}\`` : typename != null ? `typename \`${typename}\`` : `shape {${(shape ?? []).join(', ')}}`} in \`${targetLabel}\`. ` +
              'For a class, check the exact name with memlab_class_histogram; for a shape, with memlab_shape_histogram; for a typename, with `memlab_eval` + `helpers.byTypename`.',
          );
        }

        const average = now.retained / now.count;
        let marginal: number | null = null;
        let base: Population | null = null;
        if (baseline_handle != null) {
          const baseSnapshot = getSnapshotByHandle(baseline_handle);
          if (baseSnapshot == null) {
            return errorResult(
              new Error(
                `Baseline snapshot "${baseline_handle}" is not resident. ${snapshotRefHelpText()}`,
              ),
            );
          }
          base = measure(baseSnapshot, {
            className: class_name,
            shape,
            // Node ids are per-capture, so a container selected by id in one
            // snapshot is a different object (or nothing) in another. Refusing
            // is the only honest option; silently measuring whatever holds
            // that id in the baseline would produce a marginal cost computed
            // from two unrelated populations.
            containerId: undefined,
          });
          const dCount = now.count - base.count;
          const dBytes = now.retained - base.retained;
          if (dCount > 0) marginal = dBytes / dCount;
        }

        const label =
          container_id != null
            ? `entries of @${container_id}`
            : class_name != null
              ? `class \`${class_name}\``
              : typename != null
                ? `typename \`${typename}\``
                : `shape \`{${(shape ?? []).join(', ')}}\``;
        const lines: string[] = [
          `## Unit cost — ${label}`,
          '',
          `\`${targetLabel}\`${getMetadataByHandle(targetLabel) ? ` (${getMetadataByHandle(targetLabel)?.fileName})` : ''}: ` +
            `**${formatNumber(now.count)} instances retaining ${formatBytes(now.retained)}**${now.exact ? '' : ' (upper bound — the dominator walk hit its depth cap)'}.`,
          '',
          `- **Average**: ${formatBytes(Math.round(average))} per instance.`,
        ];

        if (base != null && marginal != null) {
          lines.push(
            `- **Marginal**: ${formatBytes(Math.round(marginal))} per instance — measured across ${formatNumber(now.count - base.count)} added instances between \`${baseline_handle}\` (${formatNumber(base.count)} / ${formatBytes(base.retained)}) and \`${targetLabel}\`.`,
          );
          const ratio = average > 0 ? marginal / average : 1;
          if (ratio < 0.6) {
            lines.push(
              '',
              `⚠ Marginal is ${(ratio * 100).toFixed(0)}% of average: much of what this population retains is **shared structure the first instances pulled in**, not per-instance data. Size any cap or eviction policy on the marginal figure — the average overstates what capping saves.`,
            );
          } else if (ratio > 1.4) {
            lines.push(
              '',
              `⚠ Marginal is ${(ratio * 100).toFixed(0)}% of average: later instances cost MORE than earlier ones (they are retaining progressively more, or a shared structure is growing with them). Check whether the cost per instance is itself unbounded before sizing a cap.`,
            );
          } else {
            lines.push(
              '',
              '_Marginal ≈ average: the population scales linearly, so a cap saves what the arithmetic says._',
            );
          }
        } else if (baseline_handle != null) {
          lines.push(
            '',
            '_No marginal cost: the population did not grow between the two snapshots, so there is no delta to divide._',
          );
        } else {
          lines.push(
            '',
            '_Average only. Pass `baseline_handle` (an earlier rung) for the marginal cost — the two differ whenever the first instances drag in shared structure, and it is the marginal one that sizes a fix._',
          );
        }

        if (project_caps != null && project_caps.length > 0) {
          const unit = marginal ?? average;
          const usingMarginal = marginal != null;
          lines.push(
            '',
            `### Projected retained size at a cap (using the ${usingMarginal ? 'marginal' : 'average'} cost)`,
            '',
          );
          const rows = [...project_caps]
            .sort((a, b) => b - a)
            .map(cap => {
              const projected = Math.round(unit * Math.min(cap, now.count));
              const saved = Math.round(Math.max(0, now.retained - unit * cap));
              return [
                formatNumber(cap),
                formatBytes(projected),
                cap >= now.count ? '—' : formatBytes(saved),
              ];
            });
          lines.push(
            markdownTable(
              ['Cap (instances)', 'Projected retained', 'Saved vs today'],
              rows,
              new Set([0, 1, 2]),
            ),
          );
          lines.push(
            '',
            '_A projection, not a measurement: it assumes the per-instance cost holds at the cap and that evicted values are not co-retained elsewhere. Confirm the top candidate with `memlab_what_if` or a capped re-run._',
          );
        }

        // The figure above is for THIS population alone. Retained size is
        // reported per class, so the natural way to value a fix that removes
        // several classes is to add their rows — and that double-counts every
        // byte they share, which is the normal case for classes on one
        // retention chain. Two measured classes reported 16.6 MB each and
        // ~16.6 MB combined; the sum was 2x the truth. Say so where the number
        // is produced, since that is where the addition gets done.
        lines.push(
          '',
          '_This is the retained size of this population ALONE. Do not add it to another class’s ' +
            'figure to value a multi-class fix — classes on the same retention chain share bytes and ' +
            'the sum double-counts them. Use `memlab_overlap_matrix` for the combined, deduped total._',
        );

        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

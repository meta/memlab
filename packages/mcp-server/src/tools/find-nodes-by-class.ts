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
import type {IHeapNode} from '@memlab/core';
import memlabCore from '@memlab/core';
const {utils, NumericSet} = memlabCore;
import {z} from 'zod';
import {nodeRef, pageInfo, structuredResult} from '../structured.js';
import {
  offsetParam,
  pageFooter,
  type Page,
  pageParam,
  resolveOffset,
} from '../pagination.js';
import {getSnapshot} from '../heap-state.js';
import {
  resolveClassName,
  resolvedNote,
  VALUE_NAME_TYPES,
} from '../class-name-resolve.js';
import {
  filterLargestObjects,
  serializeNodeSummary,
  formatNodeSummaryTable,
  formatNumber,
  formatBytes,
  errorResult,
  toolResult,
  makeNamePatternTest,
  topKBy,
} from '../utils.js';

export function registerFindNodesByClass(server: McpServer): void {
  server.tool(
    'memlab_find_nodes_by_class',
    'Find heap nodes by constructor/class name, exactly (class_name) or by case-insensitive regex/substring (name_pattern). Matches ANY node type by default (object, closure, array, string, native, …) — pass node_type to narrow. Ordering is controlled by order: the biggest by retained size (default), or the newest by node id. If the exact name matches nothing and exactly one class name is a near miss (the same but for case or spacing around `/`, or one ending in ` / <name>`, as `JSArrayBufferData` → `system / JSArrayBufferData`), uses that name and says "Resolved …"; otherwise reports near-miss names and the types they exist under instead of a bare "not found". Follow up with memlab_retainer_trace on a result node to see why it is retained, memlab_get_references to inspect its properties, or memlab_retainer_summary to find common retainer patterns across all instances.',
    {
      class_name: z
        .string()
        .optional()
        .describe(
          'The exact constructor or class name to search for. Either this or name_pattern is required. A name absent from the snapshot resolves to its only near miss (case, spacing around `/`, or a missing `system / ` style prefix), and the reply says so.',
        ),
      name_pattern: z
        .string()
        .optional()
        .describe(
          'Match class names by pattern instead of exactly — a case-insensitive regular expression, or a plain substring when the pattern is not valid regex (e.g. "blink::UndoStep", "^WAWeb", "Collection$"). Use when the exact name is unknown, or to sweep a family in one call. Combined with class_name, both must match.',
        ),
      order: z
        .enum(['retained_size', 'newest'])
        .optional()
        .default('retained_size')
        .describe(
          'How to pick which instances to show. "retained_size" (default) shows the biggest. "newest" shows the highest node ids — V8 assigns ids in allocation order, so within one snapshot this approximates the most recently allocated instances. When a class has grown from N to 10N across a ladder, the accumulating tail is what you want to inspect, and the biggest instances are usually the oldest — not the ones that are piling up. Approximate: ids are an allocation-order proxy, not a timestamp.',
        ),
      node_type: z
        .string()
        .optional()
        .describe(
          'Restrict to a single heap node type (e.g. "object", "closure", "array", "string", "native"). Omit to match every type — which is the default because class names surfaced by other tools (memlab_sequence_analysis reports "type::name") are frequently closures or arrays, not objects.',
        ),
      output_mode: z
        .enum(['full', 'count', 'ids'])
        .optional()
        .default('full')
        .describe(
          'Output verbosity: "full" returns node summaries (default), "count" returns only total count and aggregate retained size, "ids" returns only node IDs. "full" and "ids" are both ordered by the "order" parameter, not always by retained size.',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(20)
        .describe('Maximum number of results (default 20)'),
      offset: offsetParam(),
      page: pageParam(),
    },
    async ({
      class_name: requestedClassName,
      name_pattern,
      node_type,
      output_mode,
      limit,
      order,
      offset: offsetArg,
      page: pageToken,
    }) => {
      let offset: number;
      try {
        offset = resolveOffset(offsetArg, pageToken);
      } catch (err) {
        return errorResult(err);
      }
      try {
        if (requestedClassName == null && name_pattern == null) {
          return errorResult(
            'Pass class_name (exact) or name_pattern (regex/substring); one of the two is required.',
          );
        }
        const snapshot = getSnapshot();
        let class_name = requestedClassName;
        let resolvedLine: string | null = null;
        // A string's name is its content: one asked for by value is not a
        // class name to resolve.
        if (
          class_name != null &&
          (node_type == null || !VALUE_NAME_TYPES.has(node_type))
        ) {
          const r = resolveClassName(
            snapshot,
            class_name,
            undefined,
            node_type,
          );
          if (r.resolved) {
            resolvedLine = resolvedNote(class_name, r.name);
            class_name = r.name;
          }
        }
        const say = (text: string): string =>
          resolvedLine != null ? `${resolvedLine}\n\n${text}` : text;
        const resolvedFrom =
          resolvedLine != null ? {resolved_from: requestedClassName} : {};
        const nameMatches = makeNamePatternTest(name_pattern);
        const label = class_name ?? `/${name_pattern}/`;
        // Historically this hard-filtered `type === 'object'`, so closures,
        // arrays, strings and natives were invisible: a class reported as a top
        // grower by memlab_sequence_analysis (which groups by `type::name`)
        // could return "No objects found" here, e.g. the closure `setValues_$0`.
        // Default to every type and let the caller narrow explicitly.
        const classFilter = (node: IHeapNode) =>
          (class_name == null || node.name === class_name) &&
          nameMatches(node.name) &&
          (node_type == null || node.type === node_type);

        // Zero exact matches is usually a type filter or a near-miss name, not
        // an empty heap — say which, so the caller does not conclude the class
        // is absent.
        const notFound = (): string => {
          // The near-miss report keys on an exact name; with only a pattern
          // there is no "similar name" to suggest — say what was searched
          // instead of pretending to have a suggestion.
          if (class_name == null) {
            return `No nodes whose class name matches ${label}${node_type ? ` with node_type="${node_type}"` : ''}. The pattern is a case-insensitive regex (falling back to substring) — widen it, or drop node_type.`;
          }
          const byType = new Map<string, number>();
          const similar = new Map<string, number>();
          const needle = class_name.toLowerCase();
          snapshot.nodes.forEach(node => {
            if (node.name === class_name) {
              byType.set(node.type, (byType.get(node.type) ?? 0) + 1);
            } else if (
              node.name.length < 120 &&
              node.name.toLowerCase().includes(needle)
            ) {
              const k = `${node.name} (${node.type})`;
              similar.set(k, (similar.get(k) ?? 0) + 1);
            }
          });
          if (byType.size > 0) {
            const got = [...byType.entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([t, n]) => `${t} (${formatNumber(n)})`)
              .join(', ');
            return `No nodes named "${class_name}" with node_type="${node_type ?? 'any'}". It DOES exist under: ${got}. Re-run without node_type, or with the matching one.`;
          }
          if (similar.size > 0) {
            const top = [...similar.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 8)
              .map(([k, n]) => `${k} ×${formatNumber(n)}`)
              .join(', ');
            return `No nodes named exactly "${class_name}". Similar names present: ${top}`;
          }
          return `No nodes found with class "${class_name}" (no similar names either — check the snapshot is the one you expect).`;
        };

        if (output_mode === 'count') {
          let totalCount = 0;
          let totalSelf = 0;
          const nodeIds = new NumericSet();
          snapshot.nodes.forEach(node => {
            if (!classFilter(node)) return;
            totalCount++;
            totalSelf += node.self_size;
            nodeIds.add(node.id);
          });
          if (totalCount === 0) {
            return toolResult(say(notFound()));
          }
          // Dominator-aware aggregate: instances of a class often nest on the
          // dominator tree (e.g. a Foo retaining another Foo), so a raw sum of
          // retainedSize would double-count and can exceed 100% of heap.
          const totalRetained = utils.aggregateDominatorMetrics(
            nodeIds,
            snapshot,
            () => true,
            (node: IHeapNode) => node.retainedSize,
          );
          return toolResult(
            say(
              `"${label}": ${formatNumber(totalCount)} instances, ${formatBytes(totalSelf)} total self size, ${formatBytes(totalRetained)} aggregate retained size (dominator-deduplicated)`,
            ),
          );
        }

        const start = Math.max(0, offset);
        const want = start + limit;
        // A bounded heap keeps the top `start + limit` without collecting every
        // match, which is cheap for the first pages but holds that many node
        // objects for the whole scan. Deeper than HEAP_LIMIT, collect node
        // ordinals and sort typed keys instead, resolving only this page. Both
        // paths order the same way (newest: id descending; retained size:
        // largest first, then scan order), so paging is seamless between them.
        const HEAP_LIMIT = 10_000;
        let nodes: IHeapNode[];
        let totalCount: number;
        if (want <= HEAP_LIMIT) {
          // Highest node ids = latest allocated within this snapshot.
          let top: IHeapNode[];
          if (order === 'newest') {
            const newest = topKBy<IHeapNode>(want, (a, b) => b.id - a.id);
            snapshot.nodes.forEach(node => {
              if (classFilter(node)) newest.push(node);
            });
            top = newest.sorted();
          } else {
            top = filterLargestObjects(snapshot, classFilter, want);
          }
          // A short fetch is every match, so its length is the exact count;
          // only a full one (there may be more) needs the counting pass.
          totalCount = top.length;
          if (top.length === want) {
            totalCount = 0;
            snapshot.nodes.forEach(node => {
              if (classFilter(node)) totalCount++;
            });
          }
          // The top `start + limit`, so this page is the tail of it.
          nodes = top.slice(start);
        } else {
          const ordinals: number[] = [];
          snapshot.nodes.forEach(node => {
            if (classFilter(node)) ordinals.push(node.nodeIndex);
          });
          totalCount = ordinals.length;
          // The ordinals are nodes this scan just visited, so each resolves; a
          // miss is a broken snapshot, and dropping the row would shift every
          // later page, so fail instead.
          const nodeAt = (ordinal: number): IHeapNode => {
            const node = snapshot.nodes.get(ordinal);
            if (node == null) {
              throw new Error(`node ordinal ${ordinal} did not resolve`);
            }
            return node;
          };
          const key = new Float64Array(ordinals.length);
          for (let i = 0; i < ordinals.length; i++) {
            const node = nodeAt(ordinals[i]);
            key[i] = order === 'newest' ? node.id : node.retainedSize;
          }
          // Ordinals are in scan order, so `a - b` breaks ties as the heap does.
          const rank = Array.from({length: ordinals.length}, (_, i) => i);
          rank.sort((a, b) => key[b] - key[a] || a - b);
          nodes = rank.slice(start, want).map(i => nodeAt(ordinals[i]));
        }

        if (totalCount === 0) {
          return toolResult(say(notFound()));
        }
        const page: Page<IHeapNode> = {
          items: nodes,
          offset: start,
          pageSize: limit,
          total: totalCount,
          nextOffset:
            start + nodes.length < totalCount ? start + nodes.length : null,
        };
        const footer = pageFooter(page, 'instances');
        if (nodes.length === 0) {
          return toolResult(
            say(
              `\`offset\` ${formatNumber(start)} is past the last of ${formatNumber(totalCount)} "${label}" objects; use a smaller offset.`,
            ),
          );
        }

        const structured = {
          class: label,
          ...resolvedFrom,
          order,
          total: totalCount,
          ids: nodes.map(n => n.id),
          pagination: pageInfo(page),
        };
        if (output_mode === 'ids') {
          return structuredResult(
            say(
              `"${label}": ${formatNumber(totalCount)} total instances (showing ${nodes.length} IDs by ${order === 'newest' ? 'node id — newest first' : 'retained size'})\n\nIDs: ${nodes.map(n => n.id).join(', ')}` +
                (footer ? `\n\n${footer}` : ''),
            ),
            structured,
          );
        }

        const summaries = nodes.map(serializeNodeSummary);
        const countNote =
          totalCount > nodes.length
            ? ` (${formatNumber(totalCount)} total, showing ${order === 'newest' ? `the ${nodes.length} newest by node id` : `top ${nodes.length} by retained size`})`
            : '';
        return structuredResult(
          say(
            `Found ${formatNumber(totalCount)} "${label}" objects${countNote}\n\n${formatNodeSummaryTable(summaries)}` +
              (footer ? `\n\n${footer}` : ''),
          ),
          {...structured, objects: nodes.map(nodeRef)},
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

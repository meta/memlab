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
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {getSnapshot} from '../heap-state.js';
import {withSnapshotRef} from '../snapshot-ref.js';
import {
  sourceMapSpec,
  symbolicate,
  type OriginalPosition,
} from '../source-map.js';
import {
  allocationTraces,
  formatFrame,
  type Frame,
} from '../allocation-traces.js';
import {
  encodePageToken,
  offsetParam,
  pageLines,
  paginate,
  pageParam,
  resolveOffset,
} from '../pagination.js';
import {structuredResult} from '../structured.js';
import {textPattern} from './query-objects.js';
import {errorResult, formatBytes, formatNumber} from '../utils.js';

const NO_TRACES =
  'This snapshot has no allocation stacks. They are recorded only while allocation tracking is on: save a heap timeline ("allocation instrumentation on timeline"), or take the snapshot after `HeapProfiler.startTrackingHeapObjects({trackAllocations: true})`. Both `.heapsnapshot` and `.heaptimeline` files load.';

interface AllocRung {
  file: string;
  rung: number | null;
  cycles: number | null;
}

/** run.json `alloc_rung`: the rung a hunt captured with allocation tracking. */
export function allocRungOf(runDir: string): AllocRung {
  const manifest = path.join(runDir, 'run.json');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  } catch (err) {
    throw new Error(
      `${manifest} could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const entry = (raw as {alloc_rung?: unknown} | null)?.alloc_rung as
    {file?: unknown; rung?: unknown; cycles?: unknown} | null | undefined;
  if (entry == null || typeof entry.file !== 'string' || entry.file === '') {
    throw new Error(
      `${manifest} records no \`alloc_rung\`: the round was driven without allocation tracking. Re-run it with the runner's allocation-tracking rung option (it records which rung carries allocation stacks), or pass \`snapshot\` for a capture that has them.`,
    );
  }
  return {
    file: path.isAbsolute(entry.file)
      ? entry.file
      : path.join(runDir, entry.file),
    rung: typeof entry.rung === 'number' ? entry.rung : null,
    cycles: typeof entry.cycles === 'number' ? entry.cycles : null,
  };
}

interface Site {
  traceId: number;
  count: number;
  bytes: number;
  exampleId: number;
}

export function registerAllocationSites(server: McpServer): void {
  server.tool(
    'memlab_allocation_sites',
    'WHO ALLOCATED these objects: group live objects by the JavaScript stack that allocated them, from a capture recorded with allocation tracking (a .heaptimeline, or a snapshot taken while tracking was on). ' +
      'Filter by `class_name` (regex) and `node_type`, or pass one `node_id` for its stack. Sites are ranked by bytes or count and paged; each shows the allocating function, script, line and column, and the frames above it. ' +
      'Pair it with an id-matched `memlab_diff_snapshots` drill-down to see where the objects that survived were allocated. Captures without tracking say so. ' +
      "With `run_dir`, reads the round's allocation-tracked rung (run.json `alloc_rung`), so `class_name` of a class that grows names the line of code its new instances come from.",
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          "A hunt round's directory: read the rung its run.json `alloc_rung` names (captured with allocation tracking over its last cycles) instead of the active snapshot.",
        ),
      class_name: z
        .string()
        .optional()
        .describe(
          'Case-insensitive regex on the class or node name; a name that contains the text as written also matches, so `setTimeout_$0` needs no escaping.',
        ),
      node_type: z
        .string()
        .optional()
        .describe('Exact node type, e.g. object, closure, array, string.'),
      node_id: z
        .number()
        .optional()
        .describe('Show the allocation stack of this one object.'),
      sort_by: z
        .enum(['bytes', 'count'])
        .optional()
        .default('bytes')
        .describe('Rank sites by self bytes (default) or object count.'),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(10)
        .describe('Sites per page (default 10).'),
      offset: offsetParam(),
      page: pageParam(),
      depth: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(8)
        .describe('Frames shown per stack, innermost first (default 8).'),
      source_map: z
        .string()
        .optional()
        .describe(
          "Map minified frames back to original names and lines: a directory of .map files (`<script file>.map`, else `<url path>.map`), one .map file, or a path pattern with `{file}` / `{path}`. Defaults to the session's `memlab_snapshots({source_map})`, else `MEMLAB_SOURCEMAP_DIR`. Local files only.",
        ),
    },
    async ({
      run_dir,
      class_name,
      node_type,
      node_id,
      sort_by,
      limit,
      offset: offsetArg,
      page: pageToken,
      depth,
      source_map,
    }) => {
      let offset: number;
      try {
        offset = resolveOffset(offsetArg, pageToken);
      } catch (err) {
        return errorResult(err);
      }
      const sites = () =>
        allocationSites({
          class_name,
          node_type,
          node_id,
          sort_by,
          limit,
          offset,
          depth,
          source_map,
        });
      try {
        if (run_dir == null || run_dir === '') return sites();
        const alloc = allocRungOf(run_dir);
        if (!fs.existsSync(alloc.file) && !fs.existsSync(`${alloc.file}.gz`)) {
          return errorResult(
            `run.json \`alloc_rung\` names ${alloc.file}, which is not on disk.`,
          );
        }
        const res = await withSnapshotRef(alloc.file, sites);
        const head =
          `Allocation-tracked rung: ${path.basename(alloc.file)}` +
          (alloc.cycles != null
            ? ` (stacks recorded over its last ${formatNumber(alloc.cycles)} cycle(s); older objects show none)`
            : '') +
          '\n\n';
        const first = res.content[0];
        if (first?.type === 'text') first.text = head + first.text;
        return res;
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

function allocationSites({
  class_name,
  node_type,
  node_id,
  sort_by,
  limit,
  offset,
  depth,
  source_map,
}: {
  class_name?: string;
  node_type?: string;
  node_id?: number;
  sort_by: 'bytes' | 'count';
  limit: number;
  offset: number;
  depth: number;
  source_map?: string;
}) {
  try {
    const snapshot = getSnapshot();
    const found = allocationTraces(snapshot);
    if (found == null) {
      return structuredResult(NO_TRACES, {has_allocation_traces: false});
    }
    const spec = sourceMapSpec(source_map);
    const mapErrors = new Map<string, string>();
    const mapWarnings = () =>
      [...mapErrors]
        .slice(0, 3)
        .flatMap(([file, error]) => [
          '',
          `⚠ Source map \`${file}\` was found but not used: ${error}. Its frames are shown unmapped.`,
        ]);
    type Shown = Frame & {original?: OriginalPosition};
    const traces = {
      stack: (id: number, n: number): Shown[] => {
        const frames = found.stack(id, n);
        if (spec == null) return frames;
        return frames.map(f => {
          const original = symbolicate(
            f.script,
            f.line,
            f.column,
            spec,
            mapErrors,
          );
          return original == null ? f : {...f, original};
        });
      },
    };
    const show = (f: Shown) => formatFrame(f, f.original);
    if (node_id != null) {
      const node = snapshot.getNodeById(node_id);
      if (node == null) return errorResult(`Node @${node_id} not found`);
      const frames = traces.stack(node.trace_node_id, depth);
      const lines =
        frames.length === 0
          ? [
              `@${node_id} has no allocation stack: it was allocated before tracking started, or by the engine.`,
            ]
          : [
              `**@${node_id} ${node.name} (${node.type}) was allocated at:**`,
              '',
              ...frames.map((f, i) => `${i === 0 ? '→' : ' '} ${show(f)}`),
            ];
      lines.push(...mapWarnings());
      return structuredResult(lines.join('\n'), {
        has_allocation_traces: true,
        node_id,
        stack: frames,
      });
    }

    // The name as written, too: a closure name such as `setTimeout_$0` is a
    // regex that matches nothing (`$` anchors the end).
    const nameRe = class_name != null ? textPattern(class_name).re : null;
    const literal = class_name?.toLowerCase();
    const sites = new Map<number, Site>();
    let matched = 0;
    let untraced = 0;
    snapshot.nodes.forEach((node: IHeapNode) => {
      if (node.id <= 3) return;
      if (node_type != null && node.type !== node_type) return;
      if (
        nameRe != null &&
        !nameRe.test(node.name) &&
        !node.name.toLowerCase().includes(literal ?? '')
      ) {
        return;
      }
      matched++;
      const tid = node.trace_node_id;
      if (!tid) {
        untraced++;
        return;
      }
      let s = sites.get(tid);
      if (s == null) {
        s = {traceId: tid, count: 0, bytes: 0, exampleId: node.id};
        sites.set(tid, s);
      }
      s.count++;
      s.bytes += node.self_size;
    });
    const ranked = [...sites.values()].sort((a, b) =>
      sort_by === 'count'
        ? b.count - a.count || b.bytes - a.bytes || a.traceId - b.traceId
        : b.bytes - a.bytes || b.count - a.count || a.traceId - b.traceId,
    );
    const page = paginate(ranked, offset, limit);
    const lines = [
      `**${formatNumber(matched)} object(s) match; ${formatNumber(matched - untraced)} have an allocation stack, from ${formatNumber(ranked.length)} distinct stack(s).**` +
        (untraced > 0
          ? ` ${formatNumber(untraced)} were allocated before tracking started or by the engine.`
          : ''),
    ];
    const structuredSites: Array<Record<string, unknown>> = [];
    page.items.forEach((s, i) => {
      const frames = traces.stack(s.traceId, depth);
      structuredSites.push({
        objects: s.count,
        bytes: s.bytes,
        example_id: s.exampleId,
        stack: frames,
      });
      lines.push(
        '',
        `**${page.offset + i + 1}. ${formatNumber(s.count)} object(s), ${formatBytes(s.bytes)}** — e.g. @${s.exampleId}`,
      );
      if (frames.length === 0) {
        lines.push('  (no frames recorded)');
      }
      frames.forEach((f, j) => {
        lines.push(`  ${j === 0 ? '→' : ' '} ${show(f)}`);
      });
    });
    lines.push('', ...pageLines(page, 'stacks'), ...mapWarnings());
    return structuredResult(lines.join('\n'), {
      has_allocation_traces: true,
      matched,
      untraced,
      sites: structuredSites,
      pagination: {
        offset: page.offset,
        page_size: page.pageSize,
        total: page.total,
        next_offset: page.nextOffset,
        next_page:
          page.nextOffset != null ? encodePageToken(page.nextOffset) : null,
      },
    });
  } catch (err) {
    return errorResult(err);
  }
}

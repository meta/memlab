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
import type {IHeapSnapshot} from '@memlab/core';
import fs from 'fs';
import path from 'path';
import {recordLead} from '../lead-registry.js';
import {shapeCounts, shapeText} from './shape-clusters.js';
import {type CompactRow, compactTable, rowsFooter} from '../compact-rows.js';
import {annotatorFor} from '../app-families.js';
import {z} from 'zod';
import memlabHeapAnalysis from '@memlab/heap-analysis';
const {getFullHeapFromFile} = memlabHeapAnalysis;
import {
  setSnapshot,
  getCurrentHandle,
  getSnapshotByHandle,
  listSnapshots,
  setCurrentSnapshot,
  resolveHandle,
  snapshotRefHelpText,
} from '../heap-state.js';
import {
  clampLabelTo,
  clipTableColumn,
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  pathsHeader,
} from '../utils.js';
import {isCheckpointRef, resolveCheckpointRef} from '../checkpoints.js';
import {
  isValueNamedStringClass,
  normalizeClassName,
  splitClassKey,
} from './sequence-analysis.js';
import {
  churnObjects,
  classChurn,
  compareIsolates,
} from '../isolate-identity.js';
import {sizeInput, withSizeHint} from '../byte-size.js';
import {nodeRef, pageInfo, structuredResult} from '../structured.js';
import {pageLines, paginate} from '../pagination.js';
import type {ClassChurn, IsolateMatch} from '../isolate-identity.js';
import {rowsFormatParam} from '../terse-output.js';

interface ClassStats {
  count: number;
  self_size: number;
}

function buildHistogram(snapshot: IHeapSnapshot): Map<string, ClassStats> {
  const map = new Map<string, ClassStats>();
  snapshot.nodes.forEach(node => {
    if (node.id <= 3) return;
    // `system / Context / scope @620753`: the id differs per capture, so
    // keyed raw, every scope read as a new class (0 → 25,849).
    const key = `${node.type}::${normalizeClassName(node.name)}`;
    const entry = map.get(key);
    if (entry) {
      entry.count++;
      entry.self_size += node.self_size;
    } else {
      map.set(key, {count: 1, self_size: node.self_size});
    }
  });
  return map;
}

interface ResolvedSnapshot {
  snapshot: IHeapSnapshot;
  // The name to show for this side of the diff (resident handle or file base name).
  label: string;
  // Non-null when the arg resolved to an already-resident snapshot, so callers
  // can activate it in place instead of re-parsing / creating a duplicate handle.
  residentHandle: string | null;
  // The canonical absolute path a freshly-loaded snapshot was read from (null on
  // a resident hit). Callers register the snapshot under THIS path — the same
  // form the resident lookup below canonicalizes to — so the next diff of the
  // same path reuses it instead of re-parsing.
  resolvedPath: string | null;
}

// Resolve a before/after argument to a snapshot, preferring already-resident
// snapshots so diffing a captured ladder never re-parses a file that is already
// in memory (each reparse is a full dominator-tree build + a second resident
// graph). Order: (1) a resident handle, (2) a path matching a resident
// snapshot's file, (3) load from disk.
async function resolveDiffSnapshot(arg: string): Promise<ResolvedSnapshot> {
  if (isCheckpointRef(arg)) {
    const {path: file, checkpoint} = resolveCheckpointRef(arg);
    const r = await resolveDiffSnapshot(file);
    return {...r, label: `${arg} (captured ${checkpoint.captured_at})`};
  }
  const byHandle = getSnapshotByHandle(arg);
  if (byHandle) {
    // An alias (`r0`, `last`, a file stem) is reported as the handle it names.
    const handle = resolveHandle(arg) ?? arg;
    return {
      snapshot: byHandle,
      label: handle,
      residentHandle: handle,
      resolvedPath: null,
    };
  }
  const resolved = path.resolve(arg);
  for (const m of listSnapshots()) {
    // Match against BOTH the canonicalized path and the raw arg: load_snapshot
    // stores a path.resolve()d filePath, but a snapshot first loaded through a
    // different entry point may have been registered under its raw arg, so
    // comparing only one form would miss the resident hit and re-parse.
    if (m.filePath === resolved || m.filePath === arg) {
      const s = getSnapshotByHandle(m.handle);
      if (s) {
        return {
          snapshot: s,
          label: m.handle,
          residentHandle: m.handle,
          resolvedPath: null,
        };
      }
    }
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(
      `"${arg}" is neither a resident snapshot nor an existing file. ` +
        `${snapshotRefHelpText()} Or pass a valid .heapsnapshot path.`,
    );
  }
  const snapshot = await getFullHeapFromFile(resolved);
  return {
    snapshot,
    label: path.basename(arg),
    residentHandle: null,
    resolvedPath: resolved,
  };
}

function isolateLine(iso: IsolateMatch): string {
  const pct =
    iso.found > 0 ? ((iso.matched / iso.found) * 100).toFixed(1) : '0';
  return iso.sameIsolate
    ? `**Same isolate:** ${formatNumber(iso.found)} of ${formatNumber(iso.sampled)} sampled V8 heap ids survive with the same type and name (${pct}%), so objects are matched by id below. Blink (\`native\`) objects are keyed by address, which a freed object hands on, so they appear in the histogram diff only.`
    : `**Different isolates (or a reload in between):** of ${formatNumber(iso.sampled)} sampled ids, ${formatNumber(iso.found)} exist in "after" and only ${pct}% of those are the same kind of object, so ids are not comparable. Histogram diff only.`;
}

function rankChurn(
  churn: Map<string, ClassChurn>,
  includeValueClasses: boolean,
): ClassChurn[] {
  return [...churn.values()]
    .filter(
      r =>
        (r.added > 0 || r.deleted > 0) &&
        (includeValueClasses || !isValueNamedStringClass(r.type, r.name)),
    )
    .sort(
      (a, b) =>
        b.addedSize - a.addedSize ||
        b.deletedSize - a.deletedSize ||
        a.key.localeCompare(b.key),
    );
}

// A string's class name is its content, up to the 1,024 characters V8 keeps,
// so one long string row padded every row of its table to that width, and 40
// rows of templates passed the client's size limit.
const CLASS_COLUMN_WIDTH = 60;
const JSON_NAME_MAX = 300;
const jsonName = (name: string): string =>
  name.length > JSON_NAME_MAX ? clampLabelTo(name, JSON_NAME_MAX) : name;

function churnSection(rows: ClassChurn[], shown: ClassChurn[]): string[] {
  let added = 0;
  let deleted = 0;
  let addedSize = 0;
  let deletedSize = 0;
  // The headline is the whole churn, over every class; the table lists `shown`.
  for (const r of rows) {
    added += r.added;
    deleted += r.deleted;
    addedSize += r.addedSize;
    deletedSize += r.deletedSize;
  }
  const signed = (n: number, f: (x: number) => string) =>
    `${n >= 0 ? '+' : '-'}${f(Math.abs(n))}`;
  return [
    `### Object churn by id (${formatNumber(rows.length)} classes, showing ${shown.length})`,
    '',
    `${formatNumber(added)} new objects (${formatBytes(addedSize)} allocated and still alive) · ${formatNumber(deleted)} deleted (${formatBytes(deletedSize)} freed).`,
    '',
    markdownTable(
      [
        'Class',
        'Type',
        '# New',
        '# Deleted',
        'Δ Count',
        'Alloc size',
        'Freed size',
        'Δ Size',
      ],
      shown.map(r => [
        r.name.length > CLASS_COLUMN_WIDTH
          ? `${r.name.slice(0, CLASS_COLUMN_WIDTH - 3)}…`
          : r.name,
        r.type,
        formatNumber(r.added),
        formatNumber(r.deleted),
        signed(r.added - r.deleted, formatNumber),
        formatBytes(r.addedSize),
        formatBytes(r.deletedSize),
        signed(r.addedSize - r.deletedSize, formatBytes),
      ]),
      new Set([2, 3, 4, 5, 6, 7]),
    ),
    '',
    '_Sorted by allocated size. New objects were allocated after "before" and are still alive in "after" — on a leak-hunt ladder, the population to trace. Drill in with `class_name` + `detail: "added"`._',
  ];
}

function detailSection(
  before: IHeapSnapshot,
  after: IHeapSnapshot,
  churn: Map<string, ClassChurn>,
  className: string,
  which: 'added' | 'deleted',
  offset: number,
  pageSize: number,
): {lines: string[]; data: Record<string, unknown>} {
  // A full `type::name` key, or a bare name — which may itself contain `::`
  // (`blink::CSSValue`), so a key miss falls back to the name.
  const byKey = [...churn.values()].filter(r => r.key === className);
  const candidates =
    byKey.length > 0
      ? byKey
      : [...churn.values()].filter(r => r.name === className);
  if (candidates.length === 0) {
    return {
      lines: [`No class \`${className}\` changed between the two snapshots.`],
      data: {class: className, objects: []},
    };
  }
  if (candidates.length > 1) {
    return {
      lines: [
        `\`${className}\` names several types; pass one of: ${candidates.map(r => `\`${r.key}\``).join(', ')}.`,
      ],
      data: {class: className, candidates: candidates.map(r => r.key)},
    };
  }
  const objs = churnObjects(before, after, candidates[0].key, which);
  const paged = paginate(objs, offset, pageSize);
  const page = paged.items;
  const side = which === 'added' ? '"after"' : '"before"';
  const lines = [
    `### ${which === 'added' ? 'New' : 'Deleted'} \`${candidates[0].key}\` objects, largest first`,
    '',
    `Ids are in the ${side} snapshot.`,
    '',
    markdownTable(
      ['Id', 'Self size', 'Retained', 'Edges'],
      page.map(n => [
        `@${n.id}`,
        formatBytes(n.self_size),
        formatBytes(n.retainedSize),
        formatNumber(n.edge_count),
      ]),
      new Set([1, 2, 3]),
    ),
  ];
  lines.push('', ...pageLines(paged, 'objects'));
  return {
    lines,
    data: {
      class: candidates[0].key,
      detail: which,
      ids_in: which === 'added' ? 'after' : 'before',
      objects: paged.items.map(nodeRef),
      pagination: pageInfo(paged),
    },
  };
}

const SHAPE_MIN_AFTER = 50;

/** Shapes whose instance count grew, largest count growth first. */
export function shapeGrowth(
  before: IHeapSnapshot,
  after: IHeapSnapshot,
): Array<{
  cls: string;
  props: string[];
  before: number;
  after: number;
  selfDelta: number;
  example: number;
}> {
  const b = shapeCounts(before);
  const out = [];
  for (const [key, a] of shapeCounts(after)) {
    if (a.count < SHAPE_MIN_AFTER) continue;
    const was = b.get(key);
    const bc = was?.count ?? 0;
    if (a.count <= bc) continue;
    out.push({
      cls: a.cls,
      props: a.props,
      before: bc,
      after: a.count,
      selfDelta: a.self - (was?.self ?? 0),
      example: a.example,
    });
  }
  return out.sort((x, y) => y.after - y.before - (x.after - x.before));
}

/** `detail: "rows"`: one row per class and shape that grew. */
async function diffRowsText(o: {
  grew: ReadonlyArray<{
    key: string;
    name: string;
    type: string;
    before_count: number;
    after_count: number;
    size_delta: number;
  }>;
  shapes: ReadonlyArray<{
    cls: string;
    props: string[];
    before: number;
    after: number;
    selfDelta: number;
  }>;
  churn: readonly ClassChurn[] | null;
  after: IHeapSnapshot;
  head: string[];
  total: number;
  /** Byte leaders to name when they are not the count leaders. */
  byteLeaders: ReadonlyArray<{name: string; size_delta: number}>;
}): Promise<string> {
  const annotator = await annotatorFor({snapshot: o.after});
  const churnOf = new Map((o.churn ?? []).map(c => [c.key, c]));
  const signed = (n: number) =>
    `${n >= 0 ? '+' : '−'}${formatBytes(Math.abs(n))}`;
  const rows: CompactRow[] = [
    ...o.grew.map(d => {
      const c = churnOf.get(d.key);
      return {
        kind: 'class',
        key: d.name,
        perRung:
          `${formatNumber(d.before_count)} → ${formatNumber(d.after_count)}` +
          (c != null
            ? ` (+${formatNumber(c.added)} new, −${formatNumber(c.deleted)} deleted)`
            : ''),
        bytes: signed(d.size_delta),
        family: annotator?.note(d.name) ?? null,
      };
    }),
    ...o.shapes.map(r => ({
      kind: 'shape',
      key: shapeText(r.cls, r.props, 70),
      perRung: `${formatNumber(r.before)} → ${formatNumber(r.after)}`,
      bytes: signed(r.selfDelta),
      family: annotator?.note(r.cls) ?? null,
    })),
  ];
  return [
    ...o.head,
    '',
    rows.length > 0 ? compactTable(rows) : 'No class or shape grew.',
    '',
    ...(o.byteLeaders.length > 0
      ? [
          `Top byte growth: ${o.byteLeaders.map(d => `\`${clampLabelTo(d.name, CLASS_COLUMN_WIDTH)}\` +${formatBytes(d.size_delta)}`).join(', ')} (\`sort_by: "delta_bytes"\` orders by bytes).`,
          '',
        ]
      : []),
    rowsFooter('memlab_diff_snapshots', rows.length, o.total),
  ].join('\n');
}

export function registerDiffSnapshots(server: McpServer): void {
  server.tool(
    'memlab_diff_snapshots',
    'Compare two heap snapshots: classes that grew, shrunk, appeared or disappeared between "before" and "after", and the object shapes (constructor + property set) that grew most by count, which is where many small records hidden in one `Object` row show up. When both captures come from the SAME isolate (one tab session, no reload; detected automatically), objects are also matched by V8 object id, which V8 keeps stable for an object across every snapshot of one isolate: per class, how many objects are NEW (allocated after "before" and still alive), how many were DELETED, and their allocated and freed bytes — so churn shows as N new + N deleted rather than as Δ0. Pass `class_name` with `detail` to list the new or deleted objects themselves, largest first and paged, as ids ready for memlab_retainer_trace. Each side accepts either a resident snapshot handle (from memlab_snapshots) or a file path — resident handles are reused in place, so diffing a ladder you already loaded never re-parses a file. By default the "after" snapshot becomes the active snapshot (set set_active:false to leave your active snapshot unchanged). Classes are ordered by count growth by default (a class whose bytes grew at a flat count is listed after them); `sort_by: "delta_bytes"` orders by byte growth instead, and whenever the top byte growers are not the top count growers a short "Top byte growth" section follows the table, so a few large buffers are not buried under many small objects. `format: "json"` returns the rows as typed JSON instead of the report. For an ordered sequence of 3+ snapshots, use memlab_sequence_analysis instead.',
    {
      before_path: z
        .string()
        .optional()
        .describe(
          'The "before" snapshot: a resident handle (see memlab_snapshots) or a path (local, manifold://, or bare filename). Aliases: before, baseline.',
        ),
      after_path: z
        .string()
        .optional()
        .describe(
          'The "after" snapshot: a resident handle (see memlab_snapshots) or a path (local, manifold://, or bare filename). Aliases: after, target.',
        ),
      before: z.string().optional().describe('Alias for before_path.'),
      after: z.string().optional().describe('Alias for after_path.'),
      baseline: z.string().optional().describe('Alias for before_path.'),
      target: z.string().optional().describe('Alias for after_path.'),
      limit: z
        .number()
        .optional()
        .default(15)
        .describe('Maximum rows per section / top_n (default 15)'),
      min_count_delta: z
        .number()
        .optional()
        .default(0)
        .describe(
          'Minimum absolute change in instance count to show (default 0). Use to filter noise.',
        ),
      min_size_delta: sizeInput()
        .optional()
        .default(0)
        .describe(
          withSizeHint(
            'Minimum absolute change in self size (bytes) to show (default 0).',
          ),
        ),
      include_value_classes: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Include anonymous value-named string "classes" (e.g. "554", literal values used as names). Default false: they are filtered and rolled up into a single "(string literals)" row to cut noise (§10).',
        ),
      sort_by: z
        .enum(['count', 'delta_bytes'])
        .optional()
        .default('count')
        .describe(
          'Order of the grew/shrunk tables. "count" (default): by instance-count change, with classes whose bytes grew at a flat count listed after the count growers. "delta_bytes": by self-size change, so "grew" is every class whose bytes grew (even at a flat or falling count) and "shrunk" every class whose bytes fell.',
        ),
      hide_zero_size_delta: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Hide rows whose self-size delta is 0 B (default true) — these are usually noise.',
        ),
      identity: z
        .enum(['auto', 'id', 'histogram'])
        .optional()
        .default('auto')
        .describe(
          'How objects are matched. "auto" (default): by V8 object id when the two captures are detected as the same isolate, otherwise histogram only. "id": always by id (reported with a warning if the isolates differ). "histogram": class counts and sizes only.',
        ),
      class_name: z
        .string()
        .optional()
        .describe(
          'With `detail`: the class to drill into, as shown in the churn table (name, or `type::name` when a name has several types).',
        ),
      detail: z
        .enum(['rows', 'full', 'added', 'deleted'])
        .optional()
        .describe(
          'With `class_name`: "added" / "deleted" lists that class\'s NEW objects (ids in the "after" snapshot) or DELETED objects (ids in the "before" snapshot), largest self size first (needs id matching). Without it: "rows" prints one row per class and shape that grew (before → after, new / deleted, Δ bytes, known family), the explanations left out; "full" (default) the full report.',
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .default(0)
        .describe('With `detail`: skip this many objects (paging).'),
      page_size: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(50)
        .describe('With `detail`: objects per page (default 50).'),
      format: rowsFormatParam,
      set_active: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Make the "after" snapshot the active one for subsequent tools (default true). Set false to leave your current active snapshot unchanged.',
        ),
    },
    async ({
      before_path,
      after_path,
      before,
      after,
      baseline,
      target,
      limit,
      min_count_delta,
      min_size_delta,
      include_value_classes,
      sort_by,
      hide_zero_size_delta,
      identity,
      class_name,
      detail,
      offset,
      page_size,
      set_active,
    }) => {
      try {
        const beforeArg = before_path ?? before ?? baseline;
        const afterArg = after_path ?? after ?? target;
        if (!beforeArg || !afterArg) {
          return errorResult(
            new Error(
              'Provide both a before and an after snapshot. Accepted names: before_path/before/baseline and after_path/after/target.',
            ),
          );
        }
        const [beforeResolved, afterResolved] = await Promise.all([
          resolveDiffSnapshot(beforeArg),
          resolveDiffSnapshot(afterArg),
        ]);
        const beforeSnapshot = beforeResolved.snapshot;
        const afterSnapshot = afterResolved.snapshot;
        const beforeHist = buildHistogram(beforeSnapshot);
        const afterHist = buildHistogram(afterSnapshot);
        const iso: IsolateMatch | null =
          identity === 'histogram'
            ? null
            : compareIsolates(beforeSnapshot, afterSnapshot);
        const byId = iso != null && (identity === 'id' || iso.sameIsolate);

        // Make "after" the active snapshot. If it is already resident, switch to
        // its handle in place; only a freshly-loaded snapshot needs registering
        // (and the metadata scan that entails).
        let activeHandle: string | null = getCurrentHandle();
        if (set_active) {
          if (afterResolved.residentHandle) {
            setCurrentSnapshot(afterResolved.residentHandle);
            activeHandle = afterResolved.residentHandle;
          } else {
            let afterNodeCount = 0;
            let afterEdgeCount = 0;
            let afterTotalSize = 0;
            afterSnapshot.nodes.forEach(node => {
              afterNodeCount++;
              afterTotalSize += node.self_size;
            });
            afterSnapshot.edges.forEach(() => {
              afterEdgeCount++;
            });
            let hasWindow = false;
            let hasModule = false;
            afterSnapshot.nodes.forEach(node => {
              if (hasWindow) return;
              if (node.name.startsWith('Window ') && node.type === 'object')
                hasWindow = true;
              if (
                node.name === 'Module' &&
                node.type === 'object' &&
                !hasModule
              )
                hasModule = true;
            });
            const afterEnv = hasWindow
              ? 'browser'
              : hasModule
                ? 'node'
                : 'unknown';
            activeHandle = setSnapshot(
              afterSnapshot,
              afterResolved.resolvedPath ?? afterArg,
              {
                fileName: path.basename(afterArg),
                nodeCount: afterNodeCount,
                edgeCount: afterEdgeCount,
                totalSize: afterTotalSize,
                env: afterEnv as 'browser' | 'node' | 'unknown',
              },
            ).handle;
          }
        }

        // Compute deltas
        const allKeys = new Set([...beforeHist.keys(), ...afterHist.keys()]);

        interface DiffEntry {
          key: string;
          name: string;
          type: string;
          before_count: number;
          after_count: number;
          count_delta: number;
          before_size: number;
          after_size: number;
          size_delta: number;
        }

        const diffs: DiffEntry[] = [];
        // Rollup accumulator for filtered value-named string classes (§10).
        const rollup = {
          grewCount: 0,
          grewSize: 0,
          grewClasses: 0,
          shrunkCount: 0,
          shrunkSize: 0,
          shrunkClasses: 0,
        };
        for (const key of allKeys) {
          const before = beforeHist.get(key);
          const after = afterHist.get(key);
          const bc = before?.count ?? 0;
          const ac = after?.count ?? 0;
          const bs = before?.self_size ?? 0;
          const as_ = after?.self_size ?? 0;
          const countDelta = ac - bc;
          const sizeDelta = as_ - bs;

          if (
            Math.abs(countDelta) < min_count_delta ||
            Math.abs(sizeDelta) < min_size_delta
          ) {
            continue;
          }
          if (hide_zero_size_delta && sizeDelta === 0) continue;

          const {type, name} = splitClassKey(key);

          if (!include_value_classes && isValueNamedStringClass(type, name)) {
            if (countDelta > 0) {
              rollup.grewCount += countDelta;
              rollup.grewSize += sizeDelta;
              rollup.grewClasses++;
            } else if (countDelta < 0) {
              rollup.shrunkCount += countDelta;
              rollup.shrunkSize += sizeDelta;
              rollup.shrunkClasses++;
            }
            continue;
          }

          diffs.push({
            key,
            name,
            type,
            before_count: bc,
            after_count: ac,
            count_delta: countDelta,
            before_size: bs,
            after_size: as_,
            size_delta: sizeDelta,
          });
        }

        // Emit the rolled-up value-string classes as single synthetic rows.
        if (rollup.grewClasses > 0) {
          diffs.push({
            key: 'string::(string literals)',
            name: `(string literals ×${formatNumber(rollup.grewClasses)})`,
            type: 'string',
            before_count: 0,
            after_count: rollup.grewCount,
            count_delta: rollup.grewCount,
            before_size: 0,
            after_size: rollup.grewSize,
            size_delta: rollup.grewSize,
          });
        }
        if (rollup.shrunkClasses > 0) {
          diffs.push({
            key: 'string::(string literals)-shrunk',
            name: `(string literals ×${formatNumber(rollup.shrunkClasses)})`,
            type: 'string',
            before_count: -rollup.shrunkCount,
            after_count: 0,
            count_delta: rollup.shrunkCount,
            before_size: -rollup.shrunkSize,
            after_size: 0,
            size_delta: rollup.shrunkSize,
          });
        }

        const byBytes = sort_by === 'delta_bytes';
        // By count, a class whose bytes grew at a flat count (buffers that
        // got bigger) is still a grower: it sorts after the count growers.
        const grew = byBytes
          ? diffs
              .filter(d => d.size_delta > 0)
              .sort((a, b) => b.size_delta - a.size_delta)
          : diffs
              .filter(
                d =>
                  d.count_delta > 0 ||
                  (d.count_delta === 0 && d.size_delta > 0),
              )
              .sort(
                (a, b) =>
                  b.count_delta - a.count_delta || b.size_delta - a.size_delta,
              );
        const shrunk = byBytes
          ? diffs
              .filter(d => d.size_delta < 0)
              .sort((a, b) => a.size_delta - b.size_delta)
          : diffs
              .filter(d => d.count_delta < 0)
              .sort((a, b) => a.count_delta - b.count_delta);
        // The count order buries a few large objects (media buffers) under
        // many small ones; name the byte leaders when they are not the count
        // leaders.
        const TOP_BYTES = 5;
        const byteLeaders = diffs
          .filter(d => d.size_delta > 0)
          .sort((a, b) => b.size_delta - a.size_delta)
          .slice(0, TOP_BYTES);
        const countLeaders = new Set(
          grew.slice(0, Math.min(TOP_BYTES, limit)).map(d => d.key),
        );
        const showByteLeaders =
          !byBytes && byteLeaders.some(d => !countLeaders.has(d.key));

        const lines: string[] = [];

        // Overall summary
        let totalBeforeNodes = 0;
        let totalBeforeSize = 0;
        let totalAfterNodes = 0;
        let totalAfterSize = 0;
        beforeHist.forEach(v => {
          totalBeforeNodes += v.count;
          totalBeforeSize += v.self_size;
        });
        afterHist.forEach(v => {
          totalAfterNodes += v.count;
          totalAfterSize += v.self_size;
        });

        const nodeDelta = totalAfterNodes - totalBeforeNodes;
        const sizeDelta = totalAfterSize - totalBeforeSize;
        const sign = (n: number) => (n >= 0 ? '+' : '-');
        const signedCount = (n: number) =>
          `${sign(n)}${formatNumber(Math.abs(n))}`;

        lines.push('## Snapshot Comparison');
        lines.push('');
        const residentTag = (r: ResolvedSnapshot): string =>
          r.residentHandle ? ' (resident)' : '';
        lines.push(
          `before: \`${beforeResolved.label}\`${residentTag(beforeResolved)} → after: \`${afterResolved.label}\`${residentTag(afterResolved)}`,
        );
        lines.push('');
        lines.push(`| | Before | After | Delta |`);
        lines.push(`|---|---:|---:|---:|`);
        lines.push(
          `| Nodes | ${formatNumber(totalBeforeNodes)} | ${formatNumber(totalAfterNodes)} | ${sign(nodeDelta)}${formatNumber(Math.abs(nodeDelta))} |`,
        );
        lines.push(
          `| Self Size | ${formatBytes(totalBeforeSize)} | ${formatBytes(totalAfterSize)} | ${sign(sizeDelta)}${formatBytes(Math.abs(sizeDelta))} |`,
        );
        lines.push('');
        if (iso != null) {
          lines.push(isolateLine(iso), '');
          if (byId && !iso.sameIsolate) {
            lines.push(
              '> ⚠ `identity: "id"` forces id matching anyway. These captures do not look like one isolate, so the churn below likely pairs unrelated objects that happen to share ids.',
              '',
            );
          }
        }
        let churnRows: ClassChurn[] | null = null;
        if (byId) {
          const churn = classChurn(beforeSnapshot, afterSnapshot);
          if (
            class_name != null &&
            (detail === 'added' || detail === 'deleted')
          ) {
            const section = detailSection(
              beforeSnapshot,
              afterSnapshot,
              churn,
              class_name,
              detail,
              offset,
              page_size,
            );
            return structuredResult(
              [...lines, ...section.lines].join('\n'),
              {
                before: beforeResolved.label,
                after: afterResolved.label,
                same_isolate: iso?.sameIsolate ?? null,
                ...section.data,
              },
              {
                snapshot: null,
                header: pathsHeader(
                  [beforeArg, afterArg].map(a => a.replace(/^.*\//, '')),
                ),
              },
            );
          }
          const ranked = rankChurn(churn, include_value_classes);
          // The table and the JSON list the same rows.
          churnRows = ranked.slice(0, limit);
          lines.push(...churnSection(ranked, churnRows), '');
        } else if (detail === 'added' || detail === 'deleted') {
          lines.push(
            '_`detail` needs id matching, and these captures are not from one isolate (or `identity: "histogram"` was set). Showing the histogram diff only._',
            '',
          );
        }

        // Grew section
        if (grew.length > 0) {
          const headers = [
            'Class',
            'Type',
            'Before',
            'After',
            'Δ Count',
            'Δ Size',
          ];
          const rightCols = new Set([2, 3, 4, 5]);
          const rows = grew
            .slice(0, limit)
            .map(d => [
              d.name,
              d.type,
              formatNumber(d.before_count),
              formatNumber(d.after_count),
              signedCount(d.count_delta),
              `${sign(d.size_delta)}${formatBytes(Math.abs(d.size_delta))}`,
            ]);
          const clipped = clipTableColumn(rows, 0, CLASS_COLUMN_WIDTH);
          lines.push(
            `### Classes that grew${byBytes ? ' (by bytes)' : ''} (${formatNumber(grew.length)} total, showing ${rows.length})`,
          );
          lines.push('');
          lines.push(markdownTable(headers, clipped.rows, rightCols));
          if (clipped.footnotes.length > 0) {
            lines.push(
              '',
              'Full class names of clipped rows:',
              ...clipped.footnotes,
            );
          }
          lines.push('');
        }

        if (showByteLeaders) {
          const clipped = clipTableColumn(
            byteLeaders.map(d => [
              d.name,
              d.type,
              formatNumber(d.before_count),
              formatNumber(d.after_count),
              signedCount(d.count_delta),
              `+${formatBytes(d.size_delta)}`,
            ]),
            0,
            CLASS_COLUMN_WIDTH,
          );
          lines.push(
            '### Top byte growth (largest Δ Size first)',
            '',
            markdownTable(
              ['Class', 'Type', 'Before', 'After', 'Δ Count', 'Δ Size'],
              clipped.rows,
              new Set([2, 3, 4, 5]),
            ),
            ...(clipped.footnotes.length > 0
              ? ['', 'Full class names of clipped rows:', ...clipped.footnotes]
              : []),
            '',
            '_The table above is ordered by count; these classes grew most in bytes. `sort_by: "delta_bytes"` orders the whole table by bytes._',
            '',
          );
        }

        const shapeRows = shapeGrowth(beforeSnapshot, afterSnapshot);
        for (const r of shapeRows.slice(0, limit)) {
          recordLead(afterSnapshot, {
            label: shapeText(r.cls, r.props, 90),
            ids: [r.example],
            bytes: r.selfDelta,
            kind: 'growing',
            why: `shape grew ${formatNumber(r.before)} → ${formatNumber(r.after)} instances`,
            source: 'diff_snapshots shapes',
            check: `memlab_population_diff({population:"shape:${r.props.slice(0, 8).join(',')}"})`,
          });
        }
        if (shapeRows.length > 0) {
          lines.push(
            `### Shapes that grew by count (constructor + property set, ≥ ${SHAPE_MIN_AFTER} instances after)`,
            '',
            markdownTable(
              ['Shape', 'Before', 'After', 'Δ Count', '×', 'Δ Self'],
              shapeRows
                .slice(0, limit)
                .map(r => [
                  `\`${shapeText(r.cls, r.props, 70)}\``,
                  formatNumber(r.before),
                  formatNumber(r.after),
                  `+${formatNumber(r.after - r.before)}`,
                  r.before === 0
                    ? 'new'
                    : r.after / r.before >= 100
                      ? `${formatNumber(Math.round(r.after / r.before))}×`
                      : `${(r.after / r.before).toFixed(1)}×`,
                  `${sign(r.selfDelta)}${formatBytes(Math.abs(r.selfDelta))}`,
                ]),
              new Set([1, 2, 3, 4, 5]),
            ),
            '',
            '_Many small records that grow (subscriptions, selectors, wrappers) hide inside one `Object` class row above. Ranked by count, not bytes; a shape is matched across the two snapshots by its constructor and property names. `memlab_population_diff({population: "shape:…"})` breaks one down by owner._',
            '',
          );
        }

        const rowsText =
          detail === 'rows'
            ? await diffRowsText({
                grew: grew.slice(0, limit),
                shapes: shapeRows.slice(0, limit),
                churn: churnRows,
                after: afterSnapshot,
                head: [
                  `## Diff: ${beforeResolved.label} → ${afterResolved.label}: rows`,
                  '',
                  `Nodes ${formatNumber(totalBeforeNodes)} → ${formatNumber(totalAfterNodes)} · self size ${formatBytes(totalBeforeSize)} → ${formatBytes(totalAfterSize)}${iso != null ? ` · ${iso.sameIsolate ? 'one isolate (ids matched)' : 'not one isolate (ids not matched)'}` : ''}. Two snapshots: no Shape; a ladder tool (memlab_verdict_table) reads the rate.`,
                ],
                total: grew.length + shapeRows.length,
                byteLeaders: showByteLeaders ? byteLeaders : [],
              })
            : null;

        // Shrunk section
        if (shrunk.length > 0) {
          const headers = [
            'Class',
            'Type',
            'Before',
            'After',
            'Δ Count',
            'Δ Size',
          ];
          const rightCols = new Set([2, 3, 4, 5]);
          const rows = shrunk
            .slice(0, limit)
            .map(d => [
              d.name,
              d.type,
              formatNumber(d.before_count),
              formatNumber(d.after_count),
              signedCount(d.count_delta),
              `${sign(d.size_delta)}${formatBytes(Math.abs(d.size_delta))}`,
            ]);
          const clipped = clipTableColumn(rows, 0, CLASS_COLUMN_WIDTH);
          lines.push(
            `### Classes that shrunk (${formatNumber(shrunk.length)} total, showing ${rows.length})`,
          );
          lines.push('');
          lines.push(markdownTable(headers, clipped.rows, rightCols));
          if (clipped.footnotes.length > 0) {
            lines.push(
              '',
              'Full class names of clipped rows:',
              ...clipped.footnotes,
            );
          }
          lines.push('');
        }

        // On a minified bundle a class name is not an identity: `t`, `e`, `s`
        // and `Object` cover most of the app, so a row saying "Object +18,431"
        // names nothing a fix could target, and the reader has no signal that
        // the table is uninformative rather than the heap being uninteresting.
        const minifiedGrowers = grew.filter(
          d => d.name === 'Object' || /^[A-Za-z]{1,2}$/.test(d.name),
        );
        const minifiedDelta = minifiedGrowers.reduce(
          (a, d) => a + Math.abs(d.count_delta),
          0,
        );
        const totalDelta = grew.reduce(
          (a, d) => a + Math.abs(d.count_delta),
          0,
        );
        // Trigger on either signal: a large share of the growth being nameless,
        // or the single biggest grower being nameless. The second matters even
        // at a small share, because the top row is what gets read and acted on.
        const topIsNameless =
          grew.length > 0 &&
          (grew[0].name === 'Object' || /^[A-Za-z]{1,2}$/.test(grew[0].name));
        if (
          totalDelta > 0 &&
          (minifiedDelta / totalDelta >= 0.3 || topIsNameless)
        ) {
          lines.push(
            `> ⚠ **${((minifiedDelta / totalDelta) * 100).toFixed(0)}% of the growth is in classes whose name carries no information**${topIsNameless ? ', including the largest grower' : ''} (\`Object\` or a one-to-two-letter minified name). Those rows identify nothing a fix could target. Diff by property SHAPE instead — \`memlab_population_diff\` with \`group_by: "shape"\`, or \`memlab_shape_histogram\` on each snapshot — and \`memlab_identify\` to name a shape once you have one.`,
            '',
          );
        }

        if (grew.length === 0 && shrunk.length === 0) {
          lines.push(
            'No significant differences found between the two snapshots.',
          );
        }

        lines.push(
          set_active
            ? `\n*The "after" snapshot is now the active snapshot${activeHandle ? ` (handle: ${activeHandle})` : ''} for further analysis. Pass set_active:false to keep your current one.*`
            : `\n*Active snapshot left unchanged${activeHandle ? ` (handle: ${activeHandle})` : ''} (set_active:false).*`,
        );

        const row = (d: DiffEntry) => ({
          name: jsonName(d.name),
          type: d.type,
          before_count: d.before_count,
          after_count: d.after_count,
          count_delta: d.count_delta,
          size_delta: d.size_delta,
        });
        return structuredResult(
          rowsText ?? lines.join('\n'),
          {
            before: beforeResolved.label,
            after: afterResolved.label,
            totals: {
              before_nodes: totalBeforeNodes,
              after_nodes: totalAfterNodes,
              before_self_size: totalBeforeSize,
              after_self_size: totalAfterSize,
            },
            same_isolate: iso?.sameIsolate ?? null,
            sort_by,
            grew: grew.slice(0, limit).map(row),
            shrunk: shrunk.slice(0, limit).map(row),
            top_byte_growth: byteLeaders.map(row),
            ...(churnRows != null
              ? {
                  churn: churnRows.map(r => ({
                    name: jsonName(r.name),
                    type: r.type,
                    added: r.added,
                    deleted: r.deleted,
                    added_size: r.addedSize,
                    deleted_size: r.deletedSize,
                  })),
                }
              : {}),
          },
          {
            snapshot: null,
            header: pathsHeader(
              [beforeArg, afterArg].map(a => a.replace(/^.*\//, '')),
            ),
          },
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

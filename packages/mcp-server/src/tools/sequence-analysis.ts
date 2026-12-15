/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {
  describeSegmentSelection,
  resolveLadderInputs,
  segmentArg,
} from '../run-manifest.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapSnapshot} from '@memlab/core';
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import memlabHeapAnalysis from '@memlab/heap-analysis';
import memlabCore from '@memlab/core';
const {utils: memlabUtils} = memlabCore;
const {getFullHeapFromFile} = memlabHeapAnalysis;
import {
  fileSizeRefusal,
  LOCAL_FILE_SIZE_LIMIT_MB,
  precheckFileSizes,
  MANIFOLD_FETCH_SIZE_LIMIT_MB,
  resolveSnapshotPath,
} from './load-snapshot.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  pathsHeader,
  toolResult,
} from '../utils.js';
import {resolveLadderPaths} from './ladder.js';
import {makeProgressReporter, withParseHeartbeat} from '../progress.js';
import type {ProgressReporter} from '../progress.js';
import {findResidentByPath, getSnapshotByHandle} from '../heap-state.js';
import {
  classMapOf,
  ensureSidecar,
  normalizeClassName,
  NUMBER_VALUE_CLASS,
  NumberValueStrings,
  readSidecarAsync,
} from '../snapshot-index.js';
import {isNumberNode} from '../numeric-values.js';
import {prewarmSidecars} from '../sidecar-prewarm.js';
import {resetEmittedNotes, shouldEmitNote} from '../heap-state.js';
import {
  artifactLabel,
  artifactNote,
  classifyArtifact,
  classifyArtifactAt,
  type ArtifactKind,
} from '../artifact-classes.js';
import {classifyNumericCapture, SMI_NUMBER_CLASS_KEY} from '../capture-mode.js';
import {missingSnapshotMessage} from '../rung-select.js';
import {fitSlope} from '../slope-stats.js';
import {
  growthShape,
  isSettleLabel,
  lastDeltaCell,
  SHAPE_RULE,
  shapeCell,
} from '../ladder-shape.js';

interface ClassStats {
  count: number;
  selfSize: number;
}

// A class key is "<type>::<name>". Value-named string "classes" (literal
// values used as the name, e.g. "554", "1780525701808.81", "o:10,add") are
// noise in a diff or across a sequence (§10); diff_snapshots drops them too.
export function isValueNamedStringClass(type: string, name: string): boolean {
  if (type !== 'string' && type !== 'concatenated string') return false;
  if (name.length < 8) return true;
  if (/^[\s\d.,:+-]*$/.test(name)) return true;
  return false;
}

export {normalizeClassName} from '../snapshot-index.js';

/**
 * Split a `<type>::<name>` class key back into its two parts.
 *
 * The name can ITSELF contain `::` — every Blink native class does
 * (`Detached blink::HTMLDivElement`) — so a plain
 * `const [type, name] = key.split('::')` silently truncates at the first
 * separator. Measured in `memlab_settle_check`: three distinct classes all
 * rendered as `Detached blink (native)`, three identical adjacent rows with
 * different numbers and no way to tell which was which.
 *
 * Shared rather than re-derived, because the correct form
 * (`parts.slice(1).join('::')`) is easy to write and easier to forget.
 */
export function splitClassKey(key: string): {type: string; name: string} {
  const sep = key.indexOf('::');
  return sep < 0
    ? {type: '', name: key}
    : {type: key.slice(0, sep), name: key.slice(sep + 2)};
}

/**
 * The per-class histogram every ladder tool is keyed on.
 *
 * Exported so a tool comparing against an EXTRA rung (a settle rung, an idle
 * baseline) keys it identically. Re-deriving the key by hand is how a row
 * silently fails to match its own class: the `@<id>` normalization is part of
 * the key, so `Context / scope @1234` and `Context / scope @5678` are one
 * class here and two anywhere that forgets.
 */
export function buildHistogram(snapshot: IHeapSnapshot): {
  hist: Map<string, ClassStats>;
  nodeCount: number;
  totalSize: number;
} {
  const hist = new Map<string, ClassStats>();
  let nodeCount = 0;
  let totalSize = 0;
  const numberValues = new NumberValueStrings();
  snapshot.nodes.forEach(node => {
    nodeCount++;
    totalSize += node.self_size;
    if (node.id <= 3) return;
    if (isNumberNode(node)) {
      for (const e of node.references) numberValues.edge(node, e);
    }
    const key = `${node.type}::${normalizeClassName(node.name)}`;
    const e = hist.get(key);
    if (e) {
      e.count++;
      e.selfSize += node.self_size;
    } else {
      hist.set(key, {count: 1, selfSize: node.self_size});
    }
  });
  numberValues.fold((key, count, size) => {
    const from = hist.get(key);
    if (from == null) return;
    const n = Math.min(count, from.count);
    const bytes = Math.min(size, from.selfSize);
    from.count -= n;
    from.selfSize -= bytes;
    if (from.count <= 0) hist.delete(key);
    const to = hist.get(NUMBER_VALUE_CLASS) ?? {count: 0, selfSize: 0};
    to.count += n;
    to.selfSize += bytes;
    hist.set(NUMBER_VALUE_CLASS, to);
  });
  return {hist, nodeCount, totalSize};
}

type Trend = 'monotonic-up' | 'monotonic-down' | 'grew-net' | 'flat-or-mixed';

function classifyTrend(counts: number[]): Trend {
  let up = true;
  let down = true;
  for (let i = 1; i < counts.length; i++) {
    if (counts[i] <= counts[i - 1]) up = false;
    if (counts[i] >= counts[i - 1]) down = false;
  }
  const net = counts[counts.length - 1] - counts[0];
  if (up && net > 0) return 'monotonic-up';
  if (down && net < 0) return 'monotonic-down';
  if (net > 0) return 'grew-net';
  return 'flat-or-mixed';
}

export interface SequenceStep {
  label: string;
  // Resolved local path, so a caller that needs the heap itself (not just the
  // histogram) can re-open a rung without re-resolving manifold:// URLs.
  localPath: string;
  hist: Map<string, ClassStats>;
  nodeCount: number;
  totalSize: number;
}

export interface SequenceRow {
  key: string;
  type: string;
  name: string;
  counts: number[];
  netCount: number;
  netSize: number;
  trend: Trend;
  artifact: ArtifactKind | null;
}

/** A class whose instance count rises on a straight line, whatever its size. */
export interface CountGrower {
  key: string;
  type: string;
  name: string;
  counts: number[];
  /** Least-squares instances per unit of the axis (cycles, else rungs). */
  slope: number;
  r2: number;
  netSize: number;
  artifact: ArtifactKind | null;
}

/** `countGrowers` thresholds: rungs, r² and slope (instances per cycle). */
export const COUNT_GROWER_MIN_RUNGS = 3;
export const COUNT_GROWER_MIN_R2 = 0.95;
export const COUNT_GROWER_MIN_SLOPE = 1;

export interface SequenceTrends {
  steps: SequenceStep[];
  // Growing classes, filtered and sorted. Known artifacts are INCLUDED and
  // flagged via `artifact`; dropping them is a presentation choice each caller
  // makes for itself.
  rows: SequenceRow[];
  // Labels of the rungs served from an already-resident snapshot instead of a
  // fresh parse. Surfaced so a slow call and a fast one are distinguishable.
  reusedHandles: string[];
  /**
   * Labels of the rungs answered from a SIDECAR index rather than by opening
   * the graph at all. Reported for the same reason: a 2-second call and a
   * 3-minute one must not look identical.
   */
  cachedRungs: string[];
  // Union of non-noise class keys across all steps (for new-since-baseline).
  keys: Set<string>;
  /**
   * Classes whose count grows linearly (r² ≥ 0.95, ≥ 1 per cycle, 3+ rungs)
   * with no count or size floor, steepest first. A small-object leak never
   * reaches a size-ranked cut; this is where it shows.
   */
  countGrowers: CountGrower[];
}

/**
 * Load an ordered ladder of snapshots and compute per-class growth trends.
 *
 * Extracted from the `memlab_sequence_analysis` handler so it can be composed
 * (see `memlab_leak_report`) instead of re-implemented: the loop that loads each
 * rung, histograms it, and drops the graph before the next is both the expensive
 * part and the part that is easy to get subtly wrong (resolution, size guard,
 * one-graph-resident-at-a-time).
 *
 * Failures THROW rather than returning an MCP error envelope — the callers are
 * tool handlers that already wrap their body in try/catch, and a composed caller
 * needs a failure it cannot accidentally treat as a result.
 */
export async function computeSequenceTrends(
  paths: string[],
  opts: {
    minGrowthCount: number;
    monotonicOnly?: boolean;
    maxFileSizeMB?: number;
    // Parse only, skipping the dominator / retained-size / shortest-path pass.
    // The trend itself needs nothing that pass produces (see the load below),
    // so it defaults ON; callers that go on to deep-dive a rung from the same
    // graph pass false.
    light?: boolean;
    // Named in the size-limit error so the remedy it prints is callable.
    toolName?: string;
    // Per-rung progress. A six-rung trend is minutes of silence otherwise, and
    // silence is indistinguishable from a hang — which is what pushed three
    // measured calls past the tool timeout into backgrounding.
    progress?: ProgressReporter;
    /** Runs on the per-rung histograms before any trend is computed. */
    adjust?: (steps: SequenceStep[]) => Promise<void>;
    /**
     * More snapshots the caller reads next (a settle rung), whose sidecars
     * are built in the same parallel pass as the rungs'.
     */
    alsoPrewarm?: string[];
    /** Cycles at each rung, the axis `countGrowers` fits on (default: rung index). */
    xs?: readonly number[] | null;
  },
): Promise<SequenceTrends> {
  const toolName = opts.toolName ?? 'memlab_sequence_analysis';
  const steps: SequenceStep[] = [];
  const reusedHandles: string[] = [];
  const cachedRungs: string[] = [];
  // `paths: ["ladder:<name>"]` expands to a saved ladder (see ladder.ts), so a
  // six-rung trend call is one token instead of six absolute paths.
  const {paths: resolvedPaths} = resolveLadderPaths(paths);
  // The >=2 requirement is enforced here rather than in the schema: a ladder
  // reference is a SINGLE array element that expands to many, so a schema-level
  // `.min(2)` rejects `["ladder:name"]` before it can be expanded.
  if (resolvedPaths.length < 2) {
    throw new Error(
      `${toolName} needs at least 2 snapshots; got ${resolvedPaths.length}. ` +
        (paths.length === 1 && paths[0].startsWith('ladder:')
          ? 'That ladder has fewer than 2 rungs — check it with memlab_ladder({action:"show"}).'
          : 'Pass an ordered list of paths, or a single ["ladder:<name>"] reference.'),
    );
  }

  precheckFileSizes(resolvedPaths, opts.maxFileSizeMB, toolName);

  // Rungs without a sidecar are parsed in parallel workers first, so the
  // loop below reads each from its sidecar instead of parsing serially.
  // Resident graphs are skipped: reusing them inline costs nothing.
  const prewarmTargets = [
    ...resolvedPaths,
    ...(opts.alsoPrewarm ?? []),
  ].flatMap(p => {
    try {
      const r = resolveSnapshotPath(p);
      return findResidentByPath(r.localPath) != null
        ? []
        : [{sidecarBase: r.sidecarBase, localPath: r.localPath}];
    } catch {
      return [];
    }
  });
  opts.progress?.phase(
    0,
    resolvedPaths.length,
    'building missing rung sidecars in parallel',
  );
  const prewarm = await prewarmSidecars(prewarmTargets);
  if (prewarm.failed.length > 0) {
    // Not fatal (those rungs parse inline), but a prewarm that fails on every
    // rung silently turns back into the slow serial path.
    const msg = `prewarm: ${prewarm.failed.length} of ${prewarm.failed.length + prewarm.built} sidecar build(s) failed, parsing inline (${prewarm.failed[0]})`;
    console.error(`[memlab] ${msg}`);
    opts.progress?.phase(0, resolvedPaths.length, msg);
  }

  let rungIndex = 0;
  for (const p of resolvedPaths) {
    rungIndex++;
    opts.progress?.phase(
      rungIndex,
      resolvedPaths.length,
      `rung ${rungIndex}/${resolvedPaths.length}: ${p.replace(/^.*\//, '')}`,
    );
    let local: string;
    let sidecarBase: string;
    let fetchedFrom: string | null = null;
    try {
      const r = resolveSnapshotPath(p);
      local = r.localPath;
      sidecarBase = r.sidecarBase;
      fetchedFrom = r.fetchedFrom;
    } catch (e) {
      throw new Error(
        `Failed to resolve "${p}": ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (!fs.existsSync(local)) {
      throw new Error(missingSnapshotMessage(local));
    }
    const sizeMB = fs.statSync(local).size / (1024 * 1024);
    const refusal = fileSizeRefusal(
      p,
      local,
      sizeMB,
      opts.maxFileSizeMB,
      fetchedFrom != null,
      toolName,
    );
    if (refusal != null) throw new Error(refusal);
    // A valid sidecar answers this pass WITHOUT opening the graph.
    //
    // The trend needs a per-class count and a heap total, nothing else — and
    // that is exactly what the sidecar holds. A rung already analysed once
    // therefore costs a JSON read instead of a 22-43 s parse, which is the
    // dominant cost of every ladder tool and the reason the same five
    // snapshots were re-walked six times in one round.
    const cached = await readSidecarAsync(sidecarBase);
    if (cached != null) {
      steps.push({
        label: fetchedFrom ?? p.replace(/^.*\//, ''),
        localPath: local,
        hist: classMapOf(cached),
        nodeCount: cached.nodeCount,
        totalSize: cached.totalSelfSize,
      });
      cachedRungs.push(fetchedFrom ?? p.replace(/^.*\//, ''));
      continue;
    }

    // Reuse a snapshot that is already resident rather than re-parsing it.
    // Parsing a 250 MB capture costs tens of seconds, and the common call
    // shape is a ladder whose rungs the caller already loaded to look at
    // individually — so the expensive step was being paid twice for no
    // difference in the result. Resident graphs are read-only here and the
    // active handle is never changed.
    const resident = findResidentByPath(local);
    const residentSnapshot =
      resident != null ? getSnapshotByHandle(resident.handle) : null;
    if (residentSnapshot != null)
      reusedHandles.push(resident?.fileName ?? local);
    // Otherwise load sequentially and drop the graph before the next one so
    // only one full graph is resident at a time (memory-safe for big heaps).
    // The trend pass reads counts, names, types and SELF sizes only —
    // `buildHistogram` touches nothing that the dominator / retained-size /
    // shortest-path pass produces. That pass is the expensive half of a load
    // (measured on a 380 MB / 4.19M-node capture: 18s vs 8s), and paying it on
    // five rungs to compute a histogram is most of why a six-rung report gets
    // backgrounded past the tool timeout. A resident graph is still reused
    // as-is, light or not.
    const useLight = opts.light !== false;
    const snapshot =
      residentSnapshot ??
      (await withParseHeartbeat(local, () =>
        useLight
          ? memlabUtils.getSnapshotFromFile(local, {
              buildNodeIdIndex: true,
              verbose: false,
            })
          : getFullHeapFromFile(local),
      ));
    const {hist, nodeCount, totalSize} = buildHistogram(snapshot);
    // Written from the graph we already have open, so the sidecar costs one
    // extra pass rather than an extra parse — and the next tool over this
    // rung pays neither.
    ensureSidecar(snapshot, sidecarBase, normalizeClassName);
    steps.push({
      label: fetchedFrom ?? p.replace(/^.*\//, ''),
      localPath: local,
      hist,
      nodeCount,
      totalSize,
    });
  }

  if (opts.adjust != null) await opts.adjust(steps);
  const n = steps.length;

  // Union of non-noise class keys.
  const keys = new Set<string>();
  for (const s of steps) {
    for (const k of s.hist.keys()) {
      const sep = k.indexOf('::');
      const type = k.slice(0, sep);
      const name = k.slice(sep + 2);
      if (!isValueNamedStringClass(type, name)) keys.add(k);
    }
  }

  const rows: SequenceRow[] = [];
  const countGrowers: CountGrower[] = [];
  const axis =
    opts.xs != null && opts.xs.length === n
      ? [...opts.xs]
      : steps.map((_, i) => i);
  for (const k of keys) {
    const counts = steps.map(s => s.hist.get(k)?.count ?? 0);
    const sizes = steps.map(s => s.hist.get(k)?.selfSize ?? 0);
    const netCount = counts[n - 1] - counts[0];
    const netSize = sizes[n - 1] - sizes[0];
    if (n >= COUNT_GROWER_MIN_RUNGS && netCount > 0) {
      const fit = fitSlope(axis, counts);
      if (
        fit.slope >= COUNT_GROWER_MIN_SLOPE &&
        fit.r2 >= COUNT_GROWER_MIN_R2
      ) {
        const sep = k.indexOf('::');
        const name = k.slice(sep + 2);
        countGrowers.push({
          key: k,
          type: k.slice(0, sep),
          name,
          counts,
          slope: fit.slope,
          r2: fit.r2,
          netSize,
          artifact: classifyArtifactAt(name, counts[n - 1]),
        });
      }
    }
    if (netCount < opts.minGrowthCount) continue;
    const trend = classifyTrend(counts);
    if (opts.monotonicOnly && trend !== 'monotonic-up') continue;
    if (trend !== 'monotonic-up' && trend !== 'grew-net') continue;
    const sep = k.indexOf('::');
    const name = k.slice(sep + 2);
    rows.push({
      key: k,
      type: k.slice(0, sep),
      name,
      counts,
      netCount,
      netSize,
      trend,
      artifact: classifyArtifactAt(name, counts[n - 1]),
    });
  }
  // Real growers first: genuine classes ahead of known artifacts, then
  // monotonic ahead of noisy, then by net size delta.
  rows.sort((a, b) => {
    const aArt = a.artifact != null;
    const bArt = b.artifact != null;
    if (aArt !== bArt) return aArt ? 1 : -1;
    if (a.trend !== b.trend) return a.trend === 'monotonic-up' ? -1 : 1;
    return b.netSize - a.netSize;
  });

  countGrowers.sort((a, b) => b.slope - a.slope);

  return {steps, rows, keys, reusedHandles, cachedRungs, countGrowers};
}

/**
 * Artifact-family explanations are long and identical on every call. Print the
 * full note once per session and a one-line pointer afterwards; the COUNTS that
 * accompany it are per-call data and are always shown by the caller.
 */
function pushArtifactNote(lines: string[], kind: ArtifactKind): void {
  if (shouldEmitNote(`artifact:${kind}`)) {
    lines.push('', `> ${artifactNote(kind)}`);
  } else {
    lines.push(
      '',
      `> ${artifactLabel(kind)} — explained earlier this session.`,
    );
  }
}

export function registerSequenceAnalysis(server: McpServer): void {
  server.tool(
    'memlab_sequence_analysis',
    'Trend analysis across an ORDERED sequence of >=2 heap snapshots (the canonical "is anything growing unboundedly?" tool). Loads each snapshot transiently (does NOT change your active snapshot), builds per-class histograms, and reports each class\'s value at every step plus a growth verdict: "monotonic-up" (grew every step — strongest leak signal) vs "grew-net" (grew overall but not every step — often GC/navigation noise) vs flat/shrank. Also lists classes new since the baseline. Paths may be local, manifold:// URLs, or bare filenames.',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's output directory (the one holding run.json and snapshots/). PREFERRED over `paths`: the rung paths and the exact cycles driven are read from run.json, so the per-cycle axis is measured rather than assumed. Rungs are placed on a schedule, so a real ladder is unevenly spaced (e.g. 0/200/375/450).",
        ),
      segment: segmentArg(),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Ordered list of >=2 snapshot paths (oldest first): local absolute paths, manifold:// URLs, or bare snapshot filenames. A single ["ladder:<name>"] entry expands to a ladder saved with memlab_ladder.',
        ),
      limit: z
        .number()
        .optional()
        .default(25)
        .describe('Maximum number of growing classes to report (default 25).'),
      min_growth_count: z
        .number()
        .optional()
        .default(50)
        .describe(
          'Only report classes whose net instance-count growth is at least this (default 50).',
        ),
      monotonic_only: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Report only classes that grew at EVERY step (default false: include grew-net too, flagged).',
        ),
      cycles: z
        .number()
        .optional()
        .describe(
          'Number of interaction cycles driven between the FIRST and LAST snapshot. When provided, a "Δ/cycle" column is reported. A per-cycle rate — not a total — is what tells you whether growth scales with interaction, and it is the number a leak hunt actually reasons about.',
        ),
      include_artifacts: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Include classes that are known measurement artifacts (CDP inspector network/performance/console retention, V8 JIT warmup, Blink a11y caches, captured Error stacks). Default false: they are collapsed into a one-line summary instead of filling the table, because in practice they dominate the top of the list and none of them is an app leak.',
        ),
      repeat_notes: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Re-print the standing explanatory notes (artifact-family write-ups, capture-mode caveats, the "candidate, not verdict" paragraph) that are otherwise emitted once per server session. The per-call DATA — which classes grew, how many artifacts were suppressed — is always shown; only the unchanging prose is deduplicated.',
        ),
      max_file_size_mb: z
        .number()
        .optional()
        .describe(
          `Per-file size ceiling in MB to avoid OOM. Matches memlab_load_snapshot's by-source defaults — ${LOCAL_FILE_SIZE_LIMIT_MB} for local files and ${MANIFOLD_FETCH_SIZE_LIMIT_MB} for snapshots fetched from Manifold (server captures routinely exceed the local limit); pass an explicit value to override. Snapshots are loaded one at a time and dropped before the next, so a ladder of large files is safe as long as each single file is under the ceiling.`,
        ),
    },
    async (
      {
        run_dir,
        segment,
        paths,
        limit,
        min_growth_count,
        monotonic_only,
        cycles,
        include_artifacts,
        repeat_notes,
        max_file_size_mb,
      },
      extra,
    ) => {
      try {
        if (repeat_notes) resetEmittedNotes();
        // run.json is the source of truth for the rung list; see
        // ../run-manifest.ts.
        const inputs = resolveLadderInputs({run_dir, segment, paths, cycles});
        paths = inputs.paths;
        cycles = inputs.cycles;
        const {steps, rows, keys, reusedHandles, cachedRungs} =
          await computeSequenceTrends(paths, {
            minGrowthCount: min_growth_count,
            monotonicOnly: monotonic_only,
            maxFileSizeMB: max_file_size_mb,
            progress: makeProgressReporter(extra, 'sequence_analysis'),
          });

        const n = steps.length;
        const first = steps[0].hist;
        const last = steps[n - 1].hist;

        // Known artifacts dominate the top of this table in practice and none
        // of them is an app leak, so by default they are summarized rather than
        // listed. They are still counted, and `include_artifacts` brings them
        // back — suppression must never be silent.
        const artifactRows = rows.filter(r => r.artifact != null);
        const candidateRows = include_artifacts
          ? rows
          : rows.filter(r => r.artifact == null);
        const top = candidateRows.slice(0, limit);

        const lines: string[] = [
          `## Sequence / Trend Analysis (${n} snapshots)`,
          '',
        ];

        const segmentNote = describeSegmentSelection(
          inputs.segment,
          inputs.manifest,
        );
        if (segmentNote != null) lines.push(segmentNote, '');

        // Per-step heap totals.
        const totalHeaders = ['Step', 'Snapshot', 'Nodes', 'Heap (self)'];
        const totalRows = steps.map((s, i) => [
          String(i + 1),
          s.label.length > 40 ? '…' + s.label.slice(-39) : s.label,
          formatNumber(s.nodeCount),
          formatBytes(s.totalSize),
        ]);
        lines.push(markdownTable(totalHeaders, totalRows, new Set([2, 3])));
        if (cachedRungs.length > 0) {
          lines.push(
            '',
            `_${cachedRungs.length} of ${n} rung(s) were answered from a sidecar index (\`<snapshot>.memlab-index.json\`) WITHOUT opening the graph. Delete the sidecars, or set \`MEMLAB_NO_INDEX_CACHE=1\`, to force a re-parse._`,
          );
        }
        if (reusedHandles.length > 0) {
          lines.push(
            '',
            `_${reusedHandles.length} of ${n} rung(s) were served from a snapshot already resident in this session rather than re-parsed._`,
          );
        }
        const heapNet = steps[n - 1].totalSize - steps[0].totalSize;
        lines.push(
          '',
          `Overall heap self-size ${heapNet >= 0 ? 'grew' : 'shrank'} by ${formatBytes(Math.abs(heapNet))} across the sequence.`,
          '',
        );

        // With exactly two rungs "grew at every step" is the same statement as
        // "grew overall", so the monotonic verdict carries no extra information
        // and cannot distinguish a trend from a GC-band sample. Measured case: a
        // 2-rung ladder read as a confident +154 KB/cycle retained leak, and a
        // third and fourth rung showed the heap falling back below where it
        // started — the band was ~25 MB wide, easily enough to fake a linear
        // slope. Say so rather than letting the label imply a trend.
        if (n === 2) {
          lines.push(
            '> ⚠️ **Only 2 snapshots: "↑ every step" is monotonic by construction** and cannot separate a real trend from a single GC-band sample. Capture at least a third rung (and prefer a targeted-retainer count over aggregate heap) before treating anything here as a leak.',
            '',
          );
        }

        if (top.length === 0) {
          lines.push(
            `No classes grew by >= ${formatNumber(min_growth_count)} instances across the sequence. Heap looks flat-to-shrinking — no unbounded-growth signal.`,
          );
          return toolResult(
            lines.join('\n'),
            pathsHeader(steps.map(s => s.label)),
          );
        }

        lines.push('### Growing classes', '');
        const perCycle = cycles != null && cycles > 0;
        const headers = [
          'Class',
          'Type',
          ...steps.map((_, i) => `#${i + 1}`),
          'Δ count',
          ...(perCycle ? ['Δ/cycle'] : []),
          'Δ size',
          'Last-interval Δ',
          'Shape',
          'Verdict',
        ];
        const settleAt = steps.map(st => isSettleLabel(st.label));
        const hasSettle = settleAt.some(Boolean);
        const drivenIdx = steps.flatMap((_, i) => (settleAt[i] ? [] : [i]));
        const settleIdx = steps
          .flatMap((_, i) => (settleAt[i] ? [i] : []))
          .at(-1);
        const shapeCycles =
          inputs.cyclesPerRung != null &&
          inputs.cyclesPerRung.length === steps.length
            ? inputs.cyclesPerRung
            : null;
        const rightCols = new Set<number>();
        for (let i = 2; i < headers.length - 1; i++) rightCols.add(i);
        const tableRows = top.map(r => {
          const {type, name} = r;
          const shape = growthShape(
            drivenIdx.map(i => r.counts[i]),
            {
              cycles:
                shapeCycles != null
                  ? drivenIdx.map(i => shapeCycles[i] ?? null)
                  : null,
              settle: settleIdx != null ? r.counts[settleIdx] : null,
            },
          );
          // A leak candidate only when the shared shape says `linear`: a
          // step that stays flat also grew "at every step" (it never fell).
          const verdict =
            r.artifact != null
              ? artifactLabel(r.artifact)
              : r.trend === 'monotonic-up' && shape.leakCandidate
                ? '↑ every step, linear (LEAK candidate)'
                : r.trend === 'monotonic-up'
                  ? `↑ every step but ${shape.shape} — not a leak candidate`
                  : 'grew net (noisy)';
          return [
            name.length > 36 ? name.slice(0, 33) + '…' : name,
            type,
            ...r.counts.map(c => formatNumber(c)),
            `+${formatNumber(r.netCount)}`,
            ...(perCycle ? [(r.netCount / (cycles as number)).toFixed(2)] : []),
            `${r.netSize >= 0 ? '+' : ''}${formatBytes(r.netSize)}`,
            lastDeltaCell(shape),
            shapeCell(shape, hasSettle),
            verdict,
          ];
        });
        rightCols.delete(headers.indexOf('Shape'));
        lines.push(
          SHAPE_RULE,
          '',
          markdownTable(headers, tableRows, rightCols),
        );

        // New-since-baseline classes (absent at step 1, present at step N).
        const newClasses: string[] = [];
        for (const k of keys) {
          if (!first.has(k) && last.has(k)) {
            const c = last.get(k)?.count ?? 0;
            if (c >= min_growth_count) {
              const sep = k.indexOf('::');
              const name = k.slice(sep + 2);
              // Don't clutter the list with known JIT/automation artifacts.
              if (classifyArtifact(name) != null) continue;
              newClasses.push(`${name} (${formatNumber(c)})`);
            }
          }
        }
        if (newClasses.length > 0) {
          lines.push(
            '',
            '### New since baseline',
            '',
            newClasses.slice(0, 20).join(', ') +
              (newClasses.length > 20
                ? `, … +${newClasses.length - 20} more`
                : ''),
          );
        }

        // `heap number` growth is a capture artifact when the snapshot was
        // taken with numeric-value capture on (Chrome's captureNumericValue /
        // the browser MCP's capture_numeric_value): that mode emits one graph
        // node per distinct number and ~3x inflates the graph. With it off,
        // these are ordinary boxed doubles that V8 allocates anyway, and growth
        // can be a REAL signal.
        //
        // We deliberately do NOT try to auto-detect which mode produced the
        // snapshot. The obvious signal — value-named nodes of type `number` —
        // does not separate the two: a snapshot captured with
        // capture_numeric_value:false was measured with 47,874 `heap number`
        // nodes AND 165,193 value-named numeric nodes, so any threshold on that
        // count mislabels it. Stating a conditional the caller can resolve from
        // their own capture settings beats asserting a mode we cannot verify;
        // the previous copy declared this "almost always a capture artifact"
        // unconditionally, which trains readers to dismiss a grower that may be
        // real.
        if (top.some(r => r.key === 'number::heap number')) {
          // State the answer instead of asking the caller for it. The runtime
          // and the numeric-capture mode are both derivable from the histograms
          // already built above, at no extra cost: `smi number` is the marker
          // node type, and a `Window …` class means a browser capture. See
          // capture-mode.ts for the matched-pair measurements behind this.
          const last = steps[n - 1].hist;
          const isBrowser = [...last.keys()].some(k =>
            k.startsWith('object::Window '),
          );
          const isNode =
            !isBrowser && [...last.keys()].some(k => k === 'object::Module');
          const verdict = classifyNumericCapture(
            isBrowser ? 'browser' : isNode ? 'node' : 'unknown',
            last.has(SMI_NUMBER_CLASS_KEY),
          );
          lines.push(
            '',
            shouldEmitNote('seq:heap-number')
              ? `> ⚠️ \`heap number\` is growing. ${verdict.note}`
              : '> ⚠️ `heap number` is growing (capture-mode caveat already stated this session).',
          );
        }
        // `smi number` growth in a Node capture is pure capture overhead — those
        // nodes do not exist unless the flag asked for them.
        if (
          top.some(r => r.key === SMI_NUMBER_CLASS_KEY) &&
          ![...steps[n - 1].hist.keys()].some(k =>
            k.startsWith('object::Window '),
          )
        ) {
          lines.push(
            '',
            shouldEmitNote('seq:smi-number')
              ? '> ⚠️ `smi number` is growing in a Node.js capture. Those nodes only exist because the snapshot was taken with numeric-value capture ON; they are capture overhead, not application memory. Re-capture without it to remove them from the trend.'
              : '> ⚠️ `smi number` is growing — capture overhead (note already stated this session).',
          );
        }

        // Known-artifact families: either annotate the rows that were shown,
        // or account for the ones that were collapsed. Either way the caller is
        // told what was set aside and why.
        const shownKinds = new Set<ArtifactKind>();
        for (const r of top) if (r.artifact != null) shownKinds.add(r.artifact);
        const suppressedByKind = new Map<ArtifactKind, number>();
        if (!include_artifacts) {
          for (const r of artifactRows) {
            suppressedByKind.set(
              r.artifact as ArtifactKind,
              (suppressedByKind.get(r.artifact as ArtifactKind) ?? 0) + 1,
            );
          }
        }
        if (suppressedByKind.size > 0) {
          const parts = [...suppressedByKind.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([kind, count]) => `${kind} ${count}`);
          lines.push(
            '',
            `> 🧹 **${artifactRows.length} growing class(es) suppressed as known measurement artifacts** (${parts.join(', ')}). None of these families is an application leak; pass \`include_artifacts: true\` to see them.`,
          );
          for (const kind of suppressedByKind.keys()) {
            pushArtifactNote(lines, kind);
          }
        }
        for (const kind of shownKinds) {
          pushArtifactNote(lines, kind);
        }

        if (shouldEmitNote('seq:candidate-not-verdict')) {
          lines.push(
            '',
            '_"↑ every step, linear (LEAK candidate)" is the strong unbounded-growth signal — it is a candidate, not a verdict: confirm with `memlab_dev_artifacts` and a `memlab_retainer_trace` before calling it a leak; "grew net (noisy)" often reflects GC timing or navigation and warrants a closer look before treating as a leak. Between two captures of ONE isolate (one tab session, no reload), memlab_diff_snapshots matches objects by V8 id and lists the new ones still alive; across isolates ids do not match. To localize a specific growing collection, load the last snapshot and use `memlab_cache_analysis` / `memlab_event_listener_leaks` / `memlab_growth_signals`._',
          );
        } else {
          lines.push(
            '',
            '_"↑ every step" is a candidate, not a verdict — see the first `memlab_sequence_analysis` result this session for the full caveat, or pass `repeat_notes: true`._',
          );
        }

        // A ladder driven under load cannot distinguish retention from work in
        // flight: a burst legitimately inflates promise chains, IDB
        // transactions, scheduler queues and request buffers, and every one of
        // those climbs at every step exactly like a leak. The check that
        // separates them is a rung captured after the app settles, and it is
        // the step most often skipped — so the absence of one is called out
        // here rather than left for the reader to remember.
        // The round MAY already have one: the runner captures a settle rung by
        // default and records it in run.json, and this tool deliberately keeps
        // it out of the trend (it is not a driven rung). Printing the advice
        // unconditionally told every settled round to go and capture the rung
        // it had already captured, and pointed at the old handle-based
        // signature rather than the run_dir one that resolves it for you.
        if (inputs.manifest?.settleRungPath != null) {
          // A manifest without a run_dir is only reachable through `paths`, so
          // name the rung rather than emitting `{run_dir: ""}` — advice that
          // cannot be pasted is worse than advice that names the file.
          const how =
            run_dir != null
              ? `\`memlab_settle_check({run_dir: ${JSON.stringify(run_dir)}})\``
              : "`memlab_settle_check` (pass the round's `run_dir`, or the busy and settled handles)";
          lines.push(
            '',
            `⏳ This round HAS a settle rung (\`${path.basename(inputs.manifest.settleRungPath)}\`), which is excluded from the trend above because it was not driven. The figures above therefore cannot tell retention from in-flight work on their own — adjudicate them with ${how}.`,
          );
        } else {
          lines.push(
            '',
            '⏳ **No settle rung.** Every growth figure above was measured while the app was active, so in-flight work is indistinguishable from retention here. Capture one more snapshot after ~30-60s idle with a forced GC and run `memlab_settle_check`: classes that return to baseline were backlog, not leaks.',
          );
        }

        return toolResult(
          lines.join('\n'),
          pathsHeader(steps.map(s => s.label)),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

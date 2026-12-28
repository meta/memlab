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
import fs from 'fs';
import path from 'path';
import memlabHeapAnalysis from '@memlab/heap-analysis';
import {z} from 'zod';
import {getRegisteredTool} from '../tool-registry.js';
import {
  activeElapsedMs,
  activeTimeoutMs_,
  beginAnalysisBudget,
  endAnalysisBudget,
  scaleBudgetToHeap,
  ScanTimeoutError,
} from '../analysis-budget.js';
import {
  clearAllSnapshots,
  evictLeastRecentlyUsed,
  getSessionHandle,
  holdHandle,
  isHandleInUse,
  listSnapshots,
  removeSnapshot,
  restoreCurrentHandle,
  runWithBorrowedHandle,
  setSnapshot,
  type SnapshotMetadata,
} from '../heap-state.js';
import {
  estimateLoadHeapMB,
  getHeapHeadroomMB,
  peekSnapshotCounts,
} from './load-snapshot.js';
import {currentProgress} from '../progress.js';
import {artifactLabel, type ArtifactKind} from '../artifact-classes.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  pathsHeader,
  toolResult,
} from '../utils.js';
import {computeSequenceTrends} from './sequence-analysis.js';

const {getFullHeapFromFile} = memlabHeapAnalysis;

interface RunRung {
  index: number;
  path: string;
  cycles: number;
  post_gc_heap_mb?: number;
  reason?: string;
  /**
   * The page reloaded before this rung, so it belongs to a NEW V8 isolate.
   * hunt_runner detects this from the longtask counter going backwards (the
   * observer lives on the page and resets with it) and records it here.
   */
  isolate_restarted?: boolean;
}

interface RunManifest {
  run_id?: string;
  config?: {combos?: string[]; target_cycles?: number; url_filter?: string};
  totals?: {cycles?: number; ok?: number; fail?: number};
  rungs?: RunRung[];
  /** Rung indices after which the page reloaded — see RunRung.isolate_restarted. */
  ladder_splits_after_rung?: number[];
  gating_verified?: Record<string, unknown>;
  caveats?: string[];
  stop_reason?: string | null;
  ab?: Record<string, unknown>;
}

/**
 * Why a deep-dive step stopped mid-walk. When what was left of the call's
 * `timeout_ms` capped the step, the call's budget stopped it, and raising
 * `step_timeout_s` would change nothing.
 */
export function stepStopReason(
  name: string,
  stepMs: number,
  budgetMs: number,
  callMs: number,
): {line: string; advice: string} {
  if (callMs > 0 && stepMs < budgetMs) {
    return {
      line: `${name} was stopped when the call's ${Math.round(callMs / 1000)}s budget ran out`,
      advice:
        'pass a larger `timeout_ms`, or run it directly against the resident snapshots',
    };
  }
  return {
    line: `${name} exceeded its ${Math.round(stepMs / 1000)}s step budget`,
    advice:
      "raise `step_timeout_s` (the call's `timeout_ms` caps it), or run it directly against the resident snapshots",
  };
}

/**
 * Run one already-registered tool in-process against the current snapshot.
 *
 * Same dispatch `memlab_batch` uses, and for the same reason: the analysis is a
 * fixed sequence of existing tools, and re-implementing any of them here would
 * let the protocol's answer drift from the answer the operator gets by hand.
 * Failures are captured as text rather than thrown — one missing section must
 * not cost the whole write-up.
 *
 * Each step gets its OWN wall clock, armed through the server's COOPERATIVE
 * budget rather than a timer. That distinction is the whole design: a heap walk
 * is synchronous, so it blocks the event loop and a `setTimeout` racing it can
 * never fire — a timer-based budget bounds nothing and only looks like it does.
 * Measured while building this: with a 90s timer-based step budget, the deep
 * dive on a 3-rung / 700 MB ladder was still running at 14 minutes with no
 * output. `beginAnalysisBudget` instead makes `tickAnalysis()`, which the
 * snapshot's patched `forEach` already calls, throw from INSIDE the walk.
 *
 * A step that overruns is reported as UNANALYZED — the same contract the rest
 * of this tool holds itself to — and the protocol moves on.
 *
 * The outer budget is restored afterwards so the remaining steps still run
 * under the caller's overall `timeout_ms`.
 */
async function runTool(
  name: string,
  args: Record<string, unknown>,
  budgetMs: number,
  unanalyzed: string[],
): Promise<string> {
  const entry = getRegisteredTool(name);
  if (entry == null) {
    // A step that did not run belongs under UNANALYZED whatever the reason.
    // Returning only the inline note let a misspelled step name — or a tool
    // missing from this server build — print "every step of the protocol ran"
    // underneath a section that never executed.
    unanalyzed.push(`${name} is not registered on this server`);
    return `_(${name} is not registered on this server)_`;
  }
  const outerRemaining = Math.max(0, activeTimeoutMs_() - activeElapsedMs());
  const outerTimeout = activeTimeoutMs_();
  if (outerTimeout > 0 && outerRemaining <= 0) {
    unanalyzed.push(
      `${name} did not run: the call's ${Math.round(outerTimeout / 1000)}s budget was spent`,
    );
    return `_(${name} did not run: the call's ${Math.round(outerTimeout / 1000)}s budget was spent before it. Pass a larger \`timeout_ms\`.)_`;
  }
  const stepMs =
    outerTimeout > 0 ? Math.min(budgetMs, outerRemaining) : budgetMs;
  const stepStart = Date.now();
  beginAnalysisBudget(stepMs);
  try {
    // The raw handler expects SDK-validated arguments; parsing here is what
    // applies the step tool's `.default()` values.
    const parsed =
      entry.shape != null ? z.object(entry.shape as never).parse(args) : args;
    const res = await entry.handler(parsed, {});
    const content = (res as {content?: Array<{text?: string}>})?.content;
    const text = Array.isArray(content)
      ? content.map(c => c.text ?? '').join('\n')
      : String(res);
    // A tool that fails does NOT throw: every handler catches its own errors
    // and returns an `isError` envelope, budget overruns included. Treating
    // only exceptions as failures is how this write-up printed "every step of
    // the protocol ran" underneath a step that had aborted mid-walk — the exact
    // false clean-bill this tool exists to prevent. (`memlab_batch` learned the
    // same lesson; see `isErrorResult` there.)
    if ((res as {isError?: unknown})?.isError === true) {
      const overran = /budget|timed? ?out|exceeded/i.test(text);
      const stop = stepStopReason(name, stepMs, budgetMs, outerTimeout);
      unanalyzed.push(overran ? stop.line : `${name} failed`);
      return overran
        ? `_(${stop.line} and was aborted mid-walk — ${stop.advice}.)_\n\n${text}`
        : text;
    }
    return text.trim() || '_(no output)_';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const timedOut =
      err instanceof ScanTimeoutError || /timed? ?out|budget/i.test(msg);
    const stop = stepStopReason(name, stepMs, budgetMs, outerTimeout);
    unanalyzed.push(timedOut ? stop.line : `${name} failed`);
    return timedOut
      ? `_(${stop.line} and was aborted mid-walk — ${stop.advice}.)_`
      : `_(${name} failed: ${msg})_`;
  } finally {
    // Restore the caller's budget, minus what this step consumed, so the
    // remaining steps still run under the overall timeout rather than getting
    // a fresh one each. The subtraction is the whole point:
    // `beginAnalysisBudget` resets the clock unconditionally, so restoring the
    // pre-step remaining would pause the outer guardrail for the duration of
    // every step and let a chain of N steps overrun `timeout_ms` by the sum of
    // their wall clocks. The floor of 1ms keeps the budget ARMED once it is
    // exhausted (0 would disable it), so the next step trips immediately.
    if (outerTimeout > 0) {
      const stepElapsed = Date.now() - stepStart;
      beginAnalysisBudget(Math.max(1, outerRemaining - stepElapsed));
    } else {
      endAnalysisBudget();
    }
  }
}

/**
 * Unload resident snapshots, least recently used first, only until the two
 * deep-dive rungs fit; everything else stays loaded. Returns what it unloaded.
 *
 * Falls back to unloading everything when the rungs' size or the heap headroom
 * cannot be read, since a deep dive that runs out of memory takes the server
 * with it.
 */
function makeRoomForRungs(rungPaths: string[]): SnapshotMetadata[] {
  const counts = rungPaths.map(p => peekSnapshotCounts(p));
  let free = getHeapHeadroomMB();
  if (free == null || counts.some(c => c == null)) {
    const all = listSnapshots();
    clearAllSnapshots();
    return all;
  }
  const needMB =
    1.2 *
    counts.reduce(
      (sum, c) => sum + (c != null ? estimateLoadHeapMB(c, false) : 0),
      0,
    );
  const unloaded: SnapshotMetadata[] = [];
  while (free < needMB) {
    const victim = evictLeastRecentlyUsed();
    if (victim == null) {
      // Only the active or pinned snapshots are left.
      unloaded.push(...listSnapshots());
      clearAllSnapshots();
      break;
    }
    unloaded.push(victim);
    free += estimateLoadHeapMB(victim, false);
  }
  return unloaded;
}

const RUN_RUNG = /^run_(first|last)(#\d+)?$/;

/**
 * Unload deep-dive rungs: `handles`, else every `run_first`/`run_last` pair an
 * earlier call left, so a new pair does not share the heap with it and a pair
 * whose second rung failed to load is not left half there. A rung another
 * running call still reads stays; that call drops it.
 */
export function dropRunRungs(handles?: readonly string[]): SnapshotMetadata[] {
  const old = listSnapshots().filter(
    m =>
      (handles != null
        ? handles.includes(m.handle)
        : RUN_RUNG.test(m.handle)) && !isHandleInUse(m.handle),
  );
  for (const m of old) removeSnapshot(m.handle);
  return old;
}

/**
 * Load a snapshot file and register it under `alias`, keeping the others.
 * Returns the handle it got: `alias` once a capture has been read under that
 * name is `alias#2`, and so on, so a second round's rung is never named like
 * the first round's.
 */
async function loadRung(filePath: string, alias: string): Promise<string> {
  const snapshot = await getFullHeapFromFile(filePath);
  let nodeCount = 0;
  let totalSize = 0;
  snapshot.nodes.forEach(n => {
    nodeCount++;
    totalSize += n.self_size;
  });
  let edgeCount = 0;
  snapshot.edges.forEach(() => {
    edgeCount++;
  });
  return setSnapshot(
    snapshot,
    filePath,
    {
      fileName: path.basename(filePath),
      nodeCount,
      edgeCount,
      totalSize,
      env: 'browser',
    },
    {alias, replace: false},
  ).handle;
}

/**
 * One-line, non-empty label for a class in a table or a sentence.
 *
 * V8 leaves anonymous arrays and closures unnamed, and value-named string
 * "classes" carry their whole (often multi-line) value — both of which render as
 * a blank cell or a broken paragraph if passed through unchanged.
 */
function classLabel(name: string, type: string, maxLen = 38): string {
  const flat = name.replace(/\s+/g, ' ').trim();
  if (flat.length === 0) return `(unnamed ${type})`;
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

export function registerAnalyzeRun(server: McpServer): void {
  server.tool(
    'memlab_analyze_run',
    "Point at a leak hunt's `run.json` and get the whole analysis protocol executed in one call: ladder trend, owner attribution for the growth, a detached-DOM population comparison between the first and last rung, dev/automation-artifact classification, and a per-grower adjudication — plus the run's own caveats (gating, relink seams, stall) carried into the write-up. " +
      '`memlab_hunt_report` renders the run and `memlab_leak_report` analyses the ladder; nothing chained them, so how thorough a round got depended on how thorough the operator felt like being, which is the single largest source of variance between rounds. This runs the same sequence every time and states explicitly which steps did not run. ' +
      'Cost: it loads the ladder transiently for the trend, then holds the FIRST and LAST rung resident together for the attribution and population steps and releases them when it returns — size `timeout_ms` accordingly (600000+ for a multi-hundred-MB ladder), and expect several minutes. That is past a typical ~120s client tool timeout, so on such a ladder start it with `memlab_start_job` and collect the write-up with `memlab_job_status`. ' +
      'A full run keeps the snapshots already resident when the two rungs fit beside them, and otherwise unloads the least recently used ones until they do. The top of the write-up says what it unloaded. The active snapshot does not change; `skip_deep_dive` leaves resident snapshots alone.',
    {
      run_json: z
        .string()
        .describe(
          'Path to a run.json written by hunt_runner (or to the run directory containing it).',
        ),
      cycles_between_rungs: z
        .number()
        .optional()
        .describe(
          'Override the interaction cycles between consecutive rungs. Defaults to the per-rung `cycles` recorded in the manifest.',
        ),
      top: z
        .number()
        .optional()
        .default(12)
        .describe('How many growing classes to adjudicate (default 12).'),
      skip_deep_dive: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Run only the ladder trend, skipping the two-snapshot-resident steps (owner attribution, population diff, artifacts). Use on a ladder too large to hold two rungs in memory at once.',
        ),
      step_timeout_s: z
        .number()
        .optional()
        .default(240)
        .describe(
          "Wall clock for EACH deep-dive step (default 240s), within what is left of the call's `timeout_ms`. A step that overruns is reported as UNANALYZED instead of being waited out — several whole-heap steps chained behind one budget is how a protocol turns into a hung session. Raise it for very large ladders.",
        ),
      max_file_size_mb: z
        .number()
        .optional()
        .describe('Per-file size limit override (MB).'),
    },
    async ({
      run_json,
      cycles_between_rungs,
      top,
      skip_deep_dive,
      step_timeout_s,
      max_file_size_mb,
    }) => {
      try {
        let manifestPath = run_json;
        if (
          fs.existsSync(manifestPath) &&
          fs.statSync(manifestPath).isDirectory()
        ) {
          manifestPath = path.join(manifestPath, 'run.json');
        }
        if (!fs.existsSync(manifestPath)) {
          return errorResult(`No run.json at ${manifestPath}.`);
        }
        const manifest = JSON.parse(
          fs.readFileSync(manifestPath, 'utf8'),
        ) as RunManifest;
        const listed = (manifest.rungs ?? []).map((r, i) => ({
          ...r,
          index: r.index ?? i,
        }));
        const rungs = listed.filter(r => fs.existsSync(r.path));
        const missing = listed.length - rungs.length;
        if (rungs.length < 2) {
          return errorResult(
            `The run has ${rungs.length} readable rung(s); the protocol needs at least 2. ` +
              (missing > 0
                ? `${missing} rung file(s) listed in the manifest are missing from disk — snapshots are usually written to /tmp and may have been cleaned up.`
                : 'Capture more rungs, or analyze the single snapshot directly with memlab_load_snapshot + memlab_auto_investigate.'),
          );
        }

        // The steps that did NOT run are part of the result. A protocol whose
        // gaps are invisible reads as a complete analysis, which is how a round
        // gets published with a step quietly missing.
        const unanalyzed: string[] = [];
        const stepBudgetMs = Math.max(1, step_timeout_s) * 1000;
        if (missing > 0) {
          unanalyzed.push(
            `${missing} rung file(s) from the manifest are missing on disk and were excluded.`,
          );
        }

        // A mid-run page reload starts a NEW V8 isolate, so deltas ACROSS the
        // split compare two unrelated heaps. hunt_runner already detects this
        // and records it; nothing downstream was reading it, so the trend was
        // fitted straight through the discontinuity. On one measured round that
        // turned a real +2.1 MB into a reported -3.6 MB — the sign flipped.
        // Analyse the longest unbroken SEGMENT instead, and say so.
        const allRungs = rungs;
        const segments: RunRung[][] = [];
        for (const rung of allRungs) {
          if (segments.length === 0 || rung.isolate_restarted) {
            segments.push([rung]);
          } else {
            segments[segments.length - 1].push(rung);
          }
        }
        const longest = segments.reduce(
          (best, seg) => (seg.length > best.length ? seg : best),
          segments[0] ?? [],
        );
        const ladderSplit = segments.length > 1;
        if (ladderSplit && longest.length < 2) {
          return errorResult(
            `The page reloaded ${segments.length - 1} time(s) during this run, and no unbroken segment has 2 or more rungs. ` +
              'Every delta would compare two different V8 isolates, so there is nothing here to fit a trend to. ' +
              'Re-drive the round without the reload — a positive control that COLLAPSES across a split is a corrupted ladder, not a failed control.',
          );
        }
        const analysed = ladderSplit ? longest : allRungs;

        const paths = analysed.map(r => r.path);
        for (const p of paths) {
          scaleBudgetToHeap(peekSnapshotCounts(p)?.nodeCount ?? 0);
        }
        const first = analysed[0];
        const last = analysed[analysed.length - 1];
        const perRungCycles =
          cycles_between_rungs ??
          (analysed.length > 1
            ? Math.round((last.cycles - first.cycles) / (analysed.length - 1))
            : 0);

        const out: string[] = [
          `# Leak-hunt analysis — ${manifest.run_id ?? path.basename(path.dirname(manifestPath))}`,
          '',
          `Combos: ${(manifest.config?.combos ?? []).join(', ') || '(unrecorded)'} · cycles driven: ${formatNumber(manifest.totals?.cycles ?? last.cycles)} (ok ${formatNumber(manifest.totals?.ok ?? 0)} / fail ${formatNumber(manifest.totals?.fail ?? 0)}) · ${analysed.length} rungs analysed${ladderSplit ? ` of ${allRungs.length} captured` : ''} · ~${formatNumber(perRungCycles)} cycles between rungs`,
          manifest.stop_reason ? `Stop reason: ${manifest.stop_reason}` : '',
          '',
          '## Ladder',
          '',
          markdownTable(
            // The exclusion column only exists when something was excluded.
            // Emitting it unconditionally left an unnamed, empty fifth column
            // on every unsplit ladder — which is most of them.
            ladderSplit
              ? ['Rung', 'Cycles', 'Post-GC heap', 'Reason', 'Analysed?']
              : ['Rung', 'Cycles', 'Post-GC heap', 'Reason'],
            allRungs.map(r => {
              const row = [
                String(r.index),
                formatNumber(r.cycles),
                typeof r.post_gc_heap_mb === 'number'
                  ? `${r.post_gc_heap_mb.toFixed(1)} MB`
                  : '—',
                r.reason ?? '',
              ];
              if (ladderSplit) {
                row.push(
                  analysed.includes(r)
                    ? 'yes'
                    : r.isolate_restarted
                      ? 'no — reload, new isolate'
                      : 'no — other segment',
                );
              }
              return row;
            }),
            new Set([0, 1, 2]),
          ),
          '',
        ].filter(Boolean);

        if (ladderSplit) {
          out.push(
            `> ⚠️ **LADDER SPLIT — the page reloaded ${segments.length - 1} time(s) mid-run.** A reload starts a new V8 ` +
              `isolate, so any delta spanning the split compares two unrelated heaps. This analysis uses only the ` +
              `longest unbroken segment (rungs ${longest[0].index}–${longest[longest.length - 1].index}, ` +
              `${longest.length} of ${allRungs.length}); the other rungs are excluded above. ` +
              `Segment lengths: ${segments.map(seg => seg.length).join(', ')}. ` +
              `If a positive control COLLAPSED in this round, read that as a corrupted ladder rather than a failed control.`,
            '',
          );
        }

        const noHeap = [first, last].filter(
          r => typeof r.post_gc_heap_mb !== 'number',
        );
        if (noHeap.length === 0) {
          const heapDelta =
            (last.post_gc_heap_mb ?? 0) - (first.post_gc_heap_mb ?? 0);
          out.push(
            `Aggregate post-GC heap moved **${heapDelta >= 0 ? '+' : ''}${heapDelta.toFixed(1)} MB** across the run. Aggregate heap is the weakest signal here and is reported for completeness only: a measured round found a real leak (+6.25 undo entries/cycle, linear across five rungs) while aggregate heap FELL 8.9 MB. The per-class trend below is what decides.`,
            '',
          );
        } else {
          out.push(
            `Aggregate post-GC heap change not reported: the manifest has no \`post_gc_heap_mb\` for rung ${noHeap.map(r => r.index).join(' or ')}. The per-class trend below does not use it.`,
            '',
          );
        }

        // ---- Step 1: ladder trend (transient loads, one graph at a time) ----
        out.push('## 1. Per-class trend across the ladder', '');
        let growers: Array<{
          name: string;
          type: string;
          netCount: number;
          netSize: number;
          trend: string;
          artifact: ArtifactKind | null;
        }> = [];
        try {
          const trends = await computeSequenceTrends(paths, {
            minGrowthCount: 1,
            maxFileSizeMB: max_file_size_mb,
            toolName: 'memlab_analyze_run',
            progress: currentProgress(),
          });
          growers = trends.rows.slice(0, top).map(r => ({
            name: r.name,
            type: r.type,
            netCount: r.netCount,
            netSize: r.netSize,
            trend: r.trend,
            artifact: r.artifact,
          }));
          if (growers.length === 0) {
            out.push(
              'No class grew across the ladder. That is a RESULT, not a failed analysis — record the round as no-leak for these combos rather than re-running until something appears.',
              '',
            );
          } else {
            out.push(
              markdownTable(
                [
                  'Class',
                  'Type',
                  'Δ count',
                  'Δ/cycle',
                  'Δ size',
                  'Adjudication',
                ],
                growers.map(g => [
                  classLabel(g.name, g.type),
                  g.type,
                  `+${formatNumber(g.netCount)}`,
                  perRungCycles > 0
                    ? (
                        g.netCount /
                        (perRungCycles * (analysed.length - 1))
                      ).toFixed(2)
                    : '—',
                  `${g.netSize >= 0 ? '+' : ''}${formatBytes(g.netSize)}`,
                  g.artifact != null
                    ? artifactLabel(g.artifact)
                    : g.trend === 'monotonic-up'
                      ? '↑ every rung — LEAK CANDIDATE'
                      : 'grew net (noisy) — weak',
                ]),
                new Set([2, 3, 4]),
              ),
              '',
            );
            const candidates = growers.filter(
              g => g.artifact == null && g.trend === 'monotonic-up',
            );
            out.push(
              candidates.length > 0
                ? `**${candidates.length} leak candidate(s)** after artifact classification: ${candidates.map(c => `\`${classLabel(c.name, c.type, 28)}\``).join(', ')}. A candidate is not a verdict — the retainer evidence below is what promotes it.`
                : '**No leak candidates** survived artifact classification: every grower is either a known measurement-artifact family or non-monotonic.',
              '',
            );
          }
        } catch (err) {
          out.push(
            `_Trend step FAILED: ${err instanceof Error ? err.message : String(err)}_`,
            '',
          );
          unanalyzed.push('per-class ladder trend');
        }

        // ---- Step 2+: two rungs resident ----
        let unloaded: Array<{handle: string; filePath: string}> = [];
        let loaded = false;
        const rungHandles: string[] = [];
        // Held from the moment each rung is loaded, so a concurrent call
        // cannot unload the first while this one loads the second.
        const holds: Array<() => void> = [];
        const previousActive = getSessionHandle();
        const releaseRungs = () => {
          for (const release of holds) release();
          dropRunRungs(rungHandles);
          restoreCurrentHandle(previousActive);
        };
        if (skip_deep_dive) {
          unanalyzed.push(
            'owner attribution, detached-DOM population diff and artifact classification (skip_deep_dive was set)',
          );
        } else {
          unloaded = [
            ...dropRunRungs(),
            ...makeRoomForRungs([first.path, last.path]),
          ];
          try {
            for (const [rung, alias] of [
              [first, 'run_first'],
              [last, 'run_last'],
            ] as const) {
              const handle = await loadRung(rung.path, alias);
              rungHandles.push(handle);
              holds.push(holdHandle(handle));
            }
            loaded = true;
          } catch (err) {
            out.push(
              `_Could not hold both rungs resident: ${err instanceof Error ? err.message : String(err)}. Re-run with skip_deep_dive to get the trend alone._`,
              '',
            );
            unanalyzed.push(
              'owner attribution, population diff and artifact classification (both rungs would not load)',
            );
          }

          restoreCurrentHandle(previousActive);
          if (loaded) {
            const [firstHandle, lastHandle] = rungHandles;
            const steps = await runWithBorrowedHandle(lastHandle, async () => [
              '## 2. Who owns the growth',
              '',
              await runTool(
                'memlab_explain_delta',
                {
                  baseline_handle: firstHandle,
                  target_handle: lastHandle,
                  limit: 12,
                  min_delta_bytes: 65536,
                  include_artifacts: false,
                },
                stepBudgetMs,
                unanalyzed,
              ),
              '',
              '## 3. Detached DOM — same population, or the same count?',
              '',
              await runTool(
                'memlab_population_diff',
                {
                  baseline_handle: firstHandle,
                  target_handle: lastHandle,
                  population: 'detached',
                  group_by: 'owner',
                  limit: 15,
                  min_delta: 0,
                },
                stepBudgetMs,
                unanalyzed,
              ),
              '',
              await runTool(
                'memlab_detached_dom',
                {
                  output_mode: 'full',
                  group_by: 'dominator',
                  limit: 8,
                  offset: 0,
                  classify_dev_only: true,
                  only_with_retainer_path: false,
                },
                stepBudgetMs,
                unanalyzed,
              ),
              '',
              '## 4. Is it real? (dev/automation artifacts on the final rung)',
              '',
              await runTool(
                'memlab_dev_artifacts',
                {},
                stepBudgetMs,
                unanalyzed,
              ),
              '',
            ]).finally(releaseRungs);
            out.push(...steps);
          } else {
            releaseRungs();
          }
        }

        // ---- Provenance and caveats ----
        out.push('## Round provenance and caveats', '');
        const gating = manifest.gating_verified ?? {};
        const gatingKeys = Object.keys(gating);
        out.push(
          gatingKeys.length > 0
            ? `Gating: ${gatingKeys.length} ABProp(s) verified in-page. ${gatingKeys
                .map(k => `\`${k}\`=${JSON.stringify(gating[k])}`)
                .join(', ')}`
            : '⚠ **No verified gating recorded in this run.** A round driven without its gating manifest re-discovers already-fixed leaks and cannot be compared with a gated round — treat every finding above as provisional.',
          '',
        );
        const caveats = manifest.caveats ?? [];
        if (caveats.length > 0) {
          out.push(
            '**Caveats recorded by the runner** (these constrain what the analysis above can claim):',
            ...caveats.map(c => `- ${c}`),
            '',
          );
        }
        if (unanalyzed.length > 0) {
          out.push(
            '**UNANALYZED** — these protocol steps did not run, so the round is not a clean no-leak result:',
            ...unanalyzed.map(u => `- ${u}`),
            '',
          );
        } else {
          out.push(
            '_Every step of the protocol ran. "No leak candidates" from a complete run is a genuine no-leak result; the same words from a run with UNANALYZED steps are not._',
            '',
          );
        }
        // Said at the top: an agent mid-investigation reads the head of the
        // result, and its handles changing is what it needs to know first.
        const residency: string[] = [];
        if (unloaded.length > 0) {
          residency.push(
            `> ⚠ **Unloaded ${unloaded.length} snapshot(s)** that were resident before this call, to make room for the deep dive: ${unloaded.map(m => `\`${m.handle}\` (${m.filePath})`).join(', ')}. Reload with \`memlab_load_snapshot\` and \`keep_previous: true\`.`,
          );
        }
        const nowActive = getSessionHandle();
        if (previousActive != null && nowActive !== previousActive) {
          const kept = listSnapshots().some(m => m.handle === previousActive);
          residency.push(
            `> The active snapshot is now \`${nowActive ?? '(none)'}\`` +
              (kept
                ? `; \`${previousActive}\` is still resident (pass \`snapshot: "${previousActive}"\`, or make it active with \`memlab_snapshots\`).`
                : '.'),
          );
        }
        if (residency.length > 0) out.splice(1, 0, '', ...residency);
        const resident = listSnapshots()
          .map(m => m.handle)
          .join(', ');
        const tail: string[] = [];
        if (resident) tail.push(`Resident snapshots: ${resident}.`);
        if (loaded) {
          tail.push(
            `The first and last rungs were loaded for this call only: follow up on an object of the last rung with \`memlab_dominator_chain\` / \`memlab_retainer_trace\` and \`snapshot: "${last.path}"\`.`,
          );
        }
        if (tail.length > 0) out.push(`_${tail.join(' ')}_`);
        return toolResult(
          out.join('\n'),
          pathsHeader(paths.map(p => p.replace(/^.*\//, ''))),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

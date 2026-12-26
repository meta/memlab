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
 * Run a round's whole analysis in one call, write the detail to disk, and
 * return only a digest.
 *
 * `memlab_batch` already runs several tools in one session, which is the half
 * that saves wall clock — the snapshot load dominates, so N tools over one
 * resident graph costs about what one does. But it returns every result INLINE,
 * and that is the half that makes a sweep impossible: a standard round's worth
 * of tools is tens of thousands of tokens of prose, and twenty rounds of it does
 * not fit in any context window.
 *
 * A session that ran a twenty-round sweep hand-rolled this — a JSONL of ~35 tool
 * calls piped through the CLI, stdout split on the per-tool banner into
 * per-tool files, plus a shell script to grep fifteen headline lines back out.
 * That script was the difference between the sweep being feasible and not, and
 * it lived in /tmp and died with the host. This is that, as a tool.
 *
 * The digest is deliberately small and fixed: audit verdict, app-vs-artifact
 * split, the top growers with rate and fit, census totals, the named
 * collections over a size threshold. Everything else is a file path. The point
 * is that a round costs a bounded number of tokens to READ, and the detail is
 * still there when a specific question needs it.
 */

import {refreshIndexedRound} from '../round-index.js';
import {clearToolSidecars, writeToolSidecar} from '../tool-sidecar.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {z} from 'zod';
import {watchedFor} from '../hypothesis-watch.js';
import type {LadderSegment, RunManifest} from '../run-manifest.js';
import {
  ladderSegments,
  loadRunManifest,
  uaMemorySummary,
  workerHeapSummary,
} from '../run-manifest.js';
import {readArms} from './ab-compare.js';
import type {TraceTarget} from './leak-report.js';
import type {Arm} from './ab-compare.js';
import {hasInvariants} from '../judges.js';
import {resolveProbeSet} from '../probe-sets.js';
import {caveatId, splitRepeatedCaveats} from '../caveat-id.js';

export {splitRepeatedCaveats};
import {getRegisteredTool} from '../tool-registry.js';
import {makeProgressReporter} from '../progress.js';
import {SERVER_VERSION} from '../server-version.js';
import {flushSidecarWrites, snapshotExists} from '../snapshot-index.js';
import {errorResult, formatBytes, formatNumber, toolResult} from '../utils.js';
import {runWithReadScope} from '../read-scope.js';
import {runWithRungRetention} from '../snapshot-borrow.js';
import {MAX_STATUS_WAIT_MS, statusTime} from './jobs.js';
import {
  PARENT_BATTERY_ENV,
  callToolInChild,
  isIsolatedChild,
} from '../battery-child.js';
import {
  describeForeignEntry,
  readLedger,
  writeLedger,
  type LedgerEntry,
} from '../job-ledger.js';

/**
 * A battery started with `async: true`, tracked so `memlab_battery_status` can
 * report on it.
 *
 * Why this exists: the standard battery runs 7-10 minutes and EVERY call of it
 * in one 20-round sweep exceeded the generic 120 s tool timeout and was
 * backgrounded. Backgrounding works, but each one then costs a polling turn
 * and the notification arrives interleaved with unrelated work — over a sweep
 * that was the single largest avoidable overhead. Returning a handle
 * immediately makes the wait explicit and pollable instead.
 */
interface BatteryRun {
  id: string;
  runDir: string;
  profile: string;
  outDir: string;
  startedAt: number;
  finishedAt: number | null;
  totalSteps: number;
  doneSteps: number;
  currentTool: string | null;
  /** Digest rows of each step finished so far, for a status poll mid-run. */
  partial: Array<{tool: string; ms: number; digest: string[]}>;
  /** Every step, run or not: what it cost and how it ended. */
  timings: StepTiming[];
  result: string | null;
  error: string | null;
}

/** One battery step in `battery.done.json` `timings`. */
export interface StepTiming {
  tool: string;
  elapsed_ms: number;
  chars: number;
  status: 'ok' | 'error' | 'skipped';
}

/**
 * The report's first line: the round, the profile, and the server version
 * that analyzed it, so a battery.md read later says what wrote it.
 */
export function batteryHeader(runDir: string, profile: string): string {
  return `## Analysis battery — \`${path.basename(runDir.replace(/\/$/, ''))}\` (${profile}) — memlab-mcp ${SERVER_VERSION}`;
}

/** `**Slowest:** a 120 s · b 60 s · c 40 s, of 250 s in 14 steps.` */
export function slowestLine(
  timings: readonly StepTiming[],
  n = 3,
): string | null {
  const ran = timings.filter(t => t.status !== 'skipped');
  if (ran.length === 0) return null;
  const total = ran.reduce((s, t) => s + t.elapsed_ms, 0);
  const secs = (ms: number): string =>
    ms < 10_000
      ? `${(ms / 1000).toFixed(1)} s`
      : `${formatNumber(Math.round(ms / 1000))} s`;
  const top = [...ran]
    .sort((a, b) => b.elapsed_ms - a.elapsed_ms)
    .slice(0, n)
    .map(t => `\`${t.tool}\` ${secs(t.elapsed_ms)}`);
  return `**Slowest:** ${top.join(' · ')}, of ${secs(total)} in ${formatNumber(ran.length)} steps (every step's time is in \`battery.done.json\` \`timings\`).`;
}

/** Digest lines a RUNNING status reply quotes at most. */
const MAX_PARTIAL_STATUS_LINES = 60;

const PARTIAL_FILE = 'battery.partial.json';

/**
 * Rewrite `battery.partial.json` after a step, so the digest of the steps
 * already done can be read while a slow step still runs. Atomic, and never
 * fatal: the per-tool `.txt` files are the record.
 */
function writePartial(run: BatteryRun): void {
  const file = path.join(run.outDir, PARTIAL_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          battery_id: run.id,
          run_dir: run.runDir,
          steps_processed: run.doneSteps,
          steps_total: run.totalSteps,
          updated_at: new Date().toISOString(),
          steps: run.partial,
        },
        null,
        2,
      ),
    );
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, {force: true});
  }
}

/** The digest rows of the finished steps, newest last, capped. */
function partialDigestText(run: BatteryRun): string {
  const lines = run.partial.flatMap(p =>
    p.digest.length > 0
      ? [
          `### ${p.tool} (${formatNumber(Math.round(p.ms / 1000))}s)`,
          ...p.digest,
        ]
      : [],
  );
  if (lines.length === 0) return '';
  const shown =
    lines.length > MAX_PARTIAL_STATUS_LINES
      ? [
          `_… ${formatNumber(lines.length - MAX_PARTIAL_STATUS_LINES)} earlier line(s) in \`${PARTIAL_FILE}\`_`,
          ...lines.slice(-MAX_PARTIAL_STATUS_LINES),
        ]
      : lines;
  return `**Digest so far**\n\n${shown.join('\n')}\n\n`;
}

/**
 * Run the battery in a child server (see `battery-child.ts`), mirroring its
 * progress from `battery.partial.json` into `run` so a status poll here reads
 * the same as for an in-process run. The child writes the report, the done
 * marker and the per-tool files; the marker is re-stamped with this
 * process's handle id so the ledger can match it.
 */
async function runIsolated(
  run: BatteryRun,
  started: LedgerEntry,
  args: Record<string, unknown>,
): Promise<string> {
  let ledger = started;
  const childArgs: Record<string, unknown> = {async: false, isolate: false};
  for (const [k, v] of Object.entries(args)) {
    if (v !== undefined) childArgs[k] = v;
  }
  // The child stamps its done marker with THIS handle's id, so a later
  // server matches the result to the handle even if this process is gone
  // before it can re-stamp.
  const call = callToolInChild(
    'memlab_analysis_battery',
    childArgs,
    `battery ${run.id}`,
    {[PARENT_BATTERY_ENV]: run.id},
  );
  ledger = {...ledger, child_pid: call.pid};
  writeLedger({...ledger, notes: [`isolated in child process ${call.pid}`]});
  const mirror = (): void => {
    try {
      const p = JSON.parse(
        fs.readFileSync(path.join(run.outDir, PARTIAL_FILE), 'utf8'),
      ) as {steps_processed?: number; steps?: BatteryRun['partial']};
      if (typeof p.steps_processed === 'number') {
        run.doneSteps = p.steps_processed;
      }
      if (Array.isArray(p.steps)) {
        run.partial = p.steps;
        run.currentTool = null;
      }
    } catch {
      // Not written yet, or mid-rename.
    }
  };
  const timer = setInterval(mirror, 3000);
  timer.unref();
  const restamp = (status: 'done' | 'error'): void => {
    const doneFile = path.join(run.outDir, 'battery.done.json');
    try {
      const d = JSON.parse(fs.readFileSync(doneFile, 'utf8')) as Record<
        string,
        unknown
      >;
      fs.writeFileSync(
        doneFile,
        JSON.stringify(
          {
            ...d,
            battery_id: run.id,
            child_battery_id: d.child_battery_id ?? d.battery_id,
          },
          null,
          2,
        ),
      );
    } catch {
      // The child failed before writing it; the ledger still records how.
    }
    writeLedger({
      ...ledger,
      status,
      finished_at: new Date().toISOString(),
    });
  };
  try {
    const text = await call.done;
    mirror();
    restamp('done');
    return text;
  } catch (err) {
    restamp('error');
    throw err;
  } finally {
    clearInterval(timer);
  }
}

/**
 * A ledger entry corrected by the battery's own done marker: the marker is
 * written by the run itself, so it wins over a ledger write that a crash
 * between the two may have lost.
 */
function batteryEntryFromDisk(entry: LedgerEntry): LedgerEntry {
  if (entry.out_dir == null) return entry;
  try {
    const done = JSON.parse(
      fs.readFileSync(path.join(entry.out_dir, 'battery.done.json'), 'utf8'),
    ) as {status?: string; battery_id?: string; finished_at?: string};
    if (done.battery_id !== entry.id) return entry;
    return {
      ...entry,
      status: done.status === 'done' ? 'done' : 'error',
      finished_at: done.finished_at ?? entry.finished_at,
    };
  } catch {
    return entry;
  }
}

function readBatteryReport(entry: LedgerEntry): string | null {
  if (entry.out_dir == null) return null;
  try {
    return fs.readFileSync(path.join(entry.out_dir, 'battery.md'), 'utf8');
  } catch {
    const files = (() => {
      try {
        return fs.readdirSync(entry.out_dir).filter(f => f.endsWith('.txt'));
      } catch {
        return [];
      }
    })();
    return files.length > 0
      ? `No \`battery.md\` report; per-tool output in \`${entry.out_dir}/\`: ${files.join(', ')}.`
      : null;
  }
}

const batteries = new Map<string, BatteryRun>();
let batterySeq = 0;

/**
 * Finished runs are kept so a status poll that arrives after completion gets
 * the RESULT rather than "unknown id" — which is the common case, since the
 * point of the handle is to come back later. Bounded so a long session does
 * not accumulate every battery it ever ran.
 */
const MAX_TRACKED_BATTERIES = 20;

/**
 * Handles dropped to hold the bound, id -> output directory.
 *
 * Kept so `memlab_battery_status` can tell "this ran and its handle was
 * evicted, the files are here" from "this id was never in this process".
 */
const evicted = new Map<string, BatteryRun>();

/**
 * Output directories currently claimed by a running battery, resolved path
 * -> battery id. Held for sync and async runs alike, and independent of
 * `batteries`, so an evicted handle still blocks a second writer.
 */
const activeOutDirs = new Map<string, string>();

/**
 * How long a battery may hold its output directory before the claim is
 * released anyway. Far longer than a real battery (7-10 minutes), because
 * this exists only to stop a wedged run blocking the directory forever.
 */
const RESERVATION_MAX_MS = 60 * 60 * 1000;

function trackBattery(run: BatteryRun): void {
  batteries.set(run.id, run);
  if (batteries.size <= MAX_TRACKED_BATTERIES) return;
  // Finished runs first, oldest out: their report has been sitting there to
  // be collected and the newest is the one most likely still wanted.
  const finished = [...batteries.values()]
    .filter(b => b.finishedAt != null)
    .sort((a, b) => (a.finishedAt as number) - (b.finishedAt as number));
  while (batteries.size > MAX_TRACKED_BATTERIES && finished.length > 0) {
    batteries.delete((finished.shift() as BatteryRun).id);
  }
  // Then RUNNING ones, oldest-started first. Evicting only finished runs
  // made the bound conditional on something outside this function: start 21
  // batteries that are all still going and the map grows without limit,
  // which is exactly what the docstring above promises it will not do. A
  // running battery that is evicted keeps running and still writes its
  // per-tool files; only the pollable handle is dropped, and the oldest one
  // is the handle least likely to still be polled.
  if (batteries.size <= MAX_TRACKED_BATTERIES) return;
  const running = [...batteries.values()]
    .filter(b => b.finishedAt == null && b.id !== run.id)
    .sort((a, b) => a.startedAt - b.startedAt);
  while (batteries.size > MAX_TRACKED_BATTERIES && running.length > 0) {
    const victim = running.shift() as BatteryRun;
    batteries.delete(victim.id);
    // REMEMBERED, not just dropped. The detached run keeps going and
    // writes its per-tool files, but its handle is gone — and a later
    // status poll then took the "not in this process" branch and blamed a
    // server restart that never happened, while the report was sitting
    // unreachable in memory. An id and an out dir is all it takes to say
    // what actually became of it.
    evicted.set(victim.id, victim);
    while (evicted.size > MAX_TRACKED_BATTERIES * 2) {
      const first = evicted.keys().next();
      if (first.done === true) break;
      evicted.delete(first.value);
    }
  }
}

/** One step of a battery: a tool and the args it gets. */
interface Step {
  tool: string;
  args: Record<string, unknown>;
  /** Output file stem, when the tool's name alone would not tell runs apart. */
  stem?: string;
  /**
   * A `memlab_retainer_trace` of the leak report's Nth trace target (0 is
   * the strongest). Its args are filled in when it runs, and it is skipped
   * when the report named fewer targets.
   */
  traceRank?: number;
  /**
   * `memlab_growth_cohort` by source module for the leak report's first
   * closure candidate (an anonymous or minified closure says nothing by its
   * name). Its class is filled in when it runs; skipped when the report named
   * no closure.
   */
  closureCohort?: boolean;
  /**
   * Where the step's digest section goes, when the plan runs steps in
   * another order than the digest lists them (`perArmPlan`); else its place
   * in the plan.
   */
  digestOrder?: number;
}

/** The closure candidate's newest instances, grouped by the module that made them. */
export function closureCohortStep(baseRung: string): Step {
  return {
    tool: 'memlab_growth_cohort',
    args: {
      node_type: 'closure',
      group_by: 'source_module',
      baseline_path: baseRung,
      cohort: 2000,
    },
    stem: 'closure_growth_by_module',
    closureCohort: true,
  };
}

/** The first closure among the leak report's trace targets on `finalRung`. */
export function closureTargetFor(
  targets: readonly TraceTarget[],
  finalRung: string,
): TraceTarget | null {
  return (
    targets.find(
      t =>
        t.type === 'closure' &&
        path.resolve(t.snapshot) === path.resolve(finalRung),
    ) ?? null
  );
}

/**
 * Retainer traces of the leak report's top candidates, one step per rank,
 * run on the final rung once the deep dive has loaded it.
 */
export function traceSteps(count: number): Step[] {
  return Array.from({length: count}, (_, rank) => ({
    tool: 'memlab_retainer_trace',
    args: {},
    stem: `memlab_retainer_trace.${rank + 1}`,
    traceRank: rank,
  }));
}

/** Insert `steps` right after the plan's `memlab_load_snapshot`, if it has one. */
export function withTraceSteps(plan: Step[], steps: Step[]): Step[] {
  const at = plan.findIndex(st => st.tool === 'memlab_load_snapshot');
  if (at < 0 || steps.length === 0) return plan;
  return [...plan.slice(0, at + 1), ...steps, ...plan.slice(at + 1)];
}

/**
 * The trace target a `traceRank` step traces: the report's Nth target, if
 * its node id belongs to `finalRung`, the rung the deep dive loads.
 */
export function traceTargetFor(
  targets: readonly TraceTarget[],
  rank: number,
  finalRung: string,
): TraceTarget | null {
  const target = targets.at(rank);
  if (target == null) return null;
  return path.resolve(target.snapshot) === path.resolve(finalRung)
    ? target
    : null;
}

/** `trace_targets` from a `memlab_leak_report` result, or none. */
export function traceTargetsOf(result: unknown): TraceTarget[] {
  const targets = (result as {structuredContent?: {trace_targets?: unknown}})
    ?.structuredContent?.trace_targets;
  return Array.isArray(targets) ? (targets as TraceTarget[]) : [];
}

/**
 * The tool sets, ordered so the cheap ladder-level passes (which load rungs
 * transiently, one at a time) run before the single-snapshot deep dive (which
 * holds the final rung resident).
 *
 * Taken from the battery a real sweep converged on rather than from the tool
 * list — these are the calls that actually got read.
 */
function buildPlan(
  profile: string,
  runDir: string,
  finalRung: string,
  baseRung: string,
  hasSettleRung: boolean,
  hasControls = false,
  hasInvariants = false,
  windows: Array<{name: string; edge: string; value_keys: string[]}> = [],
  familiesFile: string | null = null,
  devRoots: string[] = [],
): Step[] {
  const devRootArgs = devRoots.length > 0 ? {dev_roots: devRoots} : {};
  const ladder: Step[] = [
    // FIRST, deliberately. On one app 59-75% of the heap is not the
    // application at all, and `app_delta` ran between 7% and 86% of the
    // post-GC total depending on the round — so every other number in the
    // battery is read against it, and reading them first means reading them
    // without it. It was also the most under-used tool in the set.
    {
      tool: 'memlab_artifact_budget',
      args: {
        target: finalRung,
        baseline: baseRung,
        ...(windows.length > 0 ? {windows} : {}),
        ...(familiesFile != null ? {families: familiesFile} : {}),
        ...devRootArgs,
      },
    },
    {tool: 'memlab_round_audit', args: {run_dir: runDir}},
    // `run_dir`, deliberately, NOT the pinned `paths`.
    //
    // Passing explicit paths would fix the mid-battery drift below — and
    // measured on a real round it silently cost the whole settle analysis:
    // `resolveLadderInputs` reads the settle rung from the manifest, which
    // only `run_dir` supplies, so a pinned call produced no HELD/DRAINED
    // split and no UNSETTLED banner either. That split is the check that
    // stops in-flight backlog being filed as a leak, which is the single
    // most common false positive this battery produces. Drift needs
    // `wait_for_rungs` on a still-driving round and is reported below;
    // losing the settle evidence would happen on every run.
    // Given the ladder rather than one rung, this returns the breadth-vs-length
    // verdict instead of a census. Before the leak report, which lists (and
    // records) the probe findings it computes for the same rungs.
    {tool: 'memlab_react_update_queues', args: {run_dir: runDir}},
    {
      tool: 'memlab_leak_report',
      args: {run_dir: runDir, limit: 14, compact: false},
    },
    // In the STANDARD profile, not an optional extra. The runner captures a
    // settle rung by default and the entire backlog-vs-retention distinction
    // rests on it, yet the battery left it out — so a round's leak list was
    // whatever grew, settled or not. Measured across one 20-round sweep, the
    // rounds where it was called by hand had their verdict changed EVERY
    // time: 92,452 objects and 26.3 MB that the ladder called leaks were
    // retired by idle + GC. Skipped, rather than failing, when the round has
    // no settle rung.
    ...(hasSettleRung
      ? [{tool: 'memlab_settle_check', args: {run_dir: runDir}}]
      : []),
    {
      tool: 'memlab_census_diff',
      args: {baseline: baseRung, target: finalRung, top_n: 30},
    },
    // Per-RUNG, not two ends. The decisive evidence in several rounds was the
    // shape of these two series — a detached population that jumps at the
    // first rung and then grows +596/rung is a mount plus a leak, which a
    // first-to-last census_diff reads the same as steady growth — and both
    // were run by hand every round because the battery did not.
    {tool: 'memlab_detached_dom', args: {run_dir: runDir}},
    {tool: 'memlab_event_registry', args: {run_dir: runDir}},
    // User content: a discarded attachment that stays reachable shows here as
    // +1 File/Blob per attempt, and its bytes are outside the heap, so no
    // size-ranked step above notices it.
    {
      tool: 'memlab_census',
      args: {run_dir: runDir, metrics: [...USER_CONTENT_CENSUS]},
      stem: 'memlab_census.user_content',
    },
    // Native growth is invisible to every JS-side step above: a Blink
    // scope tree adding 19 entries per cycle was found only by hand.
    {tool: 'memlab_blink_native_census', args: {run_dir: runDir}},
    // Errors are too small for any size-ranked step to show, and an error
    // template that grows per cycle is often a user-visible bug.
    {tool: 'memlab_retained_errors', args: {run_dir: runDir}},
    // Native memory a JS object alone keeps alive: in no heap total, so a
    // never-settling promise pinning Blink objects shows only here.
    {tool: 'memlab_native_pin_cost', args: {run_dir: runDir, limit: 8}},
    // Broken UI text (a dropped parameter, `[object Object]`) left in the
    // fibers: a visible bug, including rows below the fold.
    {tool: 'memlab_rendered_text_audit', args: {run_dir: runDir, limit: 10}},
    ...(hasControls
      ? [{tool: 'memlab_positive_controls', args: {run_dir: runDir}}]
      : []),
    ...(hasInvariants
      ? [{tool: 'memlab_judges', args: {run_dir: runDir}}]
      : []),
    // Hypotheses kept for this sweep with `memlab_hypothesis({watch: true})`,
    // re-judged so a round says which of them changed.
    ...(watchedFor(runDir).length > 0
      ? [
          {
            tool: 'memlab_hypothesis',
            args: {run_dir: runDir, watch: true},
            stem: 'memlab_hypothesis.watch',
          },
        ]
      : []),
  ];

  const deep: Step[] = [
    {
      tool: 'memlab_load_snapshot',
      // keep_previous: a replacing load would drop the rungs the ladder steps
      // kept parsed, and `bound_functions` below would parse them again.
      // The retention scope drops the extras when the battery ends.
      args: {
        file_path: finalRung,
        quiet: true,
        suppress_suggestions: true,
        keep_previous: true,
      },
    },
    {tool: 'memlab_app_heap', args: {}},
    {tool: 'memlab_dev_artifacts', args: {...devRootArgs}},
    {tool: 'memlab_cache_analysis', args: {}},
    {tool: 'memlab_stale_collections', args: {}},
    {tool: 'memlab_growth_signals', args: {}},
    {
      tool: 'memlab_detached_dom',
      args: {group_by: 'dominator', baseline: baseRung},
    },
    {tool: 'memlab_event_listener_leaks', args: {}},
    // `native_bind` is one opaque row in every census; this names whose.
    {tool: 'memlab_bound_functions', args: {run_dir: runDir, limit: 10}},
    {tool: 'memlab_async_census', args: {}},
    {tool: 'memlab_retention_windows', args: {}},
  ];

  const optimization: Step[] = [
    {tool: 'memlab_duplicated_strings', args: {}},
    {tool: 'memlab_intern_opportunities', args: {}},
    {tool: 'memlab_duplicate_objects', args: {}},
    {tool: 'memlab_shape_histogram', args: {}},
    {tool: 'memlab_sparse_elements', args: {}},
    {tool: 'memlab_script_census', args: {}},
    {tool: 'memlab_largest_objects', args: {}},
  ];

  const extra: Step[] = [
    {tool: 'memlab_sequence_analysis', args: {run_dir: runDir}},
    {tool: 'memlab_auto_investigate', args: {}},
    {tool: 'memlab_quick_diagnosis', args: {}},
    {tool: 'memlab_pinch_points', args: {}},
    {tool: 'memlab_event_registry', args: {}},
    {tool: 'memlab_weakref_census', args: {}},
    {tool: 'memlab_global_variables', args: {}},
    // The tool needs a population; the update-record shape is the one a
    // battery can name without knowing the app.
    {tool: 'memlab_react_owners', args: {update_records: true}},
    {tool: 'memlab_dom_audit', args: {}},
    {tool: 'memlab_id_space_audit', args: {}},
    {tool: 'memlab_class_histogram', args: {limit: 40}},
    {tool: 'memlab_next_measurement', args: {}},
  ];

  // Per-rung population counts with a settle verdict, in the digest. Deep only:
  // it re-reads every rung.
  const census: Step[] = [{tool: 'memlab_census', args: {run_dir: runDir}}];

  if (profile === 'optimization') return [...ladder, ...deep, ...optimization];
  if (profile === 'deep') {
    return [...ladder, ...deep, ...census, ...optimization, ...extra];
  }
  return [...ladder, ...deep];
}

/**
 * The settle cross-check for the battery headline: a detached-DOM ladder whose
 * growth was gone at the settle rung. A STEP in that table read as a permanent
 * pin on one round (18 -> 1,239 -> 1,239 -> 1,239 detached nodes) while the
 * settle rung held none of it, and the alarming table won over the settle
 * verdict printed by another tool. Lifted from every detached-DOM output
 * (the ladder stem, or one per A/B arm).
 */
export function settleDrainHeadlines(
  perToolText: ReadonlyMap<string, string>,
): string[] {
  const out: string[] = [];
  for (const [key, text] of perToolText) {
    if (!key.startsWith('memlab_detached_dom')) continue;
    const m = /^\*\*DRAINED at settle — not a leak:\*\*.*$/m.exec(text);
    if (m == null) continue;
    const line = m[0].replace(
      /^\*\*DRAINED at settle — not a leak:\*\*/,
      '**Detached DOM: DRAINED at settle — not a leak.**',
    );
    if (!out.includes(line)) out.push(line);
  }
  return out;
}

/**
 * The output file stem for each step of a plan. A tool that runs twice (the
 * ladder pass and the single-snapshot pass of `memlab_detached_dom`, or of
 * `memlab_event_registry` in the deep profile) used to write both runs to
 * `<tool>.txt`, so the second silently replaced the first. A repeated tool is
 * suffixed by what tells its runs apart: `.ladder` for the run over the round,
 * its `group_by` if it has one, else `.snapshot`.
 */
export function outputStems(plan: readonly Step[]): string[] {
  const count = new Map<string, number>();
  for (const st of plan) count.set(st.tool, (count.get(st.tool) ?? 0) + 1);
  const used = new Set<string>();
  return plan.map(st => {
    let stem = st.stem ?? st.tool;
    if (st.stem == null && (count.get(st.tool) ?? 0) > 1) {
      const a = st.args;
      const variant =
        a.run_dir != null
          ? 'ladder'
          : typeof a.group_by === 'string'
            ? a.group_by
            : 'snapshot';
      stem = `${st.tool}.${variant}`;
    }
    for (let n = 2; used.has(stem); n++)
      stem = `${stem.replace(/\.\d+$/, '')}.${n}`;
    used.add(stem);
    return stem;
  });
}

/** One arm of an A/B round as a ladder segment, with its end rungs. */
export interface ArmSegment {
  segment: number;
  first: string;
  last: string;
}

/**
 * The arms of an A/B round as ladder segments: OFF, ON and, on an
 * OFF → ON → OFF round, the OFF-again arm.
 */
export interface AbSegments {
  prop: string | null;
  off: ArmSegment;
  on: ArmSegment;
  off2: ArmSegment | null;
}

/** The arms an A/B round's per-arm steps run on, in order. */
export function abArmNames(ab: AbSegments): Array<'off' | 'on' | 'off2'> {
  return ab.off2 != null ? ['off', 'on', 'off2'] : ['off', 'on'];
}

/**
 * The arms of an A/B round (`ab` in run.json on a ladder split between them),
 * or null for any other round.
 */
export function abSegments(
  runDir: string,
  manifest: RunManifest,
): AbSegments | null {
  // Only a run.json without both arms is "not an A/B round". Anything else
  // readArms rejects is a broken A/B round, and is reported, not hidden.
  const ab = (
    JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')) as {
      ab?: {off?: unknown; on?: unknown} | null;
    }
  ).ab;
  if (ab?.off == null || ab?.on == null) return null;
  const arms: Arm[] = readArms(runDir);
  const segments = ladderSegments(manifest);
  if (segments.length < 2) return null;
  // By file name: run.json may record a rung relative to the round while the
  // manifest resolves it.
  const base = (p: string) => path.basename(p);
  const side = (arm: Arm) => {
    if (arm.paths.length === 0) return null;
    const firstBase = base(arm.paths[0]);
    const lastBase = base(arm.paths[arm.paths.length - 1]);
    const seg = segments.find(sg => sg.paths.some(p => base(p) === firstBase));
    if (seg == null) return null;
    return {
      segment: seg.index,
      first: seg.paths.find(p => base(p) === firstBase) as string,
      last:
        seg.paths.find(p => base(p) === lastBase) ??
        seg.paths[seg.paths.length - 1],
    };
  };
  const off = side(arms[0]);
  const on = side(arms[1]);
  if (off == null || on == null || off.segment === on.segment) return null;
  // An OFF-again arm that drove no rung, or shares a segment, has no ladder
  // of its own to run on.
  const again = arms[2] != null ? side(arms[2]) : null;
  const off2 =
    again != null &&
    again.segment !== off.segment &&
    again.segment !== on.segment
      ? again
      : null;
  return {prop: arms[0].prop, off, on, off2};
}

// Ladder tools that take `segment`, and two-snapshot tools whose ends must sit
// in one arm.
const SEGMENTED_TOOLS = new Set([
  'memlab_bound_functions',
  'memlab_leak_report',
  'memlab_detached_dom',
  'memlab_event_registry',
  'memlab_react_update_queues',
  'memlab_sequence_analysis',
  'memlab_positive_controls',
  'memlab_judges',
]);
const PAIRED_TOOLS = new Set(['memlab_artifact_budget', 'memlab_census_diff']);
// Built-in census populations every A/B verdict table includes.
export const AB_CENSUS = [
  'react_update_records',
  'files',
  'blobs',
  'blob_urls',
] as const;

/**
 * An A/B round's plan: every ladder step once per arm (`.off` / `.on`, and
 * `.off2` for an OFF → ON → OFF round's third arm), the two-snapshot steps
 * between each arm's own first and last rung, and one `memlab_ab_compare`
 * for the verdict. Run on the whole round, the ladder steps refuse (the arms
 * are different isolates) and a two-snapshot step compares one arm's first
 * rung with the other's last.
 *
 * The ladder steps run arm by arm, all of one arm's before the next arm's,
 * at the place of the first: each walks every rung of its arm, and run
 * tool by tool, alternating arms, each step's walk evicted the rungs the
 * same tool's next arm, and the next tool, needed (a 12-rung A/B round
 * parsed each rung about 6 times). One arm's rungs stay retained across its
 * steps. The digest still lists them tool by tool (`digestOrder`).
 */
export function perArmPlan(
  plan: readonly Step[],
  ab: AbSegments,
  runDir: string,
  probeSet: string | null,
): Step[] {
  const out: Step[] = [];
  const compare: Step = {
    tool: 'memlab_ab_compare',
    args: {
      run_dir: runDir,
      // React update records are the population whose per-cycle growth most
      // often IS the fix being judged (no-op `setState` per event). Without
      // it the verdict table held only heap totals and any saved probes, and
      // the per-arm rate came from reading two `.off`/`.on` reports side by
      // side.
      census: [...AB_CENSUS],
      // A fix often moves one class's count while the heap totals barely
      // move; the per-class rows show it.
      top_classes: 10,
      ...(probeSet != null ? {probes: probeSet} : {}),
    },
  };
  let placed = false;
  for (const st of plan) {
    const a = st.args;
    if (SEGMENTED_TOOLS.has(st.tool) && a.run_dir != null) {
      for (const arm of abArmNames(ab)) {
        out.push({
          tool: st.tool,
          args: {...a, segment: (ab[arm] as ArmSegment).segment},
          stem: `${st.tool}.${arm}`,
        });
      }
    } else if (
      PAIRED_TOOLS.has(st.tool) &&
      a.target != null &&
      a.baseline != null
    ) {
      for (const arm of abArmNames(ab)) {
        out.push({
          tool: st.tool,
          args: {
            ...a,
            baseline: (ab[arm] as ArmSegment).first,
            target: (ab[arm] as ArmSegment).last,
          },
          stem: `${st.tool}.${arm}`,
        });
      }
    } else if (
      st.tool !== 'memlab_blink_native_census' &&
      // Its `grows`/`flat` verdicts would span both arms, and the kept
      // results would then record the fix as a flip.
      st.tool !== 'memlab_hypothesis' &&
      // The A/B verdict table counts the same populations per arm.
      st.stem !== 'memlab_census.user_content'
    ) {
      // The native census has no `segment`; over the whole round it would
      // fit one rate across two isolates.
      out.push(st);
    }
    if (st.tool === 'memlab_round_audit' && !placed) {
      out.push(compare);
      placed = true;
    }
  }
  if (!placed) out.unshift(compare);
  return armMajor(out, abArmNames(ab));
}

/**
 * `plan` with its per-arm ladder steps (a segmented tool's `<tool>.<arm>`)
 * moved together at the place of the first, one arm's after another, and
 * every step's `digestOrder` set to its place in `plan`.
 */
export function armMajor(
  plan: readonly Step[],
  arms: ReadonlyArray<'off' | 'on' | 'off2'>,
): Step[] {
  const armOf = (st: Step): string | null =>
    SEGMENTED_TOOLS.has(st.tool) && st.stem?.startsWith(`${st.tool}.`)
      ? st.stem.slice(st.tool.length + 1)
      : null;
  const ordered = plan.map((st, i) => ({...st, digestOrder: i}));
  const ladder = ordered.filter(st => armOf(st) != null);
  if (ladder.length === 0) return ordered;
  const at = ordered.findIndex(st => armOf(st) != null);
  const rest = ordered.filter(st => armOf(st) == null);
  const block = arms.flatMap(arm => ladder.filter(st => armOf(st) === arm));
  return [...rest.slice(0, at), ...block, ...rest.slice(at)];
}

/**
 * The segment a split round's ladder steps run on: the one with the most
 * rungs, the later one on a tie. Null for an unsplit round.
 */
export function batterySegment(manifest: RunManifest): LadderSegment | null {
  const segments = ladderSegments(manifest);
  if (segments.length < 2) return null;
  return segments.reduce((best, sg) =>
    sg.paths.length >= best.paths.length ? sg : best,
  );
}

/**
 * The rungs an A/B round's deep dive reads: the ON arm's first and last. The
 * round's last rung is the OFF-again arm's on an OFF → ON → OFF round, and
 * its first is the OFF arm's, another isolate.
 */
export function abBatteryRungs(ab: AbSegments): {
  baseRung: string;
  finalRung: string;
} {
  return {baseRung: ab.on.first, finalRung: ab.on.last};
}

/**
 * The first and last rung the two-snapshot steps and the deep dive read: the
 * segment's on a split round, so they stay in the ladder steps' isolate.
 */
export function batteryRungs(
  manifest: RunManifest,
  segment: LadderSegment | null,
): {baseRung: string; finalRung: string} {
  const paths = segment?.paths ?? manifest.paths;
  return {baseRung: paths[0], finalRung: paths[paths.length - 1]};
}

/**
 * A split round's plan: the ladder steps on one segment, and the two-snapshot
 * steps between that segment's first and last rung. Run on the whole round,
 * every ladder step refuses with "pass `segment`".
 */
export function segmentPlan(
  plan: readonly Step[],
  segment: LadderSegment,
): Step[] {
  return plan.map(st => {
    const a = st.args;
    if (
      (SEGMENTED_TOOLS.has(st.tool) || st.tool === 'memlab_ladder_probe') &&
      a.run_dir != null &&
      a.segment == null
    ) {
      return {...st, args: {...a, segment: segment.index}};
    }
    if (PAIRED_TOOLS.has(st.tool) && a.target != null && a.baseline != null) {
      return {
        ...st,
        args: {
          ...a,
          baseline: segment.paths[0],
          target: segment.paths[segment.paths.length - 1],
        },
      };
    }
    return st;
  });
}

/**
 * The plan without the tools the caller asked to skip. `memlab_load_snapshot`
 * cannot be skipped: every single-snapshot tool after it reads the rung it
 * loads.
 */
export function applySkip(
  plan: Step[],
  skip: readonly string[] | undefined,
): {plan: Step[]; skipped: string[]; refused: string[]} {
  if (skip == null || skip.length === 0)
    return {plan, skipped: [], refused: []};
  const want = new Set(
    skip.map(t => (t.startsWith('memlab_') ? t : `memlab_${t}`)),
  );
  const refused = want.has('memlab_load_snapshot')
    ? ['memlab_load_snapshot']
    : [];
  want.delete('memlab_load_snapshot');
  const skipped = [
    ...new Set(plan.filter(st => want.has(st.tool)).map(st => st.tool)),
  ];
  return {plan: plan.filter(st => !want.has(st.tool)), skipped, refused};
}

/** Lines worth lifting into the digest, per tool. */
const USER_CONTENT_CENSUS = [
  'files',
  'blobs',
  'blob_urls',
  'abort_controllers',
  'media_handles',
] as const;

const DIGEST_PATTERNS: ReadonlyArray<{tool: RegExp; re: RegExp; max: number}> =
  [
    // The verdict and the bullets under it: every blocking check (or caveat)
    // with its detail. The table rows are not lifted: a run of passing rows
    // filled the budget and the one failing row was cut, so the digest said
    // UNTRUSTWORTHY with no reason.
    {
      tool: /round_audit/,
      re: /^\*\*Verdict:.*$|^- (❌|⚠️) \*\*/,
      max: 20,
    },
    {
      tool: /artifact_budget/,
      re: /not the application|^\*\*app_delta|^\| (App|TOTAL) /,
      max: 5,
    },
    {
      tool: /leak_report/,
      re: /^\*\*Settle: |^> ⚠️ \*\*UNSETTLED|^\*\*Probe findings|^\*\*Dev-only share of growth|^\| [A-Za-z(]/,
      max: 10,
    },
    // Which candidate, and whether the path shown is its only holder.
    {
      tool: /retainer_trace/,
      re: /^Leak candidate #|^(Production r|R)etainer trace for @|^⚠ \*\*This is ONE path/,
      max: 3,
    },
    // The headline, not the table: "N HELD / M DRAINED" is the one line that
    // tells a reader whether the round's leak list means anything.
    {
      tool: /settle_check/,
      // The survivor count and, when cycles are known, the rate-ranked line:
      // the raw count alone (119-233 per round) is nearly all standing
      // populations that moved by a handful, but without cycles it is all
      // there is.
      re: /^\*\*\d+ class\(es\) survived|^\*\*Held per cycle:|^\*\*Everything that grew came back|^\*\*No baseline given|^No settle rung/,
      max: 2,
    },
    {tool: /census_diff/, re: /^Totals:/, max: 4},
    {tool: /bound_functions/, re: /^Total `native_bind`/, max: 1},
    // The named dev-build patterns. A digest without them listed every row a
    // dev-only chain pinned as a leak candidate, and the pattern was
    // re-identified by hand from the per-tool file.
    {
      tool: /dev_artifacts/,
      re: /^- `(react-compiler-hook-guard|owner-stack-event-path|devtools-console|fast-refresh-registry)`/,
      max: 4,
    },
    {tool: /cache_analysis/, re: /^\| @|dev-only/, max: 8},
    {tool: /stale_collections/, re: /^\| @/, max: 5},
    {tool: /growth_signals/, re: /^\| @/, max: 5},
    {
      tool: /react_update_queues/,
      re: /^\*\*Breadth|^\*\*Probe findings|^\| [A-Za-z]/,
      max: 8,
    },
    {
      tool: /hypothesis/,
      re: /FLIPPED since|^No result changed|^First round for these/,
      max: 1,
    },
    {tool: /async_census/, re: /scheduler task record|UNSETTLED/, max: 3},
    {
      tool: /detached_dom/,
      re: /^Totals:|^\*\*|\| (STEP\+LINEAR|STEP|LINEAR|ONSET)\s+\|$/,
      max: 6,
    },
    {
      tool: /blink_native_census/,
      re: /^No native class|\*\*JS-held\*\*|\*\*grows\*\*/,
      max: 6,
    },
    {tool: /positive_controls/, re: /PASS|FAIL|UNRESOLVED|n\/a/, max: 4},
    {
      tool: /ab_compare/,
      // The class table keeps its header: its rows are bare rates, and on an
      // OFF → ON → OFF round one more column of them.
      re: /^## A\/B|^_Probe set|^\| (?!Metric )/,
      // The heading, the probe set, 14 metric rows, and the per-class
      // table's header and up to 10 rows (`top_classes: 10`).
      max: 27,
    },
    {
      tool: /ladder_probe/,
      re: /^_Probe set|^### `|^\*\*Rate:|^\*\*Expectation:|^\*\*UNMEASURED|^\*\*-?[\d,.]+ → /,
      max: 40,
    },
    {tool: /^memlab_census$/, re: /^\| [a-z_:]+ /, max: 14},
    {
      tool: /judges/,
      re: /^\*\*Summary|\*\*(LEAK|UNSETTLED|UNVERIFIED|ERROR)\*\*/,
      max: 6,
    },
    {
      tool: /event_registry/,
      // DRAINS and SATURATING too: an all-backlog listener table is a finding.
      re: /\| (STEP\+LINEAR|STEP|LINEAR|ONSET|SATURATING|DRAINS)\s+\|$/,
      max: 5,
    },
    {tool: /retention_windows/, re: /window-shaped key|longer than it/, max: 3},
    {tool: /intern_opportunities/, re: /^Verdict:/, max: 2},
    {tool: /sparse_elements/, re: /of unused slots|^\| (?!Owner)/, max: 4},
    {tool: /duplicated_strings/, re: /interning savings/i, max: 1},
    {tool: /duplicate_objects/, re: /collapse to|Reclaimable/, max: 2},
    {tool: /app_heap/, re: /application|bundle/, max: 4},
  ];

/**
 * The optimization scans a standard battery adds once per sweep. They read the
 * final rung the deep dive already loaded, so they cost scan time, not a parse.
 */
const SWEEP_OPTIMIZATION: Step[] = [
  {tool: 'memlab_sparse_elements', args: {limit: 8}},
  {tool: 'memlab_duplicated_strings', args: {}},
  {tool: 'memlab_duplicate_objects', args: {}},
];

/** A rung must be this much larger than the last optimized one to run again. */
const SWEEP_OPTIMIZATION_GROWTH = 1.25;

function fileSize(p: string): number | null {
  try {
    return fs.statSync(p).size;
  } catch {
    return null;
  }
}

/**
 * Why a standard battery should add the optimization scans for this round, or
 * null when another round of the sweep already covered a rung this large.
 *
 * Optimization findings (pre-sized buffers, sparse caches, duplicated strings)
 * live in the largest heap, and in one sweep they surfaced only from a manual
 * optimization pass run at the end. A sweep shares a parent directory, and a
 * round whose battery ran the scans has their output in `analysis/`.
 */
export function sweepOptimizationReason(
  runDir: string,
  finalRung: string,
): string | null {
  const self = path.resolve(runDir);
  const parent = path.dirname(self);
  let largestDone = 0;
  try {
    for (const e of fs.readdirSync(parent)) {
      const d = path.resolve(parent, e);
      if (d === self) continue;
      if (
        !fs.existsSync(path.join(d, 'analysis', 'memlab_sparse_elements.txt'))
      ) {
        continue;
      }
      try {
        const m = loadRunManifest(d);
        largestDone = Math.max(
          largestDone,
          fileSize(m.paths[m.paths.length - 1]) ?? 0,
        );
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  const size = fileSize(finalRung);
  if (largestDone === 0) {
    return 'no other round of this sweep has run them yet';
  }
  if (size != null && size >= largestDone * SWEEP_OPTIMIZATION_GROWTH) {
    return `this final rung is ${formatBytes(size)}, ${Math.round((size / largestDone - 1) * 100)}% larger than the largest one already scanned`;
  }
  return null;
}

/**
 * Tools whose digest is a TABLE, where `digest_rows` decides how many rows to
 * lift. Everything else has a fixed headline and is unaffected.
 *
 * The leak report is the one that matters: it printed 8 rows with full
 * retainer strings on EVERY round of a sweep, and with the idle floor
 * subtracted most rounds have one or two interesting rows. The header and
 * separator are not rows and are not counted against the budget.
 */
const ROW_TABLE_TOOLS =
  /leak_report|cache_analysis|stale_collections|growth_signals|react_update_queues/;

export function digestFor(
  tool: string,
  text: string,
  digestRows?: number,
  fileStem: string = tool,
): string[] {
  const spec = DIGEST_PATTERNS.find(p => p.tool.test(tool));
  if (!spec) return [];
  const rowBudget =
    digestRows != null && ROW_TABLE_TOOLS.test(tool) ? digestRows : null;
  const out: string[] = [];
  // Positions in `out` of table header rows: the source row before a
  // separator.
  const headers = new Set<number>();
  let dataRows = 0;
  let suppressed = 0;
  const source = text.split('\n');
  for (const [i, line] of source.entries()) {
    if (!spec.re.test(line)) continue;
    const trimmed = line.trim();
    if (TABLE_SEPARATOR.test((source[i + 1] ?? '').trim())) {
      headers.add(out.length);
    }
    // A markdown separator (`|---|---|`) is part of the table, not a row.
    // It must contain a RUN of dashes: a data row whose every cell is a
    // single `—`-less placeholder dash (`| - | - |`, which several of these
    // tools emit for "not measured") is made of the same characters and was
    // being classified as a separator — so it escaped the `digest_rows`
    // budget and was neither counted nor suppressed.
    const isDataRow = trimmed.startsWith('|') && !TABLE_SEPARATOR.test(trimmed);
    if (rowBudget != null && isDataRow) {
      if (dataRows >= rowBudget) {
        suppressed++;
        continue;
      }
      dataRows++;
    }
    // Stop PUSHING at the cap, but keep scanning, so `suppressed` counts
    // every row beyond the budget. Breaking here made the count depend on
    // whether headlines had already filled `out`: with enough of them the
    // note read "… 0 more row(s)" or vanished entirely, which is the
    // opposite of the guarantee that suppression is always stated.
    //
    // `digest_rows` is a promise about DATA ROWS, so `spec.max` — which
    // counts headlines and rows together — must not be able to break it. A
    // tool emitting several headlines before its table would otherwise hand
    // back fewer rows than asked for, and vary with how much prose came
    // first. Rows inside the budget go in regardless; `spec.max` still
    // governs everything else, and rows once the budget is spent.
    // Branch on the KIND first. With a row budget active, data rows push
    // unconditionally and could carry `out` past `spec.max` — and then a
    // banner or audit verdict appearing AFTER the table matched no branch
    // at all and was dropped silently, uncounted, which is the exact
    // opposite of the guarantee that headlines are never budgeted away.
    if (!isDataRow) {
      if (rowBudget != null || out.length < spec.max) out.push(trimmed);
    } else if (rowBudget != null) {
      out.push(trimmed);
    } else if (out.length < spec.max) {
      out.push(trimmed);
    } else {
      suppressed++;
    }
  }
  const kept = withoutEmptyHeadings(out, headers);
  if (suppressed > 0) {
    kept.push(
      `_… ${suppressed} more row(s) in \`${fileStem}.txt\` (\`digest_rows\`)._`,
    );
  }
  return kept;
}

const TABLE_SEPARATOR = /^\|[\s:|-]*-{3,}[\s:|-]*\|$/;

/**
 * The battery headline of an A/B round's app_delta, from each arm's
 * `**app_delta: …**` line: one figure per arm, `n/a` for an arm with none,
 * and null when no arm has one. `off2` is undefined for a round with no
 * third arm.
 */
export function abAppDeltaLine(
  off: string | null,
  on: string | null,
  off2?: string | null,
): string | null {
  if (off == null && on == null && off2 == null) return null;
  const strip = (l: string | null) =>
    l == null
      ? 'n/a'
      : l
          .replace(/^\*\*app_delta:\s*/, '')
          .replace(/\*\*/g, '')
          .replace(/\.$/, '');
  return `**app_delta: OFF ${strip(off)}; ON ${strip(on)}${off2 !== undefined ? `; OFF again ${strip(off2)}` : ''}**`;
}

/**
 * Lifted digest lines without what has nothing under it: a table whose
 * header (`headers`, positions in `lines`) and separator were lifted with
 * none of its rows, and a heading with no line under it before the next
 * heading of its level or above. A section of only those printed as an empty
 * heading in the battery digest.
 */
export function withoutEmptyHeadings(
  lines: readonly string[],
  headers: ReadonlySet<number>,
): string[] {
  const keep = lines.map(() => true);
  for (let i = 0; i < lines.length;) {
    if (!lines[i].startsWith('|')) {
      i++;
      continue;
    }
    // One table runs to the next header: two source tables whose separators
    // and unlifted rows fell away sit next to each other in `lines`.
    let j = i + 1;
    while (j < lines.length && lines[j].startsWith('|') && !headers.has(j)) {
      j++;
    }
    let rows = false;
    for (let k = i; k < j; k++) {
      if (!headers.has(k) && !TABLE_SEPARATOR.test(lines[k])) rows = true;
    }
    if (!rows) keep.fill(false, i, j);
    i = j;
  }
  const level = (l: string) => /^(#{1,6}) /.exec(l)?.[1].length ?? 0;
  // Last line first, so a heading over only empty subheadings goes too.
  const out: string[] = [];
  for (const line of lines.filter((_, k) => keep[k]).reverse()) {
    const h = level(line);
    const next = out[out.length - 1];
    if (h > 0 && (next == null || (level(next) > 0 && level(next) <= h))) {
      continue;
    }
    out.push(line);
  }
  return out.reverse();
}

function textOf(result: unknown): string {
  const content = (result as {content?: Array<{text?: string}>})?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map(c => (typeof c?.text === 'string' ? c.text : ''))
    .join('\n');
}

/**
 * Three to five SPECIFIC next calls, derived from what the battery found.
 *
 * Not a menu. Of 120 shipped tools one measured 20-round sweep used about 20
 * and never called `memlab_tools` at all, so it never discovered
 * `memlab_compare_rounds`, `memlab_hunt_report`, `memlab_rate_model`,
 * `memlab_hypothesis`, `memlab_population_diff`, `memlab_retainer_layers` or
 * `memlab_trace_all` — several of which it then hand-rolled. The fix is not
 * more documentation: the battery already knows what it found, and
 * `memlab_detached_dom` proves the pattern works ("check it is the only door:
 * `memlab_retainer_layers({node_id: N})`" with the real id filled in is what
 * made that tool get used at all).
 *
 * Every suggestion here is therefore conditional on evidence in THIS round's
 * output and carries the argument already filled in. A suggestion that would
 * be true of any round is left out.
 */
const ENGINE_HELD_CLASS_RE =
  /^(heap number|smi number|internal|system \/|\((object|unnamed|compiled|concatenated|sliced)|\(array\)|\(string\)|\(closure\)|(object|array) (elements|properties)$)/;

/** The tool a suggestion calls, and its class argument, as one stable key. */
function suggestionKey(s: string): string {
  const tool = /`(memlab_\w+)\(/.exec(s)?.[1] ?? s.slice(0, 40);
  // The class is a JSON string literal; read it whole, escapes included, so
  // names that differ after an embedded quote stay apart.
  const literal = /class_(?:name|filter): ("(?:[^"\\]|\\.)*")/.exec(s)?.[1];
  let cls = /top candidate `([^`]+)`/.exec(s)?.[1] ?? '';
  if (literal != null) {
    try {
      cls = String(JSON.parse(literal));
    } catch {
      cls = literal;
    }
  }
  return `next:${tool}:${cls}`;
}

/**
 * Suggestions this sweep has not been given yet, plus a one-line pointer for
 * the rest. The same five suggestions followed every battery of one sweep, so
 * they stopped being read; a repeated one is still named, not dropped.
 */
export function freshSuggestions(
  runDir: string,
  suggestions: string[],
): string[] {
  const keys = suggestions.map(suggestionKey);
  const {fresh} = splitRepeatedCaveats(runDir, keys);
  const freshSet = new Set(fresh);
  const out = suggestions.filter((_, i) => freshSet.has(keys[i]));
  const repeated = suggestions
    .filter((_, i) => !freshSet.has(keys[i]))
    .map(sug => /`(memlab_\w+)\(/.exec(sug)?.[1] ?? 'a suggestion');
  if (repeated.length > 0) {
    out.push(
      `_Also suggested in an earlier round of this sweep, unchanged: ${repeated.map(t => `\`${t}\``).join(', ')}._`,
    );
  }
  return out;
}

/**
 * `round_audit` digest rows a previous round of the sweep already showed,
 * word for word, collapsed into one line naming their checks. A row whose
 * figures changed is new and stays, and a BLOCKING reason always stays: it is
 * why this round's verdict is what it is.
 */
export function freshAuditRows(runDir: string, lines: string[]): string[] {
  const isRow = (l: string) => /^\| [⚠✅]|^- ⚠️ \*\*/.test(l);
  const checkName = (l: string) =>
    l.startsWith('- ')
      ? (/\*\*([^*]+)\*\*/.exec(l)?.[1] ?? '?')
      : (l.split('|')[2]?.trim() ?? '?');
  const rows = lines.filter(isRow);
  if (rows.length === 0) return lines;
  const keys = rows.map(r => `audit:${r.replace(/\s+/g, ' ').trim()}`);
  const {fresh, since} = splitRepeatedCaveats(runDir, keys, true);
  const freshSet = new Set(fresh);
  const unchanged: string[] = [];
  const out = lines.filter(l => {
    if (!isRow(l)) return true;
    const k = `audit:${l.replace(/\s+/g, ' ').trim()}`;
    if (freshSet.has(k)) return true;
    unchanged.push(checkName(l));
    return false;
  });
  if (unchanged.length > 0) {
    out.push(
      `_${unchanged.length} check(s) unchanged since ${since ?? 'an earlier round'}: ${unchanged.join(', ')}._`,
    );
  }
  return out;
}

export function nextCalls(
  runDir: string,
  perTool: Map<string, string>,
): string[] {
  const out: string[] = [];
  // Resolved once, and used in every emitted call. The suggestions are meant
  // to be copy-pasted, and a relative `run_dir` resolves against whatever cwd
  // the next call is made from — which quietly points a follow-up at a
  // different round than the one this battery measured.
  const self = path.resolve(runDir.replace(/\/$/, ''));
  const leak = perTool.get('memlab_leak_report') ?? '';
  const settle = perTool.get('memlab_settle_check') ?? '';

  // 1. A monotonic grower with a concrete example node: is that retainer the
  //    only door, or one of several?
  const exampleId = /memlab_retainer_trace\(\{node_id: (\d+)\}\)/.exec(leak);
  if (exampleId != null && /LEAK candidate/.test(leak)) {
    // The class rather than the node id keys novelty across rounds: the id
    // changes every round while the candidate usually does not.
    const top = /^\| ([^|]+?)\s+\|[^|]+\|.*LEAK candidate/m.exec(leak)?.[1];
    out.push(
      `\`memlab_retainer_layers({node_id: ${exampleId[1]}})\` — the leak report names ONE retainer for the top candidate${top != null ? ` \`${top}\`` : ''}. ` +
        'A population with several independent holders does not shrink when the nearest one is fixed.',
    );
  }

  // 2. The class-level answer is `Object`, which names nothing.
  if (/^\| Object\s+\| object/m.test(leak)) {
    out.push(
      `\`memlab_shape_census_diff({run_dir: "${self}", class_filter: "Object"})\` — the top grower is \`Object\`, ` +
        'so the class name says nothing. Per-SHAPE growth splits it into record types in one call.',
    );
  }

  // 3. Classes that survived idle + GC are the only ones worth tracing.
  const held = /\*\*(\d+) class\(es\) survived idle \+ GC\*\*/.exec(settle);
  if (held != null && Number(held[1]) > 0) {
    // A REAL class name, lifted out of the first `held` row of the table
    // the settle check just printed. A `"<a HELD class>"` placeholder is
    // the one thing this whole section exists not to emit: a suggestion the
    // reader has to go and complete is a suggestion they will skip.
    // Escaped on the way out, not sanitised here. The name is scraped from
    // a rendered table and a JS class name can legally contain a quote or a
    // backslash — raw interpolation then produced a call that does not
    // parse, which defeats the point of filling the argument in at all.
    // The first HELD class a trace can say something about. `heap number`,
    // backing stores and `system /` internals are held BY the growth, and a
    // trace of one names its holder's holder at best: one sweep was told to
    // trace `heap number` after every round.
    // The name starts with a non-space: an unnamed class (` (closure)`)
    // otherwise matched as `" "`, and `class_name` is an exact match, so ""
    // would select every unnamed array and closure as one population.
    const heldClass = [
      ...settle.matchAll(
        /^\|\s*([^|\s][^|]*?)\s*\([a-z ]+\)\s*\|.*\|\s*held\s+—/gm,
      ),
    ]
      .map(m => m[1])
      .find(c => !ENGINE_HELD_CLASS_RE.test(c));
    out.push(
      heldClass != null
        ? `\`memlab_trace_all({class_name: ${JSON.stringify(heldClass)}, sample_target: 40})\` — ${held[1]} class(es) survived the settle, this one among them. ` +
            'Those are the leak candidates; trace the whole population rather than a sample, since the minority path is the finding.'
        : `\`memlab_trace_all({class_name: "<a class from the HELD rows of \`memlab_settle_check.txt\`>", sample_target: 40})\` — ${held[1]} class(es) survived the settle. ` +
            'Those are the leak candidates; trace the whole population rather than a sample, since the minority path is the finding.',
    );
  } else if (settle === '') {
    out.push(
      `\`memlab_settle_check({run_dir: "${self}"})\` — this round has no settle rung, so nothing here separates retention from in-flight backlog. Re-drive with \`--settle-minutes 7\`.`,
    );
  }

  // 4. Sibling rounds in the same sweep.
  // Both sides RESOLVED. `d` is parent-joined and `runDir` may be relative,
  // so comparing them raw never matched: the current round counted itself as
  // its own sibling, inflating the count and listing the round twice in the
  // suggestion it produced.
  const parent = path.dirname(self);
  let candidates: string[] = [];
  try {
    candidates = fs
      .readdirSync(parent)
      .map(e => path.resolve(parent, e))
      .filter(d => d !== self && fs.existsSync(path.join(d, 'run.json')))
      // Numeric-aware, so r9 sorts before r10 and "latest" means latest.
      .sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
  } catch {
    candidates = [];
  }
  // Finished rounds only. Failed smoke attempts and probe directories also
  // hold a run.json, and listing them all put ~2 KB of paths (28 dirs) into
  // every digest of one sweep.
  const siblings = candidates.filter(isUsableRound);
  const skipped = candidates.length - siblings.length;
  const skippedNote =
    skipped > 0
      ? ` (${skipped} other dir(s) skipped: unfinished, failed, or under ${MIN_USABLE_RUNGS} rungs)`
      : '';
  if (siblings.length >= 1) {
    // `self`, not `runDir`. The siblings are absolute, so a relative
    // `run_dir` produces a copy-pasteable call whose first entry is resolved
    // against the CALLER's cwd and the rest against this one — the two agree
    // only by luck, and when they do not the comparison silently runs over a
    // different round than the battery just measured.
    const SAMPLE_MAX = 3;
    const sample = [self, ...siblings].slice(0, SAMPLE_MAX);
    out.push(
      `\`memlab_compare_rounds({run_dirs: ${JSON.stringify(sample)}})\` — ${siblings.length + 1} finished rounds share \`${parent}\`${skippedNote}${siblings.length + 1 > SAMPLE_MAX ? `; the call above names the first ${SAMPLE_MAX}, add the rest` : ''}. ` +
        'A per-cycle rate that lands on a whole number, and a population that grew while `app_delta` was negative, are both invisible in one round.',
    );
  }
  // sweep_digest reads each round's battery output.
  const analysed = siblings.filter(d =>
    fs.existsSync(path.join(d, 'analysis')),
  );
  if (analysed.length >= 3) {
    const REPORT_MAX = 8;
    const latest = analysed.slice(-(REPORT_MAX - 1));
    out.push(
      `\`memlab_sweep_digest({run_dirs: ${JSON.stringify([...latest, self])}})\` — ${analysed.length + 1} analysed rounds is a sweep${analysed.length + 1 > REPORT_MAX ? `; the call names the latest ${REPORT_MAX}` : ''}; one row per round, with what each found that earlier rounds did not, so the write-up is a tool call, not a document to assemble by hand.`,
    );
  }

  // 5. An idle control sitting unused next to this round.
  const idle = siblings.find(d => /idle/i.test(path.basename(d)));
  if (idle != null && !/Idle floor subtracted/.test(leak)) {
    out.push(
      `\`memlab_leak_report({run_dir: "${self}", baseline_run_dir: "${idle}"})\` — there is an idle control next door ` +
        'and this report did not subtract it. Some of the rows above may be what the app allocates with no interaction at all.',
    );
  }
  return out.slice(0, 5);
}

const MIN_USABLE_RUNGS = 4;

/** A round the runner finished (`round.done` DONE) with enough rungs to compare. */
function isUsableRound(dir: string): boolean {
  try {
    const done = JSON.parse(
      fs.readFileSync(path.join(dir, 'round.done'), 'utf8'),
    ) as {status?: unknown; rungs?: unknown};
    return (
      done.status === 'DONE' &&
      typeof done.rungs === 'number' &&
      done.rungs >= MIN_USABLE_RUNGS
    );
  } catch {
    return false;
  }
}

/** `run.json` parsed, or null while it is not a complete JSON document. */
function parseRunJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * The manifest, but only once it is COMPLETE and lists `want` rungs.
 *
 * `hunt_runner.capture_rung` writes `<rung>.ready` and only then calls
 * `write_manifest`, which truncates run.json in place (`open(path, "w")`) and
 * streams JSON into it. So the instant the marker count is satisfied is
 * precisely when run.json is most likely to be half-written, and reading it
 * straight through `loadRunManifest` aborts the whole battery with "not valid
 * JSON" on a file that is complete a millisecond later.
 *
 * Parsing here first keeps that torn read retryable while a structurally wrong
 * manifest — no rungs, a rung with no cycle count — still fails immediately
 * instead of burning the caller's whole wait budget on a defect no amount of
 * waiting fixes.
 */
function readSettledManifest(runDir: string, want: number): RunManifest | null {
  const file = runDir.endsWith('.json')
    ? runDir
    : path.join(runDir, 'run.json');
  const raw = parseRunJson(file);
  if (raw == null) return null;
  if (!Array.isArray(raw.rungs) || raw.rungs.length < want) return null;
  try {
    return loadRunManifest(runDir);
  } catch (e: unknown) {
    // `loadRunManifest` re-reads the file, so a rewrite can still land between
    // the parse above and its own read. A file that no longer parses is that
    // race and is worth another poll; anything else is a real defect.
    if (parseRunJson(file) == null) return null;
    throw e;
  }
}

/**
 * Block until `want` rungs have a `.ready` marker beside them AND run.json has
 * caught up with them.
 *
 * The runner writes `<rung>.ready` when a capture completes, precisely so
 * rung N can be analysed while N+1 is still being driven. Nothing in the
 * analysis tools ever watched for it, so in practice analysis started when
 * the whole round ended — the overlap the convention exists for was never
 * taken.
 *
 * The manifest is part of the wait rather than a check after it because the
 * markers and run.json are written by different steps: waiting on the markers
 * alone hands back a round whose manifest is either mid-rewrite or still a
 * rung short, and both of those are states the remaining budget would have
 * resolved on its own.
 *
 * Polls rather than watches: a run directory can be on a network filesystem
 * where inotify does not fire, and a 2-second poll against a rung that takes
 * minutes is free.
 */
async function waitForReadyRungs(
  runDir: string,
  want: number | 'all',
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ready: number; elapsedMs: number; manifest: RunManifest | null}> {
  const started = Date.now();
  const dirs = [path.join(runDir.replace(/\/$/, ''), 'snapshots'), runDir];
  const countReady = (): number => {
    for (const dir of dirs) {
      let entries: string[];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      // DRIVEN rungs only. `hunt_runner.settle()` also writes
      // `rung_99_settle.heapsnapshot.ready`, but the settle capture is
      // recorded under `settle_rung` in run.json and never appears in
      // `manifest.paths` — so counting it let `wait_for_rungs: 4` be
      // satisfied by three ladder rungs plus the settle marker, and the
      // manifest-length check below then failed with advice to retry that
      // no amount of retrying could satisfy. The two counts have to mean
      // the same thing.
      const n = entries.filter(e =>
        /^rung_\d+_c\d+\.heapsnapshot\.ready$/.test(e),
      ).length;
      if (n > 0) return n;
    }
    return 0;
  };
  for (;;) {
    // Cancellation FIRST, before the success return. Checking it only
    // after meant a request cancelled during the final sleep still came
    // back "ready" and went on to run the whole battery — the one moment
    // where returning success is most expensive to be wrong about.
    if (signal?.aborted === true) {
      throw new Error(
        `the request was cancelled while waiting for ${want} ready rung(s).`,
      );
    }
    const ready = countReady();
    if (want === 'all') {
      // The runner writes `round.done` after the last rung and the final
      // run.json, so every rung it lists is ready.
      if (fs.existsSync(path.join(runDir.replace(/\/$/, ''), 'round.done'))) {
        const settled = readSettledManifest(runDir, 0);
        if (settled != null) {
          return {
            ready: settled.paths.length,
            elapsedMs: Date.now() - started,
            manifest: settled,
          };
        }
      }
    } else if (ready >= want) {
      const settled = readSettledManifest(runDir, want);
      if (settled != null) {
        return {ready, elapsedMs: Date.now() - started, manifest: settled};
      }
    }
    const elapsedMs = Date.now() - started;
    if (elapsedMs >= timeoutMs) return {ready, elapsedMs, manifest: null};
    // The sleep is CLAMPED to what is left of the budget, and the count is
    // re-checked after it. A flat 2 s could overshoot `wait_timeout_ms` —
    // and with a budget under 2 s the wait slept past its own deadline
    // before ever looking a second time, so a short timeout behaved like
    // a single check followed by a fixed delay.
    const remaining = timeoutMs - elapsedMs;
    await new Promise(r =>
      setTimeout(r, Math.max(0, Math.min(2000, remaining))),
    );
  }
}

export function registerAnalysisBattery(server: McpServer): void {
  server.tool(
    'memlab_analysis_battery',
    "Run a round's whole analysis in ONE call, write every tool's output to disk, and return only a digest.\n\n" +
      "The snapshot load dominates the cost of every tool, so running the standard set over one resident graph costs roughly what running three of them separately does. The reason this is a separate tool from `memlab_batch` is the OUTPUT: a batch returns every result inline, and a round's worth of tool prose is tens of thousands of tokens — which is why a twenty-round sweep is impossible to read without this. Detail goes to `<out_dir>/<tool>.txt`; the digest that comes back is the audit verdict, the app-vs-artifact split, the top growers with rate and fit, census totals and the named collections.\n\n" +
      'Give it `run_dir` and it resolves the ladder, the per-rung cycle counts and the total cycles from `run.json`, so the per-cycle axis is measured rather than assumed.\n\n' +
      'When the round directory holds an invariants.json, `memlab_judges` runs in every profile and its verdict summary is in the digest. ' +
      'When the round captured a settle rung, `memlab_settle_check` runs in EVERY profile and its `N HELD / M DRAINED` headline is in the digest: a ladder alone cannot tell retention from in-flight backlog, and a round without that line has a leak list that is mostly backlog.\n\n' +
      'Profiles: `standard` (ladder + leak detectors), `optimization` (adds string/shape/duplication analysis), `deep` (everything, including the slower single-snapshot passes). Once per sweep a `standard` battery also runs three optimization scans on the final rung (first round of the sweep, or a final rung 25% larger than any already scanned).',
    {
      run_dir: z
        .string()
        .describe(
          "The leak-hunt round's output directory — the one holding run.json and snapshots/.",
        ),
      out_dir: z
        .string()
        .optional()
        .describe(
          'Where to write the per-tool output files. Defaults to `<run_dir>/analysis`.',
        ),
      profile: z
        .enum(['standard', 'optimization', 'deep'])
        .optional()
        .default('standard')
        .describe(
          'Which tool set to run. `standard` is the leak-hunt set; `optimization` adds duplication/interning/shape analysis; `deep` runs everything and is materially slower.',
        ),
      timeout_ms: z
        .number()
        .optional()
        .describe(
          'Budget for the whole battery. Checked BETWEEN steps — a whole-heap pass is one synchronous block and cannot be interrupted — so the guarantee is that no NEW step starts past the deadline.',
        ),
      wait_for_rungs: z
        .union([z.number().int().min(2), z.literal('all')])
        .optional()
        .describe(
          '`"all"` waits for the runner\'s `round.done` marker and then analyses every rung run.json lists, so a battery can be queued the moment a round starts. A number waits until this many rungs have a `.ready` marker AND run.json lists them, before starting, instead of failing on a round still being driven. The runner writes `<rung>.ready` as each capture completes, which is what makes "analyse rung N while N+1 is driving" possible — but nothing in the analysis tools watched for it, so analysis could only begin once the whole round was over. The manifest is part of the wait because the runner rewrites run.json in place after writing the marker, so the moment the markers are satisfied is exactly when that file may be half-written. Times out after `wait_timeout_ms` and reports how many rungs it saw. The wait happens BEFORE the plan is built (the plan is derived from run.json, which is not final until the rungs are), so it also precedes the handle returned by `async` — see that parameter.',
        ),
      wait_timeout_ms: z
        .number()
        .int()
        .min(1000)
        .optional()
        .default(900000)
        .describe(
          'How long `wait_for_rungs` waits before giving up (default 15 min). A rung is minutes of driving, so the default is deliberately long; the poll is cheap.',
        ),
      digest_rows: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(5)
        .describe(
          'How many TABLE rows each row-shaped tool contributes to the digest (default 5). `memlab_leak_report` printed 8 rows with full retainer strings on every round of a sweep, and with the idle floor subtracted most rounds have one or two interesting ones. Headline lines are never budgeted away, and the full table is always in `<out_dir>/<tool>.txt`.',
        ),
      trace_top: z
        .number()
        .int()
        .min(0)
        .max(5)
        .optional()
        .default(3)
        .describe(
          "Retainer-trace this many of the leak report's top candidates (default 3, at most 5, 0 for none): a `memlab_retainer_trace` of each one's largest traceable instance in the final rung, written to `memlab_retainer_trace.<rank>.txt` and recorded with the round, so a candidate arrives with the path that holds it rather than a call to make. Not run on an A/B round or a split ladder, whose report and deep dive read different rungs.",
        ),
      skip: z
        .array(z.string())
        .optional()
        .describe(
          'Tools to leave out of the profile, e.g. ["memlab_auto_investigate", "quick_diagnosis"] (the `memlab_` prefix is optional). For a deep battery whose answers you already have another way. `memlab_load_snapshot` cannot be skipped.',
        ),
      probes: z
        .string()
        .optional()
        .describe(
          'A probe set saved with `memlab_probes` to measure at every rung (a `memlab_ladder_probe` step, with OK / VIOLATED per probe that has an `expect`). Default: the set whose `match` appears in the round\'s URL filter, if exactly one does. `"none"` turns it off.',
        ),
      isolate: z
        .boolean()
        .optional()
        .describe(
          "With `async: true`, run the battery in a child copy of this server (default true; `MEMLAB_BATTERY_ISOLATE=0` changes the default). The server is single-threaded and the battery's parses are synchronous, so in-process every other call — an eval, a status check — waits behind it for minutes. The child has its own event loop and heap; the report, files and handle are the same.",
        ),
      async: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Return a handle IMMEDIATELY and run the battery in the background; poll it with `memlab_battery_status({battery_id})`, which hands back the full report once it is done. A standard battery is 7-10 minutes, so every call of it exceeds the generic tool timeout and is backgrounded — this makes the wait explicit and pollable instead, with no interleaved completion notification. Per-tool output still lands in `<out_dir>/<tool>.txt` as each step finishes, so a specific question can be answered before the battery is. One exception to IMMEDIATELY: with `wait_for_rungs` the call first blocks for up to `wait_timeout_ms` (default 15 min), because the battery cannot be planned before run.json lists the rungs it will read.',
        ),
    },
    async (
      {
        run_dir,
        out_dir,
        profile,
        timeout_ms,
        digest_rows,
        wait_for_rungs,
        wait_timeout_ms,
        skip,
        probes,
        trace_top,
        async: runAsync,
        isolate,
      },
      extra,
    ) => {
      try {
        let manifest: RunManifest;
        if (wait_for_rungs != null) {
          const waited = await waitForReadyRungs(
            run_dir,
            wait_for_rungs,
            wait_timeout_ms,
            (extra as {signal?: AbortSignal} | undefined)?.signal,
          );
          if (waited.manifest == null) {
            const secs = formatNumber(Math.round(waited.elapsedMs / 1000));
            return errorResult(
              new Error(
                wait_for_rungs === 'all'
                  ? `waited ${secs}s for \`round.done\` in ${run_dir} and it never appeared (${waited.ready} rung(s) ready so far). ` +
                      'The runner writes it when the round ends; a round still driving needs a longer `wait_timeout_ms`, and one that died never writes it.'
                  : waited.ready < wait_for_rungs
                    ? `waited ${secs}s for ${wait_for_rungs} ready rung(s) and saw ${waited.ready}. ` +
                      'The runner writes `<rung>.ready` as each capture completes; a round that has stopped writing them has ' +
                      'either finished with fewer rungs than expected or died. Check the runner, or re-run without ' +
                      '`wait_for_rungs` to analyse what is there.'
                    : `waited ${secs}s: ${wait_for_rungs} ready rung(s) arrived, but run.json never settled into a complete ` +
                      'manifest listing that many. The runner rewrites it in place after each capture, so a half-written read ' +
                      'is retried for the rest of the budget — exhausting that budget means the round is writing markers ' +
                      'without extending the manifest. Check the runner, or drop `wait_for_rungs` to analyse what is listed.',
              ),
            );
          }
          manifest = waited.manifest;
        } else {
          manifest = loadRunManifest(run_dir);
        }
        if (manifest.paths.length < 2) {
          return errorResult(
            new Error(
              `run.json lists ${manifest.paths.length} rung(s); a battery needs at least 2.`,
            ),
          );
        }
        const missing = manifest.paths.filter(p => !snapshotExists(p));
        if (missing.length > 0) {
          return errorResult(
            new Error(
              `${missing.length} rung file(s) named in run.json are missing:\n` +
                missing.map(m => `- ${m}`).join('\n'),
            ),
          );
        }

        const outDir =
          out_dir ?? path.join(run_dir.replace(/\/$/, ''), 'analysis');
        fs.mkdirSync(outDir, {recursive: true});
        // Two batteries writing one directory overwrite each other's
        // `<tool>.txt` file by file, and the loser's report cites paths
        // holding the winner's output — silently, since each write
        // succeeds. The default directory is derived from `run_dir`, so
        // this is the ordinary case of analysing one round twice at once,
        // not an exotic one. Refused rather than interleaved.
        //
        // A RESERVATION, not a scan of the tracked map. Scanning missed two
        // cases: a synchronous run is not in `batteries` while it works, and
        // an evicted-but-still-running one has been removed from it — both
        // keep writing to their directory. And the scan was a check the
        // caller could pass before the other run registered. Claiming the
        // path here, synchronously and before any await, has none of those
        // gaps.
        const outKey = path.resolve(outDir);
        const heldBy = activeOutDirs.get(outKey);
        if (heldBy != null) {
          return errorResult(
            new Error(
              `Battery \`${heldBy}\` is already running and writing to \`${outDir}/\`. ` +
                "Two batteries sharing one output directory overwrite each other's per-tool files. " +
                `Wait for it (\`memlab_battery_status({battery_id: "${heldBy}"})\`), or pass a different \`out_dir\`.`,
            ),
          );
        }

        // Free space, checked BEFORE the work rather than discovered during
        // it. One sweep wrote 101 snapshots at 358-526 MB — ~40 GB — and
        // nothing warned; a hunt that fills the disk mid-round loses the
        // lease that produced the rungs, which cannot be re-captured.
        //
        // A compressed rung counts as what it becomes, not what it is on
        // disk. Analysis decompresses each one to a temp file first, so
        // summing the archive sizes reports a fifth of the space the battery
        // is about to need — the headroom check then passes on exactly the
        // pruned rounds where disk is already tight. 7x is the middle of the
        // 5-10x a heap snapshot achieves, the same figure `memlab_prune_run`
        // estimates with.
        const GZ_EXPANSION = 7;
        const ladderBytes = manifest.paths.reduce((sum, p) => {
          try {
            if (fs.existsSync(p)) return sum + fs.statSync(p).size;
            return sum + fs.statSync(`${p}.gz`).size * GZ_EXPANSION;
          } catch {
            return sum;
          }
        }, 0);
        // The TIGHTER of the two volumes the battery writes to. Reports land
        // in `outDir`; a compressed rung is decompressed full-size into
        // `os.tmpdir()`, which is very often a different filesystem (and on
        // some hosts a small one). Checking only `outDir` reassures about a
        // volume the decompression never touches.
        const freeOn = (dir: string): number => {
          try {
            const st = fs.statfsSync(dir);
            return Number(st.bavail) * Number(st.bsize);
          } catch {
            // statfs is unavailable on some platforms; no warning is better
            // than a wrong one.
            return -1;
          }
        };
        const freeOut = freeOn(outDir);
        const anyCompressed = manifest.paths.some(p => !fs.existsSync(p));
        const freeTmp = anyCompressed ? freeOn(os.tmpdir()) : -1;
        // The tighter of whichever volumes could be measured. Requiring
        // BOTH silenced the warning entirely when `statfs` failed on the
        // output volume — and a host where statfs fails on the volume the
        // reports land in is not a host where disk pressure is less likely.
        const known = [freeOut, freeTmp].filter(b => b >= 0);
        const freeBytes = known.length > 0 ? Math.min(...known) : -1;
        // A manifold-backed run has no local file for either form, so every
        // stat throws and `ladderBytes` stays 0 — which reads as "no
        // headroom needed" and silences the warning on the runs that fetch
        // the most data. Unknown is not zero: say so instead.
        const sizeUnknown = ladderBytes === 0 && manifest.paths.length > 0;
        const lowDisk =
          freeBytes >= 0 && ladderBytes > 0 && freeBytes < ladderBytes * 3;

        const ab = abSegments(run_dir, manifest);
        const splitSegment = ab == null ? batterySegment(manifest) : null;
        const {baseRung, finalRung} =
          ab != null
            ? abBatteryRungs(ab)
            : batteryRungs(manifest, splitSegment);
        const hasSettleRung =
          manifest.settleRungPath != null &&
          snapshotExists(manifest.settleRungPath);
        const probeSet =
          probes === 'none' ? null : resolveProbeSet(probes, run_dir);
        const basePlan = buildPlan(
          profile,
          run_dir,
          finalRung,
          baseRung,
          hasSettleRung,
          manifest.positiveControls.length > 0,
          hasInvariants(run_dir),
          // A positive control is an accumulator the app bounds by a window,
          // so its growth is reported apart from app_delta.
          manifest.positiveControls
            .filter(c => c.kind === 'map-size')
            .map(c => ({name: c.name, edge: c.edge, value_keys: c.valueKeys})),
          manifest.familiesFile,
          manifest.devRoots,
        );
        const optimizationReason =
          profile === 'standard' && ab == null
            ? sweepOptimizationReason(run_dir, finalRung)
            : null;
        if (optimizationReason != null) basePlan.push(...SWEEP_OPTIMIZATION);
        if (ab == null && probeSet != null) {
          // With the ladder steps, before the deep dive's load: the rungs
          // they kept parsed are reused.
          const at = basePlan.findIndex(
            st => st.tool === 'memlab_load_snapshot',
          );
          basePlan.splice(at < 0 ? basePlan.length : at, 0, {
            tool: 'memlab_ladder_probe',
            args: {run_dir, probes: probeSet.name},
          });
        }
        const {
          plan,
          skipped: skippedTools,
          refused: refusedSkips,
        } = applySkip(
          ab != null
            ? perArmPlan(basePlan, ab, run_dir, probeSet?.name ?? null)
            : splitSegment != null
              ? segmentPlan(basePlan, splitSegment)
              : withTraceSteps(basePlan, [
                  ...traceSteps(trace_top),
                  closureCohortStep(baseRung),
                ]),
          skip,
        );

        const progress = makeProgressReporter(extra, 'battery');
        const tracked: BatteryRun = {
          // Unique across processes: the job ledger outlives this one.
          id: `battery-${++batterySeq}-${crypto.randomBytes(2).toString('hex')}`,
          runDir: run_dir,
          profile,
          outDir,
          startedAt: Date.now(),
          finishedAt: null,
          totalSteps: plan.length,
          doneSteps: 0,
          currentTool: null,
          partial: [],
          timings: [],
          result: null,
          error: null,
        };

        // Everything below is the battery itself, extracted so it can be
        // either awaited or detached behind a handle.
        const execute = async (): Promise<string> => {
          // Started HERE, not at call time. A detached run begins after the
          // handle is returned, and with `wait_for_rungs` that can be many
          // minutes later — so a deadline stamped at call time had already
          // partly or wholly elapsed before the first step, and every step
          // was skipped for a budget the battery never got to spend.
          const deadline =
            timeout_ms != null && timeout_ms > 0
              ? Date.now() + timeout_ms
              : null;
          // By `digestOrder`: the order the digest lists the steps in.
          const digestBlocks: Array<{order: number; lines: string[]}> = [];
          const written: Array<{tool: string; bytes: number; ms: number}> = [];
          // Kept so the report can quote a headline out of a tool's full
          // output rather than re-deriving it from the digest's clipped
          // lines.
          const perToolText = new Map<string, string>();
          const failures: string[] = [];
          const sidecarFailures: string[] = [];
          let skipped = 0;
          // Every step whose args name no snapshot of their own reads whatever
          // `memlab_load_snapshot` left resident. If that load failed, running
          // them anyway meant censusing a STALE snapshot (or none), and
          // `digestFor` then lifted plausible-looking lines into the returned
          // digest as though they described this round — a silently wrong answer
          // with nothing in the output saying so.
          const needsResidentSnapshot = (step: Step): boolean => {
            const a = step.args as Record<string, unknown>;
            return (
              a.run_dir == null &&
              a.paths == null &&
              a.file_path == null &&
              a.baseline == null &&
              a.target == null
            );
          };
          let loadFailed = false;
          // One counter for "how far through the plan are we", used by BOTH
          // the streamed phase index and the status handle. Deriving them
          // separately — `written.length + skipped` for one, `written.length`
          // for the other — makes them disagree the moment a step neither
          // writes nor counts as skipped (an unregistered tool, a failed
          // write), and a progress line that goes backwards reads as a hang.
          let finished = 0;

          const stems = outputStems(plan);
          // A previous battery's sidecar must not stand in for a step that
          // this plan omits, skips or fails.
          clearToolSidecars(outDir);
          let traceTargets: TraceTarget[] = [];
          // Ladder steps share rungs: keep each parsed rung for the next step.
          const {stats: rungStats} = await runWithRungRetention(async () => {
            for (const [stepIndex, step] of plan.entries()) {
              const stem = stems[stepIndex];
              finished++;
              // A load that never RAN leaves the previous round's snapshot resident,
              // which is the same wrong answer as a load that ran and failed — so
              // the two skip paths below have to set `loadFailed` as well.
              const isLoad = step.tool === 'memlab_load_snapshot';
              const skip = (): void => {
                tracked.timings.push({
                  tool: stem,
                  elapsed_ms: 0,
                  chars: 0,
                  status: 'skipped',
                });
              };
              if (deadline != null && Date.now() > deadline) {
                skipped++;
                if (isLoad) loadFailed = true;
                tracked.doneSteps = finished;
                skip();
                continue;
              }
              if (loadFailed && needsResidentSnapshot(step)) {
                skipped++;
                failures.push(
                  `${step.tool}: skipped — the snapshot load it depends on did not succeed`,
                );
                tracked.doneSteps = finished;
                skip();
                continue;
              }
              let args = step.args;
              let traced: TraceTarget | null = null;
              if (step.traceRank != null) {
                // Fewer candidates than ranks, or a report on another rung,
                // is nothing to trace rather than a failure.
                traced = traceTargetFor(
                  traceTargets,
                  step.traceRank,
                  finalRung,
                );
                if (traced == null) {
                  skipped++;
                  tracked.doneSteps = finished;
                  skip();
                  continue;
                }
                args = {node_id: traced.node_id};
              }
              if (step.closureCohort === true) {
                const closure = closureTargetFor(traceTargets, finalRung);
                if (closure == null) {
                  skipped++;
                  tracked.doneSteps = finished;
                  skip();
                  continue;
                }
                args = {...step.args, class_name: closure.class};
              }
              const entry = getRegisteredTool(step.tool);
              if (entry == null) {
                // A profile naming a tool this build does not have is a bug in the
                // profile, not a reason to abandon the round.
                failures.push(`${step.tool}: not registered in this build`);
                if (isLoad) loadFailed = true;
                tracked.doneSteps = finished;
                skip();
                continue;
              }
              const started = Date.now();
              tracked.currentTool = step.tool;
              progress.phase(finished, plan.length, step.tool);
              let text: string;
              let toolResultValue: unknown = null;
              try {
                const parsed =
                  entry.shape != null
                    ? z.object(entry.shape as never).parse(args)
                    : args;
                const result = await runWithReadScope(async () =>
                  entry.handler(parsed, {}),
                );
                toolResultValue = result;
                text = textOf(result);
                if (step.tool === 'memlab_leak_report') {
                  traceTargets = traceTargetsOf(result);
                }
                if (traced != null) {
                  text = `Leak candidate #${(step.traceRank ?? 0) + 1}: \`${traced.class}\` (${traced.type})\n\n${text}`;
                }
              } catch (err: unknown) {
                text = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
                failures.push(`${step.tool}: ${text.slice(0, 160)}`);
              }
              // Both spellings of failure: a thrown error and an error RESULT,
              // which `errorResult` returns as text rather than throwing.
              if (
                step.tool === 'memlab_load_snapshot' &&
                /^(ERROR|❌|Error:)/.test(text.trimStart())
              ) {
                loadFailed = true;
              }
              const ms = Date.now() - started;
              tracked.timings.push({
                tool: stem,
                elapsed_ms: ms,
                chars: text.length,
                status: /^(ERROR|❌|Error:)/.test(text.trimStart())
                  ? 'error'
                  : 'ok',
              });
              const file = path.join(outDir, `${stem}.txt`);
              // Recorded BEFORE the write: the app_delta headline is lifted
              // from this map, and a failed disk write is no reason to lose it.
              // Keyed by stem, which is the tool name for a tool run once.
              perToolText.set(stem, text);
              // Another stem of a tool also answers to the tool name. Of the
              // per-arm stems only `.on` does: the arm the deep dive reads.
              if (stem !== step.tool && !/\.off2?$/.test(stem)) {
                perToolText.set(step.tool, text);
              }
              try {
                fs.writeFileSync(file, text, 'utf8');
                written.push({tool: stem, bytes: text.length, ms});
              } catch (err: unknown) {
                // Inside the per-step boundary, like the tool call above it. A
                // write failure — a full disk being the realistic one, and this
                // battery is what fills disks — used to reject the whole
                // detached promise, so `memlab_battery_status` reported FAILED
                // with only that message and discarded every digest line
                // already accumulated. That is the opposite of the per-step
                // isolation the rest of this loop implements.
                failures.push(
                  `${step.tool}: output not written — ${err instanceof Error ? err.message : String(err)}`,
                );
              }
              // The machine-read summary beside it (`memlab_round_digest
              // ({format: "json"})` merges them); only beside a written report.
              if (written.some(w => w.tool === stem)) {
                const sidecarError = writeToolSidecar(
                  outDir,
                  step.tool,
                  stem,
                  text,
                  toolResultValue,
                );
                if (sidecarError != null) {
                  sidecarFailures.push(`${stem}.json: ${sidecarError}`);
                }
              }
              tracked.doneSteps = finished;

              const lifted = digestFor(step.tool, text, digest_rows, stem);
              const d =
                step.tool === 'memlab_round_audit'
                  ? freshAuditRows(run_dir, lifted)
                  : lifted;
              if (d.length > 0) {
                digestBlocks.push({
                  order: step.digestOrder ?? stepIndex,
                  lines: [`### ${stem}`, ...d, ''],
                });
              }
              tracked.partial.push({tool: stem, ms, digest: d});
              writePartial(tracked);
            }
          });

          // The audit runs first, before any tool has written the sidecar
          // index its baseline-detached check reads, so on a fresh round its
          // file says "not computed yet". Re-run it once the rest has run and
          // the sidecar writes, which are not awaited, have landed.
          const auditText = perToolText.get('memlab_round_audit');
          const auditEntry = getRegisteredTool('memlab_round_audit');
          if (
            auditText != null &&
            auditEntry != null &&
            /baseline detached\s*\|\s*not computed yet/.test(auditText)
          ) {
            try {
              await flushSidecarWrites();
              const args =
                auditEntry.shape != null
                  ? z.object(auditEntry.shape as never).parse({run_dir})
                  : {run_dir};
              const again = textOf(await auditEntry.handler(args, {}));
              perToolText.set('memlab_round_audit', again);
              fs.writeFileSync(
                path.join(outDir, 'memlab_round_audit.txt'),
                again,
                'utf8',
              );
            } catch {
              // The first audit's file stays; its row says to re-run it.
            }
          }

          // The one number every other number is read against, lifted out of
          // `artifact_budget` and put ABOVE the digest. A figure that has to
          // be found in section four is a figure that gets skipped, and then
          // a +44 MB app_delta hides behind a +1.5 MB post-GC total (or the
          // reverse).
          const appDeltaOf = (key: string): string | null => {
            const text = perToolText.get(key);
            if (text == null) return null;
            const m = /^\*\*app_delta:.*$/m.exec(text);
            return m ? m[0] : null;
          };
          // An A/B round has one per arm, and either alone misdescribes it.
          const appDeltaLine =
            ab == null
              ? appDeltaOf('memlab_artifact_budget')
              : abAppDeltaLine(
                  appDeltaOf('memlab_artifact_budget.off'),
                  appDeltaOf('memlab_artifact_budget.on'),
                  ab.off2 != null
                    ? appDeltaOf('memlab_artifact_budget.off2')
                    : undefined,
                );

          const slowest = slowestLine(tracked.timings);
          const lines: string[] = [
            batteryHeader(run_dir, profile),
            '',
            ...(skippedTools.length > 0 || refusedSkips.length > 0
              ? [
                  (skippedTools.length > 0
                    ? `_Skipped on request: ${skippedTools.map(t => `\`${t}\``).join(', ')}._ `
                    : '') +
                    (refusedSkips.length > 0
                      ? '_`memlab_load_snapshot` was not skipped: the single-snapshot tools need it._'
                      : ''),
                  '',
                ]
              : []),
            ...settleDrainHeadlines(perToolText).flatMap(l => [l, '']),
            ...(appDeltaLine != null
              ? [
                  appDeltaLine +
                    ' — the application-side change, and the number every other figure below is read against. ' +
                    'The post-GC total is not it: on one round app_delta was +44.2 MB while the total moved +1.5 MB.',
                  '',
                ]
              : []),
            `${manifest.paths.length} rungs at cycles [${manifest.cyclesPerRung.join(', ')}], ` +
              `${formatNumber(manifest.cycles)} cycles driven` +
              (manifest.combos.length > 0
                ? `, combos: ${manifest.combos.join(', ')}`
                : '') +
              '.',
            '',
            ...(() => {
              const ua = uaMemorySummary(manifest);
              if (ua != null) {
                return [
                  `UA memory, every realm (\`measureUserAgentSpecificMemory\`, from run.json): ${ua}. Workers and wasm are not in any page snapshot; this is where their growth shows.`,
                  '',
                ];
              }
              const workers = workerHeapSummary(manifest);
              return workers != null
                ? [
                    `Dedicated workers' JS heap (CDP, from run.json): ${workers}. No page snapshot holds a worker's heap; \`measureUserAgentSpecificMemory\` was not recorded, so wasm and the page's other realms are not covered.`,
                    '',
                  ]
                : [];
            })(),
            ...(optimizationReason != null
              ? [
                  `_Optimization scans (\`memlab_sparse_elements\`, \`memlab_duplicated_strings\`, \`memlab_duplicate_objects\`) added on the final rung, once per sweep: ${optimizationReason}._`,
                  '',
                ]
              : []),
            ...(lowDisk
              ? [
                  `> ⚠️ **Low disk: ${formatBytes(freeBytes)} free, against a ${formatBytes(ladderBytes)} ladder** (the tighter of the output volume and the temp volume a compressed rung expands into). ` +
                    'Below ~3x the ladder size a sweep is at risk of dying mid-round, and a lost round costs the lease that produced it. ' +
                    '`memlab_prune_run({run_dir, mode: "compress"})` on FINISHED rounds gzips their rungs ~5-10x and leaves them analysable.',
                  '',
                ]
              : sizeUnknown
                ? [
                    "> ⚠️ **Disk headroom not checked**: none of this round's rungs is a local file (a `manifold://` run), so their size is not knowable before the fetch. Watch free space yourself — a sweep that fills the disk mid-round loses the lease that produced it.",
                    '',
                  ]
                : []),
            `**${written.length} tool(s) run**, output written to \`${outDir}/\`` +
              (skipped > 0 ? `; ${skipped} skipped for budget` : '') +
              (failures.length > 0 ? `; ${failures.length} failed` : '') +
              '.' +
              (rungStats.parses + rungStats.reuses > 0
                ? ` Rungs: ${rungStats.parses} parsed, ${rungStats.reuses} reused from memory` +
                  (rungStats.evicted > 0
                    ? ` (${rungStats.evicted} dropped for room)`
                    : '') +
                  '.'
                : ''),
            ...(slowest != null ? [slowest] : []),
            '',
          ];

          if (manifest.caveats.length > 0) {
            const {fresh, repeated, since, repeatedIds} = splitRepeatedCaveats(
              run_dir,
              manifest.caveats,
            );
            if (fresh.length > 0) {
              lines.push('**Caveats recorded by the runner:**');
              for (const c of fresh) lines.push(`- \`#${caveatId(c)}\` ${c}`);
            }
            if (repeated > 0) {
              lines.push(
                `_${repeated} caveat(s) unchanged since \`${since}\`, an earlier round of this sweep (${repeatedIds.join(', ')}); all are in run.json \`caveats\`._`,
              );
            }
            lines.push('');
          }
          if (ab != null) {
            lines.push(
              `**A/B round** (\`${ab.prop ?? '?'}\`): each ladder step ran once per arm — \`.off\` on segment ${ab.off.segment}, \`.on\` on segment ${ab.on.segment}${ab.off2 != null ? `, \`.off2\` (OFF again) on segment ${ab.off2.segment}` : ''} — and the verdict per metric is \`memlab_ab_compare\`. The deep dive reads the ON arm's last rung.`,
              '',
            );
          } else if (manifest.splitAfterRung.length > 0) {
            lines.push(
              `> ⚠️ **LADDER SPLIT after rung ${manifest.splitAfterRung.join(', ')}** — rungs across that ` +
                'boundary are different V8 isolates and must not be compared. Analyze each segment on its own.' +
                (splitSegment != null
                  ? ` The ladder steps and the deep dive below ran on segment ${splitSegment.index} (rungs ${splitSegment.firstRung}-${splitSegment.lastRung}, the longest); pass \`segment\` to a tool for another.`
                  : ''),
              '',
            );
          }

          lines.push('## Digest', '');
          lines.push(
            digestBlocks.length > 0
              ? digestBlocks
                  .sort((a, b) => a.order - b.order)
                  .flatMap(b => b.lines)
                  .join('\n')
              : '_No digest lines matched; read the files below._',
          );
          lines.push('');

          if (failures.length > 0) {
            lines.push('## Failed steps', '');
            for (const f of failures) lines.push(`- ${f}`);
            lines.push('');
          }
          if (sidecarFailures.length > 0) {
            lines.push(
              `_${sidecarFailures.length} JSON sidecar(s) not written (their \`.txt\` reports were): ${sidecarFailures.slice(0, 3).join('; ')}._`,
              '',
            );
          }

          lines.push('## Files', '');
          for (const w of written.sort((a, b) => b.bytes - a.bytes)) {
            lines.push(
              `- \`${w.tool}.txt\` — ${formatNumber(w.bytes)} B, ${formatNumber(w.ms)} ms`,
            );
          }
          // The ladder can GROW under an overlapping battery. `wait_for_rungs`
          // exists to start while the runner is still driving, and the
          // per-step tools re-read `run.json` when they run — so a capture
          // completing mid-battery means later steps measured a longer
          // ladder than the header describes. Detected and stated rather
          // than silently mixed: the numbers are each correct, they are
          // just not all about the same round.
          try {
            const after = loadRunManifest(run_dir);
            const settleArrived =
              manifest.settleRungPath == null && after.settleRungPath != null;
            if (after.paths.length !== manifest.paths.length || settleArrived) {
              lines.push(
                '',
                `> ⚠️ **The ladder changed while this battery ran** — run.json listed ${formatNumber(manifest.paths.length)} rung(s) at the start and ${formatNumber(after.paths.length)} at the end. ` +
                  (settleArrived
                    ? 'A SETTLE rung also arrived after the plan was built, so `memlab_settle_check` was not run and the notes above may say this round has none — it does now. '
                    : '') +
                  'Every step reads the round when it runs, so later steps saw the longer ladder while the header and the census endpoints above describe the shorter one. ' +
                  'The steps are each internally consistent; they are not all about the same set of rungs. ' +
                  'Re-run once the round is finished for a single consistent set.',
              );
            }
          } catch {
            // The manifest became unreadable mid-run; the per-step output
            // already stands on its own and a failed re-read is not worth
            // discarding it for.
          }
          const suggestions = freshSuggestions(
            run_dir,
            nextCalls(run_dir, perToolText),
          );
          if (suggestions.length > 0) {
            lines.push('', '## Next', '');
            for (const sug of suggestions) lines.push(`- ${sug}`);
          }

          lines.push('');
          lines.push(
            `_Full output for any tool is at \`${outDir}/<tool>.txt\`. The digest above is fixed and ` +
              'small on purpose: a round should cost a bounded number of tokens to read, with the ' +
              'detail still on disk when a specific question needs it._',
          );

          return lines.join('\n');
        };

        // Claimed for the whole life of the run, released on every exit
        // path below.
        activeOutDirs.set(outKey, tracked.id);
        const release = (): void => {
          if (activeOutDirs.get(outKey) === tracked.id) {
            activeOutDirs.delete(outKey);
          }
        };
        // A WATCHDOG, because the release paths all depend on the run
        // settling. A step that hangs — a snapshot load wedged on a
        // network mount is the realistic one — never resolves and never
        // rejects, so the claim would be held for the life of the
        // process and every later battery on that round refused. The
        // timer is generous (well past any real battery) and unref'd so
        // it cannot by itself keep the process alive.
        const watchdog = setTimeout(() => {
          if (activeOutDirs.get(outKey) === tracked.id) {
            process.stderr.write(
              `[battery ${tracked.id}] still holding ${outDir} after ` +
                `${Math.round(RESERVATION_MAX_MS / 60000)} min; releasing the ` +
                'claim so another battery can use it. The run itself was not ' +
                'cancelled.\n',
            );
            activeOutDirs.delete(outKey);
          }
        }, RESERVATION_MAX_MS);
        if (typeof watchdog.unref === 'function') watchdog.unref();
        const finish = (): void => {
          clearTimeout(watchdog);
          release();
        };

        // Written LAST, so a shell or another session can wait on one file
        // instead of guessing from which `<tool>.txt` files exist (several
        // exist before the final step). A stale marker from an earlier run
        // into this directory is removed first, before any handle returns.
        const doneFile = path.join(outDir, 'battery.done.json');
        const reportFile = path.join(outDir, 'battery.md');
        fs.rmSync(doneFile, {force: true});
        // Written at step 0 too, so a reader can tell a battery that has
        // started from one that never ran before any step finishes.
        writePartial(tracked);
        const ledger: LedgerEntry = {
          id: tracked.id,
          kind: 'battery',
          tool: 'memlab_analysis_battery',
          pid: process.pid,
          started_at: new Date(tracked.startedAt).toISOString(),
          status: 'running',
          out_dir: outDir,
        };
        const mark = (status: 'done' | 'failed', error?: string): void => {
          const finishedAt = Date.now();
          if (runAsync === true) {
            writeLedger({
              ...ledger,
              status: status === 'done' ? 'done' : 'error',
              finished_at: new Date(finishedAt).toISOString(),
            });
          }
          try {
            fs.writeFileSync(
              doneFile,
              JSON.stringify(
                {
                  status,
                  // In an isolated child, the parent's handle id.
                  battery_id: process.env[PARENT_BATTERY_ENV] ?? tracked.id,
                  ...(process.env[PARENT_BATTERY_ENV] != null
                    ? {child_battery_id: tracked.id}
                    : {}),
                  run_dir,
                  profile,
                  out_dir: outDir,
                  started_at: new Date(tracked.startedAt).toISOString(),
                  finished_at: new Date(finishedAt).toISOString(),
                  elapsed_s: Math.round(
                    (finishedAt - tracked.startedAt) / 1000,
                  ),
                  // Null when the report could not be written; `error` says why.
                  report:
                    status === 'done' && error == null ? reportFile : null,
                  error: error ?? null,
                  timings: tracked.timings,
                },
                null,
                2,
              ),
            );
          } catch (err: unknown) {
            process.stderr.write(
              `[battery ${tracked.id}] could not write ${doneFile}: ${String(err)}\n`,
            );
          }
        };
        const executeAndMark = async (): Promise<string> => {
          try {
            const text = await execute();
            let writeError: string | undefined;
            try {
              fs.writeFileSync(reportFile, text, 'utf8');
            } catch (err: unknown) {
              // The run finished; only the file is missing. The report is
              // still returned to the caller.
              writeError = `could not write ${reportFile}: ${String(err)}`;
            }
            mark('done', writeError);
            try {
              refreshIndexedRound(run_dir);
            } catch (err: unknown) {
              process.stderr.write(
                `[battery ${tracked.id}] could not refresh the round index: ${String(err)}\n`,
              );
            }
            return text;
          } catch (err: unknown) {
            mark('failed', err instanceof Error ? err.message : String(err));
            throw err;
          }
        };

        // Synchronous by default: a short battery answered inline is simpler
        // than a handle nobody has to poll.
        if (runAsync !== true) {
          try {
            return toolResult(await executeAndMark());
          } finally {
            finish();
          }
        }

        // Guarded, so the reservation cannot outlive the attempt. If
        // `trackBattery` throws here the handler unwinds before the
        // completion callbacks are attached, and the claim on this
        // directory would then be held by nothing for the life of the
        // process — every later battery on the same round refused with a
        // battery id that does not exist.
        try {
          trackBattery(tracked);
          writeLedger(ledger);
        } catch (e) {
          finish();
          throw e;
        }
        const isolated =
          !isIsolatedChild() &&
          (isolate ?? process.env.MEMLAB_BATTERY_ISOLATE !== '0');
        const work = isolated
          ? runIsolated(tracked, ledger, {
              run_dir,
              out_dir: outDir,
              profile,
              timeout_ms,
              digest_rows,
              skip,
              probes,
              trace_top,
            })
          : executeAndMark();
        void work.then(
          text => {
            tracked.result = text;
            tracked.finishedAt = Date.now();
            tracked.currentTool = null;
            finish();
          },
          err => {
            const message = err instanceof Error ? err.message : String(err);
            // To stderr as well as to the handle. The handle is in-memory
            // and only ever read by a `memlab_battery_status` call that may
            // never come — the caller moved on, or the run was evicted — and
            // then the sole record of why a detached run died is gone. Every
            // per-step line already streams here, so the terminal failure
            // belongs in the same place.
            process.stderr.write(
              `[battery ${tracked.id}] FAILED: ${message}\n`,
            );
            tracked.error = message;
            tracked.finishedAt = Date.now();
            tracked.currentTool = null;
            finish();
          },
        );
        return toolResult(
          [
            `## Battery started — \`${tracked.id}\``,
            '',
            `\`${path.basename(run_dir.replace(/\/$/, ''))}\` (${profile}), ${plan.length} tool(s), writing to \`${outDir}/\`.`,
            '',
            `Wait on it with \`memlab_battery_status({battery_id: "${tracked.id}", wait_ms: ${MAX_STATUS_WAIT_MS}})\`, or from a shell on \`${doneFile}\`, which is written last. The full report comes back from that call once it finishes; per-tool output lands in \`${outDir}/<tool>.txt\` as each step completes, so a specific question can be answered before the whole battery is done.`,
            '',
            '_A standard battery is 7-10 minutes. Started this way it does not occupy the tool timeout, so there is no backgrounding and no interleaved completion notification — but nothing polls on your behalf either._',
          ].join('\n'),
        );
      } catch (e: unknown) {
        return errorResult(e);
      }
    },
  );

  server.tool(
    'memlab_battery_status',
    'Report on a battery started with `memlab_analysis_battery({async: true})`, and return its full report once it has finished. With no `battery_id`, lists the batteries this server knows about.',
    {
      battery_id: z
        .string()
        .optional()
        .describe(
          'The id returned by `memlab_analysis_battery({async: true})`. Omit to list every tracked battery.',
        ),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(MAX_STATUS_WAIT_MS)
        .optional()
        .describe(
          `Wait up to this long for a running battery to finish before answering, instead of returning RUNNING at once. Capped at ${MAX_STATUS_WAIT_MS} so the call stays under the client tool timeout; a larger value is read as the cap. Returns as soon as it finishes. Without \`battery_id\`, waits on the one running battery (if exactly one is).`,
        ),
    },
    async ({battery_id: requested, wait_ms}) => {
      // `wait_ms` with no id means the one running battery, rather than a
      // listing that returns at once and ignores the wait.
      const running = [...batteries.values()].filter(b => b.finishedAt == null);
      const battery_id =
        requested != null && requested !== ''
          ? requested
          : wait_ms != null && wait_ms > 0 && running.length === 1
            ? running[0].id
            : undefined;
      if (battery_id == null || battery_id === '') {
        const all = [...batteries.values()];
        if (all.length === 0) {
          return toolResult(
            'No battery has been started with `async: true` in this server process. `memlab_analysis_battery({run_dir, async: true})` starts one.',
          );
        }
        return toolResult(
          [
            `## Batteries (${all.length})`,
            '',
            ...all.map(
              b =>
                `- \`${b.id}\` — ${path.basename(b.runDir.replace(/\/$/, ''))} (${b.profile}), ` +
                (b.finishedAt != null
                  ? `${b.error != null ? 'FAILED' : 'done'} in ${formatNumber(Math.round((b.finishedAt - b.startedAt) / 1000))}s`
                  : `running, step ${b.doneSteps}/${b.totalSteps}${b.currentTool != null ? ` (${b.currentTool})` : ''}`),
            ),
          ].join('\n'),
        );
      }
      const run = batteries.get(battery_id);
      if (run == null) {
        // A restarted server loses the map, and that is the likeliest cause —
        // say so, and name the directory the work would have landed in, since
        // the per-tool files survive the process that wrote them.
        const dropped = evicted.get(battery_id);
        if (dropped != null) {
          // The evicted run kept running, and the closure that finishes it
          // writes onto the object we are holding — so if it has since
          // completed, the report is right here. Reporting EVICTED and
          // pointing at the files while the full text sits in memory is a
          // worse answer than simply returning it.
          if (dropped.finishedAt != null && dropped.result != null) {
            return toolResult(
              `_(This battery's handle had been evicted to bound the tracking map — more than ${MAX_TRACKED_BATTERIES} were started — but the run completed and its report was still in memory.)_\n\n${dropped.result}`,
            );
          }
          return errorResult(
            new Error(
              `Battery \`${battery_id}\` ran in this process but its handle was EVICTED — more than ${MAX_TRACKED_BATTERIES} batteries were started and the oldest still-running handles are dropped to bound the map. ` +
                `${dropped.error != null ? `It then FAILED: ${dropped.error}. ` : 'It is still running or was interrupted. '}` +
                `Its per-tool output is in \`${dropped.outDir}/\`; only the pollable report is gone. ` +
                'Start fewer concurrent batteries, or read the files directly.',
            ),
          );
        }
        const entry = readLedger(battery_id);
        if (entry != null && entry.kind === 'battery') {
          const answer = describeForeignEntry(
            batteryEntryFromDisk(entry),
            readBatteryReport,
          );
          return answer.isError
            ? errorResult(new Error(answer.text))
            : toolResult(answer.text);
        }
        return errorResult(
          new Error(
            `No battery \`${battery_id}\` in this server process. ` +
              'A server restart drops the handle (the per-tool `.txt` files on disk survive it). ' +
              '`memlab_battery_status()` with no id lists what IS tracked.',
          ),
        );
      }
      if (wait_ms != null && wait_ms > 0) {
        const until = Date.now() + Math.min(wait_ms, MAX_STATUS_WAIT_MS);
        while (run.finishedAt == null && Date.now() < until) {
          await new Promise(r =>
            setTimeout(r, Math.min(500, Math.max(0, until - Date.now()))),
          );
        }
      }
      const elapsed = Math.round(
        ((run.finishedAt ?? Date.now()) - run.startedAt) / 1000,
      );
      if (run.finishedAt == null) {
        return toolResult(
          `## \`${run.id}\` — RUNNING (${formatNumber(elapsed)}s)\n\n` +
            // PROCESSED, not "done". The counter advances once per plan
            // entry so the progress line cannot go backwards, which means it
            // also counts a step that was skipped for budget or was not
            // registered in this build — neither of which produced output.
            // Calling those "done" overstates what is on disk.
            `${run.doneSteps}/${run.totalSteps} step(s) processed` +
            (run.currentTool != null
              ? `, now running \`${run.currentTool}\``
              : '') +
            `. Output so far is in \`${run.outDir}/\`.\n\n` +
            partialDigestText(run) +
            `_Status as of ${statusTime()}; a reply that arrives late is stale, so call again. Pass \`wait_ms\` (up to ${MAX_STATUS_WAIT_MS}) to wait for it, or watch \`${path.join(run.outDir, 'battery.done.json')}\`, which is written last (\`${PARTIAL_FILE}\` holds the digest of each step as it finishes). Each completed tool has already written its full output to disk._`,
        );
      }
      if (run.error != null) {
        return errorResult(
          new Error(
            `Battery \`${run.id}\` FAILED after ${formatNumber(elapsed)}s: ${run.error}\n\n` +
              `${run.doneSteps}/${run.totalSteps} step(s) had been processed; whatever produced output is in ${run.outDir}/.`,
          ),
        );
      }
      return toolResult(
        `_Battery \`${run.id}\` finished in ${formatNumber(elapsed)}s._\n\n${run.result ?? ''}`,
      );
    },
  );
}

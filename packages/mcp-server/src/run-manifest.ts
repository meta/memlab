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
 * Read a leak-hunt round's `run.json` and hand every ladder tool the same
 * x-axis.
 *
 * Every trend tool needs three things that already exist in the manifest the
 * hunt runner writes: the ordered rung paths, the cumulative cycle count at each
 * rung, and the total cycles driven. Until now each caller re-derived them by
 * hand, and the natural way to do that is wrong.
 *
 * A rung is placed on a SCHEDULE — on cycle intervals, time intervals, or the
 * session deadline — so a real four-rung ladder is spaced like
 * `[0, 200, 375, 450]`, not `[0, 150, 300, 450]`. A measured session computed
 * the axis as `i * total / (n - 1)`, passed the round's TARGET cycle count
 * (600) instead of the count actually driven (450), and every per-cycle rate in
 * that analysis was wrong by up to 33% with a linear fit against the wrong
 * x-axis. Nothing in the output looked different: the tables render identically
 * whether the axis is right or wrong, which is the whole problem.
 *
 * So the axis is read from the manifest rather than reconstructed, and when a
 * caller does supply paths by hand the cycle counts are recovered from the
 * `rung_NN_cNNN.heapsnapshot` filenames before falling back to even spacing.
 * Whichever route was taken is stated in the report, because a reader cannot
 * otherwise tell an assumed axis from a measured one.
 */

import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {scaffoldOn} from './harness-profile.js';
import {snapshotExists} from './snapshot-index.js';

/** How the per-rung cycle axis was obtained, for disclosure in the report. */
export type CycleAxisSource =
  | 'manifest' // read from run.json — exact
  | 'caller' // caller passed cycles_per_rung explicitly
  | 'filenames' // parsed from rung_NN_cNNN.heapsnapshot
  | 'assumed-even' // no better information; evenly spaced
  | 'none'; // no cycle information at all; x-axis is rung index

export interface SettleIdle {
  mode: 'auto' | 'fixed' | null;
  idleMinutes: number | null;
  stoppedQuiet: boolean;
  /** Post-GC heap readings, seconds into the idle. */
  curve: Array<{tS: number; heapMB: number}>;
}

function parseRunaway(samples: unknown): string | null {
  const runaway = (samples as {runaway?: {detail?: unknown} | null} | null)
    ?.runaway;
  return runaway != null && typeof runaway.detail === 'string'
    ? runaway.detail
    : null;
}

function parseSettleIdle(
  settle: Record<string, unknown> | null | undefined,
  curveRaw: unknown,
): SettleIdle | null {
  if (settle == null) {
    return null;
  }
  const curve = Array.isArray(curveRaw)
    ? curveRaw.flatMap((p: unknown) => {
        const point = p as {t_s?: unknown; heap_mb?: unknown} | null;
        return point != null &&
          typeof point.t_s === 'number' &&
          typeof point.heap_mb === 'number'
          ? [{tS: point.t_s, heapMB: point.heap_mb}]
          : [];
      })
    : [];
  return {
    mode:
      settle.mode === 'auto' || settle.mode === 'fixed' ? settle.mode : null,
    idleMinutes:
      typeof settle.idle_minutes === 'number' ? settle.idle_minutes : null,
    stoppedQuiet: settle.stopped_quiet === true,
    curve,
  };
}

export interface RunManifest {
  /** Ordered rung snapshot paths, oldest first. */
  paths: string[];
  /** Cumulative cycles driven at each rung. Same length as `paths`. */
  cyclesPerRung: number[];
  /** Total cycles actually driven (`totals.cycles`), not the target. */
  cycles: number;
  /** Wall-clock seconds the ladder spans, when the manifest records it. */
  wallClockSeconds: number | null;
  /** Wall clock at each rung, so a SEGMENT can report its own span. */
  elapsedPerRung: Array<number | null>;
  /**
   * `performance.measureUserAgentSpecificMemory()` at each rung, in MB: every
   * realm, and the dedicated-worker share. Null where the runner recorded none
   * (the page is not cross-origin isolated). A page snapshot holds neither
   * the workers nor wasm memory, so this is where their growth shows.
   */
  uaMemoryPerRung: Array<{totalMb: number; workersMb: number} | null>;
  /**
   * The dedicated workers' JS heap at each rung, in MB, as the runner read it
   * over CDP. Recorded whether or not the page is cross-origin isolated; null
   * where the rung lists no worker.
   */
  workerHeapPerRung: Array<number | null>;
  /** Rung indices after which the runner detected a ladder split. */
  splitAfterRung: number[];
  /** Caveats the runner recorded, verbatim. */
  caveats: string[];
  /**
   * Observations the runner could not settle on its own.
   *
   * The flatness check is the motivating case: it is computed from the post-GC
   * TOTAL, which the skill explicitly says not to judge a round by, so shipping
   * it as a caveat made ~18 of 20 rounds in one sweep carry a note that
   * app_delta then contradicted. These are carried separately so an analysis
   * can resolve them instead of quoting them.
   */
  provisionalNotes: string[];
  /** Combos driven, for the report header. */
  combos: string[];
  /**
   * Path of the SETTLE rung, when the round captured one.
   *
   * Null means the round cannot distinguish retention from in-flight backlog —
   * which is a property of the round, not a missing field, so every consumer
   * should say UNSETTLED rather than quietly analysing the ladder alone.
   */
  settleRungPath: string | null;
  /**
   * The settle rung was captured on a new document (the page reloaded after
   * the last driven rung): both `performance.timeOrigin` values. Its heap is
   * not the ladder's, so no reclaim can be read from it. Null otherwise.
   */
  settleNewDocument: SettleNewDocument | null;
  /**
   * Every settle rung of the run with the driven rung it followed: the run's
   * own (`settle_rung`) and, in an A/B round, each arm's (`ab.<arm>.settle_rung`,
   * or `rung_98_settle_off` on disk). A split run settles each isolate on its
   * own, and a segment is adjudicated only against a settle rung inside it.
   */
  settleRungs: Array<{
    path: string;
    afterRung: number | null;
    arm: string | null;
    /**
     * For the round's own settle rung (`arm` null) of an A/B round: the arm
     * whose `ab.<arm>.rungs` hold `afterRung`, i.e. the arm it settled.
     */
    inArm?: string | null;
  }>;
  /**
   * How the settle idle ran: its length, whether `auto` stopped early because
   * post-GC heap went quiet, and the post-GC readings taken during it. Null
   * when the round has no settle rung or predates these fields.
   */
  settleIdle: SettleIdle | null;
  /**
   * The runner's RUNAWAY detail (`samples.runaway.detail`): the sampled heap
   * passed `--runaway-mb` over the baseline and driving stopped. Null otherwise.
   */
  runaway: string | null;
  /** run.json `families_file`: the app's known-families file, if any. */
  familiesFile: string | null;
  /** run.json `dev_roots`: node-name regexes of the app's dev-only objects. */
  devRoots: string[];
  /**
   * Milliseconds since navigation at the moment the BASELINE rung was taken.
   *
   * A proxy for how saturated the V8 isolate already was. It belongs in the
   * manifest because the same driven surface measured +281.8 selector-cache
   * nodes/cycle on a freshly loaded page and +106.5 on one already driven for
   * hundreds of cycles — a 2.6x spread with no code difference. Comparing two
   * rounds' rates without it compares two different experiments.
   */
  isolateAgeMsAtBaseline: number | null;
  /**
   * Counts of what the driven account contained (`environment.content`, e.g.
   * `{chats: 89, mounted_rows: 21}`), as the runner measured them. Per-instance
   * rates scale with these: two accounts measured +4.000 and +16.000 per sweep
   * for the same leak because one mounted four times as many rows.
   */
  content: Record<string, number> | null;
  /** Viewport the round was driven at, e.g. "1920x1080". */
  viewport: string | null;
  /**
   * Known accumulators the app preset says should grow with interaction
   * (run.json `positive_controls`), so a round can prove its probes see one.
   */
  positiveControls: PositiveControl[];
  /** run.json `positive_controls` entries dropped as malformed (bad kind, …). */
  droppedPositiveControls: number;
  /**
   * Landed count per driven step (run.json `steps`), or null when the runner
   * recorded none.
   */
  stepsLanded: Record<string, number> | null;
}

export interface PositiveControl {
  name: string;
  /** Edge (property or closure variable) that binds the collection. */
  edge: string;
  /** `map-size`: entries of the Map/Set/Array; `modulesMap-prefix`: registry keys starting with `prefix`. */
  kind: 'map-size' | 'modulesMap-prefix';
  prefix?: string;
  /**
   * Step names (a `*` matches any run of characters) that exercise the
   * control. A round where none of them landed cannot grow it.
   */
  requiresStep: string[];
  /**
   * `map-size` only: own property names every value of the collection has.
   * Resolves the collection by shape when no edge is named `edge` (a minified
   * build mangles the variable that binds it).
   */
  valueKeys: string[];
}

/** `rung_02_c375.heapsnapshot` -> 375. */
export function cyclesFromFilename(p: string): number | null {
  const m = /rung_\d+_c(\d+)\b/i.exec(path.basename(p));
  return m ? Number(m[1]) : null;
}

/**
 * Is this the settle rung the runner appends after the last driven rung?
 *
 * It is named `rung_99_settle` rather than `rung_NN_cNNN`, so it carries no
 * cycle count — and no cycles are driven during the settle, so its true
 * position on the cycle axis is the same as the rung before it.
 */
export function isSettleRungFilename(p: string): boolean {
  return /rung_\d+_settle\b/i.test(path.basename(p));
}

/**
 * The cycle count a settle rung sits at: the last DRIVEN rung before it.
 *
 * Walking back one position is not enough. A round that settles, drives no
 * further and settles again — or a hand-supplied list that repeats the settle —
 * puts a settle rung immediately before a settle rung, and reading a cycle
 * count off THAT name returns null, which drops the whole ladder back to
 * `assumed-even`: the exact failure this function exists to prevent, moved one
 * rung along.
 */
function cyclesFromPrecedingDrivenRung(
  paths: readonly string[],
  index: number,
): number | null {
  for (let i = index - 1; i >= 0; i--) {
    if (isSettleRungFilename(paths[i])) continue;
    // Keep going past a driven rung whose name does not parse. Returning its
    // null gave up while an earlier rung still carried a usable count, and one
    // null drops the WHOLE ladder to `assumed-even`.
    const c = cyclesFromFilename(paths[i]);
    if (c != null) return c;
  }
  return null;
}

/**
 * Recover the cycle axis for a hand-supplied path list.
 *
 * Returns `assumed-even` only when the filenames carry no cycle counts, and
 * says so, rather than quietly producing a plausible-looking axis.
 */
export function deriveCycleAxis(
  paths: string[],
  cyclesPerRung: number[] | undefined,
  cycles: number | undefined,
): {axis: number[] | null; source: CycleAxisSource} {
  if (cyclesPerRung != null && cyclesPerRung.length === paths.length) {
    return {axis: cyclesPerRung, source: 'caller'};
  }
  // A `ladder:<name>` reference (see tools/ladder.ts) is ONE raw entry that
  // expands to every rung later, so the count here is not the rung count and a
  // mismatch against it proves nothing — rejecting on it made the documented
  // `paths: ["ladder:x"]` + `cycles_per_rung` call unusable. Hand the axis back
  // and let the caller check it against the RESOLVED rungs, which is the only
  // place the comparison means anything (ladder-probe.ts does exactly that).
  if (
    cyclesPerRung != null &&
    paths.length === 1 &&
    paths[0].startsWith('ladder:')
  ) {
    return {axis: cyclesPerRung, source: 'caller'};
  }
  // A caller-supplied axis of the WRONG length used to fall through silently to
  // filenames or even spacing, discarding a measured axis without a word.
  if (cyclesPerRung != null && cyclesPerRung.length !== paths.length) {
    throw new Error(
      `cycles_per_rung has ${cyclesPerRung.length} entries but ${paths.length} ` +
        `rung(s) were resolved, so it cannot be the axis for them. Pass one entry ` +
        `per resolved rung, or drop it and let the axis come from \`run_dir\` / the ` +
        `filenames. (A "ladder:<name>" reference expands to several rungs, so count ` +
        `the rungs it resolves to, not the arguments you passed.)`,
    );
  }
  // The settle rung is named `rung_99_settle`, not `rung_NN_cNNN`, so it has no
  // cycle count in its name. It sits at the SAME cycle count as the rung before
  // it, because the settle drives nothing — it only idles and forces GC.
  //
  // Filling it in matters far more than it looks. The runner appends a settle
  // rung to every round by default, so the natural
  // `paths: [rung_00_c0 … rung_03_c150, rung_99_settle]` call used to fail the
  // "every filename parsed" test on that one entry and fall all the way through
  // to `assumed-even`. Measured on a real ladder: the assumed axis reported
  // `+2.135/cycle, r2 = 0.9424, "episodic"` where the true axis gives
  // `+2.000/cycle, r2 = 1.0000, LINEAR` — a wrong rate AND a different verdict,
  // on a round that became a filed finding.
  const fromNames = paths.map((p, i) =>
    isSettleRungFilename(p)
      ? cyclesFromPrecedingDrivenRung(paths, i)
      : cyclesFromFilename(p),
  );
  if (fromNames.every(v => v != null)) {
    const axis = fromNames as number[];
    // Only trust filenames if they are non-decreasing; a shuffled list would
    // otherwise produce a fit against a scrambled x-axis.
    const monotonic = axis.every((v, i) => i === 0 || v >= axis[i - 1]);
    if (monotonic) return {axis, source: 'filenames'};
  }
  if (cycles != null && paths.length > 1) {
    // A settle rung is not a driven rung, so it must not consume a slot in the
    // even spread — placing it at max cycles put it somewhere the filenames
    // branch would never put it, so the two branches disagreed about where the
    // same rung sat. Spread over the DRIVEN rungs and pin each settle to the
    // one before it.
    const drivenCount = paths.filter(p => !isSettleRungFilename(p)).length;
    // Fewer than two driven rungs cannot be spread over anything. Emitting an
    // all-zero axis and calling it `assumed-even` announced a spacing that was
    // not assumed so much as absent; `none` is the honest answer and stops the
    // probe fitting against it.
    if (drivenCount < 2) return {axis: null, source: 'none'};
    const step = cycles / (drivenCount - 1);
    const axis: number[] = [];
    let driven = 0;
    for (const p of paths) {
      if (isSettleRungFilename(p)) {
        axis.push(axis.length > 0 ? axis[axis.length - 1] : 0);
        continue;
      }
      axis.push(Math.round(driven * step));
      driven++;
    }
    return {axis, source: 'assumed-even'};
  }
  return {axis: null, source: 'none'};
}

/** One line for the report, so an assumed axis is never mistaken for a measured one. */
export function describeCycleAxis(
  source: CycleAxisSource,
  axis: number[] | null,
): string {
  const shown = axis ? `[${axis.join(', ')}]` : 'rung index';
  switch (source) {
    case 'manifest':
      return `_Cycle axis ${shown} read from run.json (exact)._`;
    case 'caller':
      return `_Cycle axis ${shown} as supplied._`;
    case 'filenames':
      return `_Cycle axis ${shown} parsed from rung filenames._`;
    case 'assumed-even':
      return (
        `_Cycle axis ${shown} **ASSUMED EVENLY SPACED** — the hunt runner places rungs on a ` +
        `schedule, so a real ladder usually is not. Pass \`run_dir\` (or \`cycles_per_rung\`) ` +
        `for the measured axis; every per-cycle rate below is wrong if the real spacing differs._`
      );
    default:
      return '_No cycle information; rates are per rung, not per cycle._';
  }
}

/**
 * The build a run.json `served_revisions` entry names: its `client_revision`
 * (what a CDN-served tier actually ran) when present, else its `rev` (the
 * checkout's revision). Null when it names neither.
 */
export function servedRevisionOf(entry: unknown): string | null {
  const o = entry as {rev?: unknown; client_revision?: unknown} | null;
  if (o == null || typeof o !== 'object') return null;
  const client = o.client_revision;
  if (typeof client === 'number' && Number.isFinite(client)) {
    return String(client);
  }
  if (typeof client === 'string' && client.trim() !== '') return client.trim();
  return typeof o.rev === 'string' && o.rev !== '' ? o.rev : null;
}

/** Whether a `served_revisions` entry names a `client_revision`. */
export function hasClientRevision(entry: unknown): boolean {
  const c = (entry as {client_revision?: unknown} | null)?.client_revision;
  return (
    (typeof c === 'number' && Number.isFinite(c)) ||
    (typeof c === 'string' && c.trim() !== '')
  );
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter(x => typeof x === 'string') : [];
}

/**
 * Load `run.json` from a hunt output directory (or a direct path to the file).
 *
 * Throws with an actionable message rather than returning a partial manifest —
 * a half-read manifest would reintroduce exactly the silent-wrong-axis problem
 * this module exists to remove.
 */
function uaMemoryOf(
  offHeap: unknown,
): {totalMb: number; workersMb: number} | null {
  const o = offHeap as Record<string, unknown> | null | undefined;
  if (o == null || typeof o.uasm_total_mb !== 'number') return null;
  const byScope = numericRecord(o.uasm_by_scope_mb) ?? {};
  const workersMb = Object.entries(byScope)
    .filter(([scope]) => scope.includes('Worker'))
    .reduce((sum, [, mb]) => sum + mb, 0);
  return {totalMb: o.uasm_total_mb, workersMb};
}

/** Summed `used_mb` of a rung's `workers` entries, or null when it lists none. */
export function workerHeapOf(workers: unknown): number | null {
  if (!Array.isArray(workers)) return null;
  const used = workers
    .map(w => (w as Record<string, unknown> | null)?.used_mb)
    .filter((mb): mb is number => typeof mb === 'number');
  return used.length > 0 ? used.reduce((a, b) => a + b, 0) : null;
}

/** File name of an A/B round's OFF-arm settle rung, captured before the reload. */
export const OFF_SETTLE_RUNG_BASENAME = 'rung_98_settle_off.heapsnapshot';

function collectSettleRungs(
  raw: Record<string, unknown>,
  file: string,
): RunManifest['settleRungs'] {
  const out: RunManifest['settleRungs'] = [];
  const take = (v: unknown, arm: string | null): void => {
    const o = v as {path?: unknown; after_rung_index?: unknown} | null;
    if (o == null || typeof o.path !== 'string') return;
    out.push({
      path: o.path,
      afterRung:
        typeof o.after_rung_index === 'number' ? o.after_rung_index : null,
      arm,
    });
  };
  take(raw.settle_rung, null);
  const ab = raw.ab as Record<string, unknown> | undefined;
  const own = out[0];
  if (own?.afterRung != null && ab != null) {
    own.inArm =
      ['off', 'on', 'off2'].find(arm => {
        const rungs = (ab[arm] as {rungs?: unknown} | null | undefined)?.rungs;
        return Array.isArray(rungs) && rungs.includes(own.afterRung);
      }) ?? null;
  }
  for (const arm of ['off', 'on', 'off2']) {
    take((ab?.[arm] as Record<string, unknown> | undefined)?.settle_rung, arm);
  }
  if (ab != null && !out.some(r => r.arm === 'off')) {
    const dir = path.dirname(file);
    for (const candidate of [
      path.join(dir, 'snapshots', OFF_SETTLE_RUNG_BASENAME),
      path.join(dir, OFF_SETTLE_RUNG_BASENAME),
    ]) {
      if (snapshotExists(candidate)) {
        out.push({path: candidate, afterRung: null, arm: 'off'});
        break;
      }
    }
  }
  return out;
}

/**
 * The settle rung that belongs to `segment`, or why there is none.
 *
 * In a run that reloaded mid-ladder the round's settle rung was captured in
 * the LAST isolate. Scoring an earlier segment against it compares two
 * different heaps and reported "11 HELD / 3 DRAINED" for an A/B's OFF arm whose
 * own isolate was never settled.
 */
export interface SettleNewDocument {
  time_origin_last_rung: number;
  time_origin_settle: number;
}

/** run.json `settle_rung.new_document`, when the runner set it. */
export function settleNewDocumentOf(
  settleRung: unknown,
): SettleNewDocument | null {
  const nd = (settleRung as {new_document?: unknown} | null | undefined)
    ?.new_document as Record<string, unknown> | null | undefined;
  if (nd == null || typeof nd !== 'object') return null;
  const a = nd.time_origin_last_rung;
  const b = nd.time_origin_settle;
  return typeof a === 'number' && typeof b === 'number'
    ? {time_origin_last_rung: a, time_origin_settle: b}
    : null;
}

/** What every report says in place of a reclaim figure. */
export function settleNewDocumentNote(nd: SettleNewDocument): string {
  return `settle rung is a new document (the page reloaded after the last driven rung: time origin ${new Date(nd.time_origin_last_rung).toISOString()} → ${new Date(nd.time_origin_settle).toISOString()}); reclaim not measured`;
}

export function settleRungForSegment(
  manifest: RunManifest,
  segment: LadderSegment | null,
  segmentCount: number,
): {path: string | null; note: string | null} {
  if (segment == null || segmentCount <= 1) {
    return {path: manifest.settleRungPath, note: null};
  }
  const isLast = segment.index === segmentCount - 1;
  const inside = manifest.settleRungs.find(r =>
    r.afterRung != null
      ? r.afterRung >= segment.firstRung && r.afterRung <= segment.lastRung
      : r.arm === 'off'
        ? segment.index === 0
        : r.arm === 'on' && segmentCount > 2
          ? segment.index === 1
          : isLast,
  );
  if (inside != null) return {path: inside.path, note: null};
  const where =
    manifest.settleRungs.length === 0
      ? 'the round captured no settle rung'
      : manifest.settleRungs.some(
            r => r.afterRung != null && r.afterRung > segment.lastRung,
          )
        ? "the round's settle rung was captured in a later segment's isolate, after a reload"
        : "the round's settle rungs belong to other segments' isolates";
  return {
    path: null,
    note: `segment ${segment.index} (rungs ${segment.firstRung}-${segment.lastRung}) has no settle rung of its own, so it is NOT adjudicated: ${where}.`,
  };
}

/**
 * The last rung of every A/B arm but the final one. Each arm re-runs its own
 * baseline under other flag values, often after a reload the runner did not
 * detect, so no ladder may span two arms.
 */
export function abArmCuts(ab: unknown): number[] {
  if (ab == null || typeof ab !== 'object') return [];
  const arms = ab as Record<string, {rungs?: unknown} | null | undefined>;
  const ends = (['off', 'on', 'off2'] as const)
    .map(name => arms[name]?.rungs)
    .filter((r): r is unknown[] => Array.isArray(r) && r.length > 0)
    .map(r => Math.max(...r.filter((n): n is number => typeof n === 'number')))
    .filter(Number.isFinite);
  return ends.slice(0, -1);
}

let lastRunJson: string | null = null;

/** The run.json this server read most recently, for defaults from the round. */
export function lastRunJsonRead(): string | null {
  return lastRunJson;
}

/**
 * Record a round's run.json (`runDir` or the file itself) as the one this
 * server read last, when it exists. Every call given a `run_dir` or `round`
 * records it, whether its tool reads the file through
 * {@link loadRunManifest} or on its own.
 */
export function noteRunJsonRead(runDir: string): void {
  const file = runDir.endsWith('.json')
    ? runDir
    : path.join(runDir, 'run.json');
  if (fs.existsSync(file)) lastRunJson = path.resolve(file);
}

export function loadRunManifest(runDir: string): RunManifest {
  const file = runDir.endsWith('.json')
    ? runDir
    : path.join(runDir, 'run.json');
  noteRunJsonRead(file);
  if (!fs.existsSync(file)) {
    throw new Error(
      `no run.json at ${file}. Pass the hunt's output directory (the one holding run.json and snapshots/), or supply paths + cycles_per_rung by hand.`,
    );
  }

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (e: unknown) {
    throw new Error(`run.json at ${file} is not valid JSON: ${String(e)}`);
  }

  const settleRaw = raw.settle_rung as {path?: unknown} | null | undefined;
  const settleRungPath =
    settleRaw != null && typeof settleRaw.path === 'string'
      ? settleRaw.path
      : null;
  const settleRungs = collectSettleRungs(raw, file);

  const ageRaw = raw.isolate_age_at_baseline as
    {ms_since_navigation?: unknown} | null | undefined;
  const isolateAgeMs =
    ageRaw != null && typeof ageRaw.ms_since_navigation === 'number'
      ? ageRaw.ms_since_navigation
      : null;

  const rungs = Array.isArray(raw.rungs) ? raw.rungs : [];
  if (rungs.length === 0) {
    throw new Error(
      `run.json at ${file} lists no rungs. The round captured no ladder; there is nothing to analyze.`,
    );
  }

  const paths: string[] = [];
  const cyclesPerRung: number[] = [];
  const elapsedPerRung: Array<number | null> = [];
  const uaMemoryPerRung: RunManifest['uaMemoryPerRung'] = [];
  const workerHeapPerRung: Array<number | null> = [];
  for (const r of rungs as Array<Record<string, unknown>>) {
    if (typeof r.path !== 'string') {
      throw new Error(
        `run.json rung entry has no string \`path\`: ${JSON.stringify(r)}`,
      );
    }
    paths.push(r.path);
    cyclesPerRung.push(typeof r.cycles === 'number' ? r.cycles : NaN);
    elapsedPerRung.push(typeof r.elapsed_s === 'number' ? r.elapsed_s : null);
    uaMemoryPerRung.push(uaMemoryOf(r.off_heap));
    workerHeapPerRung.push(workerHeapOf(r.workers));
  }

  // A rung without a recorded cycle count would poison the fit silently.
  if (cyclesPerRung.some(Number.isNaN)) {
    throw new Error(
      `run.json at ${file} has a rung with no numeric \`cycles\`; cannot build a cycle axis.`,
    );
  }

  const totals = (raw.totals ?? {}) as Record<string, unknown>;
  const cycles =
    typeof totals.cycles === 'number'
      ? totals.cycles
      : cyclesPerRung[cyclesPerRung.length - 1];

  const elapsed = typeof raw.elapsed_s === 'number' ? raw.elapsed_s : null;

  const environment = raw.environment as Record<string, unknown> | undefined;
  const positiveControls: PositiveControl[] = Array.isArray(
    raw.positive_controls,
  )
    ? (raw.positive_controls as unknown[]).flatMap(c => {
        const o = c as Record<string, unknown>;
        return typeof o?.name === 'string' &&
          typeof o.edge === 'string' &&
          (o.kind === 'map-size' || o.kind === 'modulesMap-prefix')
          ? [
              {
                name: o.name,
                edge: o.edge,
                kind: o.kind,
                prefix: typeof o.prefix === 'string' ? o.prefix : undefined,
                requiresStep:
                  typeof o.requires_step === 'string'
                    ? [o.requires_step]
                    : asStringArray(o.requires_step),
                valueKeys: asStringArray(o.value_keys),
              },
            ]
          : [];
      })
    : [];
  return {
    paths,
    cyclesPerRung,
    cycles,
    wallClockSeconds: elapsed,
    elapsedPerRung,
    uaMemoryPerRung,
    workerHeapPerRung,
    splitAfterRung: [
      ...new Set([
        ...(Array.isArray(raw.ladder_splits_after_rung)
          ? (raw.ladder_splits_after_rung as unknown[]).filter(
              (n): n is number => typeof n === 'number',
            )
          : []),
        ...abArmCuts(raw.ab),
      ]),
    ].sort((a, b) => a - b),
    caveats: asStringArray(raw.caveats),
    provisionalNotes: asStringArray(raw.provisional_notes),
    combos: asStringArray(
      (raw.config as Record<string, unknown> | undefined)?.combos,
    ),
    settleRungPath,
    settleNewDocument: settleNewDocumentOf(settleRaw),
    settleRungs,
    runaway: parseRunaway(raw.samples),
    familiesFile:
      typeof raw.families_file === 'string' ? raw.families_file : null,
    devRoots: asStringArray(raw.dev_roots),
    settleIdle: parseSettleIdle(
      settleRaw as Record<string, unknown> | null | undefined,
      raw.settle_curve,
    ),
    isolateAgeMsAtBaseline: isolateAgeMs,
    positiveControls,
    droppedPositiveControls: Array.isArray(raw.positive_controls)
      ? raw.positive_controls.length - positiveControls.length
      : 0,
    stepsLanded: stepsLanded(raw.steps),
    content: numericRecord(environment?.content),
    viewport:
      typeof environment?.viewport === 'string' ? environment.viewport : null,
  };
}

function numericRecord(v: unknown): Record<string, number> | null {
  if (v == null || typeof v !== 'object') return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[k] = n;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** run.json `steps` (`{name: {attempted, landed, …}}`) as name -> landed. */
function stepsLanded(v: unknown): Record<string, number> | null {
  if (v == null || typeof v !== 'object') return null;
  const out: Record<string, number> = {};
  for (const [k, stats] of Object.entries(v as Record<string, unknown>)) {
    const landed = (stats as Record<string, unknown> | null)?.landed;
    if (typeof landed === 'number') out[k] = landed;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** A run of rungs captured inside ONE V8 isolate. */
export interface LadderSegment {
  /** 0-based position in the run, for `segment:` selection. */
  index: number;
  /** Rung indices this segment covers, inclusive. */
  firstRung: number;
  lastRung: number;
  paths: string[];
  cyclesPerRung: number[];
  /**
   * Cycles driven WITHIN the segment, not the absolute count at its last rung.
   * A per-cycle rate divides by this; a segment that starts at cycle 600 and
   * ends at 900 drove 300, and dividing by 900 understates every rate by 3x.
   */
  spanCycles: number;
  /** Wall clock WITHIN the segment, for the retention-window caveat. */
  spanSeconds: number | null;
}

/**
 * Split a ladder at its isolate boundaries.
 *
 * A page reload starts a fresh V8 isolate, so rungs on either side of the split
 * describe different heaps. Differencing across the boundary produced
 * `app_delta -3.6 MB` ("cleanest round on record") where the valid segment of
 * the SAME run read `+2.1 MB`. The runner detects the reload and records it;
 * this turns that record into the per-segment ladders the caveat asks for.
 */
export function ladderSegments(manifest: RunManifest): LadderSegment[] {
  const cuts = [...new Set(manifest.splitAfterRung)]
    .filter(n => n >= 0 && n < manifest.paths.length - 1)
    .sort((a, b) => a - b);
  const bounds = [0, ...cuts.map(n => n + 1), manifest.paths.length];
  const out: LadderSegment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const [from, to] = [bounds[i], bounds[i + 1]];
    if (to <= from) continue;
    const cyclesPerRung = manifest.cyclesPerRung.slice(from, to);
    const startS = manifest.elapsedPerRung[from];
    const endS = manifest.elapsedPerRung[to - 1];
    out.push({
      index: out.length,
      firstRung: from,
      lastRung: to - 1,
      paths: manifest.paths.slice(from, to),
      cyclesPerRung,
      spanCycles: cyclesPerRung[cyclesPerRung.length - 1] - cyclesPerRung[0],
      spanSeconds: startS != null && endS != null ? endS - startS : null,
    });
  }
  return out;
}

/**
 * First-to-last UA memory per segment, e.g. `590.4 → 588.6 MB (workers
 * 227.3 → 214.7 MB)`; null when no rung recorded it.
 */
export function uaMemorySummary(manifest: RunManifest): string | null {
  const segments = ladderSegments(manifest);
  const parts: string[] = [];
  for (const seg of segments) {
    const series = manifest.uaMemoryPerRung
      .slice(seg.firstRung, seg.lastRung + 1)
      .filter((m): m is {totalMb: number; workersMb: number} => m != null);
    if (series.length < 2) continue;
    const [a, b] = [series[0], series[series.length - 1]];
    const mb = (n: number) => n.toFixed(1);
    parts.push(
      (segments.length > 1 ? `segment ${seg.index}: ` : '') +
        `${mb(a.totalMb)} → ${mb(b.totalMb)} MB (workers ${mb(a.workersMb)} → ${mb(b.workersMb)} MB)`,
    );
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

/** First → last rung of the CDP worker heaps, per segment; null with fewer than two. */
export function workerHeapSummary(manifest: RunManifest): string | null {
  const segments = ladderSegments(manifest);
  const parts: string[] = [];
  for (const seg of segments) {
    const series = manifest.workerHeapPerRung
      .slice(seg.firstRung, seg.lastRung + 1)
      .filter((mb): mb is number => mb != null);
    if (series.length < 2) continue;
    parts.push(
      (segments.length > 1 ? `segment ${seg.index}: ` : '') +
        `${series[0].toFixed(1)} → ${series[series.length - 1].toFixed(1)} MB`,
    );
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

/** The `segment` parameter's description, shared so the three ladder tools agree. */
export const SEGMENT_ARG_DESCRIPTION =
  'Which isolate segment of the run to analyze, when the page reloaded mid-ladder. ' +
  'Rungs on either side of a reload live in DIFFERENT V8 isolates and are not comparable — ' +
  'differencing across one produced a 3.6 MB "shrink" where the valid segment read +2.1 MB. ' +
  'Only meaningful with `run_dir`, and only when run.json records a split: then this is REQUIRED, ' +
  'and the error lists the segments. Pass `"all"` to override and treat the whole ladder as one heap.';

/**
 * The `segment` argument's schema, shared by every ladder tool. A segment index
 * sent as a numeric string (`"0"`) is accepted as that number: some MCP clients
 * serialize an `anyOf` integer that way, and the bare union rejected it with
 * an "Invalid input at segment" error that named neither the cause nor a fix.
 */
export function segmentArg(description: string = SEGMENT_ARG_DESCRIPTION) {
  return z
    .preprocess(
      numericStringToNumber,
      z.union([z.number().int().nonnegative(), z.literal('all')]),
    )
    .optional()
    .describe(description);
}

/**
 * {@link segmentArg} plus `"each"`: run the tool once per segment, one section
 * each (see segment-each.ts). The default on an A/B round.
 */
export function segmentEachArg() {
  return z
    .preprocess(
      numericStringToNumber,
      z.union([
        z.number().int().nonnegative(),
        z.literal('all'),
        z.literal('each'),
      ]),
    )
    .optional()
    .describe(
      SEGMENT_ARG_DESCRIPTION +
        ' `"each"` runs the tool once per segment and prints one section per segment; it is the DEFAULT when run.json records an A/B round (`ab`), where each arm is its own segment and the sections are named OFF / ON.',
    );
}

/** {@link segmentArg} for a tool that measures exactly one segment (no `"all"`). */
export function segmentIndexArg(description: string) {
  return z
    .preprocess(numericStringToNumber, z.number().int().nonnegative())
    .optional()
    .describe(description);
}

function numericStringToNumber(v: unknown): unknown {
  return typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
}

/** The `segment:` menu, for an error message or a report header. */
export function describeSegments(segments: LadderSegment[]): string {
  return segments
    .map(
      s =>
        `segment ${s.index}: rungs ${s.firstRung}-${s.lastRung} ` +
        `(${s.paths.length} snapshot${s.paths.length === 1 ? '' : 's'}, ` +
        `cycles ${s.cyclesPerRung[0]}-${
          s.cyclesPerRung[s.cyclesPerRung.length - 1]
        })`,
    )
    .join('; ');
}

/**
 * Resolve the ladder inputs for a tool that accepts EITHER `run_dir` OR
 * `paths`, so the five trend tools cannot drift in how they read the axis.
 *
 * When the run has an isolate split, this REFUSES to return the whole ladder
 * unless the caller says `segment: 'all'`. The runner already emits a caveat
 * saying the segments must not be compared, and it was read and then ignored in
 * four separate rounds — a caveat next to a plausible-looking number does not
 * survive contact with a hurry.
 */
export function resolveLadderInputs(input: {
  run_dir?: string;
  paths?: string[];
  cycles?: number;
  cycles_per_rung?: number[];
  segment?: number | 'all' | 'each';
}): {
  paths: string[];
  cyclesPerRung: number[] | null;
  cycles: number | undefined;
  source: CycleAxisSource;
  manifest: RunManifest | null;
  segment: LadderSegment | null;
  /**
   * How many segments the run has. `segment` is non-null on an UNSPLIT run too
   * (there is exactly one segment and it is the whole ladder), so it cannot be
   * used to ask "did this run reload mid-ladder?" — a caller that did printed
   * "pick a segment with more than one rung" for a run that has no other
   * segment to pick. 0 when there is no manifest to count.
   */
  segmentCount: number;
  /**
   * Wall clock the RESOLVED ladder spans — the segment's own span when one is
   * selected, the whole run's otherwise. Callers must prefer this over
   * `manifest.wallClockSeconds`: on a segment the latter is the whole run, and
   * the retention caveat built from it claims a window several times longer
   * than the data can actually observe.
   */
  spanSeconds: number | null;
  /**
   * Rungs run.json lists whose file (plain or `.gz`) is gone, left out of
   * `paths`: a sweep's `keep: settle,first,last` prune deletes the others.
   */
  missingRungs: string[];
} {
  // segment-each.ts runs the tool once per segment before it gets here; a
  // call it did not split (no run_dir) reads the ladder as given.
  const asked = input.segment === 'each' ? undefined : input.segment;
  const args = {
    ...input,
    // A split ladder is refused unless a segment is named, or read whole when
    // the `process_refusals` scaffold is off (`harness-profile.ts`).
    segment:
      asked ?? (scaffoldOn('process_refusals') ? undefined : ('all' as const)),
  };
  if (args.run_dir != null && args.run_dir !== '') {
    const manifest = loadRunManifest(args.run_dir);
    const segments = ladderSegments(manifest);
    if (segments.length > 1 && args.segment !== 'all') {
      if (args.segment == null) {
        throw new Error(
          `this run's ladder is split (the page reloaded mid-ladder, or each arm of an A/B ` +
            `round starts its own ladder), so its ${segments.length} segments cannot be ` +
            `compared to each other — a reloaded run like this ` +
            `reported a 3.6 MB SHRINK where the valid segment read +2.1 MB. ` +
            `Pass \`segment: <n>\` to analyze one (${describeSegments(segments)}), ` +
            `or \`segment: "all"\` to override and treat the whole ladder as one heap.`,
        );
      }
      const chosen = segments[args.segment];
      if (chosen == null) {
        throw new Error(
          `no segment ${args.segment} in this run. Available: ${describeSegments(segments)}.`,
        );
      }
      const kept = presentRungs(
        args.run_dir,
        chosen.paths,
        chosen.cyclesPerRung,
        manifest.elapsedPerRung.slice(chosen.firstRung, chosen.lastRung + 1),
      );
      return {
        paths: kept.paths,
        cyclesPerRung: kept.cyclesPerRung,
        // The SPAN, not the absolute count at the last rung: `cycles` is
        // documented as "driven between the first and last snapshot" and is the
        // denominator of every per-cycle rate.
        cycles:
          kept.missing.length > 0
            ? spanOf(kept.cyclesPerRung)
            : chosen.spanCycles,
        source: 'manifest',
        manifest,
        segment: chosen,
        segmentCount: segments.length,
        spanSeconds: keptSpanSeconds(kept, chosen.spanSeconds),
        missingRungs: kept.missing,
      };
    }
    // An out-of-range or copied-from-another-run `segment` reached here
    // whenever the run had no split, and was accepted in silence — on a run
    // with one segment the validation above never runs. `segment` decides which
    // heap the numbers describe, so a mismatched index has to be an error, not
    // a no-op. `"all"` is the explicit override and stays valid.
    if (
      typeof args.segment === 'number' &&
      segments.length <= 1 &&
      args.segment !== 0
    ) {
      throw new Error(
        `no segment ${args.segment} in this run — it was not split mid-ladder, so segment 0 ` +
          `is the whole thing. Drop \`segment\`, or pass 0.`,
      );
    }
    const kept = presentRungs(
      args.run_dir,
      manifest.paths,
      manifest.cyclesPerRung,
      manifest.elapsedPerRung,
    );
    // With rungs gone, the run's totals no longer span the rungs read.
    return {
      paths: kept.paths,
      cyclesPerRung: kept.cyclesPerRung,
      cycles:
        kept.missing.length > 0 ? spanOf(kept.cyclesPerRung) : manifest.cycles,
      source: 'manifest',
      manifest,
      segment: segments.length === 1 ? segments[0] : null,
      segmentCount: segments.length,
      spanSeconds: keptSpanSeconds(kept, manifest.wallClockSeconds),
      missingRungs: kept.missing,
    };
  }
  const paths = args.paths ?? [];
  if (paths.length === 0) {
    throw new Error(
      'pass either `run_dir` (the hunt output directory holding run.json) or `paths`.',
    );
  }
  const {axis, source} = deriveCycleAxis(
    paths,
    args.cycles_per_rung,
    args.cycles,
  );
  return {
    paths,
    cyclesPerRung: axis,
    cycles: args.cycles,
    source,
    manifest: null,
    segment: null,
    segmentCount: 0,
    spanSeconds: null,
    missingRungs: [],
  };
}

/**
 * The rungs of `paths` still on disk (plain or `.gz`), with their cycles.
 * Every ladder tool failed on a round its sweep had pruned to
 * settle/first/last ("File not found: …/rung_01_c16.heapsnapshot"). With
 * fewer than two left, the list is returned whole so the error names a file.
 */
function presentRungs(
  runDir: string,
  paths: string[],
  cyclesPerRung: number[],
  elapsedPerRung: ReadonlyArray<number | null>,
): {
  paths: string[];
  cyclesPerRung: number[];
  missing: string[];
  /** Wall clock between the first and last rung kept, when both recorded it. */
  spanSeconds: number | null;
  /** The first and last rung are both still on disk. */
  endpointsKept: boolean;
} {
  const base = runDirOf(runDir);
  const here = (p: string): boolean =>
    snapshotExists(p) ||
    (!path.isAbsolute(p) && snapshotExists(path.resolve(base, p)));
  const keep = paths.map(here);
  if (keep.every(Boolean) || keep.filter(Boolean).length < 2) {
    return {
      paths,
      cyclesPerRung,
      missing: [],
      spanSeconds: null,
      endpointsKept: true,
    };
  }
  const first = keep.indexOf(true);
  const last = keep.lastIndexOf(true);
  const [startS, endS] = [elapsedPerRung[first], elapsedPerRung[last]];
  return {
    paths: paths.filter((_, i) => keep[i]),
    cyclesPerRung: cyclesPerRung.filter((_, i) => keep[i]),
    missing: paths.filter((_, i) => !keep[i]),
    spanSeconds: startS != null && endS != null ? endS - startS : null,
    endpointsKept: first === 0 && last === paths.length - 1,
  };
}

/** Only interior rungs gone: the span is still the whole run's (or segment's). */
function keptSpanSeconds(
  kept: {missing: string[]; spanSeconds: number | null; endpointsKept: boolean},
  wholeSpanSeconds: number | null,
): number | null {
  if (kept.missing.length === 0) return wholeSpanSeconds;
  return kept.spanSeconds ?? (kept.endpointsKept ? wholeSpanSeconds : null);
}

/** The round directory of a `run_dir` that may name its run.json. */
function runDirOf(runDir: string): string {
  return runDir.endsWith('.json') ? path.dirname(runDir) : runDir;
}

function spanOf(cycles: number[]): number | undefined {
  return cycles.length >= 2 ? cycles[cycles.length - 1] - cycles[0] : undefined;
}

/** "rung_01_c16, rung_02_c28 are gone from disk (pruned.json: …)", or null. */
export function missingRungsNote(
  runDir: string | undefined,
  missing: readonly string[],
): string | null {
  if (missing.length === 0) return null;
  const names = missing.map(p =>
    path.basename(p).replace(/\.heapsnapshot$/, ''),
  );
  const pruned =
    runDir != null && fs.existsSync(path.join(runDirOf(runDir), 'pruned.json'))
      ? ' (removed by a prune: pruned.json)'
      : '';
  return `_${names.length} rung(s) listed in run.json are gone from disk${pruned}: ${names.join(', ')}. Only the rungs left are read._`;
}

/** The header line a segmented run needs, so a partial ladder is never read as the whole run. */
export function describeSegmentSelection(
  segment: LadderSegment | null,
  manifest: RunManifest | null,
): string | null {
  if (manifest == null) return null;
  const total = ladderSegments(manifest).length;
  if (total < 2) return null;
  // `segment: "all"` resolves to a null segment on a run that HAS splits, so
  // every report rendered no header at all and silently mixed rungs from
  // different V8 isolates — the exact reading failure the segment machinery
  // exists to prevent, just behind an explicit flag. Say so instead.
  if (segment == null) {
    return (
      `_**Whole ladder across ${total} isolates.** The page reloaded mid-run, so these rungs are ` +
      `NOT all the same V8 heap and the numbers below span the reloads. Pass \`segment: <n>\` to ` +
      `analyze one isolate._`
    );
  }
  return (
    `_**Segment ${segment.index + 1} of ${total}** (\`segment: ${segment.index}\`, rungs ${segment.firstRung}-${segment.lastRung}). ` +
    `The page reloaded mid-run; the other segments are different V8 isolates and are NOT included ` +
    `in the numbers below._`
  );
}

/**
 * The wall-clock span of a ladder, used to warn that a retention window longer
 * than the span is indistinguishable from unbounded growth.
 */
export function ladderSpanSeconds(manifest: RunManifest | null): number | null {
  return manifest?.wallClockSeconds ?? null;
}

/**
 * The sentence a LINEAR verdict needs when the ladder is short.
 *
 * A measured sweep reported "unbounded leak, r2 = 0.9996" for three populations
 * that are actually bounded by a 30-minute `cleanUpTraceTimeout`. Every round
 * drove for ~20 minutes, so nothing could ever expire and no ladder in that
 * sweep could have observed the plateau. The finding was published and then
 * retracted. A linear fit over a window shorter than the app's retention window
 * is exactly what a bounded working set looks like.
 */
export function retentionWindowCaveat(spanSeconds: number | null): string {
  if (spanSeconds == null) {
    return (
      '_LINEAR over this ladder does not by itself mean UNBOUNDED: a working set bounded by a ' +
      'retention window longer than the ladder is indistinguishable from a leak here. Run ' +
      '`memlab_rate_model`, and `memlab_retention_windows` to see what windows this app actually has._'
    );
  }
  const mins = Math.round(spanSeconds / 6) / 10;
  return (
    `_This ladder spans **${mins} min** of wall clock. A working set bounded by a retention window ` +
    `LONGER than that is indistinguishable from unbounded growth here — a measured sweep published ` +
    `"unbounded" for a population actually bounded by a 30-minute cleanup timer. Run ` +
    `\`memlab_rate_model\`, and \`memlab_retention_windows\` to list this app's windows, before ` +
    `calling anything unbounded._`
  );
}

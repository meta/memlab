/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import fs from 'fs';
import path from 'path';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {resolveRoundDir} from '../round-index.js';
import {errorResult, markdownTable, toolResult} from '../utils.js';
import {controlBuildMismatch, findIdleSibling} from './leak-report.js';

/**
 * Work without retention: a combo that fires requests, long tasks, rejections
 * or an error screen far more than the idle control does, whether or not the
 * heap grows. A request loop or a stuck error fallback leaves a flat heap, so
 * a leak report never shows it, but the samples taken between rungs do.
 */

interface Sample {
  t: number;
  label: string;
  doc: string;
  counters: Record<Counter, number>;
  errorUi: boolean;
  /** Cumulative work counters (`samples.jsonl` `work`), any keys. */
  work: Record<string, number> | null;
  /** Cycles driven so far (`samples.jsonl` `cycles`). */
  cycles: number | null;
}

const COUNTERS = [
  'requests',
  'resources',
  'http_errors',
  'resource_errors',
  'rejections',
  'long_task_ms',
] as const;
type Counter = (typeof COUNTERS)[number];

// Field names of the runner's sampler, then those of other samplers.
const ALIASES: Record<Counter, string[][]> = {
  requests: [['xhr', 'fetch']],
  resources: [['resources'], ['res']],
  http_errors: [['http_errors']],
  resource_errors: [['resource_errors'], ['resErr']],
  rejections: [['rejections']],
  long_task_ms: [['long_task_ms'], ['longTaskMs']],
};

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function counter(row: Record<string, unknown>, c: Counter): number {
  for (const keys of ALIASES[c]) {
    const vals = keys.map(k => num(row[k]));
    if (vals.some(v => v != null)) {
      return vals.reduce<number>((a, v) => a + (v ?? 0), 0);
    }
  }
  return 0;
}

function workOf(v: unknown): Record<string, number> | null {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    const x = num(n);
    if (x != null) out[k] = x;
  }
  return out;
}

export function parseSamples(text: string): Sample[] {
  const out: Sample[] = [];
  let doc = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.error != null) continue;
    const t = num(row.t) ?? num(row.t_s);
    if (t == null) continue;
    if (row.reloaded === true) doc++;
    const origin = row.time_origin ?? row.origin;
    out.push({
      t,
      label: String(row.tag ?? row.combo ?? '(untagged)'),
      doc: origin != null ? String(origin) : String(doc),
      counters: Object.fromEntries(
        COUNTERS.map(c => [c, counter(row, c)]),
      ) as Record<Counter, number>,
      errorUi: Number(row.error_ui ?? row.errUiNow ?? 0) > 0,
      work: workOf(row.work),
      cycles: num(row.cycles),
    });
  }
  return out;
}

export interface Activity {
  label: string;
  seconds: number;
  totals: Record<Counter, number>;
  errorUiSeconds: number;
  /** Work counter increments, and the seconds and cycles they span. */
  work: Record<string, number>;
  workSeconds: number;
  workCycles: number;
  /** The increments of intervals where `cycles` advanced: per-cycle rates. */
  workCycled: Record<string, number>;
}

function emptyActivity(label: string): Activity {
  return {
    label,
    seconds: 0,
    totals: Object.fromEntries(COUNTERS.map(c => [c, 0])) as Record<
      Counter,
      number
    >,
    errorUiSeconds: 0,
    work: {},
    workSeconds: 0,
    workCycles: 0,
    workCycled: {},
  };
}

/** Runner phases that drive nothing: bring-up, rung capture, settle, idle. */
const PHASES = new Set(['setup', '(untagged)', 'rung', 'settle', 'idle']);

/**
 * The phase an interval between two samples ran in. A sample's label is the
 * phase at the moment it was taken, so an interval that crosses into or out
 * of driving holds driving work whichever end is the rung: it goes to the
 * driven end. Otherwise, the earlier sample's phase, which ran until the
 * later one began.
 */
function intervalLabel(a: Sample, b: Sample): string {
  const aDriven = !PHASES.has(a.label);
  const bDriven = !PHASES.has(b.label);
  return bDriven && !aDriven ? b.label : a.label;
}

/**
 * Per label, the counter increments between consecutive samples of one
 * document, credited to the phase the interval ran in (`intervalLabel`).
 * Counters reset on a reload, so a document change adds nothing.
 */
export function activityByLabel(samples: Sample[]): Activity[] {
  const by = new Map<string, Activity>();
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    const dt = b.t - a.t;
    if (dt <= 0 || a.doc !== b.doc) continue;
    const label = intervalLabel(a, b);
    let act = by.get(label);
    if (act == null) {
      act = emptyActivity(label);
      by.set(label, act);
    }
    act.seconds += dt;
    if (b.errorUi) act.errorUiSeconds += dt;
    for (const c of COUNTERS) {
      act.totals[c] += Math.max(0, b.counters[c] - a.counters[c]);
    }
    if (a.work != null && b.work != null) {
      act.workSeconds += dt;
      // An interval where cycles did not advance has no cycles to divide by.
      const cycles =
        a.cycles != null && b.cycles != null ? b.cycles - a.cycles : 0;
      const cycled = cycles > 0;
      if (cycled) act.workCycles += cycles;
      for (const [k, v] of Object.entries(b.work)) {
        const d = Math.max(0, v - (a.work[k] ?? 0));
        if (d <= 0) continue;
        act.work[k] = (act.work[k] ?? 0) + d;
        if (cycled) act.workCycled[k] = (act.workCycled[k] ?? 0) + d;
      }
    }
  }
  return [...by.values()];
}

function perMin(a: Activity, c: Counter): number {
  return a.seconds > 0 ? (60 * a.totals[c]) / a.seconds : 0;
}

function overall(acts: Activity[]): Activity {
  const total = emptyActivity('all');
  for (const a of acts) {
    total.seconds += a.seconds;
    total.errorUiSeconds += a.errorUiSeconds;
    for (const c of COUNTERS) total.totals[c] += a.totals[c];
    total.workSeconds += a.workSeconds;
    total.workCycles += a.workCycles;
    for (const [k, v] of Object.entries(a.work)) {
      total.work[k] = (total.work[k] ?? 0) + v;
    }
    for (const [k, v] of Object.entries(a.workCycled)) {
      total.workCycled[k] = (total.workCycled[k] ?? 0) + v;
    }
  }
  return total;
}

function readSamplesFile(dir: string): string | null {
  for (const name of ['samples.jsonl', 'fault_samples.jsonl']) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

interface RequestRow {
  path: string;
  count: number;
  status: Record<string, number>;
}

/** Paths and statuses from the per-rung request windows in run.json. */
export function topRequests(
  rungs: Array<{requests?: {top?: RequestRow[]}}>,
  limit: number,
): RequestRow[] {
  const by = new Map<string, RequestRow>();
  for (const r of rungs) {
    for (const row of r.requests?.top ?? []) {
      const cur = by.get(row.path) ?? {path: row.path, count: 0, status: {}};
      cur.count += row.count;
      for (const [s, n] of Object.entries(row.status ?? {})) {
        cur.status[s] = (cur.status[s] ?? 0) + n;
      }
      by.set(row.path, cur);
    }
  }
  return [...by.values()].sort((a, b) => b.count - a.count).slice(0, limit);
}

type RungRequests = Array<{
  index?: number;
  requests?: {top?: RequestRow[]; total?: number; window_s?: number};
}>;

/**
 * A round's activity from run.json's per-rung request windows, for an idle
 * control that took no samples: resources per minute only (each window's
 * `total` over its `window_s`). Null when no window has both.
 */
export function activityFromRungWindows(rungs: RungRequests): Activity | null {
  const act = emptyActivity('all');
  for (const r of rungs) {
    const total = num(r.requests?.total);
    const secs = num(r.requests?.window_s);
    if (total == null || secs == null || secs <= 0) continue;
    act.seconds += secs;
    act.totals.resources += total;
  }
  return act.seconds > 0 ? act : null;
}

/** run.json `rungs`, or none when there is no readable run.json. */
function readRungs(dir: string): RungRequests {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'run.json'), 'utf8'),
    ) as {rungs?: RungRequests};
    return manifest.rungs ?? [];
  } catch {
    return [];
  }
}

/** One arm of an A/B round, from run.json `ab`, in driving order. */
export interface AbArmSpan {
  name: string;
  /** `prop=value`, or the arm name alone when run.json names no prop. */
  label: string;
  /** The runner's cumulative cycle count when the arm stopped driving. */
  endCycles: number;
  /** Cycles the arm drove. */
  cycles: number;
  /** run.json rung indexes the arm captured. */
  rungs: number[];
}

/** The arms of an A/B round's run.json, or null when it is not one. */
export function readAbArmSpans(dir: string): AbArmSpan[] | null {
  let ab: Record<string, unknown> | null = null;
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'run.json'), 'utf8'),
    ) as {ab?: unknown};
    if (manifest.ab != null && typeof manifest.ab === 'object') {
      ab = manifest.ab as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  if (ab == null || ab.off == null || ab.on == null) return null;
  const spans: AbArmSpan[] = [];
  let total = 0;
  for (const name of ['off', 'on', 'off2']) {
    const arm = ab[name];
    if (arm == null || typeof arm !== 'object') continue;
    const a = arm as Record<string, unknown>;
    const cycles = num(a.phase_cycles) ?? num(a.cycles) ?? 0;
    total += cycles;
    const prop = typeof a.prop === 'string' ? a.prop : null;
    spans.push({
      name,
      label:
        prop != null ? `${name} (${prop}=${JSON.stringify(a.value)})` : name,
      endCycles: num(a.cycles_at_phase_end) ?? total,
      cycles,
      rungs: Array.isArray(a.rungs)
        ? a.rungs.filter((i): i is number => num(i) != null)
        : [],
    });
  }
  return spans.length >= 2 ? spans : null;
}

/** run.json `ab.aborted.arm` when that arm has no record, so never drove. */
export function readAbArmNotDriven(dir: string): string | null {
  try {
    const ab = (
      JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')) as {
        ab?: {aborted?: {arm?: unknown}} & Record<string, unknown>;
      }
    ).ab;
    const arm = ab?.aborted?.arm;
    return typeof arm === 'string' && ab?.[arm] == null ? arm : null;
  } catch {
    return null;
  }
}

/**
 * The samples of each arm, or null when a sample has no `cycles`. The runner
 * counts cycles across arms, so an arm owns the samples up to its end count;
 * at exactly that count a reload (a new document) is the next arm starting,
 * and anything before it (the arm's own settle) is still this arm's. After
 * the last recorded arm there is no next arm to start, so the samples from
 * such a reload on (an arm aborted before it drove, reloading while it was
 * armed) are `after`, which belong to no arm.
 */
export function samplesByArm(
  samples: readonly Sample[],
  arms: readonly AbArmSpan[],
): {byArm: Sample[][]; after: Sample[]} | null {
  if (samples.length === 0 || samples.some(s => s.cycles == null)) {
    return null;
  }
  const byArm: Sample[][] = arms.map(() => []);
  const after: Sample[] = [];
  const last = arms.length - 1;
  let k = 0;
  let prev: Sample | null = null;
  for (const s of samples) {
    const c = s.cycles as number;
    while (k < last && c > arms[k].endCycles) k++;
    if (
      k <= last &&
      prev != null &&
      c === arms[Math.min(k, last)].endCycles &&
      s.doc !== prev.doc
    ) {
      k++;
    }
    (k > last ? after : byArm[k]).push(s);
    prev = s;
  }
  return {byArm, after};
}

const RATIO_FLOOR = 0.5;
const LOOP_RATIO = 10;
const MAX_LOOP_WARNINGS = 3;
// Labels for samples taken before any combo was driven: page load and
// bring-up, which request far more than an idle page by nature.
const NOT_DRIVEN = new Set(['setup', '(untagged)']);

// Work counters at or under this rate per minute rank as the floor does.
const WORK_FLOOR = 0.5;
// A paired counter (`x.add` / `x.remove`) left this far apart per cycle.
const NET_PER_CYCLE = 0.5;
const PAIR_OP: Record<string, string> = {
  add: 'remove',
  set: 'clear',
  observe: 'disconnect',
};

export interface WorkRow {
  label: string;
  counter: string;
  perCycle: number | null;
  perMin: number;
  /** Rate over the base's rate for the same counter (floored). */
  ratio: number;
}

/** Each driven label's work counters, ranked by rate over `base`. */
export function workRows(acts: Activity[], base: Activity): WorkRow[] {
  const baseMin = (k: string) =>
    base.workSeconds > 0 ? (60 * (base.work[k] ?? 0)) / base.workSeconds : 0;
  const rows: WorkRow[] = [];
  for (const a of acts) {
    if (a.workSeconds <= 0 || NOT_DRIVEN.has(a.label)) continue;
    for (const [k, n] of Object.entries(a.work)) {
      const perMinute = (60 * n) / a.workSeconds;
      rows.push({
        label: a.label,
        counter: k,
        perCycle:
          a.workCycles > 0 ? (a.workCycled[k] ?? 0) / a.workCycles : null,
        perMin: perMinute,
        ratio: perMinute / Math.max(baseMin(k), WORK_FLOOR),
      });
    }
  }
  return rows.sort((x, y) => y.ratio - x.ratio || y.perMin - x.perMin);
}

export interface WorkNet {
  label: string;
  counter: string;
  partner: string;
  perCycle: number;
}

/**
 * Paired counters left apart every cycle: `<x>.add<k>` over `<x>.remove<k>`,
 * `.set` over `.clear`, `.observe` over `.disconnect`.
 */
export function workNets(acts: Activity[]): WorkNet[] {
  const out: WorkNet[] = [];
  for (const a of acts) {
    if (a.workCycles <= 0 || NOT_DRIVEN.has(a.label)) continue;
    for (const [k, n] of Object.entries(a.workCycled)) {
      // `listen.add:click`, `timer.set`: the op ends the name or precedes `:`.
      const m = /^([\w-]+)\.(add|set|observe)(:.*)?$/.exec(k);
      if (m == null) continue;
      const partner = `${m[1]}.${PAIR_OP[m[2]]}${m[3] ?? ''}`;
      // Removes made in an interval without cycles (a teardown before the
      // settle) still undo this label's adds, beyond that interval's own adds.
      const uncycled = (c: string) => (a.work[c] ?? 0) - (a.workCycled[c] ?? 0);
      const lateUndo = Math.max(0, uncycled(partner) - uncycled(k));
      const perCycle =
        (n - (a.workCycled[partner] ?? 0) - lateUndo) / a.workCycles;
      if (perCycle > NET_PER_CYCLE) {
        out.push({label: a.label, counter: k, partner, perCycle});
      }
    }
  }
  return out.sort((x, y) => y.perCycle - x.perCycle);
}

function workSection(
  acts: Activity[],
  base: Activity,
  against: string,
  limit: number,
): string[] {
  const rows = workRows(acts, base);
  if (rows.length === 0) return [];
  const fmt = (v: number) =>
    v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2);
  const lines = [
    '### Work counters (per cycle, vs idle)',
    '',
    `_Calls counted in the page between samples (\`work\` in the samples), per label; ratios against ${against}. Work that leaves the heap flat never shows in a leak report._`,
    '',
    markdownTable(
      ['Label', 'Counter', 'Per cycle', 'Per min', '× base'],
      rows
        .slice(0, limit)
        .map(r => [
          r.label,
          `\`${r.counter}\``,
          r.perCycle != null ? fmt(r.perCycle) : '—',
          fmt(r.perMin),
          `×${fmt(r.ratio)}`,
        ]),
      new Set([2, 3, 4]),
    ),
    '',
  ];
  const nets = workNets(acts);
  for (const n of nets.slice(0, MAX_LOOP_WARNINGS)) {
    lines.push(
      `⚠ **${n.label}: \`${n.counter}\` − \`${n.partner}\` = +${fmt(n.perCycle)} per cycle.** Registrations made each cycle and not undone.`,
    );
  }
  if (nets.length > MAX_LOOP_WARNINGS) {
    lines.push(`…and ${nets.length - MAX_LOOP_WARNINGS} more.`);
  }
  if (nets.length > 0) {
    lines.push(
      '',
      '_A one-shot timer that fired needs no clear, so a `set` − `clear` net also counts timers that ran; an `add` − `remove` or `observe` − `disconnect` net is registrations left behind._',
      '',
    );
  }
  return lines;
}

function armSection(
  dir: string,
  arms: readonly AbArmSpan[],
  samples: readonly Sample[],
  limit: number,
): string[] {
  const fmt = (v: number) => (v >= 100 ? v.toFixed(0) : v.toFixed(1));
  const lines = ['### By A/B arm', ''];
  const split = samplesByArm(samples, arms);
  if (split == null) {
    lines.push(
      "_The samples carry no `cycles`, so they cannot be split by arm; the request paths below are split by each arm's rungs._",
      '',
    );
  } else {
    lines.push(
      "_Each arm's samples: those taken up to its last cycle (run.json `ab`) and its own settle, not the next arm's reload. Rates per minute of every phase in the arm, idle and rung capture included._",
      '',
      markdownTable(
        [
          'Arm',
          'Cycles',
          'Time',
          'XHR+fetch/min',
          'Resources/min',
          'HTTP errors',
          'Resource errors',
          'Rejections',
          'Long tasks ms/min',
          'Error screen',
        ],
        [
          ...arms.map((arm, i) => ({...arm, own: split.byArm[i]})),
          ...(split.after.length > 0
            ? [{label: '(no arm)', cycles: 0, own: split.after}]
            : []),
        ].map(({label, cycles, own}) => {
          const a = overall(activityByLabel(own));
          return [
            label,
            String(cycles),
            `${fmt(a.seconds)}s`,
            fmt(perMin(a, 'requests')),
            fmt(perMin(a, 'resources')),
            String(a.totals.http_errors),
            String(a.totals.resource_errors),
            String(a.totals.rejections),
            fmt(perMin(a, 'long_task_ms')),
            a.errorUiSeconds > 0 ? `${fmt(a.errorUiSeconds)}s` : '',
          ];
        }),
        new Set([1, 2, 3, 4, 5, 6, 7, 8]),
      ),
      '',
    );
    if (split.after.length > 0) {
      const lastArm = arms[arms.length - 1].name;
      const notDriven = readAbArmNotDriven(dir);
      lines.push(
        `_(no arm): the samples from the first reload after arm ${lastArm}'s last cycle on, ${notDriven != null ? `while arm ${notDriven} was being armed; it was aborted before it drove (run.json \`ab.aborted\`)` : 'which no recorded arm drove'}. They are not arm ${lastArm}'s._`,
        '',
      );
    }
  }
  const rungs = readRungs(dir);
  const perArm = arms.map(arm => {
    const own = new Set(arm.rungs);
    return new Map(
      topRequests(
        rungs.filter(r => r.index != null && own.has(r.index)),
        Number.MAX_SAFE_INTEGER,
      ).map(r => [r.path, r.count]),
    );
  });
  const paths = new Map<string, number>();
  for (const m of perArm) {
    for (const [p, n] of m) paths.set(p, (paths.get(p) ?? 0) + n);
  }
  if (paths.size > 0) {
    lines.push(
      'Most-requested paths per arm (per-rung request windows of its rungs):',
      '',
      markdownTable(
        ['Path', ...arms.map(a => a.name)],
        [...paths.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, limit)
          .map(([p]) => [
            p.length > 80 ? `${p.slice(0, 79)}…` : p,
            ...perArm.map(m => String(m.get(p) ?? 0)),
          ]),
        new Set(arms.map((_, i) => i + 1)),
      ),
      '',
    );
  }
  return lines;
}

export function registerActivityReport(server: McpServer): void {
  server.tool(
    'memlab_activity_report',
    'Work without retention: per combo (or per sample tag), the request rate, resource errors, unhandled rejections, long-task time and time spent on an error screen, from the samples a round took between rungs (`samples.jsonl`). Rows are ranked by how far their rates sit above the idle control round (`baseline_run_dir`, or a sibling directory named `*idle*`), or above the round as a whole when there is none. An idle control that took no samples is read from its run.json per-rung request windows, for resources per minute only. A request loop or a stuck error fallback leaves the heap flat, so `memlab_leak_report` never shows it; this does. When the samples carry a `work` dict (cumulative call counts by name, e.g. storage reads per store or listeners added per event type) and a `cycles` count, a "Work counters" table ranks each label\'s counters per cycle and per minute against the idle control, and flags paired counters left apart every cycle (`x.add…` over `x.remove…`, `.set` over `.clear`, `.observe` over `.disconnect`). Also lists the most-requested paths with their HTTP statuses from the per-rung request windows in run.json. On an A/B round (run.json `ab`), a "By A/B arm" section gives each arm\'s rates (its samples up to its last cycle, and its settle) and its most-requested paths from its own rungs, so a request storm in one arm is not averaged into the other. Samples from a reload after the last recorded arm (an arm aborted before it drove) are a "(no arm)" row.',
    {
      run_dir: z
        .string()
        .describe(
          'A leak-hunt round directory holding samples.jsonl, or a round name from the round index.',
        ),
      baseline_run_dir: z
        .string()
        .optional()
        .describe(
          'The idle control round. Default: a sibling directory named `*idle*`, if there is exactly one.',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(10)
        .describe('Rows in each table (default 10).'),
    },
    async ({run_dir, baseline_run_dir, limit}) => {
      try {
        const dir = resolveRoundDir(run_dir);
        const file = readSamplesFile(dir);
        if (file == null) {
          return errorResult(
            new Error(
              `No samples.jsonl in ${dir}. The round has to sample between rungs (\`--sample-every\`).`,
            ),
          );
        }
        const samples = parseSamples(fs.readFileSync(file, 'utf8'));
        const acts = activityByLabel(samples).filter(a => a.seconds > 0);
        if (acts.length === 0) {
          return errorResult(
            new Error(`${file} has fewer than two usable samples.`),
          );
        }
        const explicit = baseline_run_dir != null;
        const baseDir = explicit
          ? resolveRoundDir(baseline_run_dir)
          : findIdleSibling(dir);
        const baseFile = baseDir != null ? readSamplesFile(baseDir) : null;
        // An idle control that took no samples still timed its request
        // windows: a resources-only baseline, said as much.
        const windows =
          baseDir != null && baseFile == null
            ? activityFromRungWindows(readRungs(baseDir))
            : null;
        if (explicit && baseFile == null && windows == null) {
          return errorResult(
            new Error(
              `No samples.jsonl in the baseline ${baseDir}, and its run.json has no per-rung request windows; it cannot be the idle control.`,
            ),
          );
        }
        const control =
          baseFile != null
            ? overall(
                activityByLabel(
                  parseSamples(fs.readFileSync(baseFile, 'utf8')),
                ),
              )
            : windows;
        // Which counters the control measured: all of them from samples,
        // only resources from request windows.
        const known: ReadonlySet<Counter> =
          baseFile == null && windows != null
            ? new Set<Counter>(['resources'])
            : new Set(COUNTERS);
        // A control with no usable interval would put every ratio over the
        // floor alone: refused when asked for, skipped when found.
        if (explicit && control != null && control.seconds <= 0) {
          return errorResult(
            new Error(
              `${baseFile} has fewer than two usable samples; it cannot be the idle control.`,
            ),
          );
        }
        const useControl = control != null && control.seconds > 0;
        const base = useControl ? control : overall(acts);
        const fromWindows = useControl && baseFile == null;
        const against = fromWindows
          ? `the idle control ${path.basename(baseDir ?? '')}, resources per minute only: it took no samples, so its rate comes from run.json's per-rung request windows`
          : useControl
            ? `the idle control ${path.basename(baseDir ?? '')}`
            : control != null
              ? `the round as a whole (the idle control ${path.basename(baseDir ?? '')} has no usable samples)`
              : 'the round as a whole (no idle control found)';
        const measured = (c: Counter): boolean => !useControl || known.has(c);
        const ratio = (a: Activity, c: Counter): number =>
          measured(c)
            ? perMin(a, c) / Math.max(perMin(base, c), RATIO_FLOOR)
            : 0;
        const load = (a: Activity): number =>
          Math.max(ratio(a, 'requests'), ratio(a, 'resources'));
        // A counter the control did not measure still ranks the rows, against
        // the round as a whole.
        const roundBase = overall(acts);
        const rankRatio = (a: Activity, c: Counter): number =>
          measured(c)
            ? ratio(a, c)
            : perMin(a, c) / Math.max(perMin(roundBase, c), RATIO_FLOOR);
        const score = (a: Activity): number =>
          Math.max(
            rankRatio(a, 'requests'),
            rankRatio(a, 'resources'),
            rankRatio(a, 'http_errors'),
            rankRatio(a, 'resource_errors'),
            rankRatio(a, 'rejections'),
            rankRatio(a, 'long_task_ms') / 10,
          ) + (a.errorUiSeconds > 0 ? 1 : 0);
        const ranked = [...acts].sort((a, b) => score(b) - score(a));
        const fmt = (v: number) => (v >= 100 ? v.toFixed(0) : v.toFixed(1));
        const lines = [
          `## Activity by combo — ${path.basename(dir)}`,
          '',
          `_Rates per minute of driving under each label, from ${path.basename(file)}; ratios against ${against}._`,
          '',
          ...(useControl && baseDir != null
            ? [controlBuildMismatch(dir, baseDir)]
                .filter((m): m is string => m != null)
                .flatMap(m => [m, ''])
            : []),
          markdownTable(
            [
              'Label',
              'Time',
              'XHR+fetch/min',
              'Resources/min',
              '× base',
              'HTTP errors',
              'Resource errors',
              'Rejections',
              'Long tasks ms/min',
              'Error screen',
            ],
            ranked
              .slice(0, limit)
              .map(a => [
                a.label,
                `${fmt(a.seconds)}s`,
                fmt(perMin(a, 'requests')),
                fmt(perMin(a, 'resources')),
                `×${fmt(load(a))}`,
                String(a.totals.http_errors),
                String(a.totals.resource_errors),
                String(a.totals.rejections),
                fmt(perMin(a, 'long_task_ms')),
                a.errorUiSeconds > 0 ? `${fmt(a.errorUiSeconds)}s` : '',
              ]),
            new Set([1, 2, 3, 4, 5, 6, 7, 8]),
          ),
          '',
        ];
        // Every looping label, not only the top row: an error ratio can
        // outrank a request loop. Not the page's own load before driving.
        // The worst loops first, so the cap below never hides one behind
        // milder ones.
        const loops = ranked
          .filter(a => load(a) >= LOOP_RATIO && !NOT_DRIVEN.has(a.label))
          .sort((a, b) => load(b) - load(a));
        for (const a of loops.slice(0, MAX_LOOP_WARNINGS)) {
          const rate = Math.max(perMin(a, 'requests'), perMin(a, 'resources'));
          lines.push(
            `⚠ **${a.label} makes ${fmt(rate)} requests/min, ×${fmt(load(a))} ${useControl ? 'the idle control' : 'the round average'}.** A loop of requests with a flat heap is work without retention.`,
          );
        }
        if (loops.length > MAX_LOOP_WARNINGS) {
          lines.push(
            `…and ${loops.length - MAX_LOOP_WARNINGS} more label(s) at ×${LOOP_RATIO} or more.`,
          );
        }
        if (loops.length > 0) lines.push('');
        if (acts.some(a => a.workSeconds > 0)) {
          const idleWork = useControl && control.workSeconds > 0;
          lines.push(
            ...workSection(
              acts,
              idleWork ? control : roundBase,
              idleWork
                ? `the idle control ${path.basename(baseDir ?? '')}`
                : useControl
                  ? `the round as a whole (the idle control ${path.basename(baseDir ?? '')} recorded no work counters)`
                  : 'the round as a whole (no idle control found)',
              limit,
            ),
          );
        }
        const arms = readAbArmSpans(dir);
        if (arms != null) lines.push(...armSection(dir, arms, samples, limit));
        const reqs = topRequests(readRungs(dir), limit);
        if (reqs.length > 0) {
          lines.push(
            '### Most-requested paths (per-rung request windows)',
            '',
            markdownTable(
              ['Path', 'Count', 'Status'],
              reqs.map(r => [
                r.path.length > 80 ? `${r.path.slice(0, 79)}…` : r.path,
                String(r.count),
                Object.entries(r.status)
                  .sort((a, b) => b[1] - a[1])
                  .map(([s, n]) => `${s} ×${n}`)
                  .join(', '),
              ]),
              new Set([1]),
            ),
            '',
          );
        }
        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

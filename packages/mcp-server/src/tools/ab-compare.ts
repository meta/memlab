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
import {z} from 'zod';
import {
  armScanBudgetFor,
  resolveRungs,
  scaledTimeoutMs,
  withSnapshotAt,
  residentFirst,
} from '../snapshot-borrow.js';
import {linearFit, probeRung} from './ladder-probe.js';
import {BUILTIN, countOne} from './census.js';
import {
  collectDevRoots,
  computeReachableWithoutDevRoots,
  hasDevSignal,
} from './dev-artifacts.js';
import type {IHeapSnapshot} from '@memlab/core';
import {expandMetricRefs, resolveProbeSet} from '../probe-sets.js';
import {nativePins} from '../native-pins.js';
import {loadRunManifest} from '../run-manifest.js';
import {
  errorResult,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';

/**
 * One A/B round, judged per metric: the same probes on the OFF arm's rungs
 * and on the ON arm's, each arm fitted against its own cycles.
 *
 * The ladder tools refuse an A/B round as a single ladder (the page reloads
 * between arms, so the series is split), which left every A/B verdict to
 * hand-built per-arm path lists and a hand-made table.
 */

export interface Arm {
  /** `off2` is the third arm of an OFF → ON → OFF round (`--ab-order ABA`). */
  name: 'off' | 'on' | 'off2';
  prop: string | null;
  value: unknown;
  paths: string[];
  cycles: number[];
  /** The runner's post-GC JS heap at each rung, in MB, where recorded. */
  postGcMb?: Array<number | null>;
  /** Rungs the runner saw a new isolate at (a reload it detected). */
  restarted?: boolean[];
}

type RunRung = {
  index: number;
  path: string;
  cycles: number;
  post_gc_heap_mb?: unknown;
  isolate_restarted?: unknown;
};

export function readArms(runDir: string): Arm[] {
  const raw = JSON.parse(
    fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
  ) as {
    ab?: Record<
      string,
      {prop?: string; value?: unknown; rungs?: number[]} | undefined
    >;
    rungs?: Array<RunRung>;
  };
  const ab = raw.ab;
  if (ab == null || ab.off == null || ab.on == null) {
    throw new Error(
      `${runDir}/run.json has no \`ab\` section — this is not an A/B round (hunt_runner --ab).`,
    );
  }
  const byIndex = new Map((raw.rungs ?? []).map(r => [r.index, r]));
  const names: Array<'off' | 'on' | 'off2'> =
    ab.off2 != null ? ['off', 'on', 'off2'] : ['off', 'on'];
  return names.map(name => {
    const arm = ab[name] ?? {};
    const rungs = (arm.rungs ?? [])
      .map(i => byIndex.get(i))
      .filter((r): r is RunRung => r != null);
    return {
      name,
      prop: arm.prop ?? null,
      value: arm.value,
      paths: rungs.map(r => r.path),
      cycles: rungs.map(r => r.cycles),
      postGcMb: rungs.map(r =>
        typeof r.post_gc_heap_mb === 'number' ? r.post_gc_heap_mb : null,
      ),
      restarted: rungs.map(r => r.isolate_restarted === true),
    };
  });
}

type MetricSpec = string | {code: string; cap?: number};

const RAW_TOTAL = 'heap self KB (raw)';
const PROD_TOTAL = 'heap self KB (production-only)';
const NATIVE_TOTAL = 'native KB pinned by JS';
const UASM_TOTAL = 'measureUserAgentSpecificMemory KB';

/**
 * Total self size in KB (MB would sit under the verdict's 0.01/cycle noise
 * floor for any realistic leak), and the part a production build would also hold
 * (null when the snapshot has no dev roots). A dev-only backing store that
 * doubles in one arm moves the raw total by megabytes and the production
 * total not at all.
 */
function heapTotals(snap: IHeapSnapshot): {
  raw: number;
  prod: number | null;
  native: number;
} {
  const devRoots = collectDevRoots(snap);
  const reached = hasDevSignal(snap, devRoots)
    ? computeReachableWithoutDevRoots(snap, devRoots)
    : null;
  let raw = 0;
  let prod = 0;
  snap.nodes.forEach(node => {
    if (node.id <= 3) return;
    raw += node.self_size;
    if (reached == null || reached[node.nodeIndex] === 1) {
      prod += node.self_size;
    }
  });
  const kb = (b: number) => Math.round(b / 1024);
  return {
    raw: kb(raw),
    prod: reached == null ? null : kb(prod),
    native: kb(nativePins(snap, {totalOnly: true}).total),
  };
}

function rateOf(cycles: number[], ys: Array<number | null>) {
  const pts = cycles
    .map((c, i) => ({x: c - cycles[0], y: ys[i]}))
    .filter((p): p is {x: number; y: number} => p.y != null);
  if (pts.length < 2 || new Set(pts.map(p => p.x)).size < 2) return null;
  return linearFit(
    pts.map(p => p.x),
    pts.map(p => p.y),
  );
}

/**
 * The OFF arm's measured span and starting value, over measured rungs only.
 * The span runs from the lowest to the highest measured cycle count, so equal
 * or out-of-order endpoints cannot zero it; with no positive span there is
 * nothing to judge growth over, and the gate is skipped.
 */
function offGrowth(
  cycles: number[],
  ys: Array<number | null>,
): {span: number; start: number} | undefined {
  const pts = ys
    .map((y, i) => ({x: cycles[i], y}))
    .filter((p): p is {x: number; y: number} => p.y != null);
  if (pts.length === 0) return undefined;
  const lo = pts.reduce((a, b) => (b.x < a.x ? b : a));
  const hi = pts.reduce((a, b) => (b.x > a.x ? b : a));
  const span = hi.x - lo.x;
  return span > 0 ? {span, start: lo.y} : undefined;
}

export function abVerdict(
  off: number | null,
  on: number | null,
  offMax: number | null,
  cap?: number,
  // What the OFF arm grew by over its cycles, against where it started: an
  // arm that barely moves cannot show a fix doing anything.
  offGrowth?: {span: number; start: number},
): string {
  if (off == null || on == null) return 'CANNOT JUDGE (an arm did not measure)';
  if (cap != null && offMax != null && offMax < cap) {
    return `CANNOT JUDGE (the OFF arm peaked at ${formatNumber(offMax)}, below the cap ${formatNumber(cap)} the fix enforces)`;
  }
  const NOISE = 0.01;
  if (offGrowth != null && off > NOISE) {
    const grew = off * offGrowth.span;
    // From an empty start there is no relative scale; the absolute floor
    // alone decides.
    const relativelySmall =
      offGrowth.start === 0 || grew < 0.05 * Math.abs(offGrowth.start);
    if (grew < 50 && relativelySmall) {
      return `CANNOT JUDGE (the OFF arm grew only ~${formatNumber(Math.round(grew))} on ${formatNumber(offGrowth.start)})`;
    }
  }
  if (off <= NOISE) {
    return on > NOISE
      ? 'REGRESSION? (grows only with the fix ON)'
      : 'CANNOT JUDGE (no growth in either arm)';
  }
  // An ON arm that does not grow (or shrinks) kept none of the growth; a
  // negative ratio would print an impossible "−160%".
  if (on <= NOISE) return '**FIX EFFECTIVE** (−100%; the ON arm does not grow)';
  const kept = on / off;
  if (kept <= 0.2)
    return `**FIX EFFECTIVE** (−${((1 - kept) * 100).toFixed(0)}%)`;
  if (kept >= 0.8) return 'NO EFFECT';
  return `PARTIAL (−${((1 - kept) * 100).toFixed(0)}%)`;
}

function signed(x: number): string {
  return `${x >= 0 ? '+' : ''}${x.toFixed(3)}`;
}

/** A post-GC step this large across an arm's first interval is a reload. */
const RELOAD_STEP = 0.05;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Why an arm's first interval is not a per-cycle rate, or null: the runner
 * saw a new isolate at its second rung, the post-GC heap stepped by more than
 * 5% (the page load before the arm is still settling), the step goes against
 * every later interval, or the arm is long enough (4+ rungs) that its first
 * interval is warm-up by default.
 */
export function firstIntervalBreak(arm: {
  cycles: number[];
  postGcMb?: Array<number | null>;
  restarted?: boolean[];
}): string | null {
  if (arm.cycles.length < 2) return null;
  if (arm.restarted?.[1] === true) {
    return 'a new isolate at its second rung (a reload)';
  }
  const mb = arm.postGcMb ?? [];
  const [a, b] = [mb[0], mb[1]];
  if (a != null && b != null && a > 0) {
    const step = (b - a) / a;
    const pct = `${step >= 0 ? '+' : '−'}${Math.abs(step * 100).toFixed(1)}%`;
    const shown = `post-GC ${a.toFixed(1)} → ${b.toFixed(1)} MB, ${pct}`;
    if (Math.abs(step) > RELOAD_STEP) {
      return `${shown}: the page load before the arm was still settling`;
    }
    const rest: number[] = [];
    for (let i = 2; i < mb.length; i++) {
      const [p, q] = [mb[i - 1], mb[i]];
      if (p != null && q != null) rest.push(q - p);
    }
    if (
      rest.length > 0 &&
      Math.abs(step) > 0.01 &&
      Math.sign(b - a) !== Math.sign(median(rest)) &&
      median(rest) !== 0
    ) {
      return `${shown}, against every later interval`;
    }
  }
  return arm.cycles.length >= 4 ? 'warm-up after the page load' : null;
}

export interface SkipPlan {
  /** Leading rungs left out of each arm's fit, in arm order. */
  skips: number[];
  /** Why, per arm, or null when nothing was left out and nothing needs saying. */
  reasons: Array<string | null>;
}

/**
 * How many leading rungs of each arm the fit leaves out. An explicit
 * `skip_intervals` applies to every arm, as far as each keeps two rungs. By
 * default one rung, in every arm that keeps at least two after it, as soon as
 * ANY arm's first interval is not a rate (`firstIntervalBreak`): the arms are
 * then fitted over matching windows. An arm too short to skip one says so.
 */
export function resolveSkip(
  requested: number | undefined,
  arms: ReadonlyArray<Parameters<typeof firstIntervalBreak>[0]>,
): SkipPlan {
  if (requested != null) {
    const skips = arms.map(a =>
      Math.max(0, Math.min(requested, a.cycles.length - 2)),
    );
    return {
      skips,
      reasons: skips.map(n => (n > 0 ? '`skip_intervals`' : null)),
    };
  }
  const why = arms.map(firstIntervalBreak);
  const any = why.some(w => w != null);
  const skips = arms.map(a => (any && a.cycles.length >= 3 ? 1 : 0));
  const reasons = arms.map((a, i) =>
    skips[i] > 0
      ? (why[i] ?? 'to match the other arm’s window')
      : any
        ? `kept: ${a.cycles.length} rung(s) leave no room to skip one${why[i] != null ? ` (${why[i]})` : ''}`
        : null,
  );
  return {skips, reasons};
}

/** Say so when leaving out the warm-up changed the call. */
export function warmupNote(steady: string, all: string): string {
  if (steady === all) return '';
  const head = (v: string) => v.replace(/\*\*/g, '').split(' (')[0];
  if (head(steady) === head(all)) return '';
  return ` — all-rung fit: ${head(all)}, from the warm-up interval only`;
}

/**
 * The third arm of an OFF → ON → OFF round, read against the verdict. A
 * fix's effect comes back when the fix is turned off again; drift (isolate
 * age, account state) does not.
 */
export function abaNote(
  verdict: string,
  off: number | null,
  on: number | null,
  off2: number | null,
): string {
  if (off == null || on == null) return '';
  if (!/FIX EFFECTIVE|PARTIAL/.test(verdict)) return '';
  // Called only for a round with an OFF-again arm: no rate there means the
  // reversal went unchecked, which must not read as a plain verdict.
  if (off2 == null) {
    return '; the OFF-again arm has no rate (too few measured rungs), so reversal is unchecked';
  }
  const gap = off - on;
  if (gap <= 0) return '';
  return off2 - on >= 0.5 * gap
    ? '; **reverses** in the OFF-again arm'
    : '; does **NOT** reverse in the OFF-again arm: drift, not the fix, is the likelier cause';
}

const AB_COMPARE_SCHEMA = {
  run_dir: z.string().describe('The A/B round directory (holds run.json).'),
  metrics: z
    .record(
      z.union([
        z.string(),
        z.object({code: z.string(), cap: z.number().optional()}),
      ]),
    )
    .optional()
    .describe(
      'name -> probe code, or name -> {code, cap}. Each probe assigns a number to `result`.',
    ),
  probes: z
    .string()
    .optional()
    .describe(
      'A probe set saved with `memlab_probes`, compared alongside `metrics` (with each probe\'s `cap`). Without `probes`, the set whose `match` appears in the round\'s URL filter is used, but only when no `metrics` are passed: `metrics` turn that automatic pick off. `"none"` (or `""`) uses no set.',
    ),
  census: z
    .array(z.string())
    .optional()
    .describe(
      `Built-in census populations to compare too: ${BUILTIN.map(m => m.name).join(', ')}.`,
    ),
  prelude: z
    .string()
    .optional()
    .describe('Source run before every probe (shared helpers).'),
  timeout_ms: z
    .number()
    .optional()
    .describe(
      'Per-rung probe timeout; scaled from the largest rung by default. `0` runs with no time limit.',
    ),
  max_nodes: z
    .number()
    .int()
    .min(1)
    .optional()
    .default(20000000)
    .describe('Per-rung node-visit budget for full-heap walks.'),
  skip_intervals: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Leading rungs of EACH arm to leave out of the fit. Each arm starts on a freshly loaded page, so its first interval mixes warm-up (first mounts, lazy modules, caches filling) with the per-cycle rate; on a fix-ON arm that warm-up alone has read as a REGRESSION. Default: 1 in every arm that keeps at least 2 rungs after it, as soon as any arm’s first interval is not a rate — run.json shows a new isolate at its second rung, its post-GC heap steps by more than 5% or against every later interval, or it has 4+ rungs — and the header says what was left out and why. An explicit value applies to every arm. The table shows the all-rung rate beside the steady one, and the verdict uses the steady rate.',
    ),
  totals: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      `Add rows for each arm's heap total: "${PROD_TOTAL}" (memory only a dev build holds removed; shown when the build has dev roots) and "${RAW_TOTAL}". Judge an arm by the production row: a dev-only hash table that resizes in one arm moves only the raw one.`,
    ),
};

export type AbCompareArgs = z.infer<z.ZodObject<typeof AB_COMPARE_SCHEMA>>;

/** The `memlab_ab_compare` answer; `memlab_ladder_probe` with `segment: "all"` on an A/B round returns it too. */
export async function abCompare({
  run_dir,
  metrics,
  probes: probeSet,
  census,
  prelude,
  timeout_ms,
  max_nodes,
  totals,
  skip_intervals,
}: AbCompareArgs) {
  try {
    const specs = Object.entries(
      (expandMetricRefs(metrics) ?? {}) as Record<string, MetricSpec>,
    );
    const picked =
      probeSet != null
        ? resolveProbeSet(probeSet, run_dir)
        : specs.length === 0
          ? resolveProbeSet(undefined, run_dir)
          : null;
    if (picked != null) {
      for (const [name, p] of Object.entries(picked.set.probes)) {
        // A metric the caller named wins over a set probe of that name.
        if (specs.some(([n]) => n === name)) continue;
        specs.push([name, {code: p.code, cap: p.cap}]);
      }
      // The set's probes need its prelude; the caller's runs after it.
      if (picked.set.prelude != null) {
        prelude =
          prelude == null
            ? picked.set.prelude
            : `${picked.set.prelude}\n${prelude}`;
      }
    }
    const builtins = BUILTIN.filter(b => (census ?? []).includes(b.name));
    const unknown = (census ?? []).filter(
      c => !BUILTIN.some(b => b.name === c),
    );
    if (unknown.length > 0) {
      return errorResult(
        new Error(
          `Unknown census population(s): ${unknown.join(', ')}. Known: ${BUILTIN.map(b => b.name).join(', ')}.`,
        ),
      );
    }
    if (specs.length === 0 && builtins.length === 0 && !totals) {
      return errorResult(
        new Error(
          'Pass `metrics` (probe code) and/or `census` populations, or leave `totals` on.',
        ),
      );
    }
    const arms = readArms(run_dir);
    // The runner's per-rung measureUserAgentSpecificMemory, which covers
    // workers and wasm that no page snapshot holds.
    const uasmOf = new Map<string, number>();
    try {
      const manifest = loadRunManifest(run_dir);
      manifest.paths.forEach((p, i) => {
        const u = manifest.uaMemoryPerRung[i];
        // KB, like the heap rows, to clear the verdict's noise floor.
        if (u != null) uasmOf.set(p, Math.round(u.totalMb * 1024));
      });
    } catch {
      // The arms were read; a manifest this module cannot parse further
      // only costs the UASM row.
    }
    const withUasm = totals && arms.some(a => a.paths.some(p => uasmOf.has(p)));
    const probes = specs.map(([name, spec]) => ({
      name,
      code: typeof spec === 'string' ? spec : spec.code,
    }));
    const caps = new Map(
      specs.map(([name, spec]) => [
        name,
        typeof spec === 'string' ? undefined : spec.cap,
      ]),
    );
    const names = [
      ...probes.map(p => p.name),
      ...builtins.map(b => b.name),
      ...(totals ? [PROD_TOTAL, RAW_TOTAL, NATIVE_TOTAL] : []),
      ...(withUasm ? [UASM_TOTAL] : []),
    ];
    // Series are keyed by name; two metrics sharing one would interleave.
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup != null) {
      return errorResult(
        new Error(
          `metric name "${dup}" is used twice (a \`metrics\` key and a \`census\` population share it); rename one.`,
        ),
      );
    }

    // arm -> metric -> per-rung value
    const values = new Map<string, Map<string, Array<number | null>>>();
    const errors: string[] = [];
    // metric -> arm -> first probe error, so a probe that fails on every
    // rung of an arm says WHY in its verdict instead of "did not measure".
    const firstError = new Map<string, Map<string, string>>();
    // Every arm is resolved before any rung loads, so a bad arm fails in a
    // second rather than after the other arm's parses.
    const plans = arms.map(arm => {
      const perMetric = new Map<string, Array<number | null>>(
        names.map(n => [
          n,
          new Array<number | null>(arm.paths.length).fill(null),
        ]),
      );
      values.set(arm.name, perMetric);
      const {rungs, largestMB} = resolveRungs(arm.paths);
      // The fits pair arm.cycles with these values by position, so the
      // two must describe the same rungs.
      if (rungs.length !== arm.cycles.length) {
        throw new Error(
          `${arm.name} arm: ${rungs.length} snapshot(s) but ${arm.cycles.length} cycle count(s) in run.json; refusing to pair them by position.`,
        );
      }
      return {
        arm,
        perMetric,
        rungs,
        timeout: scaledTimeoutMs(largestMB, timeout_ms),
      };
    });
    // Both arms in one visit, the rungs already parsed first; each value
    // still goes to its arm and rung position.
    const visits = plans.flatMap((plan, pi) =>
      plan.rungs.map((rung, ri) => ({pi, ri, rung})),
    );
    for (const vi of residentFirst(visits.map(v => v.rung.localPath))) {
      const {pi, ri, rung} = visits[vi];
      const {arm, perMetric, timeout} = plans[pi];
      const recordError = (name: string, rungLabel: string, msg: string) => {
        const byArm = firstError.get(name) ?? new Map();
        if (!byArm.has(arm.name)) byArm.set(arm.name, msg);
        firstError.set(name, byArm);
        if (errors.length < 5) {
          errors.push(`${arm.name} ${rungLabel} ${name}: ${msg}`);
        }
      };
      const put = (name: string, v: number | null) => {
        const ys = perMetric.get(name);
        if (ys != null) ys[ri] = v;
      };
      armScanBudgetFor(timeout);
      // One parse per rung: the probes' own load borrows this one, and
      // the census reads the same graph. An unreadable rung costs that
      // rung's values, not the whole comparison.
      let measured: {
        out: Awaited<ReturnType<typeof probeRung>>;
        counts: Map<string, number> | null;
        heap: {raw: number; prod: number | null; native: number} | null;
      } | null = null;
      try {
        measured = await withSnapshotAt(rung.localPath, async snap => {
          const out =
            probes.length > 0
              ? await probeRung(
                  rung.localPath,
                  probes,
                  timeout,
                  max_nodes,
                  prelude,
                )
              : new Map();
          let counts: Map<string, number> | null = null;
          if (builtins.length > 0) {
            try {
              counts = countOne(snap, builtins, []);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              for (const b of builtins) {
                recordError(b.name, rung.label, `census: ${msg}`);
              }
            }
          }
          return {out, counts, heap: totals ? heapTotals(snap) : null};
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        for (const n of names) recordError(n, rung.label, msg);
      }
      for (const p of probes) {
        const o = measured?.out.get(p.name);
        const value = o?.value ?? null;
        // NaN or Infinity is not a reading; it fails the rung like an
        // error would.
        const nonFinite = value != null && !Number.isFinite(value);
        put(p.name, nonFinite ? null : value);
        const error = o?.error ?? (nonFinite ? `returned ${value}` : null);
        if (error != null) recordError(p.name, rung.label, error);
      }
      for (const b of builtins) {
        put(b.name, measured?.counts?.get(b.name) ?? null);
      }
      if (totals) {
        put(PROD_TOTAL, measured?.heap?.prod ?? null);
        put(RAW_TOTAL, measured?.heap?.raw ?? null);
        put(NATIVE_TOTAL, measured?.heap?.native ?? null);
      }
      if (withUasm) {
        put(UASM_TOTAL, uasmOf.get(arm.paths[ri]) ?? null);
      }
    }

    const [off, on] = arms;
    const off2 = arms.find(a => a.name === 'off2') ?? null;
    // Some rungs missing: the verdict is fitted on the rest, and says so.
    const partialNote = (
      offYs: Array<number | null>,
      onYs: Array<number | null>,
    ): string => {
      const missing = [...offYs, ...onYs].filter(v => v == null).length;
      return missing > 0
        ? `(${missing} rung(s) failed; fitted on the rest) `
        : '';
    };
    const failedArm = (
      name: string,
      offYs: Array<number | null>,
      onYs: Array<number | null>,
    ): string | null => {
      for (const [arm, ys] of [
        ['off', offYs],
        ['on', onYs],
      ] as const) {
        const err = firstError.get(name)?.get(arm);
        if (ys.length > 0 && ys.every(v => v == null) && err != null) {
          return `CANNOT JUDGE (probe failed on every ${arm.toUpperCase()} rung: ${err.slice(0, 80)})`;
        }
      }
      return null;
    };
    // No dev roots on either arm: the production row would repeat the raw
    // one as "did not measure".
    const shown = names.filter(
      name =>
        name !== PROD_TOTAL ||
        arms.some(arm =>
          (values.get(arm.name)?.get(name) ?? []).some(v => v != null),
        ),
    );
    const plan = resolveSkip(skip_intervals, arms);
    const skipOf = (name: string) =>
      plan.skips[arms.findIndex(a => a.name === name)] ?? 0;
    const skip = Math.max(...plan.skips);
    const steadyOf =
      (name: string) =>
      <T>(xs: T[]): T[] =>
        xs.slice(skipOf(name));
    const offSteady = steadyOf('off');
    const onSteady = steadyOf('on');
    const rows = shown.map(name => {
      const offYs = values.get('off')?.get(name) ?? [];
      const onYs = values.get('on')?.get(name) ?? [];
      const offFit = rateOf(offSteady(off.cycles), offSteady(offYs));
      const onFit = rateOf(onSteady(on.cycles), onSteady(onYs));
      const offAll = rateOf(off.cycles, offYs);
      const onAll = rateOf(on.cycles, onYs);
      const peak = (ys: Array<number | null>): number | null => {
        const nums = ys.filter((v): v is number => v != null);
        return nums.length > 0 ? Math.max(...nums) : null;
      };
      // The cap gate follows the fit: a warm-up rung over the cap must
      // not let a steady state that never reaches it be judged.
      const offMax = peak(offYs);
      const offSteadyMax = peak(offSteady(offYs));
      const fmt = (
        f: ReturnType<typeof rateOf>,
        all: ReturnType<typeof rateOf>,
        skipped: number,
      ) =>
        f == null
          ? '—'
          : `${signed(f.slope)} (r² ${f.r2.toFixed(2)})` +
            (skipped > 0 && all != null
              ? `; all rungs ${signed(all.slope)}`
              : '');
      const ratio =
        offFit != null && onFit != null && Math.abs(offFit.slope) > 1e-9
          ? (onFit.slope / offFit.slope).toFixed(2)
          : '—';
      const verdict = abVerdict(
        offFit?.slope ?? null,
        onFit?.slope ?? null,
        offSteadyMax,
        caps.get(name),
        offGrowth(offSteady(off.cycles), offSteady(offYs)),
      );
      const allVerdict =
        skip > 0
          ? abVerdict(
              offAll?.slope ?? null,
              onAll?.slope ?? null,
              offMax,
              caps.get(name),
              offGrowth(off.cycles, offYs),
            )
          : verdict;
      const off2Ys = off2 != null ? (values.get('off2')?.get(name) ?? []) : [];
      const off2Fit =
        off2 != null
          ? rateOf(steadyOf('off2')(off2.cycles), steadyOf('off2')(off2Ys))
          : null;
      return [
        name,
        offYs.map(v => (v == null ? '—' : formatNumber(v))).join(' → '),
        fmt(offFit, offAll, skipOf('off')),
        onYs.map(v => (v == null ? '—' : formatNumber(v))).join(' → '),
        fmt(onFit, onAll, skipOf('on')),
        ...(off2 != null
          ? [
              off2Fit == null
                ? '—'
                : `${signed(off2Fit.slope)} (r² ${off2Fit.r2.toFixed(2)})`,
            ]
          : []),
        ratio,
        failedArm(name, offYs, onYs) ??
          partialNote(offYs, onYs) +
            verdict +
            warmupNote(verdict, allVerdict) +
            (off2 != null
              ? abaNote(
                  verdict,
                  offFit?.slope ?? null,
                  onFit?.slope ?? null,
                  off2Fit?.slope ?? null,
                )
              : ''),
      ];
    });

    const lines = [
      `## A/B: \`${off.prop ?? '?'}\` = ${JSON.stringify(off.value)} (OFF) vs ${JSON.stringify(on.value)} (ON)`,
      '',
      `OFF arm: ${off.paths.length} rungs, cycles ${off.cycles.join(', ')}. ON arm: ${on.paths.length} rungs, cycles ${on.cycles.join(', ')}.` +
        (off2 != null
          ? ` OFF again: ${off2.paths.length} rungs, cycles ${off2.cycles.join(', ')} (an OFF → ON → OFF round: an effect that is the fix reverses in the third arm; one that is drift does not).`
          : '') +
        ' Each arm is fitted against its own cycles' +
        (skip > 0
          ? ', leaving out what follows the page load (`skip_intervals: 0` fits every rung):'
          : '.'),
      ...arms.flatMap((a, i) => {
        const why = plan.reasons[i];
        if (why == null) return [];
        const n = plan.skips[i];
        const label = a.name === 'off2' ? 'OFF again' : a.name.toUpperCase();
        return n > 0
          ? [`- ${label}: left out c${a.cycles[0]}→c${a.cycles[n]} (${why}).`]
          : [`- ${label}: ${why}.`];
      }),
      '',
      ...(picked != null
        ? [
            `_Probe set \`${picked.name}\`${picked.auto ? ` (its \`match\` \`${picked.set.match}\` is in the round's URL filter)` : ''}._`,
            '',
          ]
        : []),
      markdownTable(
        [
          'Metric',
          'OFF series',
          'OFF Δ/cycle',
          'ON series',
          'ON Δ/cycle',
          ...(off2 != null ? ['OFF again Δ/cycle'] : []),
          'ON/OFF',
          'Verdict',
        ],
        rows,
      ),
      '',
    ];
    if (errors.length > 0) {
      lines.push('Probe errors:', ...errors.map(e => `- ${e}`), '');
    }
    if (shown.includes(PROD_TOTAL)) {
      lines.push(
        '_Judge the arm totals by the production-only row. Where the raw row disagrees, the difference is memory only a dev build holds (a Fast Refresh or `_debug*` table resizing in one arm, for example)._',
        '',
      );
    }
    lines.push(
      '_FIX EFFECTIVE = the ON rate is at most 20% of the OFF rate; NO EFFECT = at least 80%. A verdict is about the RATE: a first-mount step shows up in the series but not in the rate. Confirm an effective fix on a second round before filing it — one A/B is one sample._',
    );
    return toolResult(lines.join('\n'));
  } catch (err) {
    return errorResult(err);
  }
}

export function registerAbCompare(server: McpServer): void {
  server.tool(
    'memlab_ab_compare',
    "Judge an A/B round (`hunt_runner --ab`) in one call: run the same probes on the OFF arm and the ON arm, fit each arm against its own cycles, and print one table with per-cycle rates, the ON/OFF ratio and a verdict per metric — FIX EFFECTIVE / PARTIAL / NO EFFECT / CANNOT JUDGE. Each arm's heap total is a row too, production-only beside raw, so a dev-only resize in one arm is not read as that arm growing more; so is the native memory JS pins (`memlab_native_pin_cost`), which no heap total includes, and the runner's `measureUserAgentSpecificMemory` when it recorded one. Each arm's first interval is left out of its fit by default (`skip_intervals`) when the round shows the page load before an arm still settling (a post-GC step, a new isolate) or an arm has 4+ rungs, and the header names what was left out; that warm-up is not a per-cycle rate. " +
      'Reads the arms from run.json `ab`. Probes are `memlab_eval` code assigning a number to `result` (as in `memlab_ladder_probe`); `census` adds built-in `memlab_census` populations. Give a metric a `cap` when the fix bounds a population at a size: a round whose OFF arm never reached the cap cannot show the fix working, and is reported CANNOT JUDGE rather than NO EFFECT.',
    AB_COMPARE_SCHEMA,
    async args => abCompare(args),
  );
}

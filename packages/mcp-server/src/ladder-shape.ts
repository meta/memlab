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
 * A one-word shape for a per-rung series, so a ladder table says what kind of
 * growth each row is instead of only how much.
 *
 * The decisive data in several rounds was exactly this distinction: a detached
 * population that jumped 1,045 -> 4,483 at the first rung and then grew +596
 * per rung is a one-time mount plus a per-cycle leak, while the same end-to-end
 * delta spread evenly is a leak from the start, and one that falls back at the
 * end is backlog. A first-to-last delta reads all three the same.
 */

import {linearFit} from './tools/ladder-probe.js';

export type LadderShape =
  | 'FLAT'
  | 'DRAINS'
  | 'STEP'
  | 'STEP+LINEAR'
  | 'LINEAR'
  | 'SATURATING'
  | 'ONSET'
  | 'NOISY';

export function ladderShape(
  values: Array<number | null>,
  axis?: number[] | null,
): LadderShape {
  const pts = values
    .map((v, i) => ({x: axis?.[i] ?? i, y: v}))
    .filter((p): p is {x: number; y: number} => p.y != null);
  if (pts.length < 3) return 'NOISY';
  const ys = pts.map(p => p.y);
  const first = ys[0];
  const last = ys[ys.length - 1];
  const peak = Math.max(...ys);
  const scale = Math.max(Math.abs(first), Math.abs(peak), 1);
  if (peak - Math.min(...ys) < 0.05 * scale) return 'FLAT';
  // Ending below the first rung is a drain too, even when the first rung was
  // the peak. Otherwise it must give back at least half its rise: a series
  // that grew hard and dipped at the last rung still retains most of it, and
  // calling that backlog would clear a leak.
  if (last < first || (peak > first && last < peak - 0.5 * (peak - first))) {
    return 'DRAINS';
  }
  if (last === first) return 'FLAT';
  const post = linearFit(
    pts.slice(1).map(p => p.x),
    ys.slice(1),
  );
  const postRise = ys[ys.length - 1] - ys[1];
  const step = ys[1] - ys[0];
  // Rates over the x axis, not over point indices: an unreadable interior
  // rung is dropped from `pts`, and counting indices would then shrink the
  // span the later rise is spread over.
  const stepRate = step / Math.max(pts[1].x - pts[0].x, 1e-9);
  const rateAfter = postRise / Math.max(pts[pts.length - 1].x - pts[1].x, 1e-9);
  // A step is a claim about the jump from the FIRST rung to the second; with
  // either unreadable, ys[0] -> ys[1] spans other rungs and is not the mount.
  const firstTwoRead = values[0] != null && values[1] != null;
  if (
    firstTwoRead &&
    stepRate > 3 * Math.max(rateAfter, 0) &&
    step > 0.3 * (last - first)
  ) {
    return postRise > 0.1 * (last - first) && post.r2 >= 0.9
      ? 'STEP+LINEAR'
      : 'STEP';
  }
  const all = linearFit(
    pts.map(p => p.x),
    ys,
  );
  if (all.r2 >= 0.9) return 'LINEAR';
  // Still rising, but the later rungs add far less than the earlier ones: a
  // working set filling toward a bound, which needs a longer ladder (and
  // memlab_rate_model) before it can be called either way.
  const monotonic = ys.every((y, i) => i === 0 || y >= ys[i - 1]);
  // Halves split on the axis, and compared as rates, so a dropped interior
  // rung does not move the midpoint off the middle of the ladder.
  const xMid = (pts[0].x + pts[pts.length - 1].x) / 2;
  let mid = 1;
  for (let i = 2; i < pts.length - 1; i++) {
    if (Math.abs(pts[i].x - xMid) < Math.abs(pts[mid].x - xMid)) mid = i;
  }
  const early = (ys[mid] - ys[0]) / Math.max(pts[mid].x - pts[0].x, 1e-9);
  const late =
    (ys[ys.length - 1] - ys[mid]) /
    Math.max(pts[pts.length - 1].x - pts[mid].x, 1e-9);
  if (monotonic && late < 0.5 * early) return 'SATURATING';
  // Flat for the first half, rising in the second: a leak that starts
  // mid-ladder (a cache filling up, a threshold crossed). Growth, not noise.
  if (monotonic && late > 0 && early <= 0.1 * late) return 'ONSET';
  return 'NOISY';
}

/**
 * What the settle rung (idle + forced GC after the last driven rung) says
 * about one grower: `HELD` when more than a tenth of its growth survived,
 * `DRAINED` when it fell back to (or under) a tenth of it. Null when the row
 * did not grow, or there is no settle reading.
 *
 * The same 10% bar as `memlab_leak_report` and `memlab_shape_census_diff`, so
 * the tools agree on what drained. A ladder that stops at its last driven
 * rung cannot tell in-flight work from retention: one round read
 * 18 -> 1,239 -> 1,239 -> 1,239 detached nodes as a STEP, and the settle rung
 * held none of the growth.
 */
export type SettleVerdict = 'HELD' | 'DRAINED';

export const SETTLE_DRAIN_THRESHOLD = 0.1;

export function settleVerdict(
  first: number | null,
  last: number | null,
  settle: number | null,
): SettleVerdict | null {
  if (first == null || last == null || settle == null) return null;
  const grew = last - first;
  if (grew <= 0) return null;
  const kept = (settle - first) / grew;
  return kept <= SETTLE_DRAIN_THRESHOLD ? 'DRAINED' : 'HELD';
}

/**
 * The shape cell for a row read against its settle rung. A growth shape that
 * drained at settle is not a leak shape, so it is never printed bare: the cell
 * reads `DRAINS at settle (driven: STEP)`, and a digest that lifts rows by
 * their shape word does not lift it.
 */
export function shapeWithSettle(
  shape: LadderShape,
  verdict: SettleVerdict | null,
): string {
  if (verdict !== 'DRAINED' || shape === 'FLAT' || shape === 'DRAINS') {
    return shape;
  }
  return `DRAINS at settle (driven: ${shape})`;
}

/**
 * The growth shape every ladder table prints, from one helper so the tools
 * agree. "Monotonic" was true of a step that then went flat for the rest of
 * the ladder (327 → 427 → 427 → 427 under an idle control), and a reader took
 * the `yes` for a leak. The shape says which kind of growth it is, and only
 * one kind is a leak candidate.
 */
export type GrowthShape =
  | 'linear'
  | 'step→flat'
  | 'late-step'
  | 'drains-at-settle'
  | 'transient'
  | 'flat'
  | 'unknown';

export interface GrowthShapeResult {
  shape: GrowthShape;
  /** For `drains-at-settle`: the shape of the driven rungs alone. */
  driven: GrowthShape;
  /** Δ over the last driven interval; null with fewer than two readings. */
  lastDelta: number | null;
  /** Δ per cycle of each driven interval (per interval when cycles are unknown). */
  intervalRates: number[];
  /** Whether `intervalRates` are per cycle. */
  perCycle: boolean;
  /** Share of the driven growth still there at settle; null without a settle reading or growth. */
  settleKept: number | null;
  /** `linear`, non-zero last-interval Δ, and not drained at settle. */
  leakCandidate: boolean;
}

/** The rule printed above every table with a Shape column. */
export const SHAPE_RULE =
  '_Shape: only `linear` (every interval grows, at a similar or rising rate per cycle) with a non-zero **last-interval Δ** that survives the settle rung is a leak candidate. `step→flat` (all growth in the first interval), `late-step`, `transient`, `drains-at-settle` and `flat` are not; `unknown` needs more rungs (two readings cannot tell a rate from a step)._';

// An interval adding less than this share of an even split of the growth is
// not growing.
const QUIET_SHARE = 0.1;
// Highest-to-lowest per-cycle rate a `linear` series may span.
const LINEAR_RATE_SPAN = 4;
// On a row the driven rungs did not grow, a rise at the settle rung under
// this share of the series' scale is noise.
const SETTLE_NOISE_SHARE = 0.05;
// A driven series whose range is under this share of its scale is flat.
const FLAT_RANGE_SHARE = 1e-3;

/**
 * Per-cycle rates that read as one rate: within `LINEAR_RATE_SPAN` of each
 * other, or never falling. Growth that speeds up (more duplicated work every
 * cycle) is at least as much a leak as a steady rate; one that slows is
 * filling toward a bound.
 */
function steadyOrRising(rates: readonly number[]): boolean {
  const pos = rates.filter(r => r > 0);
  if (pos.length === 0) return false;
  const span = Math.max(...pos) / Math.max(Math.min(...pos), 1e-12);
  return (
    span <= LINEAR_RATE_SPAN ||
    rates.every((r, i) => i === 0 || r >= rates[i - 1])
  );
}

function drivenShape(
  ys: number[],
  deltas: number[],
  rates: number[],
): GrowthShape {
  const first = ys[0];
  const last = ys[ys.length - 1];
  const peak = Math.max(...ys);
  const low = Math.min(...ys);
  const scale = Math.max(Math.abs(first), Math.abs(peak), 1);
  // A small range on a large population is flat, unless every interval
  // grew at one rate: +300 per interval on a million is still a rate.
  const everyUp =
    deltas.length >= 2 && deltas.every(d => d > 0) && steadyOrRising(rates);
  if (peak - low <= FLAT_RANGE_SHARE * scale && !everyUp) return 'flat';
  const grew = last - first;
  // Rose and gave back at least half of it, or ended below the start.
  if (grew <= 0 || peak - last >= 0.5 * (peak - first)) return 'transient';
  if (deltas.length < 2) return 'unknown';
  const quiet = (QUIET_SHARE * grew) / deltas.length;
  const growing = deltas.map(d => d > quiet);
  if (growing.every(Boolean)) {
    return steadyOrRising(rates) ? 'linear' : 'unknown';
  }
  const lastQuiet = Math.abs(deltas[deltas.length - 1]) <= quiet;
  if (growing[0] && deltas[0] >= 0.8 * grew && lastQuiet) return 'step→flat';
  const big = deltas.indexOf(Math.max(...deltas));
  if (
    big > 0 &&
    deltas[big] >= 0.6 * grew &&
    deltas.every((d, i) => i === big || Math.abs(d) <= quiet)
  ) {
    return 'late-step';
  }
  // Growth that compounds (doubling every cycle) puts its early intervals
  // under the quiet bar only because the late ones are so large.
  if (
    deltas.every(d => d > 0) &&
    rates.every((r, i) => i === 0 || r >= rates[i - 1])
  ) {
    return 'linear';
  }
  return 'unknown';
}

/**
 * Most of the growth arrived after the driving stopped: a step no driven
 * interval shows. Measured from the first rung, so a series that shrank or
 * stayed flat needs the settle rung to rise above where it started, and by
 * more than noise (a one-unit blip on an idle row is not growth). On a row
 * whose driven rungs grew and kept it (a driven shape other than `flat` or
 * `transient`), the noise floor is at most that growth: +9,100 at settle after
 * +900 driven is a settle step on a million-object row too. The floor never
 * drops below the band a driven series reads as flat in (0.1% of the scale),
 * so a few objects of drift are not a step on a large row. A driven `flat` or
 * `transient` row keeps the whole floor: its net rise (one unit, or what was
 * left after giving most of it back) says nothing about the row's noise.
 */
function arrivesAtSettle(
  ys: readonly number[],
  settle: number | null | undefined,
  driven: GrowthShape,
): boolean {
  if (settle == null || !Number.isFinite(settle)) return false;
  const first = ys[0];
  const lastY = ys[ys.length - 1];
  const scale = Math.max(
    Math.abs(first),
    Math.abs(Math.max(...ys)),
    Math.abs(settle),
    1,
  );
  const settleRise = settle - lastY;
  const total = settle - first;
  const drivenRise = lastY - first;
  const floor = SETTLE_NOISE_SHARE * scale;
  const kept = driven !== 'flat' && driven !== 'transient' && drivenRise > 0;
  const noise = kept
    ? Math.min(floor, Math.max(drivenRise, FLAT_RANGE_SHARE * scale))
    : floor;
  return settleRise > noise && total > noise && settleRise >= 0.5 * total;
}

/**
 * Shape of one row: its readings at the driven rungs (null = not read), the
 * cycles at each (null or absent = use the rung position), and its settle
 * reading when the ladder has one. A settle-less ladder gets the driven shape;
 * a two-rung ladder that grew is `unknown`.
 */
export function growthShape(
  driven: ReadonlyArray<number | null>,
  opts: {
    cycles?: ReadonlyArray<number | null> | null;
    settle?: number | null;
  } = {},
): GrowthShapeResult {
  const pts: Array<{x: number; y: number; at: number}> = [];
  driven.forEach((y, i) => {
    if (y != null && Number.isFinite(y)) {
      pts.push({x: opts.cycles?.[i] ?? Number.NaN, y, at: i});
    }
  });
  // A cycle axis that does not rise at every rung (a rung re-captured at the
  // same count, an idle round, two arms' axes end to end) is no rate axis:
  // read the rungs by position, which keeps an unread rung's place.
  const perCycle =
    pts.length > 1 &&
    pts.every(
      (p, k) => Number.isFinite(p.x) && (k === 0 || p.x > pts[k - 1].x),
    );
  if (!perCycle) pts.forEach(p => (p.x = p.at));
  const deltas = pts.slice(1).map((p, i) => p.y - pts[i].y);
  const rates = pts
    .slice(1)
    .map((p, i) => (p.y - pts[i].y) / Math.max(p.x - pts[i].x, 1e-9));
  const lastDelta = deltas.length > 0 ? deltas[deltas.length - 1] : null;
  if (pts.length < 2) {
    return {
      shape: 'unknown',
      driven: 'unknown',
      lastDelta,
      intervalRates: rates,
      perCycle,
      settleKept: null,
      leakCandidate: false,
    };
  }
  const ys = pts.map(p => p.y);
  const shape = drivenShape(ys, deltas, rates);
  const grew = ys[ys.length - 1] - ys[0];
  const settle = opts.settle;
  const settleKept =
    settle != null && Number.isFinite(settle) && grew > 0
      ? (settle - ys[0]) / grew
      : null;
  const drained = settleKept != null && settleKept <= SETTLE_DRAIN_THRESHOLD;
  const lateAtSettle = arrivesAtSettle(ys, settle, shape);
  return {
    shape:
      drained && shape !== 'flat'
        ? 'drains-at-settle'
        : lateAtSettle
          ? 'late-step'
          : shape,
    driven: shape,
    lastDelta,
    intervalRates: rates,
    perCycle,
    settleKept,
    leakCandidate:
      shape === 'linear' &&
      !lateAtSettle &&
      lastDelta != null &&
      lastDelta > 0 &&
      !drained,
  };
}

/** `linear`, `drains-at-settle (driven: step→flat)`, `linear (no settle)`. */
export function shapeCell(r: GrowthShapeResult, hasSettle: boolean): string {
  if (r.shape === 'drains-at-settle') {
    return `drains-at-settle (driven: ${r.driven})`;
  }
  return r.shape === 'linear' && !hasSettle ? 'linear (no settle)' : r.shape;
}

function rateText(n: number): string {
  const a = Math.abs(n);
  const body =
    a === 0
      ? '0'
      : a >= 100
        ? Math.round(a).toLocaleString('en-US')
        : a >= 0.01
          ? a.toFixed(2).replace(/\.?0+$/, '')
          : a.toPrecision(2);
  return n > 0 ? `+${body}` : n < 0 ? `−${body}` : body;
}

/** Each driven interval's rate, `+3.03 · 0 · 0`. */
export function intervalRatesCell(r: GrowthShapeResult): string {
  return r.intervalRates.length === 0
    ? '—'
    : r.intervalRates.map(rateText).join(' · ');
}

/** The last driven interval's Δ, signed. */
export function lastDeltaCell(r: GrowthShapeResult): string {
  return r.lastDelta == null ? '—' : rateText(r.lastDelta);
}

/** A rung that is the idle + forced-GC capture after the driven ones. */
export function isSettleLabel(label: string): boolean {
  return /(^|[^a-z])settle([^a-z]|$)/i.test(label);
}

/**
 * A ladder's driven items and its settle reading. Every item named like a
 * settle capture leaves the driven series (a second one read as the last
 * driven rung would decide its shape); the last of them is the settle
 * reading, a re-capture replacing the earlier one, which is `skipped`.
 */
export function splitSettle<T>(
  items: readonly T[],
  isSettle: (item: T) => boolean,
): {driven: T[]; settle: T | null; skipped: T[]} {
  const driven: T[] = [];
  const settles: T[] = [];
  for (const item of items) (isSettle(item) ? settles : driven).push(item);
  return {
    driven,
    settle: settles.length > 0 ? settles[settles.length - 1] : null,
    skipped: settles.slice(0, -1),
  };
}

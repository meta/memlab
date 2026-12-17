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
 * In-page values the leak-hunt runner recorded per rung (`--rung-metric`,
 * written to run.json `rungs[].metrics`), fitted per cycle. They are read
 * from the live page, so they need no snapshot load and no holder name — the
 * reliable series on a minified build.
 */

import fs from 'fs';
import path from 'path';
import {linearFit} from './tools/ladder-probe.js';
import {formatNumber, markdownTable} from './utils.js';

// In-page strings go into table cells: a newline or a `|` would split the row.
function cell(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/\|/g, '\\|');
}

interface RawRung {
  index?: number;
  cycles?: number;
  metrics?: Record<string, unknown>;
}

export function rungMetricSeries(runDir: string):
  | {
      cycles: number[];
      series: Map<string, Array<number | null>>;
      display: Map<string, string[]>;
      /** Each rung's ladder segment (0 before the first split). */
      segments: number[];
    }
  | {error: string}
  | null {
  let rungs: RawRung[];
  let splits: number[];
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
    ) as {rungs?: RawRung[]; ladder_splits_after_rung?: unknown};
    rungs = raw.rungs ?? [];
    splits = Array.isArray(raw.ladder_splits_after_rung)
      ? raw.ladder_splits_after_rung.filter(
          (n): n is number => typeof n === 'number',
        )
      : [];
  } catch (err) {
    return {error: err instanceof Error ? err.message : String(err)};
  }
  const names = new Set<string>();
  for (const r of rungs)
    for (const k of Object.keys(r.metrics ?? {})) names.add(k);
  if (names.size === 0) return null;
  const series = new Map<string, Array<number | null>>();
  // Non-numeric values (a socket state, a flag) are shown, not fitted.
  const display = new Map<string, string[]>();
  for (const name of names) {
    display.set(
      name,
      rungs.map(r => {
        const v = r.metrics?.[name];
        if (v == null) return '—';
        return typeof v === 'number'
          ? formatNumber(v)
          : cell(String(v).slice(0, 80));
      }),
    );
    // A series that is non-numeric on any rung (a state string on some, a
    // count on others) is shown, not fitted: a slope over its numeric subset
    // would describe a metric that is not a number.
    const mixed = rungs.some(r => {
      const v = r.metrics?.[name];
      return v != null && !(typeof v === 'number' && Number.isFinite(v));
    });
    series.set(
      name,
      rungs.map(r => {
        const v = r.metrics?.[name];
        return !mixed && typeof v === 'number' && Number.isFinite(v) ? v : null;
      }),
    );
  }
  // A rung without a cycle count has no x; it is shown but not fitted.
  return {
    cycles: rungs.map(r => r.cycles ?? NaN),
    series,
    display,
    segments: rungs.map(
      (r, i) => splits.filter(after => (r.index ?? i) > after).length,
    ),
  };
}

function fitCell(pts: Array<{x: number; y: number}>): string {
  const fit =
    pts.length >= 2 && new Set(pts.map(p => p.x)).size >= 2
      ? linearFit(
          pts.map(p => p.x),
          pts.map(p => p.y),
        )
      : null;
  return fit == null
    ? '—'
    : `${fit.slope >= 0 ? '+' : ''}${fit.slope.toFixed(3)} (r² ${fit.r2.toFixed(2)})`;
}

/** A markdown section for the run's rung metrics, or [] when it has none. */
export function rungMetricsSection(runDir: string): string[] {
  const data = rungMetricSeries(runDir);
  if (data == null) return [];
  if ('error' in data) {
    return [
      `_In-page rung metrics: could not read ${path.join(runDir, 'run.json')} (${cell(data.error)}); any \`--rung-metric\` series are not shown._`,
      '',
    ];
  }
  const rows: string[][] = [];
  const segmentCount = Math.max(0, ...data.segments) + 1;
  for (const [name, ys] of data.series) {
    const pts = ys
      .map((y, i) => ({x: data.cycles[i], y, seg: data.segments[i]}))
      .filter(
        (p): p is {x: number; y: number; seg: number} =>
          p.y != null && Number.isFinite(p.x),
      );
    // A fit across a ladder split mixes two isolates (a reload resets an
    // in-page counter): each segment is fitted on its own.
    const rate =
      segmentCount === 1
        ? fitCell(pts)
        : Array.from(
            {length: segmentCount},
            (_, seg) =>
              `seg ${seg + 1} ${fitCell(pts.filter(p => p.seg === seg))}`,
          ).join('; ');
    rows.push([
      `\`${cell(name)}\``,
      (data.display.get(name) ?? []).join(' → '),
      rate,
    ]);
  }
  return [
    '### In-page rung metrics (`--rung-metric`, from run.json)',
    '',
    markdownTable(['Metric', 'Per rung', 'Δ/cycle'], rows),
    '',
    ...(segmentCount > 1
      ? [
          `_The ladder splits into ${segmentCount} segments (a reload or an A/B arm each starts a new page): each is fitted on its own, since a fit across a split describes no single page._`,
          '',
        ]
      : []),
  ];
}

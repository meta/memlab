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

/**
 * Growth that is a fixed multiple of one request path's count at every rung:
 * the classes a per-request leak leaves behind (a record, its closures, its
 * module entry) each read as their own leak candidate, and one lock names the
 * cause they share.
 */
export interface RequestLock {
  path: string;
  /** Instances added per request of `path`. */
  perRequest: number;
  /** Requests of `path` across the driven rungs. */
  requests: number;
}

type Rung = {
  path?: unknown;
  requests?: {top?: Array<{path?: unknown; count?: unknown}>; error?: unknown};
};

/**
 * Requests per exact path, summed up to each driven rung, from run.json's
 * per-rung request windows (each counts the requests since the previous
 * rung). Null when a window after the first driven rung is unreadable:
 * the lock reads only differences between driven rungs, which the windows
 * up to the first one do not change.
 */
export function requestSeries(
  runDir: string,
  driven: readonly string[],
): Map<string, number[]> | null {
  let rungs: Rung[];
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
    ) as {rungs?: Rung[]};
    rungs = raw.rungs ?? [];
  } catch {
    return null;
  }
  const indexOf = (p: string): number => {
    const exact = rungs.findIndex(r => r.path === p);
    if (exact >= 0) return exact;
    const base = path.basename(p).replace(/\.gz$/, '');
    return rungs.findIndex(
      r =>
        typeof r.path === 'string' &&
        path.basename(r.path).replace(/\.gz$/, '') === base,
    );
  };
  const at = driven.map(indexOf);
  if (at.length === 0 || at.some(i => i < 0)) return null;
  const first = Math.min(...at);
  const last = Math.max(...at);
  const running = new Map<string, number>();
  const byRung: Array<Map<string, number>> = [];
  for (let i = 0; i <= last; i++) {
    const req = rungs[i].requests;
    if (req == null || req.error != null || !Array.isArray(req.top)) {
      // Up to the first driven rung a window adds the same to every one.
      if (i <= first) {
        byRung.push(new Map(running));
        continue;
      }
      return null;
    }
    for (const row of req.top) {
      if (typeof row.path !== 'string' || typeof row.count !== 'number') {
        continue;
      }
      running.set(row.path, (running.get(row.path) ?? 0) + row.count);
    }
    byRung.push(new Map(running));
  }
  const out = new Map<string, number[]>();
  for (const p of running.keys()) {
    out.set(
      p,
      at.map(i => byRung[i].get(p) ?? 0),
    );
  }
  return out;
}

// Each interval's instances per request within this share of the median.
const LOCK_TOLERANCE = 0.1;
// The counter's own per-interval count must vary by this much, or any
// steady grower would match any steady request path.
const MIN_RATE_SPREAD = 1.5;

/**
 * The request path whose per-interval count a row's per-interval growth is
 * a fixed multiple of, at every interval, or null. Needs at least two
 * intervals in which both grew.
 */
export function lockedRequestPath(
  counts: readonly number[],
  series: ReadonlyMap<string, readonly number[]>,
): RequestLock | null {
  if (counts.length < 3) return null;
  const d = counts.slice(1).map((c, i) => c - counts[i]);
  if (d.some(x => x <= 0)) return null;
  let best: (RequestLock & {dev: number}) | null = null;
  for (const [p, s] of series) {
    if (s.length !== counts.length) continue;
    const q = s.slice(1).map((c, i) => c - s[i]);
    if (q.some(x => x <= 0)) continue;
    if (Math.max(...q) < MIN_RATE_SPREAD * Math.min(...q)) continue;
    const k = d.map((x, i) => x / q[i]);
    const median = [...k].sort((a, b) => a - b)[Math.floor(k.length / 2)];
    const dev = Math.max(...k.map(x => Math.abs(x - median) / median));
    if (dev > LOCK_TOLERANCE) continue;
    if (best == null || dev < best.dev) {
      best = {
        path: p,
        perRequest: Math.round(median * 100) / 100,
        requests: s[s.length - 1] - s[0],
        dev,
      };
    }
  }
  return best == null
    ? null
    : {path: best.path, perRequest: best.perRequest, requests: best.requests};
}

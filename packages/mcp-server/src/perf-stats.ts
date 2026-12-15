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
 * What large snapshots cost this server, measured as it runs: load time and
 * memory per load, the process's peak memory, evictions, and per-tool
 * latency. Reported by `memlab_server_status`, so "is this capture too big for
 * this machine?" and "which call is slow?" are answered from numbers rather
 * than guesses.
 */

import {withParseHeartbeat} from './progress.js';

interface LoadRecord {
  file: string;
  kind: string;
  nodes: number;
  seconds: number;
  rssBefore: number;
  rssAfter: number;
}

interface CallStats {
  count: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
}

/**
 * Why a resident snapshot was dropped: the session rung cache was over its
 * count (`cap`) or short of room for the next parse (`memory`), the idle
 * unloader (`idle`), the RSS soft cap (`rss-cap`), or a load that needed the
 * headroom (`load-headroom`).
 */
export type EvictionReason =
  'cap' | 'memory' | 'idle' | 'rss-cap' | 'load-headroom';

export interface EvictionRecord {
  seq: number;
  handle: string;
  file: string;
  reason: EvictionReason;
  at: number;
}

const MAX_LOADS = 20;
const loads: LoadRecord[] = [];
const evictions: EvictionRecord[] = [];
let lastEvictionSeq = 0;
const calls = new Map<string, CallStats>();

export function recordLoad(entry: LoadRecord): void {
  loads.push(entry);
  if (loads.length > MAX_LOADS) loads.shift();
}

// Full paths of evicted snapshots, so a later parse of one is known to be a
// re-parse (`takeEvictedPath`). Bounded; the oldest is forgotten first.
const EVICTED_PATHS_MAX = 256;
const evictedPaths = new Set<string>();

export function recordEviction(
  handle: string,
  file: string,
  reason: EvictionReason,
  filePath?: string,
): void {
  if (filePath != null && filePath !== '') {
    evictedPaths.delete(filePath);
    evictedPaths.add(filePath);
    if (evictedPaths.size > EVICTED_PATHS_MAX) {
      const oldest = evictedPaths.values().next().value;
      if (oldest != null) evictedPaths.delete(oldest);
    }
  }
  evictions.push({
    seq: ++lastEvictionSeq,
    handle,
    file: file.replace(/^.*\//, ''),
    reason,
    at: Date.now(),
  });
  if (evictions.length > MAX_LOADS) evictions.shift();
}

/** True once per eviction: whether `filePath` was evicted since it was last parsed. */
export function takeEvictedPath(filePath: string): boolean {
  return evictedPaths.delete(filePath);
}

/** Sequence number of the latest eviction; pass it to `evictionsSince`. */
export function evictionSeq(): number {
  return lastEvictionSeq;
}

/**
 * Evictions after `seq`: `count` is exact, `recent` keeps only the ones
 * still in the bounded log.
 */
export function evictionsSince(seq: number): {
  count: number;
  recent: EvictionRecord[];
} {
  return {
    count: lastEvictionSeq - seq,
    recent: evictions.filter(e => e.seq > seq),
  };
}

export function recordCall(tool: string, ms: number): void {
  let s = calls.get(tool);
  if (s == null) {
    s = {count: 0, totalMs: 0, maxMs: 0, lastMs: 0};
    calls.set(tool, s);
  }
  s.count++;
  s.totalMs += ms;
  s.maxMs = Math.max(s.maxMs, ms);
  s.lastMs = ms;
}

let callErrors = 0;
let callTimeouts = 0;

/** A call that failed: it threw, or answered with an error. */
export function recordCallError(): void {
  callErrors++;
}

/** A call the analysis guardrail stopped at its time budget. */
export function recordCallTimeout(): void {
  callTimeouts++;
}

/** This process's calls so far, as a `memlab_feedback` record carries them. */
export function sessionUsage(): {
  calls: number;
  distinct_tools: number;
  errors: number;
  timeouts: number;
} {
  let total = 0;
  for (const s of calls.values()) total += s.count;
  return {
    calls: total,
    distinct_tools: calls.size,
    errors: callErrors,
    timeouts: callTimeouts,
  };
}

/** The tools this server process has run, for steering lines. */
export function calledTools(): ReadonlySet<string> {
  return new Set(calls.keys());
}

/** Time `fn` and record it as a load of `file`. */
export async function timedLoad<T extends {nodes?: {length: number}}>(
  file: string,
  kind: LoadRecord['kind'],
  fn: () => Promise<T>,
): Promise<T> {
  const rssBefore = process.memoryUsage().rss;
  const started = Date.now();
  let nodes = 0;
  let failed = true;
  try {
    const result = await withParseHeartbeat(file, fn);
    nodes = result.nodes?.length ?? 0;
    failed = false;
    return result;
  } finally {
    // A load that dies (out of memory, a corrupt file) is the one most worth
    // seeing here, so it is recorded too.
    recordLoad({
      file: file.replace(/^.*\//, ''),
      kind: failed ? `${kind} (failed)` : kind,
      nodes,
      seconds: (Date.now() - started) / 1000,
      rssBefore,
      rssAfter: process.memoryUsage().rss,
    });
  }
}

/** Peak resident memory of this process so far, in bytes. */
export function peakRss(): number {
  // `maxRSS` is in kilobytes on every platform: libuv's uv_getrusage divides
  // macOS's byte count by 1024 before Node sees it.
  return process.resourceUsage().maxRSS * 1024;
}

export interface PerfSnapshot {
  peakRss: number;
  loads: LoadRecord[];
  evictions: EvictionRecord[];
  slowestTools: Array<{tool: string} & CallStats>;
}

export function perfSnapshot(topTools = 5): PerfSnapshot {
  return {
    peakRss: peakRss(),
    loads: [...loads],
    evictions: [...evictions],
    slowestTools: [...calls.entries()]
      .map(([tool, s]) => ({tool, ...s}))
      .sort((a, b) => b.maxMs - a.maxMs || a.tool.localeCompare(b.tool))
      .slice(0, topTools),
  };
}

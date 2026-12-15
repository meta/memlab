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
  evictionSeq,
  evictionsSince,
  recordEviction,
  timedLoad,
  takeEvictedPath,
} from './perf-stats.js';
import {currentProgress} from './progress.js';
import {releaseMemory} from './memory-release.js';
import {detectEnv} from './tools/load-snapshot.js';
import type {IHeapSnapshot} from '@memlab/core';
import {AsyncLocalStorage} from 'node:async_hooks';
import fs from 'fs';
import os from 'os';
import memlabHeapAnalysis from '@memlab/heap-analysis';
const {getFullHeapFromFile} = memlabHeapAnalysis;
import {
  findResidentByPath,
  pinHandle,
  getMetadataByHandle,
  resolveHandle,
  getSnapshotByHandle,
  removeSnapshot,
  getSessionHandle,
  holdsSnapshot,
  isPinned,
  restoreCurrentHandle,
  runWithBorrowedHandle,
  unpinHandle,
  setSnapshot,
  isCachedHandle,
  setCachedHandle,
  sourcePathOf,
  statOrNull,
  beginParse,
  isParseInFlight,
  residentAfterParse,
} from './heap-state.js';
import {beginAnalysisBudget, scaleBudgetToHeap} from './analysis-budget.js';
import {
  estimateLoadHeapMB,
  fileSizeRefusal,
  getHeapHeadroomMB,
  resolveSnapshotPath,
  rungFileNameOf,
} from './tools/load-snapshot.js';
import {noteSnapshotRead} from './read-scope.js';
import {missingSnapshotMessage} from './rung-select.js';

/**
 * Rungs borrowed inside a retention scope stay resident after the borrow, so
 * the next tool that walks the same ladder reuses them instead of re-parsing.
 * A battery ran 6+ ladder tools over the same 5 rungs, and each one parsed
 * every rung again: about 30 parses of 400-500 MB files per round.
 */
interface RungRetention {
  /** Retained handles, least recently borrowed first. */
  handles: string[];
  parses: number;
  reuses: number;
  evicted: number;
  cap: () => number;
}

const retentionStore = new AsyncLocalStorage<RungRetention>();

function capFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw == null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** MEMLAB_RETAIN_RUNGS caps how many rungs a scope keeps (0 disables). */
function retainCap(): number {
  return capFromEnv('MEMLAB_RETAIN_RUNGS', 8);
}

/** The session cap before any rung is parsed, and with a fixed one. */
export const DEFAULT_SESSION_RUNGS = 6;
const MIN_ADAPTIVE_RUNGS = 2;
const MAX_ADAPTIVE_RUNGS = 16;

/**
 * How many rungs the session cache may keep, from free memory: the rungs it
 * holds now plus as many more of their typical size (`rungMB`, each one's
 * parse estimate times the headroom factor) as fit in both the machine's
 * free memory and the JS heap's headroom. A fixed 6 evicted rungs of an
 * 8-rung A/B ladder on a machine with room for all of them, and each evicted
 * rung cost a 10-30 s re-parse on the next call.
 */
export function adaptiveRungCap(
  rungMB: readonly number[],
  freeMB: number,
  heapHeadroomMB: number | null,
): number {
  const sizes = rungMB.filter(v => Number.isFinite(v) && v > 0);
  if (sizes.length === 0) return DEFAULT_SESSION_RUNGS;
  const sorted = [...sizes].sort((a, b) => a - b);
  const typical = sorted[Math.floor(sorted.length / 2)];
  const room = Math.min(freeMB, heapHeadroomMB ?? Infinity);
  const more = Math.max(0, Math.floor(room / typical));
  return Math.max(
    MIN_ADAPTIVE_RUNGS,
    Math.min(MAX_ADAPTIVE_RUNGS, sizes.length + more),
  );
}

/** True when `MEMLAB_SESSION_RUNGS` fixes the cap. */
export function sessionRungCapFixed(): boolean {
  const raw = process.env.MEMLAB_SESSION_RUNGS;
  return raw != null && raw.trim() !== '' && Number.isFinite(Number(raw));
}

function sessionCapNow(): number {
  if (sessionRungCapFixed()) {
    return capFromEnv('MEMLAB_SESSION_RUNGS', DEFAULT_SESSION_RUNGS);
  }
  const rungMB = sessionRetention.handles
    .map(h => getMetadataByHandle(h))
    .filter(m => m != null)
    .map(
      m =>
        headroomFactor() *
        estimateLoadHeapMB(
          {nodeCount: m.nodeCount ?? 0, edgeCount: m.edgeCount ?? 0},
          false,
        ),
    );
  return adaptiveRungCap(
    rungMB,
    os.freemem() / (1024 * 1024),
    getHeapHeadroomMB(),
  );
}

/**
 * Rungs kept parsed between calls, for every caller with no scope of its
 * own. Interactive ladder calls used to parse every rung on every call (a
 * `ladder_probe` per metric re-read the same five rungs), while only the
 * battery kept them. Bounded by `adaptiveRungCap` (or a fixed
 * `MEMLAB_SESSION_RUNGS`, 0 disables) and by the free heap, and dropped by
 * the idle unloader like any resident snapshot.
 */
const sessionRetention: RungRetention = {
  handles: [],
  parses: 0,
  reuses: 0,
  evicted: 0,
  cap: () => sessionCapNow(),
};

interface RungCallStats {
  parsed: number;
  cached: number;
}

/** The session rung cache's count cap now (`MEMLAB_SESSION_RUNGS` or adaptive). */
export function sessionRungCap(): number {
  return sessionRetention.cap();
}
const rungStatsStore = new AsyncLocalStorage<RungCallStats>();

/** Rungs a call parsed again because they had been evicted, and the cost. */
export interface RungReparses {
  count: number;
  ms: number;
}
const reparsesOf = new WeakMap<RungCallStats, RungReparses>();
/**
 * Rungs a call already counted. A nested borrow of a rung the call is
 * already holding (a probe inside ab_compare's own visit) is the same read,
 * and counting it again printed "7 cached / 7 parsed" for 7 rungs.
 */
const countedRungs = new WeakMap<RungCallStats, Set<string>>();

/**
 * Count a rung read from memory by a path outside `withSnapshotAt`. With
 * `localPath`, a rung the call already counted is not counted again.
 */
export function noteRungCached(localPath?: string): void {
  const stats = rungStatsStore.getStore();
  if (stats == null) return;
  if (localPath != null) {
    const counted = countedRungs.get(stats) ?? new Set<string>();
    countedRungs.set(stats, counted);
    if (counted.has(localPath)) return;
    counted.add(localPath);
  }
  stats.cached++;
}

/**
 * Count the rungs `fn` borrows: parsed for it, or already resident. Also
 * returns the snapshots evicted while it ran (by it or by anything else in
 * the process), which is what explains a re-parse on the next call.
 */
export async function runWithRungStats<T>(fn: () => Promise<T>): Promise<{
  result: T;
  stats: RungCallStats;
  evicted: ReturnType<typeof evictionsSince>;
  reparsed: RungReparses;
}> {
  const stats: RungCallStats = {parsed: 0, cached: 0};
  const reparsed: RungReparses = {count: 0, ms: 0};
  reparsesOf.set(stats, reparsed);
  const seq = evictionSeq();
  const result = await rungStatsStore.run(stats, fn);
  return {result, stats, evicted: evictionsSince(seq), reparsed};
}

/**
 * How much of a rung's estimated load the session cache must leave free
 * after keeping a rung: `MEMLAB_SESSION_RUNG_HEADROOM`, default 1.25. Only
 * the next parse needs the room. The old factor of 2, required in both the
 * V8 heap and free system memory, cut the cache to one or two rungs on a host
 * that also runs a browser.
 */
function headroomFactor(): number {
  const raw = process.env.MEMLAB_SESSION_RUNG_HEADROOM;
  const n = raw == null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 1.25;
}

/**
 * Room to load and analyse one more rung of this size, in old space and in
 * system memory (the graph's typed arrays live outside the V8 heap).
 */
function roomForAnother(snapshot: IHeapSnapshot): boolean {
  const needMB =
    headroomFactor() *
    estimateLoadHeapMB(
      {
        nodeCount: snapshot.nodes?.length ?? 0,
        edgeCount: snapshot.edges?.length ?? 0,
      },
      false,
    );
  const heap = getHeapHeadroomMB();
  const freeMB = os.freemem() / (1024 * 1024);
  return (heap == null || heap >= needMB) && freeMB >= needMB;
}

/**
 * The order to visit a ladder's rungs in: the ones already parsed first,
 * then the rest in ladder order. A walk in ladder order with a cache smaller
 * than the ladder evicts each rung just before the next call needs it, so a
 * repeated call hit the cache 0 times; resident-first hits it once per cached
 * rung. Callers store results by the returned index, so reports keep ladder
 * order.
 */
export function residentFirst(paths: readonly string[]): number[] {
  const resident: number[] = [];
  const rest: number[] = [];
  paths.forEach((p, i) =>
    (findResidentByPath(p, {full: true}) != null ? resident : rest).push(i),
  );
  return [...resident, ...rest];
}

/**
 * `fn` over every item, resident rungs first (`residentFirst`), with the
 * results in the items' order.
 */
export async function mapResidentFirst<T, R>(
  items: readonly T[],
  pathOf: (item: T) => string,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  for (const i of residentFirst(items.map(pathOf))) {
    out[i] = await fn(items[i], i);
  }
  return out;
}

export interface RungRetentionStats {
  parses: number;
  reuses: number;
  evicted: number;
}

/**
 * Run `fn` with borrowed rungs kept resident, within memory, until it ends.
 * The rungs still retained then pass to the session cache, which keeps as
 * many as its cap and the free heap allow.
 */
export async function runWithRungRetention<T>(
  fn: () => Promise<T>,
): Promise<{result: T; stats: RungRetentionStats}> {
  const r: RungRetention = {
    handles: [],
    parses: 0,
    reuses: 0,
    evicted: 0,
    cap: retainCap,
  };
  try {
    const result = await retentionStore.run(r, fn);
    return {
      result,
      stats: {parses: r.parses, reuses: r.reuses, evicted: r.evicted},
    };
  } finally {
    const current = getSessionHandle();
    let dropped = 0;
    // Handed to the session cache, so the calls after the battery reuse what
    // it parsed.
    for (const h of r.handles) {
      if (h === current) continue;
      const snap = getSnapshotByHandle(h);
      if (snap != null && retain(sessionRetention, h, snap, current)) continue;
      // A pinned rung is in use by a call still running.
      if (h !== current && !isPinned(h) && removeSnapshot(h)) dropped++;
    }
    r.handles.length = 0;
    if (dropped > 0) releaseMemory(1);
  }
}

/**
 * Keep a just-borrowed rung, evicting the oldest kept ones to make room.
 * `callerHandle` (the snapshot active before the borrow) is never evicted:
 * if it is a kept rung, the caller now owns it and it leaves the scope. A rung
 * another call has pinned, `handle` included, stays kept and is evicted later.
 */
function retain(
  r: RungRetention,
  handle: string,
  snapshot: IHeapSnapshot,
  callerHandle: string | null,
): boolean {
  const cap = r.cap();
  if (cap === 0) return false;
  const session = r === sessionRetention;
  // A replacing load elsewhere may have dropped kept rungs already, and a
  // cached rung the user has since loaded is theirs, not the cache's.
  r.handles = r.handles.filter(
    h =>
      h !== handle &&
      getMetadataByHandle(h) != null &&
      (!session || isCachedHandle(h)),
  );
  r.handles.push(handle);
  if (session) setCachedHandle(handle, true);
  const pinnedVictims: string[] = [];
  for (;;) {
    if (r.handles.length === 0) break;
    const overCap = r.handles.length + pinnedVictims.length > cap;
    if (!overCap && roomForAnother(snapshot)) break;
    const victim = r.handles.shift() as string;
    if (victim === callerHandle || victim === getSessionHandle()) {
      if (session) setCachedHandle(victim, false);
      continue;
    }
    if (isPinned(victim)) {
      pinnedVictims.push(victim);
      continue;
    }
    const victimMeta = getMetadataByHandle(victim);
    const file = victimMeta?.fileName ?? victim;
    removeSnapshot(victim);
    recordEviction(
      victim,
      file,
      overCap ? 'cap' : 'memory',
      victimMeta?.filePath,
    );
    r.evicted++;
    releaseMemory(1);
    if (victim === handle) break;
  }
  r.handles.unshift(...pinnedVictims);
  return true;
}

/**
 * Load a rung that may have been compressed since it was resolved.
 *
 * Ladder tools resolve every rung up front (`resolveRungs`) and load them one
 * by one over minutes. A sweep compressing an analyzed round meanwhile
 * (`memlab_prune_run`) replaces `<rung>` with `<rung>.gz`, and the later load
 * of the plain path failed with ENOENT. The rung is then re-resolved, which
 * decompresses the archive, and loaded from there.
 */
async function loadFollowingCompression(
  localPath: string,
): Promise<IHeapSnapshot> {
  const viaArchive = () =>
    getFullHeapFromFile(resolveSnapshotPath(localPath).localPath);
  if (!fs.existsSync(localPath) && fs.existsSync(`${localPath}.gz`)) {
    return viaArchive();
  }
  try {
    return await getFullHeapFromFile(localPath);
  } catch (err) {
    // Compressed between the check and the open.
    const e = err as NodeJS.ErrnoException | null;
    if (
      (e?.code === 'ENOENT' || /ENOENT/.test(String(e?.message))) &&
      fs.existsSync(`${localPath}.gz`)
    ) {
      return viaArchive();
    }
    throw err;
  }
}

/**
 * Run `fn` against the snapshot at `localPath`, loading it only if it is not
 * already resident, and leaving the session exactly as it was found.
 *
 * Every tool that walks an ORDERED ladder needs this, and each one getting it
 * subtly wrong is the failure mode worth designing out. Three invariants:
 *
 *  - **Reuse a resident graph.** Re-parsing a 250 MB capture that is already in
 *    memory is the single most expensive avoidable thing these tools do.
 *  - **Hold one graph at a time.** `memlab_eval_across` needs every rung
 *    resident simultaneously, which is precisely why it cannot serve a ladder of
 *    large captures. Loading and dropping keeps peak RSS at one rung.
 *  - **Restore the caller's active snapshot.** A ladder walk is a measurement,
 *    not a navigation; silently leaving the session pointed at rung 6 makes the
 *    caller's next `memlab_eval` answer a question about the wrong capture, and
 *    nothing in that output says so.
 */
export async function withSnapshotAt<T>(
  localPath: string,
  fn: (snapshot: IHeapSnapshot) => Promise<T> | T,
): Promise<T> {
  // Never a LIGHT resident: `fn` reads dominators and retained sizes from
  // the graph it is handed, which a light parse lacks (zeros, not an error).
  let resident = findResidentByPath(localPath, {full: true});
  // Pinned when found, so the parsing call keeps its copy for this borrow.
  let waitedFor: string | null = null;
  if (resident == null && isParseInFlight(localPath)) {
    currentProgress().note?.(
      `waiting for another call's parse of ${localPath.replace(/^.*\//, '')}`,
    );
    resident = await residentAfterParse(localPath, {pin: true, full: true});
    waitedFor = resident?.handle ?? null;
  }
  let snapshot: IHeapSnapshot | null =
    resident != null ? getSnapshotByHandle(resident.handle) : null;
  // A resident dropped before this call could pin it is parsed and
  // registered again, never borrowed by its removed handle.
  if (snapshot == null) resident = null;
  const stats = rungStatsStore.getStore();
  if (stats != null) {
    const counted = countedRungs.get(stats) ?? new Set<string>();
    countedRungs.set(stats, counted);
    // Every parse counts; a memory read of a rung already counted does not.
    if (snapshot == null) stats.parsed++;
    else if (!counted.has(localPath)) stats.cached++;
    counted.add(localPath);
  }
  // The SESSION's handle, not this context's: a borrow is never restored to
  // another borrow's rung, which is unloaded when that borrow ends.
  const previousHandle = getSessionHandle();
  let temporaryHandle: string | null = null;
  let endParse: (() => void) | null = null;
  pinHandle(previousHandle);
  // Before the parse: a rewrite during it must not look like the parsed file.
  const fileStat = resident == null ? statOrNull(localPath) : null;

  const retention = retentionStore.getStore() ?? sessionRetention;
  const reused = resident?.handle;
  if (
    retention != null &&
    reused != null &&
    retention.handles.includes(reused)
  ) {
    retention.reuses++;
    // Most recently borrowed last, so eviction takes the coldest rung.
    retention.handles = [
      ...retention.handles.filter(h => h !== reused),
      reused,
    ];
  }
  try {
    if (snapshot == null) {
      if (retention != null) retention.parses++;
      const name = localPath.replace(/^.*\//, '');
      const started = Date.now();
      currentProgress().note?.(
        `loading ${name} (the file read notes progress every ~10s; the graph build and dominator pass after it block without output)`,
      );
      // Ends once the graph is registered: a concurrent reader then reuses it.
      endParse = beginParse(localPath);
      snapshot = await timedLoad(localPath, 'temporary', () =>
        loadFollowingCompression(localPath),
      );
      currentProgress().note?.(
        `loaded ${name} in ${Math.round((Date.now() - started) / 1000)}s`,
      );
      // Only after the parse: a failed load keeps the marker for the retry.
      const again = takeEvictedPath(localPath);
      const reparses = stats != null ? reparsesOf.get(stats) : undefined;
      if (again && reparses != null) {
        reparses.count++;
        reparses.ms += Date.now() - started;
      }
    }
    // A load of the same file that finished during this parse: keep one copy.
    const late =
      snapshot != null && resident == null
        ? findResidentByPath(localPath, {full: true})
        : null;
    if (late != null) {
      resident = late;
      snapshot = getSnapshotByHandle(late.handle) ?? snapshot;
    } else if (resident == null && snapshot != null) {
      // A load the caller made during the parse is the session's now.
      const sessionNow = getSessionHandle();
      const meta = setSnapshot(
        snapshot,
        localPath,
        {
          fileName: rungFileNameOf(localPath),
          nodeCount: snapshot.nodes?.length ?? 0,
          edgeCount: snapshot.edges?.length ?? 0,
          // Node 0 is V8's synthetic root: it dominates every node, so its
          // retained size is the heap total.
          totalSize: snapshot.nodes?.get(0)?.retainedSize ?? 0,
          env: detectEnv(snapshot).env,
          fileStat,
        },
        {replace: false},
      );
      temporaryHandle = meta.handle;
      // `setSnapshot` made the rung the session's snapshot; it is this
      // call's only.
      restoreCurrentHandle(sessionNow);
    }
    endParse?.();
    endParse = null;
    // Only once the rung is loaded: a failed load was not read.
    noteSnapshotRead(sourcePathOf(localPath));
    const borrowed = temporaryHandle ?? resident?.handle;
    // Never fall back to the session's snapshot: that would answer about
    // the wrong capture without saying so.
    if (borrowed == null) {
      throw new Error(`${localPath} is loaded but has no snapshot handle`);
    }
    const rung = snapshot;
    scaleBudgetToHeap(rung.nodes?.length ?? 0);
    return await runWithBorrowedHandle(borrowed, () => fn(rung));
  } finally {
    endParse?.();
    // Unloaded during the call (by a replace-mode load), the handle may name
    // another capture now, and made the session's snapshot during it (a load
    // of the same file), it is the user's: either way not this call's to keep
    // or drop.
    const own =
      temporaryHandle != null &&
      temporaryHandle !== getSessionHandle() &&
      holdsSnapshot(temporaryHandle, snapshot)
        ? temporaryHandle
        : null;
    // Retained: removed later by its scope (or evicted for room) instead.
    const kept =
      own != null &&
      retention != null &&
      snapshot != null &&
      retain(retention, own, snapshot, previousHandle);
    if (own != null && !kept && isPinned(own)) {
      // A concurrent reader of the same file is borrowing it: leave it to
      // the idle unloader and the memory guard instead.
      setCachedHandle(own, true);
    } else if (own != null && !kept) {
      removeSnapshot(own);
      // Ladder tools borrow one rung after another; free each before the next.
      // This frame's own reference has to go first, or the GC keeps the rung.
      snapshot = null;
      releaseMemory(1);
    }
    // Only when no snapshot is active: a load the caller made meanwhile
    // stays active. A fallback is announced in the next result.
    if (previousHandle != null && getSessionHandle() == null) {
      restoreCurrentHandle(previousHandle);
    }
    unpinHandle(previousHandle);
    unpinHandle(waitedFor);
  }
}

export interface ResolvedRung {
  /** The path as the caller wrote it, used in report rows. */
  label: string;
  localPath: string;
  sizeMB: number;
}

/**
 * Resolve every path and check its size BEFORE anything is loaded.
 *
 * Ordering matters here: an unreadable or oversized rung five should fail in a
 * second, not after four multi-minute loads have already been paid for.
 */
export function resolveRungs(
  paths: string[],
  maxFileSizeMB?: number,
): {rungs: ResolvedRung[]; largestMB: number} {
  const rungs: ResolvedRung[] = [];
  let largestMB = 0;
  for (const p of paths) {
    // A resident HANDLE is accepted wherever a rung path is: the borrow below
    // then reuses the resident graph by its file path instead of failing with
    // "File not found: <cwd>/<handle>". Only a reference that is not itself a
    // readable file is looked up, so a path always means that file.
    if (!fs.existsSync(p)) {
      let handle: string | null = null;
      try {
        handle = resolveHandle(p);
      } catch {
        // Ambiguous basename: fall through to the path error below.
      }
      const meta = handle != null ? getMetadataByHandle(handle) : null;
      if (meta != null && fs.existsSync(meta.filePath)) {
        const sizeMB = fs.statSync(meta.filePath).size / (1024 * 1024);
        largestMB = Math.max(largestMB, sizeMB);
        rungs.push({label: meta.fileName, localPath: meta.filePath, sizeMB});
        continue;
      }
    }
    const {localPath, fetchedFrom} = resolveSnapshotPath(p);
    if (!fs.existsSync(localPath)) {
      throw new Error(missingSnapshotMessage(localPath));
    }
    const sizeMB = fs.statSync(localPath).size / (1024 * 1024);
    largestMB = Math.max(largestMB, sizeMB);
    const refusal = fileSizeRefusal(
      p,
      localPath,
      sizeMB,
      maxFileSizeMB,
      fetchedFrom != null,
    );
    if (refusal != null) throw new Error(refusal);
    rungs.push({label: p.replace(/^.*\//, ''), localPath, sizeMB});
  }
  return {rungs, largestMB};
}

/**
 * A full-heap walk on a multi-million-node graph does not finish inside the
 * 60 s eval default, and every caller discovering that by timing out first is
 * pure friction. Scale from the largest rung.
 */
export function scaledTimeoutMs(largestMB: number, explicit?: number): number {
  return explicit ?? Math.max(60000, Math.ceil(largestMB * 600));
}

/**
 * Re-arm the whole-heap scan guardrail for the work about to be done.
 *
 * Scaling a tool's own `timeout_ms` is NOT enough on its own, which is only
 * obvious once you run against a big graph. The guardrail in `guardrail.ts`
 * arms a 90s scan budget from the tool's incoming params before the handler
 * runs; a tool that then computes a larger per-snapshot timeout is still inside
 * that 90s budget, so a full-heap walk dies at 90s no matter what it asked for.
 * Measured on a real 690 MB / 5.1M-node Ads Manager capture: a detached-node
 * probe raised its eval timeout to 414s and still lost the rung to
 * `Scan exceeded its 90000ms budget`.
 *
 * Re-arming per snapshot is what `memlab_analyze_run` already does for its
 * steps. The guardrail's own `finally` disarms afterwards, so nothing leaks.
 */
export function armScanBudgetFor(timeoutMs: number): void {
  beginAnalysisBudget(timeoutMs);
}

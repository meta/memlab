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
import type {IHeapSnapshot} from '@memlab/core';
import {AsyncLocalStorage} from 'node:async_hooks';
import path from 'path';
import {tickAnalysis} from './analysis-budget.js';
import {noteActiveSnapshotUsed} from './read-scope.js';
import {
  aliasAmbiguity,
  aliasHandle,
  dirOf,
  isRungFile,
  snapshotRefHelp,
  snapshotStem,
} from './snapshot-alias.js';

/** A heap snapshot file: a snapshot or an allocation timeline. */
export const SNAPSHOT_SUFFIX = /\.(heapsnapshot|heaptimeline)$/i;

export type SnapshotEnv = 'browser' | 'node' | 'unknown';

// Wrap the snapshot's full-collection iterators so every heap walk feeds the
// active wall-clock guardrail (see analysis-budget.ts) without each tool having
// to wire it in. `snapshot.nodes`/`snapshot.edges` are stable objects assigned
// once at parse time, so patching their `forEach` once is durable; we mark the
// collection to stay idempotent across the many getSnapshot() calls per session.
const TICK_PATCHED = '__memlabTickPatched';

function patchForEachMethods(collection: unknown, methods: string[]): void {
  if (!collection || typeof collection !== 'object') return;
  const c = collection as Record<string, unknown>;
  if (c[TICK_PATCHED]) return;
  for (const m of methods) {
    const fn = c[m];
    if (typeof fn !== 'function') continue;
    const orig = (fn as (cb: (...a: unknown[]) => unknown) => unknown).bind(c);
    c[m] = (cb: (...a: unknown[]) => unknown) =>
      orig((...args: unknown[]) => {
        tickAnalysis();
        return cb(...args);
      });
  }
  Object.defineProperty(c, TICK_PATCHED, {value: true, enumerable: false});
}

function instrumentSnapshot(snapshot: IHeapSnapshot): void {
  const s = snapshot as unknown as {nodes?: unknown; edges?: unknown};
  patchForEachMethods(s.nodes, ['forEach', 'forEachTraceable']);
  patchForEachMethods(s.edges, ['forEach']);
}

export interface SnapshotMetadata {
  /**
   * Stable, human-friendly handle for this snapshot within the session.
   * Node ids are only valid relative to the snapshot they were read from;
   * the handle identifies which loaded snapshot a given id belongs to.
   */
  handle: string;
  filePath: string;
  fileName: string;
  nodeCount: number;
  edgeCount: number;
  totalSize: number;
  env: SnapshotEnv;
  /**
   * For a worker capture: `dedicated worker: <title>` (or the kind alone when
   * the title is unknown). Workers count as `env: 'browser'`, so browser
   * heuristics still apply; this is what tells the reader it is not a page.
   */
  realm?: string | null;
  /**
   * True when the snapshot was parsed WITHOUT memlab's path/dominator pass
   * (`memlab_load_snapshot({light: true})`). Roughly halves load time, at the
   * cost of `retainedSize`, `dominatorNode` and `pathEdge` being absent — see
   * {@link getSnapshot}.
   */
  light: boolean;
  /**
   * The rung's own path when `filePath` is a decompressed temporary copy of
   * `<rung>.gz`: it names the rung's round, and its resident.
   */
  sourcePath?: string;
  /**
   * The file's size and mtime when it was parsed, to spot a rewritten rung,
   * and its device and inode, to know the file under another name.
   */
  fileStat?: FileStat | null;
}

/** What identifies a parsed file on disk (`statOrNull`). */
export interface FileStat {
  size: number;
  mtimeMs: number;
  dev?: number;
  ino?: number;
}

// Decompressed temporary copies of compressed rungs, to the rung's path.
const decompressedFrom = new Map<string, string>();

/** Note that `copyPath` is a decompressed copy of the rung at `rungPath`. */
export function noteDecompressedCopy(copyPath: string, rungPath: string): void {
  decompressedFrom.set(path.resolve(copyPath), path.resolve(rungPath));
}

/** The rung a path is a decompressed copy of, else the path itself. */
export function sourcePathOf(filePath: string): string {
  return decompressedFrom.get(path.resolve(filePath)) ?? filePath;
}

function sourceOf(m: SnapshotMetadata): string {
  return m.sourcePath ?? m.filePath;
}

interface LoadedSnapshot {
  snapshot: IHeapSnapshot;
  metadata: SnapshotMetadata;
}

// Multiple snapshots can be resident at once (for diffing and before/after
// comparison). The "current" handle is the default target for tools that
// don't take an explicit snapshot argument.
const loaded = new Map<string, LoadedSnapshot>();
let currentHandle: string | null = null;

// A snapshot borrowed for one call (a ladder rung, a `snapshot` argument) is
// active only inside that call's async context. Switching the session's
// handle instead let two overlapping calls corrupt it: the second saved the
// first's temporary rung as "previous", which was gone when it restored.
// A borrow holds the graph it started with: a handle name alone can be
// unloaded and then name another capture.
interface Borrow {
  handle: string;
  snapshot: IHeapSnapshot | undefined;
}

const borrowedHandle = new AsyncLocalStorage<Borrow>();

/**
 * The handle tools read: this call's borrowed one, else the session's.
 * Throws when the borrowed snapshot was unloaded during the call: reading the
 * session's snapshot instead would answer about another capture.
 */
function activeHandle(): string | null {
  const borrow = borrowedHandle.getStore();
  if (borrow == null) return currentHandle;
  if (
    borrow.snapshot == null ||
    loaded.get(borrow.handle)?.snapshot !== borrow.snapshot
  ) {
    throw new Error(
      `Snapshot "${borrow.handle}", which this call was reading, was unloaded while the call ran (memlab_snapshots unload, or memory pressure). Run the call again.`,
    );
  }
  return borrow.handle;
}

/** `activeHandle()` for bookkeeping that must not throw. */
function activeHandleOrNull(): string | null {
  try {
    return activeHandle();
  } catch {
    return null;
  }
}

// Handles a running call reads (`runWithBorrowedHandle`), counted. A
// replace-mode unload leaves them to their borrowers (`orphaned`), and they
// are dropped once the last borrow and the last pin are released.
const borrowCounts = new Map<string, number>();
const orphaned = new Set<string>();

/**
 * Run `fn` with `handle` as the active snapshot for this async context only.
 * The session's active snapshot, and concurrent calls, do not see the switch.
 */
export function runWithBorrowedHandle<T>(handle: string, fn: () => T): T {
  const borrow: Borrow = {handle, snapshot: loaded.get(handle)?.snapshot};
  pinHandle(handle);
  borrowCounts.set(handle, (borrowCounts.get(handle) ?? 0) + 1);
  const end = () => {
    endBorrow(handle);
    unpinHandle(handle);
  };
  try {
    const out = borrowedHandle.run(borrow, fn);
    if (out instanceof Promise) {
      return out.finally(end) as T;
    }
    end();
    return out;
  } catch (err) {
    end();
    throw err;
  }
}

function endBorrow(handle: string): void {
  const left = (borrowCounts.get(handle) ?? 0) - 1;
  if (left > 0) borrowCounts.set(handle, left);
  else borrowCounts.delete(handle);
}

/** Drop an orphaned handle once no call borrows or pins it. */
function releaseOrphan(handle: string): void {
  if (!orphaned.has(handle) || borrowCounts.has(handle) || pinned.has(handle)) {
    return;
  }
  orphaned.delete(handle);
  if (handle !== currentHandle) removeSnapshot(handle);
}

/** True when `handle` names exactly this parsed graph. */
export function holdsSnapshot(
  handle: string,
  snapshot: IHeapSnapshot | null | undefined,
): boolean {
  return snapshot != null && loaded.get(handle)?.snapshot === snapshot;
}

/**
 * Unload every resident snapshot but `keep`. One a running call is reading
 * stays, as a cached rung, until that call ends.
 */
function unloadAllExcept(keep: string | null): void {
  for (const h of [...loaded.keys()]) {
    if (h === keep) continue;
    if (borrowCounts.has(h)) {
      orphaned.add(h);
      cachedHandles.add(h);
      continue;
    }
    loaded.delete(h);
    lastUsed.delete(h);
    lastUsedAt.delete(h);
  }
  for (const h of [...evalScratch.keys()]) {
    if (!loaded.has(h)) evalScratch.delete(h);
  }
  for (const h of [...cachedHandles]) {
    if (!loaded.has(h)) cachedHandles.delete(h);
  }
}

/** The session's active handle, ignoring any borrow in this context. */
export function getSessionHandle(): string | null {
  return currentHandle;
}

// Monotonic access stamp per handle, for LRU eviction under memory pressure.
// A counter rather than a clock: two snapshots can be touched inside the same
// millisecond, and only the ORDER matters here.
const lastUsed = new Map<string, number>();
let useCounter = 0;

// Wall-clock time of the last use, for the idle reaper below.
const lastUsedAt = new Map<string, number>();

function touch(handle: string | null): void {
  if (handle != null) {
    lastUsed.set(handle, ++useCounter);
    lastUsedAt.set(handle, Date.now());
  }
}

/**
 * Unload resident snapshots no call has touched for `idleMs`, never the
 * current one or a pinned one. Returns what was dropped.
 *
 * `keep_previous` loads stay resident for the life of the process, and a
 * long session's server was seen at 17 GB RSS a day later with nobody using
 * it. Sidecar indexes stay on disk, so a reload is cheap.
 */
export function unloadIdleSnapshots(
  idleMs: number,
  now = Date.now(),
): SnapshotMetadata[] {
  const dropped: SnapshotMetadata[] = [];
  for (const handle of [...loaded.keys()]) {
    if (
      handle === currentHandle ||
      handle === activeHandleOrNull() ||
      pinned.has(handle)
    ) {
      continue;
    }
    const at = lastUsedAt.get(handle);
    if (at == null) {
      // Never stamped: idle from now, not since 1970.
      lastUsedAt.set(handle, now);
      continue;
    }
    if (now - at < idleMs) continue;
    const meta = loaded.get(handle)?.metadata;
    loaded.delete(handle);
    lastUsed.delete(handle);
    lastUsedAt.delete(handle);
    dropEvalScratch(handle);
    if (meta != null) dropped.push(meta);
  }
  return dropped;
}

/**
 * Drop the least-recently-used resident snapshot, never the current one.
 * Returns its metadata, or null when there is nothing else to evict.
 *
 * Used by the loader's memory-headroom guard: with `keep_previous`, several
 * full graphs stay resident, and the load that tips the process over is the one
 * that dies — taking every resident snapshot with it. Evicting the coldest one
 * first turns an OOM crash into a slower session.
 */
// Handles a borrowed call will restore as the active snapshot. The memory guard
// must not evict them meanwhile, or the session's snapshot would move under it.
// Counted, so nested borrows unpin correctly.
const pinned = new Map<string, number>();

export function pinHandle(handle: string | null): void {
  if (handle != null) pinned.set(handle, (pinned.get(handle) ?? 0) + 1);
}

/** True while a borrow or a saved session handle depends on `handle`. */
export function isPinned(handle: string): boolean {
  return pinned.has(handle);
}

/** True while a running call borrows `handle` or something pins it. */
export function isHandleInUse(handle: string): boolean {
  return borrowCounts.has(handle) || pinned.has(handle);
}

/**
 * Keep `handle` for a call that loaded it and will read it later: it counts
 * as borrowed and pinned until `release`, so another call's cleanup, an
 * eviction for room or an unload of everything leaves it in place.
 */
export function holdHandle(handle: string): () => void {
  pinHandle(handle);
  borrowCounts.set(handle, (borrowCounts.get(handle) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    endBorrow(handle);
    unpinHandle(handle);
  };
}

export function unpinHandle(handle: string | null): void {
  if (handle == null) return;
  const left = (pinned.get(handle) ?? 0) - 1;
  if (left > 0) {
    pinned.set(handle, left);
  } else {
    pinned.delete(handle);
    releaseOrphan(handle);
  }
}

export function evictLeastRecentlyUsed(): SnapshotMetadata | null {
  let victim: string | null = null;
  let victimStamp = Infinity;
  for (const handle of loaded.keys()) {
    if (
      handle === currentHandle ||
      handle === activeHandleOrNull() ||
      pinned.has(handle)
    ) {
      continue;
    }
    const stamp = lastUsed.get(handle) ?? 0;
    if (stamp < victimStamp) {
      victimStamp = stamp;
      victim = handle;
    }
  }
  if (victim == null) return null;
  const meta = loaded.get(victim)?.metadata ?? null;
  loaded.delete(victim);
  lastUsed.delete(victim);
  lastUsedAt.delete(victim);
  dropEvalScratch(victim);
  return meta;
}

// Per-snapshot scratch space for memlab_eval sessions: lets a custom script
// build an index once (e.g. class/typename → ids) and reuse it across
// subsequent eval calls instead of re-scanning millions of nodes every time.
// Keyed by handle so switching snapshots never crosses the streams; dropped
// when the snapshot is replaced/unloaded so a stale index can't outlive its
// snapshot.
const evalScratch = new Map<string, Record<string, unknown>>();

/**
 * Returns the mutable scratch object for the current snapshot, creating it on
 * first use. Node ids and any derived index are only valid for the snapshot they
 * were built from, so the scratch is keyed to the active handle.
 */
export function getEvalScratch(): Record<string, unknown> {
  const key = activeHandle() ?? '__none__';
  let s = evalScratch.get(key);
  if (!s) {
    s = {};
    evalScratch.set(key, s);
  }
  return s;
}

function dropEvalScratch(handle: string): void {
  evalScratch.delete(handle);
  cachedHandles.delete(handle);
}

/**
 * Rungs the session cache keeps parsed between calls. They are reused by path
 * (`findResidentByPath`) but left out of `listSnapshots()`, so a tool that
 * compares "every resident snapshot" does not start comparing rungs another
 * call happened to read.
 */
const cachedHandles = new Set<string>();

export function setCachedHandle(handle: string, cached: boolean): void {
  if (cached) cachedHandles.add(handle);
  else cachedHandles.delete(handle);
}

export function isCachedHandle(handle: string): boolean {
  return cachedHandles.has(handle) && handle !== currentHandle;
}

/**
 * Session-level output controls to trim repeated boilerplate tokens.
 * - `quietHeader`: when true, the per-call snapshot header is printed only
 *   once per loaded snapshot instead of on every tool result.
 * - `suppressSuggestions`: when true, tools omit their "Suggested next steps"
 *   trailers.
 *
 * `quietHeader` DEFAULTS ON. The header is worth exactly one printing per
 * snapshot — after that it is the same line on every call, and an investigation
 * makes dozens. Measured over one session: ~30 loads and far more tool calls,
 * all repeating a line the caller already knew. Opting back in is
 * `memlab_snapshots({quiet_header: false})`.
 *
 * Note this only governs the SESSION header. A tool that read snapshots by path
 * passes its own header explicitly (see `pathsHeader`), and that is a per-call
 * fact rather than boilerplate, so it is never suppressed by this.
 */
export interface SessionConfig {
  quietHeader: boolean;
  suppressSuggestions: boolean;
  /**
   * Trim the high-volume, low-decision sections of a report.
   *
   * The per-tool flags (`summary_only`, `show_breakdown`, ...) each cover one
   * tool and are spelled differently in each, so trimming a whole round means
   * remembering N names. This is one switch for the session.
   */
  terse: boolean;
  /**
   * Suppress the once-per-process orientation menu and load-cost calibration
   * note on `memlab_load_snapshot`.
   *
   * Deliberately NOT `quietHeader`. That flag defaults ON and means "print the
   * per-call snapshot header once per snapshot"; reading it here would suppress
   * the orientation menu for every session by default, which is the opposite of
   * the once-per-process behaviour it is meant to have. This is session state
   * rather than a per-call argument so that a caller who asked for quiet output
   * on an earlier load still gets it on a later load that omits the argument.
   */
  suppressOrientation: boolean;
  /**
   * Width every node name is clipped to, replacing each tool's own default.
   * null keeps the per-tool defaults.
   */
  maxNameLength: number | null;
  /** How tables render: aligned markdown (default) or compact CSV. */
  tableFormat: 'markdown' | 'csv';
}

const sessionConfig: SessionConfig = {
  quietHeader: true,
  suppressSuggestions: false,
  terse: process.env.MEMLAB_TERSE === '1',
  suppressOrientation: false,
  maxNameLength: null,
  tableFormat: 'markdown',
};

// The handle the header was last emitted for, so `quietHeader` prints it once
// per snapshot, and again when a call reads a different one (a borrow).
let headerEmittedFor: string | null = null;

export function getSessionConfig(): SessionConfig {
  return sessionConfig;
}

export function setSessionConfig(patch: Partial<SessionConfig>): SessionConfig {
  if (patch.quietHeader != null) sessionConfig.quietHeader = patch.quietHeader;
  if (patch.suppressSuggestions != null) {
    sessionConfig.suppressSuggestions = patch.suppressSuggestions;
  }
  if (patch.terse != null) sessionConfig.terse = patch.terse;
  if (patch.suppressOrientation != null) {
    sessionConfig.suppressOrientation = patch.suppressOrientation;
  }
  if (patch.maxNameLength !== undefined) {
    sessionConfig.maxNameLength = patch.maxNameLength;
  }
  if (patch.tableFormat != null) sessionConfig.tableFormat = patch.tableFormat;
  return sessionConfig;
}

/**
 * Returns true exactly once per loaded snapshot when `quietHeader` is on,
 * and always when it is off. Tools call this from `toolResult` to decide
 * whether to prepend the snapshot header.
 */
export function shouldEmitHeader(): boolean {
  if (!sessionConfig.quietHeader) return true;
  const handle = activeHandle();
  if (handle != null && headerEmittedFor === handle) return false;
  headerEmittedFor = handle;
  return true;
}

/**
 * Standing explanatory notes — artifact-family write-ups, capture-mode caveats,
 * "a candidate is not a verdict" — are the same text on every call, and a trend
 * tool gets called many times per investigation (8 times in one measured
 * session). The information is worth stating; restating it is not. Returns true
 * the FIRST time a key is seen in this server process and false thereafter, so
 * a caller can print the long form once and a one-line pointer after that.
 *
 * Session-scoped on purpose, not per-snapshot: the reader is the same agent
 * across snapshots, and re-teaching it the same caveat when it switches rungs is
 * exactly the repetition being removed.
 */
const emittedNotes = new Set<string>();

export function shouldEmitNote(key: string): boolean {
  if (emittedNotes.has(key)) return false;
  emittedNotes.add(key);
  return true;
}

/**
 * True when `tool` already described `target` (a run directory, or the rung
 * paths) in this session, and marks it described. A report tool uses it to
 * default to its compact form on a repeat call; `repeat_notes` resets it with
 * the other notes.
 */
export function describedBefore(tool: string, target: string): boolean {
  return !shouldEmitNote(describedKey(tool, target));
}

/** `describedBefore` without marking: for a report that marks once it is built. */
export function wasDescribed(tool: string, target: string): boolean {
  return emittedNotes.has(describedKey(tool, target));
}

function describedKey(tool: string, target: string): string {
  let key = target;
  try {
    key = fs.realpathSync(target);
  } catch {
    // Not a path on this host (or rung paths joined): the text is the key.
  }
  return `described:${tool}:${key}`;
}

/** The line a report prints when it chose its compact form by itself. */
export const AUTO_COMPACT_NOTE =
  '_Compact: this run was already described in this session; `compact: false` prints the full report._';

/** True if `key` has already been emitted, without marking it. */
export function noteAlreadyEmitted(key: string): boolean {
  return emittedNotes.has(key);
}

/** Force the standing notes to print again (used by `repeat_notes`). */
export function resetEmittedNotes(): void {
  emittedNotes.clear();
}

/**
 * Named results saved from `memlab_eval` (`save_as` / `helpers.save`).
 *
 * SESSION-scoped, deliberately not snapshot-scoped. Comparing a baseline scan
 * against a final scan is the central job of a leak hunt, and the previous
 * per-snapshot scratch dropped the baseline the moment the next rung was loaded
 * — i.e. exactly when it became useful. The handle each value was saved against
 * is recorded alongside it, because node ids are per-capture: `helpers.load`
 * refuses a cross-snapshot read unless the caller says the value is portable.
 */
interface SavedResult {
  value: unknown;
  handle: string;
  /** The file the handle was parsed from, when it was resident. */
  file?: string;
}

const savedResults = new Map<string, SavedResult>();

export function setSavedResult(
  name: string,
  value: unknown,
  handle: string,
): void {
  savedResults.set(name, {
    value,
    handle,
    file: loaded.get(handle)?.metadata.filePath,
  });
}

export function deleteSavedResult(name: string): boolean {
  return savedResults.delete(name);
}

export function getSavedResult(name: string): SavedResult | undefined {
  return savedResults.get(name);
}

export function listSavedResults(): Array<{name: string; handle: string}> {
  return [...savedResults.entries()].map(([name, r]) => ({
    name,
    handle: r.handle,
  }));
}

// Every handle this process has issued, with the capture it was issued for.
// Saved results and populations name the handle their ids were read on, so a
// handle never names a second capture: every round names its rungs alike,
// and a reused `rung_00_c0` handed one round's ids to another round's rung.
const issuedHandles = new Map<string, string>();

function captureIdentity(filePath: string, stat: FileStat | null): string {
  return [path.resolve(filePath), stat?.size ?? '', stat?.mtimeMs ?? ''].join(
    '\u0000',
  );
}

function uniqueHandle(base: string, identity: string): string {
  // Sanitize to a short slug, then disambiguate against existing handles.
  // `rung_01_c43.heapsnapshot.gz` is `rung_01_c43`, like its plain spelling.
  const slug =
    base
      .replace(/\.gz$/i, '')
      .replace(SNAPSHOT_SUFFIX, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'snapshot';
  const free = (h: string): boolean =>
    !loaded.has(h) && (issuedHandles.get(h) ?? identity) === identity;
  let handle = slug;
  for (let i = 2; !free(handle); i++) handle = `${slug}#${i}`;
  issuedHandles.set(handle, identity);
  return handle;
}

/**
 * The current snapshot.
 *
 * A LIGHT snapshot (loaded with `light: true`) has no dominator tree, no
 * retained sizes and no shortest-path edges. On such a snapshot `retainedSize`
 * reads 0 and `dominatorNode` / `pathEdge` are absent — which does not throw, it
 * silently produces zeros and empty traces. A tool that reported those as
 * results would be confidently wrong, which is worse than refusing.
 *
 * So light access is DENY-BY-DEFAULT and must be opted into per call site with
 * `{allowLight: true}`, by tools that read only counts, names, types, self
 * sizes, string values or edges. Enforcing it here rather than in the tool
 * wrapper is deliberate: this is the one funnel every tool goes through,
 * including tools dispatched in-process by `memlab_batch`, which bypass the
 * guardrail wrapper entirely.
 */
export function getSnapshot(opts?: {allowLight?: boolean}): IHeapSnapshot {
  const handle = activeHandle();
  const entry = handle ? loaded.get(handle) : undefined;
  if (!entry) {
    throw new Error('No heap snapshot loaded. Use memlab_load_snapshot first.');
  }
  if (entry.metadata.light && !opts?.allowLight) {
    throw new Error(
      `Snapshot "${entry.metadata.handle}" was loaded in LIGHT mode, which skips the dominator/retained-size pass — this analysis needs it. ` +
        'Light mode supports count / name / type / self-size / string queries only: memlab_class_histogram (with include_retained_size:false), memlab_search_nodes (without min_retained_size), memlab_search_strings, memlab_string_patterns, plus memlab_snapshot_header and memlab_snapshots, which do not read the graph. ' +
        `Reload for full analysis: memlab_load_snapshot({file_path: "${entry.metadata.filePath}"}).`,
    );
  }
  touch(handle);
  instrumentSnapshot(entry.snapshot);
  noteActiveSnapshotUsed();
  return entry.snapshot;
}

/** True when the current snapshot was loaded without the dominator pass. */
export function isLightSnapshot(): boolean {
  const handle = activeHandle();
  if (!handle) return false;
  return loaded.get(handle)?.metadata.light === true;
}

export function getFilePath(): string | null {
  const handle = activeHandle();
  if (!handle) return null;
  return loaded.get(handle)?.metadata.filePath ?? null;
}

export function getSnapshotEnv(): SnapshotEnv {
  const handle = activeHandle();
  if (!handle) return 'unknown';
  return loaded.get(handle)?.metadata.env ?? 'unknown';
}

export function getSnapshotMetadata(): SnapshotMetadata | null {
  const handle = activeHandle();
  if (!handle) return null;
  return loaded.get(handle)?.metadata ?? null;
}

/**
 * Aliases given to an already-resident snapshot (a `memlab_load_snapshot`
 * cache hit with `alias`), resolved like its handle while it stays resident.
 */
const extraAliases = new Map<string, string>();

/** Name the resident `handle` also `alias`; false when `alias` is taken. */
export function addSnapshotAlias(handle: string, alias: string): boolean {
  if (alias === handle) return true;
  if (loaded.has(alias)) return false;
  const other = extraAliases.get(alias);
  if (other != null && other !== handle && loaded.has(other)) return false;
  extraAliases.set(alias, handle);
  return true;
}

/**
 * Register a snapshot and make it the current one.
 *
 * @param snapshot parsed heap snapshot
 * @param filePath absolute path the snapshot was loaded from
 * @param metadata derived stats (handle is assigned here if not supplied)
 * @param opts.alias preferred handle; falls back to the file name
 * @param opts.replace when true (default), unload all other snapshots first,
 *        preserving the single-resident memory profile. When false, keep
 *        previously-loaded snapshots resident for diffing/comparison.
 */
export function setSnapshot(
  snapshot: IHeapSnapshot,
  filePath: string,
  metadata: Omit<SnapshotMetadata, 'filePath' | 'handle' | 'light'> & {
    light?: boolean;
  },
  opts: {alias?: string; replace?: boolean} = {},
): SnapshotMetadata {
  const replace = opts.replace ?? true;
  if (replace) unloadAllExcept(null);
  const fileStat = metadata.fileStat ?? statOrNull(filePath);
  const sourcePath = sourcePathOf(filePath);
  const handle = uniqueHandle(
    opts.alias || metadata.fileName,
    captureIdentity(filePath, fileStat),
  );
  const full: SnapshotMetadata = {
    handle,
    filePath,
    ...metadata,
    light: metadata.light === true,
    fileStat,
    ...(sourcePath !== filePath ? {sourcePath} : {}),
  };
  loaded.set(handle, {snapshot, metadata: full});
  currentHandle = handle;
  touch(handle);
  headerEmittedFor = null;
  return full;
}

export function listSnapshots(opts?: {
  includeCached?: boolean;
}): SnapshotMetadata[] {
  return [...loaded.values()]
    .map(l => l.metadata)
    .filter(m => opts?.includeCached === true || !isCachedHandle(m.handle));
}

/**
 * The session rung cache's residents (parsed rungs kept between calls, not
 * in `listSnapshots()`), for a status line: they are most of the memory a
 * long ladder session holds.
 */
export function cachedRungLine(): string | null {
  const cached = [...loaded.values()]
    .map(l => l.metadata)
    .filter(m => isCachedHandle(m.handle));
  if (cached.length === 0) return null;
  const total = cached.reduce((n, m) => n + (m.totalSize ?? 0), 0);
  const names = cached.map(m => m.handle);
  return (
    `${cached.length} parsed rung(s) in the rung cache (not listed above; ` +
    `${(total / (1024 * 1024)).toFixed(0)} MB of heap): ` +
    `${names.slice(0, 8).join(', ')}${names.length > 8 ? `, … ${names.length - 8} more` : ''}`
  );
}

/**
 * A fallback active handle: a snapshot the user loaded, never a cached rung.
 * With only cached rungs left, no snapshot is active.
 */
function fallbackHandle(): string | null {
  return [...loaded.keys()].find(h => !cachedHandles.has(h)) ?? null;
}

/**
 * Drop all resident snapshots and reset the current handle. Used to release the
 * previous snapshot's memory BEFORE parsing a replacement, so peak RSS during a
 * large load is one heap rather than two (avoids the GC death-spiral described
 * in P2403258184 §3).
 */
export function clearAllSnapshots(): void {
  unloadAllExcept(null);
  currentHandle = null;
  headerEmittedFor = null;
}

/**
 * A resident snapshot loaded from this exact path, if any.
 *
 * The point of a snapshot cache is to not re-parse a file this process already
 * has in memory; that check has to key on the resolved path, since the handle is
 * derived from the file name and may have been disambiguated.
 */
export function findResidentByPath(
  filePath: string,
  opts: {full?: boolean} = {},
): SnapshotMetadata | null {
  for (const hit of residentsByPath(filePath)) {
    if (opts.full === true && hit.light) continue;
    if (isUnchangedOnDisk(hit)) return hit;
    // A file rewritten since it was parsed (a round re-driven into the same
    // directory) is a different capture under the same name. A cached rung
    // is dropped; a snapshot the user loaded stays, but is not served.
    if (isCachedHandle(hit.handle) && !pinned.has(hit.handle)) {
      removeSnapshot(hit.handle);
    }
  }
  return null;
}

/** The file was not rewritten since the snapshot was parsed (or is gone). */
function isUnchangedOnDisk(m: SnapshotMetadata): boolean {
  if (m.fileStat == null) return true;
  const now = statOrNull(m.filePath);
  return (
    now == null ||
    (now.size === m.fileStat.size && now.mtimeMs === m.fileStat.mtimeMs)
  );
}

function* residentsByPath(filePath: string): Generator<SnapshotMetadata> {
  const seen = new Set<string>();
  // A rung parsed before it was compressed: the same rung while its bytes
  // are as long as the parsed ones. One parsed through a decompressed copy
  // matches only that copy, which is named for its archive's size and mtime:
  // another copy is another archive.
  const source = parseKey(filePath);
  const size = statOrNull(filePath)?.size;
  for (const {metadata} of loaded.values()) {
    const sameRung =
      metadata.filePath !== filePath &&
      metadata.sourcePath == null &&
      size != null &&
      parseKey(sourceOf(metadata)) === source &&
      (metadata.fileStat == null || metadata.fileStat.size === size);
    if (metadata.filePath === filePath || sameRung) {
      seen.add(metadata.handle);
      yield metadata;
    }
  }
  // The same file through a relative path or a symlink.
  const real = realPathOrNull(filePath);
  if (real == null) return;
  for (const {metadata} of loaded.values()) {
    if (
      !seen.has(metadata.handle) &&
      realPathOrNull(metadata.filePath) === real
    ) {
      seen.add(metadata.handle);
      yield metadata;
    }
  }
  // The same file under another name: a hard link, or a round directory
  // moved or mounted elsewhere since the rung was parsed. Only while its
  // size and mtime are still the parsed ones.
  const now = statOrNull(filePath);
  if (now?.ino == null || now.ino === 0) return;
  for (const {metadata} of loaded.values()) {
    const was = metadata.fileStat;
    if (
      !seen.has(metadata.handle) &&
      was?.ino === now.ino &&
      was.dev === now.dev &&
      was.size === now.size &&
      was.mtimeMs === now.mtimeMs
    ) {
      yield metadata;
    }
  }
}

/**
 * Parses in flight, by file identity. Two background jobs over the same
 * ladder each found a rung not resident and each parsed it: four copies of
 * every intermediate rung (`rung_01_c35#2`…), 15.7 GB for five 370 MB rungs,
 * and `first` / `last` then refused (a rung number held twice). A second
 * reader waits for the first parse and reuses its graph instead.
 */
const inFlightParses = new Map<string, Promise<void>>();

function parseKey(filePath: string): string {
  const source = sourcePathOf(filePath);
  return realPathOrNull(source) ?? path.resolve(source);
}

/**
 * Mark `filePath` as being parsed until the returned function is called
 * (after the graph is registered, or on failure).
 */
export function beginParse(filePath: string): () => void {
  const key = parseKey(filePath);
  let done: () => void = () => undefined;
  const pending = new Promise<void>(resolve => {
    done = resolve;
  });
  inFlightParses.set(key, pending);
  return () => {
    if (inFlightParses.get(key) === pending) inFlightParses.delete(key);
    done();
  };
}

/** True while another call parses `filePath`'s file. */
export function isParseInFlight(filePath: string): boolean {
  return inFlightParses.has(parseKey(filePath));
}

/**
 * Wait for another call's parse of `filePath` to end, then return the
 * resident it registered (null when none is in flight, or it failed or was
 * dropped already). With `pin`, the resident is pinned as it is found, before
 * the parsing call can drop its temporary copy; the caller unpins it.
 */
export async function residentAfterParse(
  filePath: string,
  opts: {pin?: boolean; full?: boolean} = {},
): Promise<SnapshotMetadata | null> {
  // Bounded: a rung evicted right after each parse is parsed by the caller.
  for (let i = 0; i < 3; i++) {
    const pending = inFlightParses.get(parseKey(filePath));
    if (pending == null) return null;
    await pending;
    const hit = findResidentByPath(filePath, {full: opts.full});
    if (hit != null) {
      if (opts.pin === true) pinHandle(hit.handle);
      return hit;
    }
  }
  return null;
}

export function statOrNull(filePath: string): FileStat | null {
  try {
    const st = fs.statSync(filePath);
    return {size: st.size, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino};
  } catch {
    return null;
  }
}

function realPathOrNull(filePath: string): string | null {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Drop every resident snapshot except `handle`, which becomes current.
 *
 * Used by the load cache-hit path so a hit is indistinguishable from a real load
 * apart from speed: a replace-mode load unloads the others, and a hit must do
 * the same or the two paths leave different state behind.
 */
export function retainOnlySnapshot(handle: string): boolean {
  if (!loaded.has(handle)) return false;
  unloadAllExcept(handle);
  cachedHandles.delete(handle);
  orphaned.delete(handle);
  currentHandle = handle;
  touch(handle);
  headerEmittedFor = null;
  return true;
}

export function getCurrentHandle(): string | null {
  return activeHandle();
}

/**
 * The handle a caller MEANT, given what they typed.
 *
 * `memlab_load_snapshot` prints `[handle: rung_00_c0]` on the same line as the
 * file `rung_00_c0.heapsnapshot`, and `run.json` records the filename — so the
 * filename is what gets pasted into the next call, and it used to fail with
 * "neither a resident handle nor a readable snapshot file" on a snapshot that
 * was resident the whole time. Accepting the filename spelling costs one
 * `endsWith` and removes a whole class of retry that, in CLI mode, is paid for
 * with a full reload.
 *
 * A reference that carries a directory names one file, and resolves only to a
 * resident parsed from that file and not rewritten since (`resolvePathRef`).
 * Only a bare name is matched against handles. Fuzzy/prefix matching is
 * deliberately not done: silently resolving to the wrong rung would be far
 * worse than an error, because the analysis would still produce a number.
 */
export function resolveHandle(ref: string): string | null {
  if (loaded.has(ref)) return ref;
  const named = extraAliases.get(ref);
  if (named != null && loaded.has(named)) return named;
  if (path.dirname(ref) !== '.') return resolvePathRef(ref);
  for (const [handle, {metadata}] of loaded) {
    if (metadata.filePath === ref) return handle;
  }
  const base = ref.replace(SNAPSHOT_SUFFIX, '');
  if (base !== ref && loaded.has(base)) return base;
  return aliasHandle(ref, aliasCandidates());
}

/**
 * One candidate per file: a second resident of the same file (a parse that
 * raced another, or a copy loaded before this was single-flighted) is not a
 * second rung of that number, so it does not make `first` / `last` / `r<N>`
 * ambiguous. The copy still matching its file on disk is preferred.
 *
 * Once rungs the user loaded are resident, the rung cache's rungs of other
 * round directories are not candidates: they are not in `listSnapshots()`,
 * and `last` resolved to another round's rung the caller could not see.
 */
function aliasCandidates(): Array<{
  handle: string;
  fileName: string;
  filePath: string;
}> {
  const byFile = new Map<string, SnapshotMetadata>();
  for (const {metadata: m} of loaded.values()) {
    const key = parseKey(sourceOf(m));
    const seen = byFile.get(key);
    if (seen == null || (!isUnchangedOnDisk(seen) && isUnchangedOnDisk(m))) {
      byFile.set(key, m);
    }
  }
  const loadedRungDirs = new Set(
    [...byFile.values()]
      .filter(m => !isCachedHandle(m.handle) && isRungFile(m.fileName))
      .map(m => dirOf(sourceOf(m))),
  );
  return [...byFile.values()]
    .filter(
      m =>
        loadedRungDirs.size === 0 ||
        !isCachedHandle(m.handle) ||
        loadedRungDirs.has(dirOf(sourceOf(m))),
    )
    .map(m => ({
      handle: m.handle,
      fileName: m.fileName,
      filePath: sourceOf(m),
    }));
}

/**
 * For an error about a snapshot reference: the residents with the aliases
 * each answers to, and every spelling a reference may take.
 */
export function snapshotRefHelpText(): string {
  return snapshotRefHelp(aliasCandidates());
}

/** Why `ref` is an ambiguous alias among the residents, or null. */
export function snapshotRefAmbiguity(ref: string): string | null {
  return aliasAmbiguity(ref, aliasCandidates());
}

/**
 * The resident parsed from the file `ref` names. Every round names its rungs
 * `rung_00_c0…`, so a basename shared with a resident of another directory is
 * the normal case, and resolving `r495/snapshots/rung_00_c0.heapsnapshot` to
 * r494's resident of that name diffed one round against another.
 */
function resolvePathRef(ref: string): string | null {
  const spellings = SNAPSHOT_SUFFIX.test(ref)
    ? [ref]
    : [ref, `${ref}.heapsnapshot`];
  const onDisk = spellings.find(p => fs.existsSync(p));
  if (onDisk != null) return findResidentByPath(onDisk)?.handle ?? null;
  // Not a file from this CWD: a relative path typed against another CWD, or
  // the path of a file deleted since it was parsed.
  const matches = [...loaded.values()]
    .map(l => l.metadata)
    .filter(m => samePathIgnoringSuffix(m.filePath, ref));
  return matches.length === 1 && isUnchangedOnDisk(matches[0])
    ? matches[0].handle
    : null;
}

/** Two spellings of the same file, `.heapsnapshot(.gz)` suffix optional on either. */
function samePathIgnoringSuffix(a: string, b: string): boolean {
  const strip = (p: string): string =>
    p.replace(/\.gz$/i, '').replace(SNAPSHOT_SUFFIX, '');
  const sa = strip(a);
  const sb = strip(b);
  // Absolute-resolved equality is the CWD-stable case. But `path.resolve` bakes
  // in `process.cwd()` for a RELATIVE spelling, so a `ref` typed against a CWD
  // other than the one a snapshot was loaded from resolves to a different
  // absolute string and misses a legitimate match. Fall back to a segment-wise
  // path-suffix check, which does not depend on CWD; `resolveHandle` refuses a
  // suffix shared by several residents, so this never resolves to a guess.
  if (path.resolve(sa) === path.resolve(sb)) return true;
  return isPathSuffix(sa, sb) || isPathSuffix(sb, sa);
}

/** True when every segment of `shorter` is a trailing run of `longer`'s. */
function isPathSuffix(longer: string, shorter: string): boolean {
  const longSeg = longer.split(/[/\\]/).filter(Boolean);
  const shortSeg = shorter.split(/[/\\]/).filter(Boolean);
  if (shortSeg.length === 0 || shortSeg.length > longSeg.length) return false;
  const offset = longSeg.length - shortSeg.length;
  return shortSeg.every((seg, i) => seg === longSeg[offset + i]);
}

/**
 * The resident handles whose snapshot file shares `ref`'s basename.
 *
 * `resolveHandle` returns null for an ambiguous basename, which reads to a
 * caller exactly like "not resident" — so the operator was told the reference
 * was neither a handle nor a readable file, for a snapshot that was resident
 * twice over. Error paths use this to say which handles it could have meant.
 */
export function handlesSharingBasename(ref: string): string[] {
  const leaf = snapshotStem(ref);
  if (leaf === '') return [];
  return [...loaded.entries()]
    .filter(([, {metadata}]) => snapshotStem(metadata.filePath) === leaf)
    .map(([handle]) => handle);
}

export function getSnapshotByHandle(handle: string): IHeapSnapshot | null {
  const resolved = resolveHandle(handle);
  return resolved == null ? null : (loaded.get(resolved)?.snapshot ?? null);
}

export function getMetadataByHandle(handle: string): SnapshotMetadata | null {
  const resolved = resolveHandle(handle);
  return resolved == null ? null : (loaded.get(resolved)?.metadata ?? null);
}

export function setCurrentSnapshot(ref: string): boolean {
  const handle = resolveHandle(ref);
  if (handle == null) return false;
  cachedHandles.delete(handle);
  orphaned.delete(handle);
  currentHandle = handle;
  touch(handle);
  headerEmittedFor = null;
  return true;
}

/**
 * Put back an active handle saved earlier, `null` included, for callers that
 * switch the active snapshot temporarily.
 */
export function restoreCurrentHandle(handle: string | null): void {
  // The memory guard cannot evict the saved handle (borrowers pin it), but an
  // unload or a replace-mode load inside the call can still remove it. Then
  // fall back the way `removeSnapshot` does, and say so in the next result.
  const next =
    handle == null || (loaded.has(handle) && !orphaned.has(handle))
      ? handle
      : fallbackHandle();
  if (handle != null && next !== handle) {
    activeNotice =
      next != null
        ? `⚠ The active snapshot \`${handle}\` was unloaded during the last call; \`${next}\` is active now.`
        : `⚠ The active snapshot \`${handle}\` was unloaded during the last call; no snapshot is loaded now.`;
  }
  if (currentHandle !== next) headerEmittedFor = null;
  currentHandle = next;
}

let activeNotice: string | null = null;

/** A one-time notice that the active snapshot changed without being asked. */
export function takeActiveNotice(): string | null {
  const notice = activeNotice;
  activeNotice = null;
  return notice;
}

export function removeSnapshot(ref: string): boolean {
  const handle = loaded.has(ref) ? ref : (resolveHandle(ref) ?? ref);
  const existed = loaded.delete(handle);
  if (existed) {
    lastUsed.delete(handle);
    lastUsedAt.delete(handle);
    orphaned.delete(handle);
    dropEvalScratch(handle);
  }
  if (existed && currentHandle === handle) {
    currentHandle = fallbackHandle();
    headerEmittedFor = null;
  }
  return existed;
}

/** Is the session asking for trimmed, decision-only output? */
export function isTerse(): boolean {
  return sessionConfig.terse;
}

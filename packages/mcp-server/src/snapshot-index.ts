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
 * A per-snapshot sidecar index, so the same rung is not re-parsed for the same
 * question.
 *
 * The parse is what costs. A ladder's rungs get re-parsed by `leak_report`,
 * `census_diff`, `artifact_budget`, `react_update_queues` and then again by
 * every follow-up `ladder_probe` — measured on one sweep, the same five
 * snapshots of one round were re-walked at least six times, at 22-43 s per
 * load. Yet several of those passes want nothing but a per-class or per-shape
 * COUNT, which is a few hundred kilobytes of derived data.
 *
 * So: build it once, write it next to the snapshot, and let a later question
 * be answered without opening the graph at all.
 *
 * **What is NOT here, and why.** The tempting entry is an edge-name -> node-id
 * index, which would turn the most common full-graph walk into a lookup. It is
 * left out because it is O(nodes): on a 4M-node capture that sidecar is
 * hundreds of megabytes, which trades a re-parse for a re-read of comparable
 * size and fills the same disk the snapshots already strain. The per-name
 * HOLDER COUNT is here instead — bounded by the distinct-name count, a few
 * thousand — because it answers the triage question ("is this name present at
 * all, and how many hold it?") that the walk was usually asked.
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import fs from 'fs';
import crypto from 'crypto';
import {promisify} from 'util';
import zlib from 'zlib';
import {isNumberNode} from './numeric-values.js';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

/**
 * Bumped whenever the shape of the payload changes. A stale sidecar is then
 * rebuilt rather than misread — silently reading an old layout is the failure
 * mode a cache has that a recomputation does not.
 */
// 3: strings that are a number node's captured `value` are one class.
const INDEX_VERSION = 3;

/** Every numeric array index collapses to this one key. */
const INDEX_EDGE_NAME = '[i]';

/** Past this an edge "name" is a value, not a name. */
const MAX_INDEXED_EDGE_NAME = 120;

export interface SnapshotIndex {
  version: number;
  /** Identity of the file this was built from; all three must match. */
  sourceSize: number;
  sourceMtimeMs: number;
  nodeCount: number;
  edgeCount: number;
  /**
   * Self size over EVERY node, oddball roots included — so it matches what
   * `buildHistogram` reports and a cached rung and a freshly walked one give
   * the same heap total.
   */
  totalSelfSize: number;
  builtAtMs: number;
  /**
   * `<type>::<normalized class name>` -> [count, selfSize]. EXACT.
   *
   * Nothing is filtered out. An earlier version dropped single-instance
   * STRING classes, which is a large share of the table — a string node's
   * class name IS its content, so every distinct string value is its own
   * class — but it made a rung answered from the sidecar and a rung parsed
   * fresh report different rows, and cross-rung comparison is precisely what
   * the trend does. A cache that disagrees with the thing it caches is worse
   * than no cache.
   *
   * Size is bounded by refusing to WRITE an oversized sidecar instead (see
   * `sidecarAllowance`), which costs a re-parse and never a wrong number.
   */
  classes: Record<string, [number, number]>;
  /**
   * Sorted property set -> [count, selfSize, propCount], object nodes only.
   *
   * `propCount` is stored rather than derived from `key.split(',').length`
   * because a PROPERTY NAME can itself contain a comma, which makes the
   * derived count too high and drops the shape below a `max_props` filter
   * that a fresh census would have kept.
   */
  shapes: Record<string, [number, number, number]>;
  /**
   * The same table restricted to nodes whose class is exactly `Object`, the
   * filter `memlab_shape_census_diff` is nearly always called with. Without
   * it a filtered call cannot use the sidecar and parses every rung, which on
   * a 2.7 M-node rung ran past the per-call budget. Added in version 2.
   */
  objectShapes: Record<string, [number, number, number]>;
  /**
   * Edge name -> holder count, by edge type. Numeric array indices collapse
   * to `[i]`, and names over 120 characters are dropped: both are values
   * rather than names, and either alone makes the sidecar scale with the heap.
   */
  edgeNames: Record<string, Record<string, number>>;
  detachedCount: number;
  /**
   * Nodes whose reference list could not be walked while building this.
   *
   * Stored so a cached rung can say its shape and edge-name tables are
   * short — otherwise a systematic read failure is indistinguishable from
   * an app that simply has fewer shapes.
   */
  unreadableNodes?: number;
}

/**
 * Join a sorted property list into a shape key, escaping the delimiter.
 *
 * A JS property name may itself contain a comma, so a plain `join(',')`
 * makes `{"a,b"}` and `{"a","b"}` the SAME key — two different record
 * types merged into one row, with a stored property count that then
 * disagrees with the key it sits beside. Escaping the backslash first
 * keeps the mapping reversible.
 *
 * Exported so the fresh census and the cached one build byte-identical
 * keys; a cache that disagrees with the thing it caches is worse than no
 * cache, and this is the input both sides derive their table from.
 */
export function joinShapeKey(props: readonly string[]): string {
  return props
    .map(p => p.replace(/\\/g, '\\\\').replace(/,/g, '\\,'))
    .join(',');
}

/**
 * Is this rung on disk, in either form?
 *
 * A rung compressed by `memlab_prune_run` is still a rung — the loader
 * resolves `<path>.gz` — so an existence check written as a bare
 * `fs.existsSync` reports a pruned round as missing and refuses to analyse
 * it. That would make compression a one-way door after all.
 */
export function snapshotExists(snapshotPath: string): boolean {
  return fs.existsSync(snapshotPath) || fs.existsSync(`${snapshotPath}.gz`);
}

export function sidecarPathFor(snapshotPath: string): string {
  return `${snapshotPath}.memlab-index.json`;
}

/**
 * The verdict-table census of a rung, kept beside it so a leak gate in
 * another process, or after an eviction, is a file read rather than a scan.
 * Valid while the rung's size and mtime match.
 */
export function censusFileFor(snapshotPath: string): string {
  return `${snapshotPath}.memlab-verdict.json.gz`;
}

/** Disabled with MEMLAB_NO_INDEX_CACHE=1, for a bisect or a cold measurement. */
export function indexCacheEnabled(): boolean {
  return process.env.MEMLAB_NO_INDEX_CACHE !== '1';
}

/**
 * Read a sidecar, or null when there is none, it is stale, or it is unreadable.
 *
 * Validated on file size AND mtime AND the counts recorded inside it. Content
 * hashing would be stronger and is not worth it: hashing a 500 MB file costs
 * about as much as re-parsing the part we cached.
 */
function isTuple(v: unknown, arity: number): boolean {
  return (
    Array.isArray(v) &&
    v.length === arity &&
    v.every(n => typeof n === 'number' && Number.isFinite(n))
  );
}

function isGzip(raw: Buffer): boolean {
  return raw[0] === 0x1f && raw[1] === 0x8b;
}

/** Sidecars are written gzipped; an older plain-JSON one is still read. */
function decodeSidecar(file: string): string {
  const raw = fs.readFileSync(file);
  return isGzip(raw)
    ? zlib.gunzipSync(raw).toString('utf8')
    : raw.toString('utf8');
}

/**
 * The file a sidecar is validated against. A COMPRESSED rung is validated
 * against the archive, because the uncompressed file no longer exists.
 * `memlab_prune_run` re-keys the sidecar to the `.gz` when it compresses, so
 * the two agree.
 */
function sourceStat(snapshotPath: string): fs.Stats | null {
  try {
    return fs.existsSync(snapshotPath)
      ? fs.statSync(snapshotPath)
      : fs.statSync(`${snapshotPath}.gz`);
  } catch {
    return null;
  }
}

function validateSidecar(
  parsed: SnapshotIndex,
  stat: fs.Stats,
): SnapshotIndex | null {
  if (parsed.version !== INDEX_VERSION) return null;
  if (parsed.sourceSize !== stat.size) return null;
  if (parsed.sourceMtimeMs !== Math.round(stat.mtimeMs)) return null;
  // The metadata matching does not make the body well-formed. Any JSON
  // object passes the casts above, and a sidecar whose `classes` is missing
  // or null then reaches the callers as an EMPTY table rather than as an
  // error — which reads as "this rung has no growing classes", the exact
  // silent-zero this cache must not be able to produce. Cheap to check:
  // three typeof tests against a file that is otherwise trusted whole.
  const isTable = (v: unknown) => typeof v === 'object' && v !== null;
  if (
    !isTable(parsed.classes) ||
    !isTable(parsed.shapes) ||
    !isTable(parsed.edgeNames)
  ) {
    return null;
  }
  // The scalars too. `totalSelfSize` is the heap total every delta in a
  // trend is measured against, and a missing one reads back as `undefined`
  // — which arithmetic turns into NaN, and a NaN renders as a dash rather
  // than as an error. Same silent-zero class as an empty table, arriving
  // through a different field.
  if (
    !Number.isFinite(parsed.totalSelfSize) ||
    !Number.isFinite(parsed.nodeCount) ||
    !Number.isFinite(parsed.edgeCount) ||
    !Number.isFinite(parsed.detachedCount)
  ) {
    return null;
  }
  // EVERY entry, not a spot-check. `classes` is `[count, selfSize]` and
  // `shapes` is `[count, selfSize, propCount]`; a table of the right type
  // holding a wrong tuple turns a count into `undefined`, which
  // arithmetic renders as a dash rather than as a failure — and a reader
  // that falls back when `propCount` is missing then applies a DIFFERENT
  // rule to that one shape than a fresh census would. Checking the first
  // entry only is what makes a single bad row survive. This walks a table
  // already fully materialised by `JSON.parse`, so it costs a loop over a
  // few thousand small arrays against a read whose alternative is a 40 s
  // graph parse.
  for (const v of Object.values(parsed.classes)) {
    if (!isTuple(v, 2)) return null;
  }
  for (const v of Object.values(parsed.shapes)) {
    if (!isTuple(v, 3)) return null;
  }
  if (!isTable(parsed.objectShapes)) return null;
  for (const v of Object.values(parsed.objectShapes)) {
    if (!isTuple(v, 3)) return null;
  }
  return parsed;
}

// Parsed sidecars, by sidecar path, for as long as neither the sidecar nor
// the snapshot it indexes changes on disk: every ladder tool in a battery
// reads the same rungs' sidecars, and each read is a gunzip, a parse and a
// full validation (seconds per rung on a large heap). Callers treat the index
// as read-only. Bounded: an index is a few MB.
const SIDECAR_MEMO_MAX = 32;
const sidecarMemo = new Map<string, {stamp: string; index: SnapshotIndex}>();

function sidecarStamp(file: string, source: fs.Stats): string | null {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}:${source.size}:${source.mtimeMs}`;
  } catch {
    return null;
  }
}

function memoGet(file: string, stamp: string | null): SnapshotIndex | null {
  if (stamp == null) return null;
  const hit = sidecarMemo.get(file);
  if (hit == null || hit.stamp !== stamp) return null;
  // Most recently used last.
  sidecarMemo.delete(file);
  sidecarMemo.set(file, hit);
  return hit.index;
}

function memoPut(
  file: string,
  stamp: string | null,
  index: SnapshotIndex | null,
): SnapshotIndex | null {
  if (stamp == null || index == null) return index;
  sidecarMemo.delete(file);
  sidecarMemo.set(file, {stamp, index});
  while (sidecarMemo.size > SIDECAR_MEMO_MAX) {
    const oldest = sidecarMemo.keys().next().value;
    if (oldest == null) break;
    sidecarMemo.delete(oldest);
  }
  return index;
}

export function readSidecar(snapshotPath: string): SnapshotIndex | null {
  if (!indexCacheEnabled()) return null;
  const stat = sourceStat(snapshotPath);
  if (stat == null) return null;
  const file = sidecarPathFor(snapshotPath);
  const stamp = sidecarStamp(file, stat);
  const hit = memoGet(file, stamp);
  if (hit != null) return hit;
  try {
    return memoPut(
      file,
      stamp,
      validateSidecar(JSON.parse(decodeSidecar(file)) as SnapshotIndex, stat),
    );
  } catch {
    // Absent, truncated or corrupt: rebuild. A cache is never a reason to
    // fail the question it was meant to speed up.
    return null;
  }
}

/**
 * `readSidecar` with the read and the gunzip on the libuv pool, for a caller
 * on the MCP server's event loop. Only the JSON.parse stays synchronous.
 */
export async function readSidecarAsync(
  snapshotPath: string,
): Promise<SnapshotIndex | null> {
  if (!indexCacheEnabled()) return null;
  const stat = sourceStat(snapshotPath);
  if (stat == null) return null;
  const file = sidecarPathFor(snapshotPath);
  const stamp = sidecarStamp(file, stat);
  const hit = memoGet(file, stamp);
  if (hit != null) return hit;
  try {
    const raw = await fs.promises.readFile(file);
    const text = isGzip(raw)
      ? (await gunzipAsync(raw)).toString('utf8')
      : raw.toString('utf8');
    return memoPut(
      file,
      stamp,
      validateSidecar(JSON.parse(text) as SnapshotIndex, stat),
    );
  } catch {
    return null;
  }
}

/**
 * How big a sidecar is allowed to be, against the snapshot it indexes.
 *
 * Neither a pure fraction nor a pure absolute cap works. A fraction alone
 * refuses to cache SMALL snapshots, where the derived data is a large share
 * of a small file and the cache is cheap in absolute terms; an absolute cap
 * alone refuses the LARGE snapshots, which are exactly the ones whose 40 s
 * parse the cache exists to avoid. So: a floor that always lets a small
 * snapshot be cached, and a proportional allowance above it, with a hard
 * ceiling so one pathological heap cannot write a gigabyte.
 *
 * Refusing is safe — the rung stays correct and stays slow. It is preferred
 * over trimming the table further, because a trimmed table makes a cached
 * rung disagree with a freshly walked one, which is the one thing a cache
 * must never do.
 */
const SIDECAR_FLOOR_BYTES = 2 * 1024 * 1024;
const SIDECAR_FRACTION = 0.1;
const SIDECAR_CEILING_BYTES = 64 * 1024 * 1024;

function sidecarAllowance(sourceSize: number): number {
  if (sourceSize <= 0) return SIDECAR_FLOOR_BYTES;
  return Math.min(
    SIDECAR_CEILING_BYTES,
    Math.max(SIDECAR_FLOOR_BYTES, sourceSize * SIDECAR_FRACTION),
  );
}

/** Null when the sidecar was written, otherwise why it was not. */
export function writeSidecar(
  snapshotPath: string,
  index: SnapshotIndex,
): string | null {
  const file = sidecarPathFor(snapshotPath);
  try {
    // Written via a temp file in the same directory, so a concurrent reader
    // sees either the old sidecar or the new one, never half of one.
    //
    // Gzipped. A string node's class name IS its content, so a real app heap
    // has hundreds of thousands of one-instance string classes: measured on a
    // 459 MB WhatsApp Web rung, 152 MB of JSON (88% string classes) against a
    // 46 MB allowance, so the sidecar was silently never written and every
    // ladder tool re-parsed every rung. Compressed it is 29 MB, written in
    // 3.5 s and read back in 2.2 s, against a 17.6 s parse plus a 9 s index.
    const payload = zlib.gzipSync(Buffer.from(JSON.stringify(index)), {
      level: 6,
    });
    const allowance = sidecarAllowance(index.sourceSize);
    if (payload.length > allowance) {
      return `sidecar ${payload.length} bytes exceeds the ${allowance}-byte allowance`;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, file);
    return null;
  } catch (e) {
    // A read-only or full output directory must not fail the analysis. The
    // cache is an optimisation; losing it costs time, not correctness.
    return `sidecar not written: ${String(e)}`;
  }
}

/**
 * `writeSidecar` with the compression off the main thread.
 *
 * The load path builds a sidecar inline on the MCP server's event loop, where
 * a synchronous gzip of a ~150 MB index is seconds of stalled tool calls. Here
 * it runs on the libuv pool; only the JSON.stringify stays synchronous. Not
 * awaited by the load path: a cache write that is lost costs a later re-parse,
 * never a wrong answer.
 */
export async function writeSidecarAsync(
  snapshotPath: string,
  index: SnapshotIndex,
): Promise<string | null> {
  const file = sidecarPathFor(snapshotPath);
  try {
    const payload = await gzipAsync(Buffer.from(JSON.stringify(index)), {
      level: 6,
    });
    const allowance = sidecarAllowance(index.sourceSize);
    if (payload.length > allowance) {
      return `sidecar ${payload.length} bytes exceeds the ${allowance}-byte allowance`;
    }
    // Random, not pid-based: two loads of one rung in this process can
    // overlap now that the write is asynchronous.
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, payload);
    await fs.promises.rename(tmp, file);
    return null;
  } catch (e) {
    return `sidecar not written: ${String(e)}`;
  }
}

/** Enough of a sidecar's head to hold the three metadata keys it starts with. */
const SIDECAR_HEAD_BYTES = 4096;

/**
 * Whether `snapshotPath` already has a sidecar `readSidecar` would accept on
 * its metadata (version, source size, source mtime), from the first few KB
 * only. `readSidecar` decodes the whole file; a caller that only needs to
 * choose what to build ahead of time can use this. It relies on
 * `buildSnapshotIndex` emitting those three keys first, and says "no" for a
 * sidecar that does not start that way. A wrong "yes" (a corrupt body) costs
 * an inline build later, not a wrong answer.
 */
export function sidecarLooksCurrent(snapshotPath: string): boolean {
  if (!indexCacheEnabled()) return false;
  const stat = sourceStat(snapshotPath);
  if (stat == null) return false;
  try {
    const head = Buffer.alloc(SIDECAR_HEAD_BYTES);
    const fd = fs.openSync(sidecarPathFor(snapshotPath), 'r');
    let n: number;
    try {
      n = fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const raw = head.subarray(0, n);
    // Z_SYNC_FLUSH decodes a truncated stream as far as it goes.
    const text = isGzip(raw)
      ? zlib
          .gunzipSync(raw, {finishFlush: zlib.constants.Z_SYNC_FLUSH})
          .toString('utf8')
      : raw.toString('utf8');
    const m =
      /^\{"version":(\d+),"sourceSize":(-?\d+),"sourceMtimeMs":(-?\d+)[,}]/.exec(
        text,
      );
    return (
      m != null &&
      Number(m[1]) === INDEX_VERSION &&
      Number(m[2]) === stat.size &&
      Number(m[3]) === Math.round(stat.mtimeMs)
    );
  } catch {
    return false;
  }
}

/** The one pass that fills every section of the sidecar. */
// V8 names per-instance Context/scope objects with a trailing " @<node-id>"
// (e.g. "system / Context / scope @706909"). Those ids differ per capture, so
// without normalization every scope is a distinct "class" that appears "new
// since baseline" and floods the report (observed: ~9,900 such keys, ~133k
// nodes, in a single Ads snapshot). Collapse the id so they aggregate into one
// comparable class across the sequence.
export function normalizeClassName(name: string): string {
  return name.replace(/ @\d+$/, ' @…');
}

/**
 * The class a string counts as when a number node points at it through its
 * `value` edge. A capture with numeric values gives every number node such
 * a string holding its text, so a class census keyed by name grew rows
 * `0`, `0.025000005960464478`, … that are one population: number values.
 */
export const NUMBER_VALUE_CLASS = 'string::(number value)';

/** Number-value strings seen in one pass, folded into NUMBER_VALUE_CLASS. */
export class NumberValueStrings {
  private readonly seen = new Map<number, {name: string; size: number}>();

  /** Call for each edge of a number node. */
  edge(from: IHeapNode, e: {name_or_index: unknown; toNode: IHeapNode}): void {
    if (e.name_or_index !== 'value' || !isNumberNode(from)) return;
    const t = e.toNode;
    if (t.type === 'string')
      this.seen.set(t.id, {name: t.name, size: t.self_size});
  }

  /** Move each seen string from its own class to NUMBER_VALUE_CLASS. */
  fold(move: (key: string, count: number, size: number) => void): void {
    const byKey = new Map<string, {count: number; size: number}>();
    for (const {name, size} of this.seen.values()) {
      const key = `string::${normalizeClassName(name)}`;
      const k = byKey.get(key) ?? {count: 0, size: 0};
      k.count++;
      k.size += size;
      byKey.set(key, k);
    }
    for (const [key, {count, size}] of byKey) move(key, count, size);
  }
}

export function buildSnapshotIndex(
  snapshot: IHeapSnapshot,
  snapshotPath: string,
  normalizeClassName: (name: string) => string,
): SnapshotIndex {
  // Null-prototype tables: keys come from the heap, and `__proto__` is one of
  // its commonest edge names. On a plain `{}`, `edgeNames['__proto__']` is
  // Object.prototype, and counting into it set `Object.prototype.property`
  // for the whole server process.
  const classes: Record<string, [number, number]> = Object.create(null);
  const shapes: Record<string, [number, number, number]> = Object.create(null);
  const objectShapes: Record<string, [number, number, number]> =
    Object.create(null);
  const edgeNames: Record<string, Record<string, number>> = Object.create(null);
  let detachedCount = 0;
  let unreadableNodes = 0;
  let nodeCount = 0;
  let totalSelfSize = 0;

  const numberValues = new NumberValueStrings();
  snapshot.nodes.forEach((node: IHeapNode) => {
    nodeCount++;
    totalSelfSize += node.self_size;
    if (node.id <= 3) return;
    const key = `${node.type}::${normalizeClassName(node.name)}`;
    const c = classes[key];
    if (c) {
      c[0]++;
      c[1] += node.self_size;
    } else {
      classes[key] = [1, node.self_size];
    }
    if (node.is_detached || node.name.startsWith('Detached ')) detachedCount++;

    const props: string[] = [];
    const seenHere = new Set<string>();
    try {
      for (const e of node.references) {
        numberValues.edge(node, e);
        const raw = String(e.name_or_index);
        if (node.type === 'object' && e.type === 'property') {
          if (raw !== '__proto__') props.push(raw);
        }
        // An ARRAY INDEX is not a name. Left as-is, every element of every
        // array is its own key and the sidecar becomes a size-of-heap
        // artifact: measured on a 4.8 MB snapshot, 1.38 MB of sidecar, 28% of
        // the file it indexes. Collapsed, the table is bounded by the
        // distinct-name count, which is what makes this cache cheap.
        const name = /^\d+$/.test(raw) ? INDEX_EDGE_NAME : raw;
        // A long name is a VALUE — a URL, a serialized key — not a name worth
        // indexing, and a few of them dominate the file.
        if (name.length > MAX_INDEXED_EDGE_NAME) continue;
        // Per HOLDER, not per edge: an accessor pair emits two edges of the
        // same name and would otherwise double-count the holder.
        const seenKey = `${name}\u0000${e.type}`;
        if (seenHere.has(seenKey)) continue;
        seenHere.add(seenKey);
        let byType = edgeNames[name];
        if (byType == null) {
          byType = Object.create(null) as Record<string, number>;
          edgeNames[name] = byType;
        }
        byType[e.type] = (byType[e.type] ?? 0) + 1;
      }
    } catch {
      // A malformed edge costs this node's remaining edges, not the index —
      // but it is COUNTED. Swallowed silently, a systematic read failure
      // produced a sidecar with quietly-short shape and edge-name tables
      // that every later rung was then compared against, and nothing in
      // the output said the walk had been partial.
      unreadableNodes++;
    }
    if (node.type !== 'object' || props.length === 0) return;
    props.sort();
    const shapeKey = joinShapeKey(props);
    countShape(shapes, shapeKey, node.self_size, props.length);
    if (node.name === 'Object') {
      countShape(objectShapes, shapeKey, node.self_size, props.length);
    }
  });

  numberValues.fold((key, count, size) => moveClass(classes, key, count, size));

  let stat: fs.Stats | null = null;
  try {
    stat = fs.existsSync(snapshotPath)
      ? fs.statSync(snapshotPath)
      : fs.statSync(`${snapshotPath}.gz`);
  } catch {
    stat = null;
  }
  return {
    version: INDEX_VERSION,
    sourceSize: stat?.size ?? -1,
    sourceMtimeMs: stat != null ? Math.round(stat.mtimeMs) : -1,
    nodeCount,
    edgeCount: snapshot.edges?.length ?? 0,
    totalSelfSize,
    builtAtMs: Date.now(),
    classes,
    shapes,
    objectShapes,
    edgeNames,
    detachedCount,
    unreadableNodes,
  };
}

function moveClass(
  classes: Record<string, [number, number]>,
  key: string,
  count: number,
  size: number,
): void {
  const from = classes[key];
  if (from == null) return;
  const n = Math.min(count, from[0]);
  const bytes = Math.min(size, from[1]);
  from[0] -= n;
  from[1] -= bytes;
  if (from[0] <= 0) delete classes[key];
  const to = classes[NUMBER_VALUE_CLASS] ?? [0, 0];
  to[0] += n;
  to[1] += bytes;
  classes[NUMBER_VALUE_CLASS] = to;
}

function countShape(
  table: Record<string, [number, number, number]>,
  key: string,
  selfSize: number,
  propCount: number,
): void {
  const s = table[key];
  if (s) {
    s[0]++;
    s[1] += selfSize;
  } else {
    table[key] = [1, selfSize, propCount];
  }
}

/**
 * Build the sidecar for a snapshot that is already open, and persist it.
 *
 * Called from the load path, where the graph is in hand anyway, so the cost is
 * one extra pass rather than an extra parse.
 */
export function ensureSidecar(
  snapshot: IHeapSnapshot,
  snapshotPath: string,
  normalizeClassName: (name: string) => string,
): SnapshotIndex {
  const existing = readSidecar(snapshotPath);
  if (existing != null) return existing;
  const built = buildSnapshotIndex(snapshot, snapshotPath, normalizeClassName);
  if (indexCacheEnabled()) {
    const write = writeSidecarAsync(snapshotPath, built);
    pendingWrites.add(write);
    void write.finally(() => pendingWrites.delete(write));
  }
  return built;
}

const pendingWrites = new Set<Promise<string | null>>();

/** Resolves once every sidecar write `ensureSidecar` started has finished. */
export async function flushSidecarWrites(): Promise<void> {
  await Promise.all([...pendingWrites]);
}

const classMapMemo = new WeakMap<
  SnapshotIndex,
  Map<string, {count: number; selfSize: number}>
>();

/**
 * `classes` as the Map shape the ladder tools already pass around, built once
 * per parsed index. Read-only to callers.
 */
export function classMapOf(
  index: SnapshotIndex,
): Map<string, {count: number; selfSize: number}> {
  const hit = classMapMemo.get(index);
  if (hit != null) return hit;
  const out = new Map<string, {count: number; selfSize: number}>();
  for (const [k, [count, selfSize]] of Object.entries(index.classes)) {
    out.set(k, {count, selfSize});
  }
  classMapMemo.set(index, out);
  return out;
}

/**
 * Re-point a sidecar at the `.gz` a rung was just compressed into.
 *
 * Without this, compressing a round throws its cache away: the sidecar still
 * records the size and mtime of a file that no longer exists, so every later
 * read rejects it as stale and re-parses — the opposite of what pruning was
 * for.
 */
export function rekeySidecarToArchive(snapshotPath: string): boolean {
  const file = sidecarPathFor(snapshotPath);
  try {
    const gz = fs.statSync(`${snapshotPath}.gz`);
    const parsed = JSON.parse(decodeSidecar(file)) as SnapshotIndex;
    parsed.sourceSize = gz.size;
    parsed.sourceMtimeMs = Math.round(gz.mtimeMs);
    // Through a temp file. The prune compress path calls this AFTER unlinking
    // the plain rung, so an interrupted in-place write leaves a truncated
    // sidecar beside the only remaining copy of the data — and the sidecar is
    // the thing that says whether that data is still valid.
    // Random and exclusive, like every other temp this package writes. A
    // pid-based name in a directory beside the rung can be pre-created by
    // another local user, and two processes re-keying the same sidecar
    // would otherwise pick the same path.
    const tmp = `${file}.tmp.${crypto.randomBytes(9).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, zlib.gzipSync(Buffer.from(JSON.stringify(parsed))));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

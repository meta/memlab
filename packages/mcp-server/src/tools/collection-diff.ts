/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapEdge, IHeapNode, IHeapSnapshot} from '@memlab/core';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'fs';
import path from 'path';
import memlabCore from '@memlab/core';
import {
  annotatorFor,
  knownFamiliesLine,
  withKnownColumn,
} from '../app-families.js';
import {compactTable, detailParam, rowsFooter} from '../compact-rows.js';
import {z} from 'zod';
import {
  clampLabel,
  enumerateMapEntries,
  enumerateSetElements,
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  pathsHeader,
  toolResult,
} from '../utils.js';
import {countEntries} from './collection-trend.js';
import {recordLead} from '../lead-registry.js';
import {cachedModuleScopes} from './module-attribution.js';
import {moduleOfScope} from '../module-registry.js';
import {resolveRunOrPaths} from './ladder.js';
import {segmentEachArg} from '../run-manifest.js';
import {
  growthShape,
  type GrowthShapeResult,
  isSettleLabel,
  lastDeltaCell,
  SHAPE_RULE,
  shapeCell,
} from '../ladder-shape.js';
import {
  fileSizeRefusal,
  precheckFileSizes,
  resolveSnapshotPath,
  rungFileNameOf,
} from './load-snapshot.js';
import {settleFor} from './pending-promises.js';
import {resolveLadderInputs} from '../run-manifest.js';
import {findResidentByPath, getSnapshotByHandle} from '../heap-state.js';
import memlabHeapAnalysis from '@memlab/heap-analysis';
import {ObjectGrowthTracker, formatObjectGrowth} from './object-growth.js';
import {missingSnapshotMessage} from '../rung-select.js';
import {armScanBudgetFor, scaledTimeoutMs} from '../snapshot-borrow.js';
import {ScanTimeoutError} from '../analysis-budget.js';
import {classifyKeys, keyCell, sampleKeys} from '../key-shapes.js';
import {currentProgress} from '../progress.js';
import {registerScanCache, rungFilesOf} from '../auto-job.js';
import {arrayElements} from './framework-buffers.js';
import {compactRetainerHops, formatCompactHops} from './retainer-trace.js';
import {fitSlope} from '../slope-stats.js';

const {utils: memlabUtils} = memlabCore;
const {getFullHeapFromFile} = memlabHeapAnalysis;

/**
 * Class names that carry no information as an owner label. A signature built on
 * one of these is not distinguishable from thousands of others, so the walk
 * keeps climbing to find something nameable.
 */
const GENERIC_OWNER_NAMES = new Set([
  '',
  'Object',
  'Array',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  '(object elements)',
  '(object properties)',
]);

/** JS-level collections a caller can actually act on. */
const COLLECTION_CLASS_NAMES = new Set([
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Array',
]);

const MAX_OWNER_HOPS = 4;

function isGenericOwner(name: string): boolean {
  if (GENERIC_OWNER_NAMES.has(name)) return true;
  // `system / Context / scope @805823` — the scope id is per-capture, so the
  // name is both generic AND unstable. Collapsed to `<context>` below.
  if (name.startsWith('system / Context')) return true;
  if (name.startsWith('system /')) return true;
  return false;
}

function edgeLabel(edge: IHeapEdge): string | null {
  const raw = String(edge.name_or_index);
  if (raw === '' || /^\d+$/.test(raw)) return null;
  if (raw === '__proto__' || raw === 'map' || raw === 'elements') return null;
  return raw;
}

/**
 * A per-capture-stable name for one collection, in the SAME `<Owner>.<property>`
 * form `memlab_collection_trend` takes as a locator.
 *
 * That shared shape is the point of this tool: discovery hands you a locator you
 * can paste straight into the trend tool to confirm and to track a fix, instead
 * of a node id that means nothing in the next capture.
 *
 * Node ids, array indices and V8 scope numbers are all per-capture, so none of
 * them can appear in the signature. The walk climbs referrers (not the dominator
 * tree — this runs on a LIGHT parse with no dominators) until it finds a class
 * name worth printing, and falls back to `<context>` for a module-scope closure
 * binding, which is where most module singletons live.
 *
 * Returns the signature plus the node it names as owner (a context for
 * `<context>`).
 */
export function collectionOwner(
  node: IHeapNode,
  climbs?: Map<number, OwnerClimb>,
): {sig: string; owner: IHeapNode | null} | null {
  // Prefer a `property` binding, then a closure `context` binding, then any
  // labelled one; both of the first name the field the collection is stored
  // in, which is what a reader needs. One pass over the referrers: a shared
  // array has hundreds of thousands of them.
  let byContext: {label: string; from: IHeapNode} | null = null;
  let byAny: {label: string; from: IHeapNode} | null = null;
  let byProperty: {label: string; from: IHeapNode} | null = null;
  for (const edge of node.referrers) {
    if (edge.type === 'hidden' || edge.type === 'internal') continue;
    if (byAny != null && edge.type !== 'property' && edge.type !== 'context') {
      continue;
    }
    if (byContext != null && edge.type !== 'property') continue;
    const label = edgeLabel(edge);
    if (label == null) continue;
    const from = edge.fromNode;
    if (from == null || from.id <= 3) continue;
    const hit = {label, from};
    if (edge.type === 'property') {
      byProperty = hit;
      break;
    }
    if (edge.type === 'context') byContext ??= hit;
    byAny ??= hit;
  }
  const bound = byProperty ?? byContext ?? byAny;
  if (bound == null) return null;
  const binding = bound.label;
  const owner = bound.from;
  // The climb depends on the owner only: memoised per census, since one
  // owner holds many collections.
  const memo = climbs?.get(owner.id);
  const {
    label: ownerLabel,
    prefixParts,
    cur,
  } = memo ?? climbOwner(owner, climbs != null ? stepMemo(climbs) : null);
  if (memo == null)
    climbs?.set(owner.id, {label: ownerLabel, prefixParts, cur});
  return {sig: [ownerLabel, ...prefixParts, binding].join('.'), owner: cur};
}

type ClimbStep = {next: IHeapNode; label: string} | null;
const stepMemos = new WeakMap<
  Map<number, OwnerClimb>,
  Map<number, ClimbStep>
>();

/** The per-census memo of climb steps that goes with `climbs`. */
function stepMemo(climbs: Map<number, OwnerClimb>): Map<number, ClimbStep> {
  let m = stepMemos.get(climbs);
  if (m == null) stepMemos.set(climbs, (m = new Map()));
  return m;
}

/** The first labelled referrer of a generic owner: one step of the climb. */
function climbStep(cur: IHeapNode): ClimbStep {
  for (const edge of cur.referrers) {
    if (edge.type === 'hidden' || edge.type === 'internal') continue;
    const label = edgeLabel(edge);
    if (label == null) continue;
    const from: IHeapNode | null = edge.fromNode ?? null;
    if (from == null || from.id <= 3) continue;
    return {next: from, label};
  }
  return null;
}

/** An owner's printable name, the edges climbed to reach it, and the node. */
export interface OwnerClimb {
  label: string;
  prefixParts: string[];
  cur: IHeapNode | null;
}

/** Climb from `owner` until it has a name worth printing. */
function climbOwner(
  owner: IHeapNode,
  steps: Map<number, ClimbStep> | null,
): OwnerClimb {
  let hops = 0;
  const prefixParts: string[] = [];
  let cur: IHeapNode | null = owner;
  while (cur != null && hops < MAX_OWNER_HOPS && isGenericOwner(cur.name)) {
    // Many owners climb through the same generic holder (a shared array's
    // backing store), whose referrer list is long: each is scanned once.
    let step: ClimbStep | undefined = steps?.get(cur.id);
    if (step === undefined) {
      step = climbStep(cur);
      steps?.set(cur.id, step);
    }
    if (step == null) break;
    prefixParts.unshift(step.label);
    cur = step.next;
    hops++;
  }
  let ownerLabel: string;
  if (cur == null) {
    ownerLabel = 'Object';
  } else if (cur.name.startsWith('system / Context')) {
    ownerLabel = '<context>';
  } else if (isGenericOwner(cur.name)) {
    ownerLabel = cur.name.length > 0 ? cur.name : 'Object';
  } else {
    ownerLabel = cur.name;
  }
  return {label: ownerLabel, prefixParts, cur};
}

/**
 * Bytes a collection holds, estimated: its own and backing-store self size,
 * plus its entry count times the mean payload of its first entries (each
 * entry's key and value, and their direct children). An estimate because this
 * runs on a LIGHT parse with no retained sizes, and because a dominator-exact
 * figure per collection per rung would cost a dominator pass per rung.
 */
// Bounded per collection: this runs for every collection on every rung, most
// of which the growth filter then drops.
const SAMPLE_ENTRIES = 8;
const PAYLOAD_DEPTH = 3;
const PAYLOAD_MAX_NODES = 64;

/**
 * Self bytes reachable from one entry within a few hops: a cache value is
 * usually a record whose payload (a base64 thumbnail, a parsed body) sits one
 * or two properties down. Code, closures, prototypes and hidden-class maps are
 * skipped — they are shared, not owned by the entry.
 */
function payloadOf(node: IHeapNode | null, memo?: Map<number, number>): number {
  if (node == null || node.id <= 3) return 0;
  // A pure function of the node: memoised per census, since one record is
  // often an entry of several collections.
  const known = memo?.get(node.id);
  if (known != null) return known;
  const bytes = walkPayload(node);
  memo?.set(node.id, bytes);
  return bytes;
}

function walkPayload(node: IHeapNode): number {
  const seen = new Set<number>([node.id]);
  let bytes = node.self_size;
  let frontier = [node];
  for (let depth = 0; depth < PAYLOAD_DEPTH && frontier.length > 0; depth++) {
    const next: IHeapNode[] = [];
    for (const cur of frontier) {
      for (const e of cur.references) {
        if (seen.size >= PAYLOAD_MAX_NODES) return bytes;
        if (e.type === 'weak' || e.type === 'shortcut') continue;
        const key = String(e.name_or_index);
        if (key === 'map' || key === '__proto__' || key === 'constructor') {
          continue;
        }
        const t = e.toNode;
        if (t.id <= 3 || seen.has(t.id)) continue;
        if (t.type === 'closure' || t.type === 'code' || t.type === 'hidden') {
          continue;
        }
        seen.add(t.id);
        bytes += t.self_size;
        next.push(t);
      }
    }
    frontier = next;
  }
  return bytes;
}

export function estimateCollectionBytes(
  node: IHeapNode,
  entries: number,
  payloads?: Map<number, number>,
): number {
  let own = node.self_size;
  const sampled: Array<IHeapNode | null> = [];
  if (node.name === 'Map' || node.name === 'WeakMap') {
    for (const en of enumerateMapEntries(node).slice(0, SAMPLE_ENTRIES)) {
      sampled.push(en.key);
      sampled.push(en.value);
    }
  } else if (node.name === 'Set' || node.name === 'WeakSet') {
    for (const el of enumerateSetElements(node).slice(0, SAMPLE_ENTRIES)) {
      sampled.push(el);
    }
  } else {
    for (const e of node.references) {
      if (e.type === 'element' && sampled.length < SAMPLE_ENTRIES) {
        sampled.push(e.toNode);
      }
    }
  }
  for (const e of node.references) {
    const key = String(e.name_or_index);
    if (key === 'table' || key === 'elements') own += e.toNode.self_size;
  }
  if (sampled.length === 0) return own;
  const perSampledEntry =
    sampled.reduce((sum, n) => sum + payloadOf(n, payloads), 0) /
    (node.name === 'Map' || node.name === 'WeakMap'
      ? Math.max(1, sampled.length / 2)
      : sampled.length);
  return Math.round(own + perSampledEntry * entries);
}

export interface CollectionStat {
  instances: number;
  entries: number;
  maxEntries: number;
  kinds: Set<string>;
  bytes: number;
  // `<Module>.<binding>` when the owner is a module's top-level scope.
  moduleLabel: string | null;
  // The `collection_trend` locator (`<Owner>.<prop>` / `<context>.<var>`).
  locator: string;
  // The largest few instances, for the key profile.
  ids: Array<{id: number; entries: number}>;
}

const PROFILED_INSTANCES = 3;

/**
 * Census every JS collection in one snapshot, keyed by signature.
 *
 * Deliberately does NOT filter by size. The whole point is to catch the
 * collection that is small now and unbounded later: one of the three
 * never-drained telemetry stores this tool was written for held 2 entries at the
 * baseline rung and 1,260 at the last one, so any size floor would have hidden
 * it. Growth is the filter, and growth needs the ladder.
 */
export function censusCollections(
  snapshot: IHeapSnapshot,
): Map<string, CollectionStat> {
  const out = new Map<string, CollectionStat>();
  const climbs = new Map<number, OwnerClimb>();
  const payloads = new Map<number, number>();
  snapshot.nodes.forEach((node: IHeapNode) => {
    const row = collectionRowOf(snapshot, node, climbs);
    if (row == null) return;
    const {key, sig, moduleLabel, entries: n} = row;
    let s = out.get(key);
    if (!s) {
      s = {
        instances: 0,
        entries: 0,
        maxEntries: 0,
        kinds: new Set(),
        bytes: 0,
        moduleLabel,
        locator: sig,
        ids: [],
      };
      out.set(key, s);
    }
    s.ids.push({id: node.id, entries: n});
    if (s.ids.length > PROFILED_INSTANCES) {
      s.ids.sort((a, b) => b.entries - a.entries);
      s.ids.pop();
    }
    s.instances++;
    s.entries += n;
    s.bytes += estimateCollectionBytes(node, n, payloads);
    if (n > s.maxEntries) s.maxEntries = n;
    s.kinds.add(node.name);
  });
  return out;
}

/**
 * The census row a non-empty collection belongs to: its key (`moduleLabel`
 * else `sig`), or null for a node that is not one, is empty, or has no
 * owner to name it by.
 */
function collectionRowOf(
  snapshot: IHeapSnapshot,
  node: IHeapNode,
  climbs: Map<number, OwnerClimb>,
): {
  key: string;
  sig: string;
  moduleLabel: string | null;
  entries: number;
} | null {
  if (node.id <= 3) return null;
  if (!COLLECTION_CLASS_NAMES.has(node.name)) return null;
  const n = countEntries(node);
  if (n == null || n === 0) return null;
  const named = collectionOwner(node, climbs);
  if (named == null) return null;
  const sig = named.sig;
  // A module-scope binding is keyed by its module too: `<context>.cache`
  // in two modules is two collections, and merging them would credit one
  // module with both modules' growth.
  let moduleLabel: string | null = null;
  // Only a module's TOP-LEVEL scope: a collection in a function or hook
  // closure nested inside the module is one per call, and summing those
  // instances under `<Module>.<var>` would flag owners accumulating as a
  // module cache.
  if (sig.startsWith('<context>.') && named.owner != null) {
    const module =
      cachedModuleScopes(snapshot).get(named.owner.id) ??
      moduleOfScope(snapshot, named.owner, true);
    if (module != null) moduleLabel = `${module}.${sig.slice(10)}`;
  }
  return {key: moduleLabel ?? sig, sig, moduleLabel, entries: n};
}

/**
 * The node ids of every instance of the collection rows `keys` names, in
 * one pass over `snapshot`'s collections: the census keeps only the largest
 * few of each row.
 */
export function collectionInstanceIds(
  snapshot: IHeapSnapshot,
  keys: ReadonlySet<string>,
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (keys.size === 0) return out;
  const climbs = new Map<number, OwnerClimb>();
  snapshot.nodes.forEach((node: IHeapNode) => {
    const row = collectionRowOf(snapshot, node, climbs);
    if (row == null || !keys.has(row.key)) return;
    const ids = out.get(row.key) ?? [];
    ids.push(node.id);
    out.set(row.key, ids);
  });
  return out;
}

/** A key profile (`profileRowKeys`) for one set of instances of a row. */
interface KeyProfile {
  keys?: string;
  uniqueKeys: boolean;
  appendLog: boolean;
}

/** One rung's collection census, and the key profiles read on it. */
interface CensusEntry {
  stats: Map<string, CollectionStat>;
  /** By the instance ids profiled (`profileKey`). */
  keyProfiles: Map<string, KeyProfile>;
}

/**
 * The last few rungs' collection censuses, by file and its size and mtime.
 * A census walks every collection of the rung (about 5 s on a 3M-node rung,
 * as long as the light parse it needs); a repeat `memlab_collection_diff`, or
 * one after `memlab_verdict_table` over the same rungs, reads it from here
 * and parses no rung but, for the key profile, the last.
 */
const CENSUS_CACHE_MAX = 12;
// A longer ladder raises the cap to its length, up to this, so a repeat call
// does not evict the rung it needs next on every miss.
const CENSUS_CACHE_LIMIT = 48;
let censusCacheMax = CENSUS_CACHE_MAX;
const censusCache = new Map<string, CensusEntry>();

/** Room for a ladder of `rungs` in the census cache (up to the limit). */
export function reserveCensusSlots(rungs: number): void {
  censusCacheMax = Math.min(
    Math.max(censusCacheMax, rungs),
    CENSUS_CACHE_LIMIT,
  );
}

function censusKey(localPath: string): string | null {
  try {
    const st = fs.statSync(localPath);
    return `${localPath}\0${st.size}\0${st.mtimeMs}`;
  } catch {
    return null;
  }
}

/** The cached census of the rung at `localPath`, if any (read-only). */
function peekCensus(localPath: string): CensusEntry | null {
  const key = censusKey(localPath);
  const hit = key != null ? censusCache.get(key) : undefined;
  if (hit == null || key == null) return null;
  censusCache.delete(key);
  censusCache.set(key, hit);
  return hit;
}

/** True when the collection census of `localPath` is cached. */
export function hasCachedCollectionCensus(localPath: string): boolean {
  const key = censusKey(localPath);
  return key != null && censusCache.has(key);
}

/**
 * `censusCollections` of the rung at `localPath` (parsed as `snapshot`),
 * from the cache when that file was censused already. The map is the
 * caller's own (`reconcileModuleKeys` rewrites it); its stats are shared and
 * must not be mutated.
 */
export function collectionCensusFor(
  localPath: string,
  snapshot: IHeapSnapshot,
): Map<string, CollectionStat> {
  return new Map(censusEntryFor(localPath, snapshot).stats);
}

function censusEntryFor(
  localPath: string,
  snapshot: IHeapSnapshot,
): CensusEntry {
  const hit = peekCensus(localPath);
  if (hit != null) return hit;
  const entry: CensusEntry = {
    stats: censusCollections(snapshot),
    keyProfiles: new Map(),
  };
  const key = censusKey(localPath);
  if (key != null) {
    censusCache.set(key, entry);
    while (censusCache.size > censusCacheMax) {
      censusCache.delete(censusCache.keys().next().value as string);
    }
  }
  return entry;
}

// `include_objects` parses every rung whatever the cache holds, and a ladder
// over the cache limit misses on every rung. The estimate asks once per rung
// file, so whether the ladder fits is read once per call's params.
const ladderFits = new WeakMap<object, boolean>();
registerScanCache('memlab_collection_diff', (f, p) => {
  if (p.include_objects === true) return false;
  let fits = ladderFits.get(p);
  if (fits == null) {
    fits = rungFilesOf(p).length <= CENSUS_CACHE_LIMIT;
    ladderFits.set(p, fits);
  }
  return fits && hasCachedCollectionCensus(f);
});

/** What a key profile is a function of: the instances it samples. */
function profileKey(stat: CollectionStat): string {
  return stat.ids.map(i => i.id).join(',');
}

/**
 * Fill each row's key cells from profiles read on this rung before. False
 * (and nothing filled) when one is missing, so the caller profiles them all
 * on the snapshot.
 */
function keysFromCache(
  rows: Array<{sig: string} & Partial<KeyProfile>>,
  last: Map<string, CollectionStat>,
  entry: CensusEntry,
): boolean {
  const found: Array<KeyProfile | null> = [];
  for (const r of rows) {
    const stat = last.get(r.sig);
    if (stat == null) {
      found.push(null);
      continue;
    }
    const k = entry.keyProfiles.get(profileKey(stat));
    if (k == null) return false;
    found.push(k);
  }
  rows.forEach((r, i) => {
    const k = found[i];
    if (k != null) Object.assign(r, k);
  });
  return true;
}

function storeKeyProfiles(
  rows: Array<{sig: string} & Partial<KeyProfile>>,
  last: Map<string, CollectionStat>,
  entry: CensusEntry,
): void {
  for (const r of rows) {
    const stat = last.get(r.sig);
    if (stat == null || r.uniqueKeys == null) continue;
    entry.keyProfiles.set(profileKey(stat), {
      keys: r.keys,
      uniqueKeys: r.uniqueKeys,
      appendLog: r.appendLog === true,
    });
  }
}

interface Row {
  sig: string;
  kind: string;
  series: number[];
  instances: number[];
  maxEntries: number;
  delta: number;
  bytesDelta: number;
  monotonic: boolean;
  /** Growth shape of the entry series, read against a settle rung. */
  shape: GrowthShapeResult;
  moduleLabel: string | null;
  locator: string;
  // Module-scope, grew at every rung, never shrank: an unbounded module cache.
  moduleCache: boolean;
  // The `Keys` cell, whether the keys look unique per request, and whether
  // it is an append log of timestamped records.
  keys?: string;
  uniqueKeys?: boolean;
  appendLog?: boolean;
}

/** Rows whose largest instance's entries are read for what they capture. */
export const PAYLOAD_ROWS = 5;
/** Entries sampled per collection, newest first. */
export const PAYLOAD_SAMPLE = 200;
const TRACE_MAX_HOPS = 12;

/** A collection's entries: a Map's values, a Set's or an Array's elements. */
function collectionElements(node: IHeapNode): IHeapNode[] {
  if (node.name === 'Map' || node.name === 'WeakMap') {
    return enumerateMapEntries(node)
      .map(e => e.value)
      .filter((v): v is IHeapNode => v != null);
  }
  if (node.name === 'Set' || node.name === 'WeakSet') {
    return enumerateSetElements(node);
  }
  return arrayElements(node);
}

/** The scope a closure captures, through its internal `context` edge. */
function closureContext(fn: IHeapNode): IHeapNode | null {
  for (const e of fn.references) {
    if (e.type === 'internal' && String(e.name_or_index) === 'context') {
      return e.toNode;
    }
  }
  return null;
}

/** Objects a closure captures: one level of its scope's variables. */
function capturedObjects(
  fn: IHeapNode,
): Array<{variable: string; node: IHeapNode}> {
  const ctx = closureContext(fn);
  if (ctx == null) return [];
  const out: Array<{variable: string; node: IHeapNode}> = [];
  for (const e of ctx.references) {
    // A block-scoped binding is a hidden indexed slot, not a named one.
    if (e.type !== 'context' && e.type !== 'hidden') continue;
    const t = e.toNode;
    if (t.type !== 'object' || t.name === '' || t.name.startsWith('system /')) {
      continue;
    }
    out.push({variable: String(e.name_or_index), node: t});
  }
  return out;
}

export interface DominantCapture {
  /** The class most entries are, or (for closures) most entries capture. */
  className: string;
  count: number;
  sampled: number;
  /** Entries were closures and the class is what their scopes hold. */
  viaClosure: boolean;
  /** An entry that is (or captures) the class, for the sample trace. */
  example: IHeapNode;
}

/**
 * The class that dominates a collection's entries. A closure entry counts as
 * the classes of the objects its scope captures, each once: a subscriber set
 * of callbacks is named by the data source the callbacks hold, which is what
 * keeps the memory, not by the anonymous functions.
 */
export function dominantCapture(
  elements: readonly IHeapNode[],
): DominantCapture | null {
  const counts = new Map<
    string,
    {
      count: number;
      closures: number;
      example: IHeapNode;
      closure: IHeapNode | null;
    }
  >();
  let sampled = 0;
  for (const el of elements) {
    if (el == null || el.id <= 3) continue;
    sampled++;
    const names = new Set<string>();
    let viaClosure = false;
    if (el.type === 'closure') {
      for (const c of capturedObjects(el)) names.add(c.node.name);
      viaClosure = names.size > 0;
      if (names.size === 0) names.add(`(closure ${el.name || 'anonymous'})`);
    } else if (el.type === 'object' && el.name !== '') {
      names.add(el.name);
    } else {
      continue;
    }
    for (const name of names) {
      let c = counts.get(name);
      if (c == null) {
        c = {count: 0, closures: 0, example: el, closure: null};
        counts.set(name, c);
      }
      c.count++;
      if (viaClosure) {
        c.closures++;
        c.closure ??= el;
      }
    }
  }
  const top = [...counts].sort((a, b) => b[1].count - a[1].count)[0];
  if (top == null) return null;
  // Most entries of the class reach it through closures: name it that way
  // and trace one of those closures, whichever kind of entry came first.
  const viaClosure = top[1].closures * 2 > top[1].count;
  return {
    className: top[0],
    count: top[1].count,
    sampled,
    viaClosure,
    example:
      viaClosure && top[1].closure != null ? top[1].closure : top[1].example,
  };
}

/**
 * One holder chain for an entry, compact: up through its first strong
 * referrer to the scope or root that holds the collection, then down into the
 * captured object when the entry is a closure.
 */
function sampleTrace(entry: IHeapNode, captured: string | null): string {
  const up: Array<{node: IHeapNode; edgeName?: string; edgeType?: string}> = [
    {node: entry},
  ];
  const seen = new Set<number>([entry.id]);
  let cur = entry;
  for (let hop = 0; hop < TRACE_MAX_HOPS; hop++) {
    if (cur.name === 'system / Context' && hop > 0) break;
    let pick: IHeapEdge | null = null;
    for (const e of cur.referrers) {
      if (e.type === 'weak' || e.type === 'shortcut') continue;
      if (e.fromNode.id <= 3 || seen.has(e.fromNode.id)) continue;
      pick = e;
      break;
    }
    if (pick == null) break;
    seen.add(pick.fromNode.id);
    up.unshift({
      node: pick.fromNode,
      edgeName: String(pick.name_or_index),
      edgeType: pick.type,
    });
    cur = pick.fromNode;
  }
  const steps = up;
  if (captured != null && entry.type === 'closure') {
    const ctx = closureContext(entry);
    const hit = capturedObjects(entry).find(c => c.node.name === captured);
    if (ctx != null && hit != null) {
      steps[steps.length - 1] = {
        node: entry,
        edgeName: 'context',
        edgeType: 'internal',
      };
      steps.push(
        {node: ctx, edgeName: hit.variable, edgeType: 'context'},
        {node: hit.node},
      );
    }
  }
  return formatCompactHops(compactRetainerHops(steps));
}

/**
 * For the first `PAYLOAD_ROWS` rows: what the largest instance's newest
 * `PAYLOAD_SAMPLE` entries are, or capture, with a sample holder chain.
 */
export function capturedPayloadLines(
  rows: ReadonlyArray<{sig: string; moduleLabel: string | null}>,
  last: Map<string, CollectionStat>,
  snapshot: IHeapSnapshot,
): string[] {
  const out: string[] = [];
  for (const r of rows.slice(0, PAYLOAD_ROWS)) {
    const stat = last.get(r.moduleLabel ?? r.sig) ?? last.get(r.sig);
    const largest = [...(stat?.ids ?? [])].sort(
      (a, b) => b.entries - a.entries,
    )[0];
    if (largest == null) continue;
    const node = snapshot.getNodeById(largest.id);
    if (node == null) continue;
    const dom = dominantCapture(
      collectionElements(node).slice(-PAYLOAD_SAMPLE).reverse(),
    );
    if (dom == null || dom.sampled === 0) continue;
    const share = Math.round((dom.count / dom.sampled) * 100);
    out.push(
      `- \`${r.moduleLabel ?? r.sig}\`: ${dom.viaClosure ? 'closures capturing ' : ''}\`${dom.className}\` in ${share}% of ${formatNumber(dom.sampled)} sampled entries (largest instance @${node.id}). Sample trace: ${sampleTrace(dom.example, dom.viaClosure ? dom.className : null)}`,
    );
  }
  if (out.length === 0) return [];
  return [
    '',
    '### What the growing collections hold',
    '',
    `_Newest ${PAYLOAD_SAMPLE} entries of each top row's largest instance on the last rung; a closure entry counts as the objects its scope captures, one level deep._`,
    '',
    ...out,
  ];
}

/**
 * Profile the keys of each row's largest instances on the last rung: the
 * newest keys of each, pooled. Keys unique per request (URLs with a query,
 * ids, timestamps) mark a memo that never hits twice for one key.
 */
export function profileRowKeys(
  rows: Array<{
    sig: string;
    keys?: string;
    uniqueKeys?: boolean;
    appendLog?: boolean;
  }>,
  last: Map<string, CollectionStat>,
  snapshot: IHeapSnapshot,
): void {
  for (const r of rows) {
    const stat = last.get(r.sig);
    if (stat == null) continue;
    const values: string[] = [];
    let appendLog: string | null = null;
    for (const {id} of stat.ids) {
      const node = snapshot.getNodeById(id);
      if (node == null) continue;
      const k = sampleKeys(node);
      values.push(...k.values);
      appendLog = appendLog ?? k.appendLog;
    }
    const profile = classifyKeys(values);
    r.keys = keyCell(profile, appendLog);
    r.uniqueKeys = profile?.unique != null;
    r.appendLog = appendLog != null;
  }
}

/**
 * The advice for flagged rows that grew at every rung: a memo keyed by
 * per-request values needs a bound or normalized keys; an append log needs a
 * cap on its records, since its keys are only positions. A row that shrank
 * at some rung already drops entries, so it gets no advice.
 */
export function keyAdviceLines(
  rows: Array<{
    sig: string;
    moduleLabel: string | null;
    uniqueKeys?: boolean;
    appendLog?: boolean;
    monotonic?: boolean;
  }>,
): string[] {
  const shown = rows.filter(r => r.monotonic !== false);
  const names = (rows: typeof shown) =>
    rows
      .slice(0, 4)
      .map(r => `\`${r.moduleLabel ?? r.sig}\``)
      .join(', ');
  const lines: string[] = [];
  const unique = shown.filter(r => r.uniqueKeys);
  if (unique.length > 0) {
    lines.push(
      '',
      `**${formatNumber(unique.length)} growing collection(s) keyed by per-request values** (${names(unique)}): a memo or cache keyed by a value that is new on every request never hits twice for one key; it needs a bound (LRU) or key normalization (drop the query string, key by the stable part).`,
    );
  }
  const logs = shown.filter(r => r.appendLog);
  if (logs.length > 0) {
    lines.push(
      '',
      `**${formatNumber(logs.length)} growing append log(s)** (${names(logs)}): an array that gains a timestamped record per event and never drops one; it needs a cap (keep the newest N, or drop records once they are sent or read). Its keys are positions, so key normalization does not apply.`,
    );
  }
  return lines;
}

/**
 * Module resolution can succeed on one rung and miss on another, which would
 * split one collection into a `<Module>.<var>` row and a `<context>.<var>` row
 * with half a series each. When exactly one module claims `<context>.<var>`
 * and the loose key appears only on rungs where that module's key is missing,
 * the loose stat is that collection on those rungs and is re-keyed to it.
 */
export function reconcileModuleKeys(
  perRung: Map<string, CollectionStat>[],
): void {
  const claims = new Map<string, Set<string>>();
  for (const m of perRung) {
    for (const [key, stat] of m) {
      if (stat.moduleLabel == null) continue;
      const keys = claims.get(stat.locator) ?? new Set<string>();
      keys.add(key);
      claims.set(stat.locator, keys);
    }
  }
  for (const [locator, keys] of claims) {
    if (keys.size !== 1) continue;
    const [key] = keys;
    if (perRung.some(m => m.has(key) && m.has(locator))) continue;
    const label = perRung.find(m => m.has(key))?.get(key)?.moduleLabel ?? null;
    for (const m of perRung) {
      const loose = m.get(locator);
      if (m.has(key) || loose == null) continue;
      m.set(key, {...loose, moduleLabel: label});
      m.delete(locator);
    }
  }
}

// A module-scope collection that grows at every rung is reported from this
// small a growth: an unbounded cache adds one entry per distinct key, and a
// handful of keys per round is all a short ladder shows.
const MODULE_CACHE_MIN_GROWTH = 5;

// From the newest rung that has the collection: one missing on the last rung
// would otherwise price its growth at 0 and sink it in the bytes ranking.
function bytesPerEntryAtLast(
  perRung: Map<string, CollectionStat>[],
  sig: string,
): number {
  for (let i = perRung.length - 1; i >= 0; i--) {
    const stat = perRung[i].get(sig);
    if (stat != null && stat.entries > 0) return stat.bytes / stat.entries;
  }
  return 0;
}

/**
 * The settle rung a round's run.json names, or why none is read. A failure
 * to read it is a note: "this round has no settle rung" would misstate it.
 */
export function settleOfRun(
  runDir: string,
  segment: number | 'all' | undefined,
): {path: string | null; note: string | null} {
  try {
    const inputs = resolveLadderInputs({run_dir: runDir, segment});
    if (inputs.manifest == null) return {path: null, note: null};
    const st = settleFor(inputs.manifest, inputs.segment, inputs.segmentCount);
    return {path: st.path, note: st.note};
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      path: null,
      note: `reading the settle rung of run.json failed: ${clampLabel(msg, 200)}`,
    };
  }
}

/** A rung's column label: its file name (a decompressed temp's rung name). */
function rungLabel(p: string, fetchedFrom: string | null): string {
  return fetchedFrom ?? rungFileNameOf(p);
}

function buildRows(
  perRung: Map<string, CollectionStat>[],
  minGrowth: number,
  rankBy: 'bytes' | 'entries',
  shapeOpts: {cycles: Array<number | null> | null; settleAt: boolean[]},
): Row[] {
  const driven = perRung.flatMap((_, i) =>
    shapeOpts.settleAt[i] === true ? [] : [i],
  );
  const settleIdx = perRung.flatMap((_, i) =>
    shapeOpts.settleAt[i] === true ? [i] : [],
  );
  const lastSettle = settleIdx.length > 0 ? settleIdx.at(-1) : undefined;
  const sigs = new Set<string>();
  for (const m of perRung) for (const k of m.keys()) sigs.add(k);
  const rows: Row[] = [];
  for (const sig of sigs) {
    const series = perRung.map(m => m.get(sig)?.entries ?? 0);
    const instances = perRung.map(m => m.get(sig)?.instances ?? 0);
    // Over the driven rungs: the settle reading is survival, not growth.
    const drivenSeries = driven.map(i => series[i]);
    const delta = drivenSeries[drivenSeries.length - 1] - drivenSeries[0];
    let monotonic = true;
    for (let i = 1; i < drivenSeries.length; i++) {
      if (drivenSeries[i] <= drivenSeries[i - 1]) monotonic = false;
    }
    const moduleLabel =
      perRung.map(m => m.get(sig)?.moduleLabel).find(l => l != null) ?? null;
    const locator =
      perRung.map(m => m.get(sig)?.locator).find(l => l != null) ?? sig;
    const moduleCache = moduleLabel != null && monotonic;
    if (
      delta < minGrowth &&
      !(moduleCache && delta >= MODULE_CACHE_MIN_GROWTH)
    ) {
      continue;
    }
    const kinds = new Set<string>();
    for (const m of perRung) {
      const s = m.get(sig);
      if (s) for (const k of s.kinds) kinds.add(k);
    }
    rows.push({
      sig,
      kind: [...kinds].sort().join('/'),
      series,
      instances,
      maxEntries: Math.max(...perRung.map(m => m.get(sig)?.maxEntries ?? 0)),
      delta,
      // The entry delta priced at the last rung's bytes per entry. Each rung
      // re-samples its first entries, so differencing two rungs' estimates
      // can turn a growing collection's bytes negative.
      bytesDelta: Math.round(bytesPerEntryAtLast(perRung, sig) * delta),
      monotonic,
      shape: growthShape(
        driven.map(i => series[i]),
        {
          cycles:
            shapeOpts.cycles != null
              ? driven.map(i => shapeOpts.cycles?.[i] ?? null)
              : null,
          settle: lastSettle != null ? series[lastSettle] : null,
        },
      ),
      moduleLabel,
      locator,
      moduleCache,
    });
  }
  rows.sort((a, b) => {
    if (a.shape.leakCandidate !== b.shape.leakCandidate) {
      return a.shape.leakCandidate ? -1 : 1;
    }
    if (a.monotonic !== b.monotonic) return a.monotonic ? -1 : 1;
    return rankBy === 'bytes' ? b.bytesDelta - a.bytesDelta : b.delta - a.delta;
  });
  return rows;
}

/**
 * The key profile of the shown rows on the last rung: from the profiles read
 * on that rung before, else on its graph (resident, or parsed light here
 * when its census came from the cache), and stored for the next call.
 */
async function profileShownKeys(
  shown: Row[],
  last: Map<string, CollectionStat>,
  localPath: string,
  snapshot: IHeapSnapshot | null,
): Promise<IHeapSnapshot | null> {
  const entry = peekCensus(localPath);
  if (entry != null && keysFromCache(shown, last, entry)) return snapshot;
  const graph =
    snapshot ??
    (await memlabUtils.getSnapshotFromFile(localPath, {
      buildNodeIdIndex: true,
      verbose: false,
    }));
  profileRowKeys(shown, last, graph);
  if (entry != null) storeKeyProfiles(shown, last, entry);
  return graph;
}

/**
 * The payload section for these rows on this exact file (path, size, mtime),
 * so a repeated call on censused rungs is not a full parse of the last rung.
 */
const payloadCache = new Map<string, string[]>();
const PAYLOAD_CACHE_MAX = 32;

function payloadCacheKey(
  localPath: string,
  rows: readonly Row[],
): string | null {
  try {
    const st = fs.statSync(localPath);
    const sigs = rows
      .slice(0, PAYLOAD_ROWS)
      .map(r => r.moduleLabel ?? r.sig)
      .join('\u0000');
    return `${path.resolve(localPath)}|${st.size}|${st.mtimeMs}|${sigs}`;
  } catch {
    return null;
  }
}

function rememberPayload(key: string | null, lines: string[]): void {
  if (key == null) return;
  if (payloadCache.size >= PAYLOAD_CACHE_MAX) {
    const oldest = payloadCache.keys().next().value;
    if (oldest != null) payloadCache.delete(oldest);
  }
  payloadCache.set(key, lines);
}

// `formatBytes` refuses negatives (it prints N/A), and an estimated delta can
// be negative on a row that grew in entries.
function signedBytes(v: number): string {
  return `${v < 0 ? '-' : '+'}${formatBytes(Math.abs(v))}`;
}

/** `detail: "rows"`: one verdict row per collection that grew. */
function collectionRowsText(
  shown: ReadonlyArray<{
    locator: string;
    moduleLabel?: string | null;
    sig: string;
    kind: string;
    series: number[];
    bytesDelta: number;
    shape: GrowthShapeResult;
  }>,
  labels: readonly string[],
  hasSettle: boolean,
  notes: ReadonlyArray<string | null>,
  total: number,
): string {
  const candidates = shown.filter(r => r.shape.leakCandidate).length;
  return [
    `## Collection diff across ${labels.length} rung(s): rows`,
    '',
    `${formatNumber(candidates)} of ${formatNumber(shown.length)} shown are \`linear\` leak candidates by Shape${hasSettle ? '' : ' (no settle rung: survival unknown)'}. Shape is not the leak gate: caps, timers, owners and known families are not read here, so gate one with \`memlab_validate_finding({population: "collection:<Key>", paths | run_dir})\` (or read them all in \`memlab_verdict_table\`) before calling it a leak.`,
    '',
    compactTable(
      shown.map((r, i) => ({
        kind: r.kind,
        key: r.locator,
        perRung: r.series.map(v => formatNumber(v)).join(' → '),
        shape: shapeCell(r.shape, hasSettle),
        lastDelta: lastDeltaCell(r.shape),
        bytes: signedBytes(r.bytesDelta),
        family: notes[i],
        owner: r.moduleLabel ?? undefined,
      })),
    ),
    '',
    rowsFooter('memlab_collection_diff', shown.length, total),
  ].join('\n');
}

export function registerCollectionDiff(server: McpServer): void {
  server.tool(
    'memlab_collection_diff',
    'Find WHICH collections grew across a snapshot ladder, WITHOUT being told their names. Censuses every Map/Set/WeakMap/WeakSet/Array on every rung, keys each by a per-capture-STABLE `<Owner>.<property>` signature, and diffs the entry counts. ' +
      'This is the discovery half of memlab_collection_trend, which is excellent but requires a locator you must already know — so every accumulating collection had to be found first by hand-tracing a retainer path, and the ones nobody thought to trace were never found at all. ' +
      'It is also the answer to the case the single-snapshot tools structurally cannot see: memlab_cache_analysis and memlab_growth_signals rank by SIZE on one rung, so they surface big-and-static collections and miss the small-but-unbounded one. This tool applies NO size floor — growth is the filter — because the store that matters most may hold 2 entries at the baseline. ' +
      'The signatures it emits are valid memlab_collection_trend locators: confirm a candidate, and later verify a fix, by pasting one straight in. ' +
      'Loads each rung transiently in LIGHT mode (one graph resident at a time), so it is safe on ladders too large to hold in memory at once; a rung already parsed is read from memory, and a rung censused before (by this tool or memlab_verdict_table, file unchanged) is not parsed at all. Each rung gets its own scan budget, and a call whose rungs predict more than 90 s (parse, or scan of cached rungs) runs as a background job. ' +
      'Each row has a least-squares slope, and the top rows say what their entries are, or for closures what their scopes capture (`include_payload`), with a sample holder chain. ' +
      'Pass include_objects:true to also list same-id objects of ANY class whose edge count or retained size grew at every rung (record buffers on plugin objects, linked-list holders with their chain length) — growth the Map/Set/Array view does not name.',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's output directory. Supplies the rungs and the cycle axis from run.json, instead of `paths` and `cycles`.",
        ),
      segment: segmentEachArg(),
      include_settle: z
        .boolean()
        .default(true)
        .describe(
          "With `run_dir`: also read the round's settle rung named in run.json (default true), so a row's survival at settle is known.",
        ),
      paths: z
        .array(z.string())
        .min(1)
        .optional()
        .describe(
          'Ordered snapshot paths, OLDEST FIRST (>=2). A single ["ladder:<name>"] element expands to a saved ladder (see memlab_ladder). Not needed with `run_dir`.',
        ),
      cycles: z
        .number()
        .optional()
        .describe(
          'Interaction cycles driven between the FIRST and LAST rung. When given, a Δ/cycle column is reported — the per-cycle rate is what says whether a collection scales with interaction. Read from run.json when `run_dir` is given.',
        ),
      min_growth: z
        .number()
        .optional()
        .default(20)
        .describe(
          'Only report collections whose total entry count grew by at least this across the ladder (default 20). This is a GROWTH floor, not a size floor — a collection that went 2 -> 1,260 is reported, one that sits flat at 9,356 is not.',
        ),
      limit: z
        .number()
        .optional()
        .default(15)
        .describe('Maximum number of collections to report (default 15).'),
      monotonic_only: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Only report collections that grew at EVERY rung (default false: grew-net collections are included and flagged).',
        ),
      max_file_size_mb: z
        .number()
        .optional()
        .describe('Per-file size limit override (MB).'),
      rank_by: z
        .enum(['bytes', 'entries'])
        .optional()
        .default('bytes')
        .describe(
          'Order rows (after "grew at every rung") by estimated BYTES added (default) or by entries added. Bytes surface a cache of a few large entries — 61 base64 thumbnails — that an entry ranking buries under counters with thousands of tiny ones.',
        ),
      include_objects: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Also list same-id objects (any class, not only collections) whose outgoing edge count or retained size grew at every rung: record buffers on plugin objects, providers, linked-list holders (with the `next`-chain length). Up to 40 rows by retained growth, each with holder, class, per-rung edges and retained size, and node id. Loads each rung FULLY (dominator pass, about twice the time of the default light load), still one graph at a time.',
        ),
      object_min_edge_growth: z
        .number()
        .optional()
        .default(20)
        .describe(
          'include_objects: outgoing-edge growth that qualifies (default 20).',
        ),
      object_min_retained_kb: z
        .number()
        .optional()
        .default(50)
        .describe(
          'include_objects: retained growth in KB that qualifies (default 50).',
        ),
      detail: detailParam(),
      timeout_ms: z
        .number()
        .optional()
        .describe(
          "Scan budget PER RUNG in ms (default: scaled to the rung's file size, at least 60 s; 0 for none).",
        ),
      include_payload: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          `For the top ${PAYLOAD_ROWS} rows, sample the newest ${PAYLOAD_SAMPLE} entries of the largest instance on the last rung and name the class that dominates them, following a closure entry into the objects its scope captures (a subscriber set of callbacks is named by the data source they hold), with its share and a compact sample holder chain. Default true.`,
        ),
      key_profile: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "Add a `Keys` column from the last rung: the newest 64 keys of each shown row's largest instances, flagged UNIQUE KEYS when they look new per request (URLs with a query string, ids, timestamps, or keys that differ only in a number), or APPEND LOG for an array of timestamped records of one shape. Default true.",
        ),
    },
    async ({
      run_dir,
      segment,
      include_settle,
      paths,
      cycles: cyclesArg,
      min_growth,
      limit,
      monotonic_only,
      max_file_size_mb,
      rank_by,
      include_objects,
      object_min_edge_growth,
      object_min_retained_kb,
      timeout_ms,
      detail,
      key_profile,
      include_payload,
    }) => {
      // The rung being read, for a scan that runs out of budget.
      let scanning = '';
      try {
        const ladder = resolveRunOrPaths({
          run_dir,
          segment: segment === 'each' ? undefined : segment,
          paths,
        });
        // A round's settle rung is in run.json, not in its rung list: read
        // it as memlab_verdict_table does, or every growing row of a round
        // that HAS one read "survival unknown".
        const runSettle =
          run_dir != null && run_dir !== '' && include_settle
            ? settleOfRun(run_dir, segment === 'each' ? undefined : segment)
            : null;
        const resolved =
          runSettle?.path != null &&
          !ladder.paths.some(p => isSettleLabel(path.basename(p)))
            ? [...ladder.paths, runSettle.path]
            : ladder.paths;
        const cyclesPerRung =
          ladder.cyclesPerRung != null &&
          resolved.length === ladder.paths.length + 1
            ? [...ladder.cyclesPerRung, null]
            : ladder.cyclesPerRung;
        const drivenCycles = ladder.cyclesPerRung;
        const cycles =
          cyclesArg ??
          (drivenCycles != null && drivenCycles.length >= 2
            ? drivenCycles[drivenCycles.length - 1] - drivenCycles[0]
            : undefined);
        if (resolved.length < 2) {
          return errorResult(
            'memlab_collection_diff needs at least 2 snapshots — it diffs collection sizes across a ladder. For a single snapshot use memlab_cache_analysis or memlab_growth_signals.',
          );
        }
        const labels: string[] = [];
        const perRung: Map<string, CollectionStat>[] = [];
        const tracker = include_objects ? new ObjectGrowthTracker() : null;
        reserveCensusSlots(resolved.length);
        const objectT = {
          minEdges: object_min_edge_growth,
          minRetained: object_min_retained_kb * 1024,
        };
        let objectLines: string[] = [];
        let lastSnapshot: IHeapSnapshot | null = null;
        let lastLocal: string | null = null;
        precheckFileSizes(resolved, max_file_size_mb);
        for (const [i, p] of resolved.entries()) {
          scanning = p.replace(/^.*\//, '');
          let local: string;
          let fetchedFrom: string | null = null;
          try {
            const r = resolveSnapshotPath(p);
            local = r.localPath;
            fetchedFrom = r.fetchedFrom;
          } catch (e) {
            return errorResult(
              `Failed to resolve "${p}": ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          if (!fs.existsSync(local)) {
            return errorResult(missingSnapshotMessage(local));
          }
          const sizeMB = fs.statSync(local).size / (1024 * 1024);
          const refusal = fileSizeRefusal(
            p,
            local,
            sizeMB,
            max_file_size_mb,
            fetchedFrom != null,
          );
          if (refusal != null) return errorResult(refusal);
          // Per rung: one budget for the whole ladder let four cached rungs
          // of 5M+ nodes run out of it on the third.
          armScanBudgetFor(scaledTimeoutMs(sizeMB, timeout_ms));
          const resident = findResidentByPath(local);
          const residentSnapshot =
            resident != null ? getSnapshotByHandle(resident.handle) : null;
          if (resident?.light && tracker != null) {
            return errorResult(
              `Snapshot "${resident.handle}" was loaded in LIGHT mode; include_objects needs retained sizes. Reload for full analysis: memlab_load_snapshot({file_path: "${local}"}).`,
            );
          }
          // A rung censused before needs no parse (include_objects reads
          // the graph itself); the last rung's key profile may still.
          const cached = tracker == null ? peekCensus(local) : null;
          currentProgress().phase(
            i + 1,
            resolved.length,
            `${scanning}: ${cached != null ? 'census cached' : residentSnapshot != null ? 'resident, census' : 'parsing, census'}`,
          );
          if (cached != null) {
            labels.push(rungLabel(p, fetchedFrom));
            perRung.push(new Map(cached.stats));
            if (i === resolved.length - 1) {
              lastLocal = local;
              lastSnapshot = residentSnapshot;
            }
            continue;
          }
          const snapshot =
            residentSnapshot ??
            (tracker != null
              ? await getFullHeapFromFile(local)
              : await memlabUtils.getSnapshotFromFile(local, {
                  buildNodeIdIndex: true,
                  verbose: false,
                }));
          labels.push(rungLabel(p, fetchedFrom));
          perRung.push(collectionCensusFor(local, snapshot));
          if (perRung.length === resolved.length) {
            lastSnapshot = snapshot;
            lastLocal = local;
          }
          if (tracker != null) {
            tracker.addRung(snapshot);
            if (perRung.length === resolved.length) {
              const {rows, total, mismatchShare} = tracker.finish(
                snapshot,
                objectT,
              );
              objectLines = formatObjectGrowth(
                rows,
                total,
                objectT,
                mismatchShare,
              );
            }
          }
        }

        reconcileModuleKeys(perRung);
        const settleAt = labels.map(l => isSettleLabel(l));
        let rows = buildRows(perRung, min_growth, rank_by, {
          cycles:
            cyclesPerRung != null && cyclesPerRung.length === perRung.length
              ? cyclesPerRung
              : null,
          settleAt,
        });
        const hasSettle = settleAt.some(Boolean);
        if (monotonic_only) rows = rows.filter(r => r.monotonic);
        const shown = rows.slice(0, limit);
        if (key_profile && lastLocal != null) {
          lastSnapshot = await profileShownKeys(
            shown,
            perRung[perRung.length - 1],
            lastLocal,
            lastSnapshot,
          );
          // Unique-key rows first among those that grew at every rung.
          shown.sort(
            (a, b) =>
              Number(b.monotonic) - Number(a.monotonic) ||
              Number(b.monotonic && !!(b.uniqueKeys || b.appendLog)) -
                Number(a.monotonic && !!(a.uniqueKeys || a.appendLog)),
          );
        }
        let payloadLines: string[] = [];
        if (include_payload && lastLocal != null && shown.length > 0) {
          const key = payloadCacheKey(lastLocal, shown);
          const hit = key != null ? payloadCache.get(key) : undefined;
          if (hit != null) {
            payloadLines = hit;
          } else {
            if (lastSnapshot == null) {
              armScanBudgetFor(
                scaledTimeoutMs(
                  fs.statSync(lastLocal).size / (1024 * 1024),
                  timeout_ms,
                ),
              );
            }
            const graph =
              lastSnapshot ??
              (await memlabUtils.getSnapshotFromFile(lastLocal, {
                buildNodeIdIndex: true,
                verbose: false,
              }));
            payloadLines = capturedPayloadLines(
              shown,
              perRung[perRung.length - 1],
              graph,
            );
            rememberPayload(key, payloadLines);
          }
        }
        const showKeys = shown.some(r => r.keys != null);
        for (const r of shown.slice(0, 15)) {
          recordLead(null, {
            label: r.moduleLabel ?? r.sig,
            bytes: r.bytesDelta,
            kind: 'growing',
            why: `entries ${r.series.map(v => formatNumber(v)).join('→')}, shape ${r.shape.shape}`,
            source: 'collection_diff',
            check: `memlab_collection_trend({locators:["${r.locator}"]})`,
          });
        }
        const perCycle = cycles != null && cycles > 0;
        // Fitted on the driven rungs only: the settle rung has no cycle.
        const driven = settleAt
          .map((isSettle, i) => (isSettle ? -1 : i))
          .filter(i => i >= 0);
        const slopeAxis = {
          perCycle:
            cyclesPerRung != null &&
            driven.every(i => typeof cyclesPerRung[i] === 'number'),
          xs: driven.map(i =>
            cyclesPerRung != null && typeof cyclesPerRung[i] === 'number'
              ? (cyclesPerRung[i] as number)
              : i,
          ),
        };
        const lsqCell = (series: readonly number[]): string => {
          if (driven.length < 3) return '—';
          const fit = fitSlope(
            slopeAxis.xs,
            driven.map(i => series[i]),
          );
          return `${fit.slope.toFixed(2)} (${fit.r2.toFixed(2)})`;
        };

        const lines: string[] = [
          `## Collection diff across ${resolved.length} rung(s)`,
          '',
        ];
        if (shown.length === 0) {
          lines.push(
            `No collection grew by ${formatNumber(min_growth)} or more entries across this ladder.`,
            '',
            '_That is a real negative for unbounded-collection growth specifically — it does not cover detached DOM, listener records, string accumulation or retained-size growth with a flat entry count. Lower `min_growth` to see smaller movers._',
            ...objectLines,
          );
          return toolResult(lines.join('\n'), pathsHeader(labels));
        }

        const headers = [
          'Collection (usable as a collection_trend locator)',
          'Kind',
          ...labels.map((_, i) => `r${i}`),
          'Δ',
          ...(perCycle ? ['Δ/cycle'] : []),
          `LSQ/${slopeAxis.perCycle ? 'cycle' : 'rung'} (r²)`,
          'Δ bytes (est.)',
          ...(perCycle ? ['bytes/cycle'] : []),
          'Instances',
          'Largest',
          ...(showKeys ? ['Keys'] : []),
          'Last-interval Δ',
          'Shape',
          'Trend',
        ];
        const right = new Set<number>();
        for (let i = 2; i < headers.length - 1; i++) right.add(i);
        right.delete(headers.indexOf('Keys'));
        right.delete(headers.indexOf('Shape'));
        const clip = (t: string) => (t.length > 52 ? t.slice(0, 49) + '…' : t);
        const annotator = await annotatorFor({
          runDir: run_dir,
          paths: resolved,
        });
        const notes = shown.map(
          r => annotator?.note(r.locator, r.moduleLabel, r.sig) ?? null,
        );
        if (detail === 'rows') {
          return toolResult(
            collectionRowsText(shown, labels, hasSettle, notes, rows.length),
            pathsHeader(labels),
          );
        }
        const baseTable = shown.map(r => [
          r.moduleLabel != null
            ? `${clip(r.moduleLabel)} (\`${clip(r.locator)}\`)`
            : clip(r.sig),
          r.kind,
          ...r.series.map(v => formatNumber(v)),
          `${r.delta >= 0 ? '+' : ''}${formatNumber(r.delta)}`,
          ...(perCycle ? [(r.delta / (cycles as number)).toFixed(2)] : []),
          lsqCell(r.series),
          signedBytes(r.bytesDelta),
          ...(perCycle
            ? [signedBytes(Math.round(r.bytesDelta / (cycles as number)))]
            : []),
          `${formatNumber(r.instances[0])} → ${formatNumber(r.instances[r.instances.length - 1])}`,
          formatNumber(r.maxEntries),
          ...(showKeys ? [r.keys ?? '—'] : []),
          lastDeltaCell(r.shape),
          shapeCell(r.shape, hasSettle),
          r.moduleCache
            ? '⚠ module cache, ↑ every rung'
            : r.monotonic
              ? '↑ every rung'
              : 'grew net',
        ]);
        const known = withKnownColumn(headers, baseTable, notes);
        lines.push(
          SHAPE_RULE,
          '',
          markdownTable(known.headers, known.rows, right),
        );
        if (annotator != null && known.matched > 0) {
          lines.push('', knownFamiliesLine(annotator, known.matched));
        }

        // From every row, not just the shown ones: a small cache can rank
        // below `limit`, and this is the line that would name it.
        const caches = rows.filter(r => r.moduleCache);
        if (caches.length > 0) {
          const unshown = caches.filter(r => !shown.includes(r)).length;
          lines.push(
            '',
            `**⚠ ${formatNumber(caches.length)} module-scope collection(s) grew at every rung**${unshown > 0 ? ` (${formatNumber(unshown)} below the table's \`limit\`)` : ''} (${caches
              .slice(0, 4)
              .map(r => `\`${r.moduleLabel}\``)
              .join(
                ', ',
              )}). A module-level Map/Set that only ever grows is the classic unbounded cache, and it can matter at small counts when each entry is large. Check for an eviction or a clear() that has callers.`,
          );
        }
        lines.push(...keyAdviceLines(shown));
        const mono = shown.filter(r => r.shape.leakCandidate);
        const gateNote =
          mono.length > 0
            ? ' Shape is not the leak gate (caps, timers, owners and known families are not read here): `memlab_validate_finding({population: "collection:<Key>"})` or `memlab_verdict_table` gates them.'
            : '';
        const byShape = new Map<string, number>();
        for (const r of shown) {
          byShape.set(r.shape.shape, (byShape.get(r.shape.shape) ?? 0) + 1);
        }
        lines.push(
          '',
          `**${formatNumber(mono.length)} of ${formatNumber(shown.length)} shown are \`linear\` leak candidates by Shape** (${[...byShape].map(([k, n]) => `${k} ${formatNumber(n)}`).join(', ')}) — growth at a steady rate per cycle that is still rising in the last interval is the signature of an unbounded collection; a step that then stays flat is a one-time fill.` +
            gateNote +
            (hasSettle
              ? ''
              : runSettle?.note != null
                ? ` No settle rung read (${runSettle.note.replace(/\.$/, '')}), so survival is unknown.`
                : run_dir != null && run_dir !== ''
                  ? ' This round has no settle rung, so survival is unknown.'
                  : ' No settle rung in this ladder, so survival is unknown: add the settle rung to `paths`, or pass `run_dir`.') +
            (rows.length > shown.length
              ? ` ${formatNumber(rows.length - shown.length)} more above the growth floor were not shown (raise \`limit\`).`
              : ''),
        );
        if (mono.length > 0) {
          lines.push(
            '',
            '**Next:** confirm one with the trend tool, which measures the same collection per rung and reports owners separately from entries:',
            '```',
            `memlab_collection_trend({paths: [...], locators: [${mono
              .slice(0, 4)
              .map(r => `"${r.locator}"`)
              .join(', ')}]${perCycle ? `, cycles: ${cycles}` : ''}})`,
            '```',
            'Then `memlab_retainer_trace` the owner to name what holds it, and check whether the entries are distinct rather than one object re-added.',
          );
        }
        lines.push(
          '',
          '_Instances is the count of DISTINCT collections sharing a signature. When instances grow but the largest single collection does not, the OWNERS are accumulating, not the collection — a different fix (stop minting owners) from bounding one container._',
          '_Signatures are structural, not identities: two unrelated collections bound to the same-named field of the same-named class share a row. The `Instances` column is what exposes that._',
          ...payloadLines,
          ...objectLines,
        );
        return toolResult(lines.join('\n'), pathsHeader(labels));
      } catch (error) {
        if (error instanceof ScanTimeoutError) {
          return errorResult(
            `Failed to diff collections: the scan of ${scanning} ran out of its ${Math.round(error.timeoutMs / 1000)} s budget. Pass a larger \`timeout_ms\` (per rung, 0 for none), or \`background: true\` to run it as a job.`,
          );
        }
        return errorResult(
          `Failed to diff collections: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );
}

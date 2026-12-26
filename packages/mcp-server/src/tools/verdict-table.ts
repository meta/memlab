/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {annotatorFor, type FamilyAnnotator} from '../app-families.js';
import {registerScanCache} from '../auto-job.js';
import {boundEvidence, type BoundEvidence} from '../bound-evidence.js';
import {
  artifactLabel,
  classifyArtifact,
  classifyArtifactAt,
  isEngineClass,
} from '../artifact-classes.js';
import {devRouteOf, shortestPathAvoidingDevEdges} from '../dev-edges.js';
import type {KnownFamily} from '../known-families.js';
import {
  gateCell,
  gateJson,
  type GateResult,
  isAggregateClass,
  leakGate,
  type OwnerKind,
} from '../leak-gate.js';
import {
  growthShape,
  type GrowthShapeResult,
  isSettleLabel,
  splitSettle,
  lastDeltaCell,
  shapeCell,
} from '../ladder-shape.js';
import {currentProgress} from '../progress.js';
import {savePopulationAcross} from '../result-handles.js';
import {missingRungsNote, resolveLadderInputs} from '../run-manifest.js';
import {
  armScanBudgetFor,
  noteRungCached,
  resolveRungs,
  scaledTimeoutMs,
  withSnapshotAt,
} from '../snapshot-borrow.js';
import {
  censusFileFor,
  classMapOf,
  indexCacheEnabled,
  readSidecarAsync,
} from '../snapshot-index.js';
import zlib from 'zlib';
import {structuredResult} from '../structured.js';
import {
  clampLabel,
  errorResult,
  formatNumber,
  markdownTable,
} from '../utils.js';
import {
  type Census,
  censusDetached,
  censusListeners,
  clampKey,
  listenerCallbackName,
} from './census-diff.js';
import {updateQueueCensus, updateRecordIds} from './react-update-queues.js';
import {
  type CollectionStat,
  collectionCensusFor,
  collectionInstanceIds,
  reconcileModuleKeys,
} from './collection-diff.js';
import {
  extractElementTag,
  isDetachedDOMNode,
  isPinned,
} from './detached-dom.js';
import {rungCycles} from './eval-across.js';
import {chainMemberIds, chainRows, settleFor} from './pending-promises.js';
import {
  buildHistogram,
  normalizeClassName,
  splitClassKey,
} from './sequence-analysis.js';

/**
 * One verdict row per candidate population of a ladder.
 *
 * The ladder tools each print their own numbers, and a report built from
 * them has to re-derive the verdict: is the growth steady, still rising at
 * the end, kept at settle, held by production code, already explained? This
 * table puts those facts on one row per population, from the same helpers
 * the ladder tools use (the growth Shape, the dev-cut graph, the artifact
 * classes, the known families), so the row a report copies is already
 * adjudicated.
 */

export type VerdictKind =
  | 'class'
  | 'collection'
  | 'detached'
  | 'pending'
  | 'listener'
  | 'update'
  | 'nodes';

interface RungCensus {
  classes: Map<string, {count: number; selfSize: number}>;
  collections: Map<string, CollectionStat>;
  detached: Census;
  listeners: Census;
  /** Pending React update records per component / setter label. */
  updates: Census;
  updateExamples: Map<string, number>;
  pending: Map<
    string,
    {owner: string; creator: string; promises: number; root: number}
  >;
}

export interface VerdictRow {
  kind: VerdictKind;
  key: string;
  /** Per driven rung; null where the rung could not be read. */
  series: number[];
  settle: number | null;
  shape: GrowthShapeResult;
  /** settle − first driven rung, when there is a settle rung. */
  settleResidual: number | null;
  owner: string;
  ownerKind: OwnerKind;
  artifact: string | null;
  family: KnownFamily | null;
  knownFamily: string | null;
  /** The leak gate (`leakGate`); a candidate is a PASS. */
  gate: GateResult;
  /** `memlab_bound_evidence` on the example node; null when not read. */
  bound: BoundEvidence | null;
  /** `type::name` of a class (or node-ids) row, for the gate. */
  classKey: string | null;
  candidate: boolean;
  exampleId: number | null;
}

/** The rule printed above the table. */
export const VERDICT_RULE =
  '_Leak candidate (`yes`) = the `Validate` gate PASSes: Shape `linear` with a non-zero last-interval Δ that is kept at settle, a production owner after the dev cut, no artifact class, not an aggregate engine class, no known family that is bounded, transient or dev-only, and no bound evidence. Every other row FAILs with the class to report it as (one-time, transient, bounded, dev, flat, aggregate, artifact, unknown) and its first reason._';

/** Restricts the rows to the populations named by one key (any growth). */
export interface VerdictSelect {
  kind?: VerdictKind;
  key: string;
}

export interface Candidate {
  kind: VerdictKind;
  key: string;
  label: string;
  driven: number[];
  settle: number | null;
  exampleId: number | null;
}

/** Growing rows containing a key gated beside its flat exact match. */
const MAX_WIDENED = 5;

/** Rows per kind added beyond the top `top` when their Shape could pass. */
export function wideExtra(top: number): number {
  return Math.max(5, Math.ceil(top / 2));
}

/**
 * "Not shown: 1,204 growing class rows (3 linear and kept at settle), …",
 * or null when nothing growing was cut.
 */
export function cutNote(cut: CutCounts | undefined): string | null {
  if (cut == null) return null;
  const parts = (Object.entries(cut) as Array<[VerdictKind, KindCut]>)
    .filter(([, c]) => c.growing > 0)
    .map(
      ([kind, c]) =>
        `${formatNumber(c.growing)} growing ${kind} row(s)` +
        (c.linearKept > 0
          ? ` (${formatNumber(c.linearKept)} linear and kept at settle: raise \`top\` to see them)`
          : ''),
    );
  return parts.length === 0 ? null : `_Not shown: ${parts.join(', ')}._`;
}

/** Growing rows of one kind the table did not show. */
export interface KindCut {
  /** Rows that grew first → last and were cut. */
  growing: number;
  /** Of those, rows whose Shape is a leak candidate (linear, kept at settle). */
  linearKept: number;
}

export type CutCounts = Partial<Record<VerdictKind, KindCut>>;

/**
 * Beyond the top rows by Δ: the rows that could pass the gate. A Map of +84
 * entries that grows every interval and survives settle lost to rows of
 * thousands that step once, so the table missed the gate-PASS population.
 */
interface WideRank {
  settleAt: (key: string) => number;
  cycles: ReadonlyArray<number | null> | null;
  /** How many such rows to add per kind. */
  extra: number;
  /** Rows that may pass at all (aggregate engine classes cannot). */
  plausible?: (key: string) => boolean;
}

/**
 * Keys of one kind that grew first → last, largest Δ first. With `keep`, the
 * keys it accepts whatever their growth: a population named on purpose is
 * judged even when it did not grow. With `wide`, the cut rows whose Shape is
 * a leak candidate follow, largest Δ first, up to `wide.extra`.
 */
function topKeys(
  keys: Iterable<string>,
  valueAt: (r: RungCensus, k: string) => number,
  rungs: readonly RungCensus[],
  top: number,
  keep?: ((key: string) => boolean) | null,
  wide?: WideRank | null,
  cut?: (c: KindCut) => void,
): Array<{key: string; driven: number[]}> {
  const out: Array<{key: string; driven: number[]; delta: number}> = [];
  for (const key of keys) {
    if (keep != null && !keep(key)) continue;
    const driven = rungs.map(r => valueAt(r, key));
    const delta = driven[driven.length - 1] - driven[0];
    if (delta > 0 || keep != null) out.push({key, driven, delta});
  }
  out.sort((a, b) => b.delta - a.delta);
  const rest = out.slice(top);
  const kept =
    wide != null && keep == null
      ? rest.filter(
          r =>
            (wide.plausible?.(r.key) ?? true) &&
            growthShape(r.driven, {
              cycles: wide.cycles,
              settle: wide.settleAt(r.key),
            }).leakCandidate,
        )
      : [];
  const extra = kept.slice(0, wide?.extra ?? 0);
  cut?.({
    growing: rest.filter(r => r.delta > 0).length - extra.length,
    linearKept: kept.length - extra.length,
  });
  return [...out.slice(0, top), ...extra];
}

type KeyMatch = (kind: VerdictKind, ...names: Array<string | null>) => boolean;

/** Exact match on any of a row's names, or (`loose`) a case-blind substring. */
function keyMatcher(select: VerdictSelect, loose: boolean): KeyMatch {
  const want = select.key.trim();
  const low = want.toLowerCase();
  return (kind, ...names) =>
    (select.kind == null || select.kind === kind) &&
    names.some(
      n =>
        n != null &&
        n !== '' &&
        (loose ? n.toLowerCase().includes(low) : n === want),
    );
}

function candidatesOf(
  rungs: readonly RungCensus[],
  settle: RungCensus | null,
  top: number,
  match: KeyMatch | null = null,
  cycles: ReadonlyArray<number | null> | null = null,
  cut: CutCounts | null = null,
): Candidate[] {
  const last = rungs[rungs.length - 1];
  const out: Candidate[] = [];
  const union = <T>(pick: (r: RungCensus) => Map<string, T>) =>
    new Set(rungs.flatMap(r => [...pick(r).keys()]));
  const keepIf = (kind: VerdictKind, names: (k: string) => string[]) =>
    match != null ? (k: string) => match(kind, k, ...names(k)) : null;
  // Without a settle rung nothing passes the gate: no wider ranking.
  const wide = (
    settleAt: (r: RungCensus, k: string) => number,
    plausible?: (k: string) => boolean,
  ): WideRank | null =>
    settle == null || match != null
      ? null
      : {
          settleAt: k => settleAt(settle, k),
          cycles,
          extra: wideExtra(top),
          plausible,
        };
  const cutOf = (kind: VerdictKind) => (c: KindCut) => {
    if (cut != null) cut[kind] = c;
  };

  // V8 machinery (code, feedback, maps) grows with every new code path and
  // would fill the class rows; it is not app memory.
  const appClasses = [...union(r => r.classes)].filter(k => {
    const {type, name} = splitClassKey(k);
    return !isEngineClass(name, type);
  });
  const classCount = (r: RungCensus, k: string) => r.classes.get(k)?.count ?? 0;
  const classRows = topKeys(
    match != null ? union(r => r.classes) : appClasses,
    classCount,
    rungs,
    top,
    keepIf('class', k => [splitClassKey(k).name]),
    wide(classCount, k => {
      const {type, name} = splitClassKey(k);
      return !isAggregateClass(type, name);
    }),
    cutOf('class'),
  );
  const names = classRows.map(c => splitClassKey(c.key).name);
  for (const {key, driven} of classRows) {
    const {type, name} = splitClassKey(key);
    // Two types can share a name (`system / ProtectedFixedArray`).
    const shared = names.filter(n => n === name).length > 1;
    out.push({
      kind: 'class',
      key,
      label:
        name === '' ? `(unnamed ${type})` : shared ? `${name} (${type})` : name,
      driven,
      settle: settle?.classes.get(key)?.count ?? (settle != null ? 0 : null),
      exampleId: null,
    });
  }
  const statOf = (k: string) =>
    last.collections.get(k) ??
    rungs.find(r => r.collections.has(k))?.collections.get(k);
  const entriesOf = (r: RungCensus, k: string) =>
    r.collections.get(k)?.entries ?? 0;
  for (const {key, driven} of topKeys(
    union(r => r.collections),
    entriesOf,
    rungs,
    top,
    keepIf('collection', k =>
      [statOf(k)?.moduleLabel ?? null, statOf(k)?.locator ?? null].filter(
        (x): x is string => x != null,
      ),
    ),
    wide(entriesOf),
    cutOf('collection'),
  )) {
    const stat = statOf(key);
    out.push({
      kind: 'collection',
      key,
      label: stat?.moduleLabel ?? stat?.locator ?? key,
      driven,
      settle:
        settle != null ? (settle.collections.get(key)?.entries ?? 0) : null,
      exampleId: stat?.ids[0]?.id ?? null,
    });
  }
  const detachedOf = (r: RungCensus, k: string) =>
    r.detached.counts.get(k) ?? 0;
  for (const {key, driven} of topKeys(
    union(r => r.detached.counts),
    detachedOf,
    rungs,
    top,
    keepIf('detached', () => []),
    wide(detachedOf),
    cutOf('detached'),
  )) {
    out.push({
      kind: 'detached',
      key,
      label: key,
      driven,
      settle: settle != null ? (settle.detached.counts.get(key) ?? 0) : null,
      exampleId: null,
    });
  }
  const pendingOf = (k: string) =>
    last.pending.get(k) ?? rungs.find(r => r.pending.has(k))?.pending.get(k);
  const promisesOf = (r: RungCensus, k: string) =>
    r.pending.get(k)?.promises ?? 0;
  for (const {key, driven} of topKeys(
    union(r => r.pending),
    promisesOf,
    rungs,
    top,
    keepIf('pending', k => [
      pendingOf(k)?.owner ?? '',
      pendingOf(k)?.creator ?? '',
    ]),
    wide(promisesOf),
    cutOf('pending'),
  )) {
    const row = pendingOf(key);
    out.push({
      kind: 'pending',
      key,
      label: row != null ? `${row.owner} ⟵ ${row.creator}` : key,
      driven,
      settle: settle != null ? (settle.pending.get(key)?.promises ?? 0) : null,
      exampleId: row?.root ?? null,
    });
  }
  const listenersOf = (r: RungCensus, k: string) =>
    r.listeners.counts.get(k) ?? 0;
  for (const {key, driven} of topKeys(
    union(r => r.listeners.counts),
    listenersOf,
    rungs,
    top,
    keepIf('listener', () => []),
    wide(listenersOf),
    cutOf('listener'),
  )) {
    out.push({
      kind: 'listener',
      key,
      label: key,
      driven,
      settle: settle != null ? (settle.listeners.counts.get(key) ?? 0) : null,
      exampleId: null,
    });
  }
  const updatesOf = (r: RungCensus, k: string) => r.updates.counts.get(k) ?? 0;
  for (const {key, driven} of topKeys(
    union(r => r.updates.counts),
    updatesOf,
    rungs,
    top,
    keepIf('update', () => []),
    wide(updatesOf),
    cutOf('update'),
  )) {
    out.push({
      kind: 'update',
      key,
      label: key,
      driven,
      settle: settle != null ? (settle.updates.counts.get(key) ?? 0) : null,
      exampleId:
        last.updateExamples.get(key) ??
        rungs.find(r => r.updateExamples.has(key))?.updateExamples.get(key) ??
        null,
    });
  }
  return out;
}

/**
 * The newest node of each class / detached tag / listener callback the rows
 * name, in one pass over the last driven rung: the instance its owner is
 * read from.
 */
function findExamples(snapshot: IHeapSnapshot, cands: Candidate[]): void {
  const want = new Map<string, Candidate>();
  for (const c of cands) {
    if (c.exampleId != null) continue;
    if (c.kind === 'class') want.set(`c\0${c.key}`, c);
    if (c.kind === 'detached') want.set(`d\0${c.key}`, c);
    if (c.kind === 'listener') want.set(`l\0${c.key}`, c);
  }
  if (want.size === 0) return;
  const best = (k: string, node: IHeapNode) => {
    const c = want.get(k);
    if (c != null && (c.exampleId == null || node.id > c.exampleId)) {
      c.exampleId = node.id;
    }
  };
  snapshot.nodes.forEach((node: IHeapNode) => {
    if (node.id <= 3) return;
    best(`c\0${node.type}::${normalizeClassName(node.name)}`, node);
    if (isDetachedDOMNode(node) && isPinned(node)) {
      best(`d\0${extractElementTag(node.name)}`, node);
    }
    if (node.type === 'object') {
      const cb = listenerCallbackName(node);
      if (cb != null) best(`l\0${cb}`, node);
    }
  });
}

/** The saved-population name of a verdict row's instances. */
export function rowPopulationName(kind: string, label: string): string {
  return `vt:${kind}:${label}`;
}

/**
 * `rowPopulationName`, made unique within one table: two rows can share a
 * label (an object and a closure both named `Foo`), and the second save would
 * otherwise replace the first row's population. A repeat label gets the
 * row's key, which tells them apart.
 */
export function uniqueRowPopulationName(
  kind: string,
  label: string,
  key: string,
  used: Set<string>,
): string {
  let name = rowPopulationName(kind, label);
  if (used.has(name)) name = rowPopulationName(kind, `${label} [${key}]`);
  used.add(name);
  return name;
}

/**
 * The instances of every row whose instances are knowable on `snapshot`:
 * `rowNodeIds` for class, detached-element and listener rows, the
 * collection objects of a collection row, the pending promises of a
 * pending-chain row and the pending update records of an update row.
 * `collections` is `snapshot`'s collection census; a row it lists whole is
 * read from it, the others from one more pass over the collections.
 */
export function rowPopulationIds(
  snapshot: IHeapSnapshot,
  cands: readonly Candidate[],
  collections: ReadonlyMap<string, CollectionStat> | null,
): Map<Candidate, number[]> {
  const out = rowNodeIds(snapshot, cands);
  const ofKind = (kind: VerdictKind) => cands.filter(c => c.kind === kind);
  // A row's census key may be its locator on this rung: `reconcileModuleKeys`
  // renamed it to the module key another rung gave it.
  const rescan = new Map<Candidate, string[]>();
  for (const c of ofKind('collection')) {
    const stat = collections?.get(c.key);
    if (stat != null && stat.instances === stat.ids.length) {
      out.set(
        c,
        stat.ids.map(i => i.id),
      );
    } else {
      rescan.set(c, [c.key, ...(stat != null ? [stat.locator] : [])]);
    }
  }
  if (rescan.size > 0) {
    const ids = collectionInstanceIds(
      snapshot,
      new Set([...rescan.values()].flat()),
    );
    for (const [c, keys] of rescan) {
      out.set(c, keys.map(k => ids.get(k)).find(v => v != null) ?? []);
    }
  }
  const byKey = (
    kind: VerdictKind,
    idsOf: (keys: ReadonlySet<string>) => Map<string, number[]>,
  ) => {
    const rows = ofKind(kind);
    if (rows.length === 0) return;
    const ids = idsOf(new Set(rows.map(c => c.key)));
    for (const c of rows) out.set(c, ids.get(c.key) ?? []);
  };
  byKey('pending', keys => chainMemberIds(snapshot, keys));
  byKey('update', keys => updateRecordIds(snapshot, keys));
  return out;
}

/**
 * The node ids of each class, detached-element and listener row in
 * `snapshot`, keyed by candidate (`kind\0key`), from one pass over its
 * nodes. Other kinds are not node sets of one class.
 */
export function rowNodeIds(
  snapshot: IHeapSnapshot,
  cands: readonly Candidate[],
): Map<Candidate, number[]> {
  const want = new Map<string, number[]>();
  const out = new Map<Candidate, number[]>();
  for (const c of cands) {
    const prefix =
      c.kind === 'class'
        ? 'c'
        : c.kind === 'detached'
          ? 'd'
          : c.kind === 'listener'
            ? 'l'
            : null;
    if (prefix == null) continue;
    const ids: number[] = [];
    want.set(`${prefix}\0${c.key}`, ids);
    out.set(c, ids);
  }
  if (want.size === 0) return out;
  snapshot.nodes.forEach((node: IHeapNode) => {
    if (node.id <= 3) return;
    want
      .get(`c\0${node.type}::${normalizeClassName(node.name)}`)
      ?.push(node.id);
    if (isDetachedDOMNode(node) && isPinned(node)) {
      want.get(`d\0${extractElementTag(node.name)}`)?.push(node.id);
    }
    if (node.type === 'object') {
      const cb = listenerCallbackName(node);
      if (cb != null) want.get(`l\0${cb}`)?.push(node.id);
    }
  });
  return out;
}

const OWNER_HOPS = 3;

/** The last hops of the production path, without the node itself. */
function ownerTail(
  steps: ReadonlyArray<{node: IHeapNode; edgeName: string}>,
): string {
  const hops = steps.slice(0, -1).slice(-OWNER_HOPS);
  if (hops.length === 0) return '(GC root)';
  return hops
    .map(
      s => `${clampLabel(s.node.name || `(${s.node.type})`, 28)}.${s.edgeName}`,
    )
    .join(' → ');
}

function ownerOf(
  snapshot: IHeapSnapshot,
  id: number | null,
): {owner: string; kind: VerdictRow['ownerKind']} {
  const node = id != null ? snapshot.getNodeById(id) : null;
  if (node == null) return {owner: '—', kind: 'unknown'};
  const route = devRouteOf(snapshot, node);
  if (route.kind === 'dev-only') {
    return {owner: 'dev-only (no path after the cut)', kind: 'dev-only'};
  }
  const prod = shortestPathAvoidingDevEdges(snapshot, node);
  if (prod.kind !== 'found') return {owner: '—', kind: 'unknown'};
  return {
    owner:
      (route.kind === 'production-dev-shortest' ? '* ' : '') +
      ownerTail(prod.steps),
    kind: route.kind,
  };
}

function artifactOf(c: Candidate): string | null {
  if (c.kind !== 'class') {
    const k = classifyArtifact(c.label);
    return k != null ? artifactLabel(k) : null;
  }
  const {type, name} = splitClassKey(c.key);
  if (isEngineClass(name, type)) return 'engine';
  const k = classifyArtifactAt(name, c.driven[c.driven.length - 1] ?? 0);
  return k != null ? artifactLabel(k) : null;
}

/** A family whose verdict says the population is not a leak. */
export function familyRulesOut(f: KnownFamily | null): boolean {
  if (f == null) return false;
  if (f.kind === 'dev_only' || f.kind === 'bounded_window') return true;
  return /^(dev-only|time-bounded|bounded|transient|artifact)\b/i.test(
    f.verdict ?? f.status ?? '',
  );
}

/** Row keys a family is matched on, per kind. */
function familyKeys(c: Candidate): string[] {
  if (c.kind === 'pending') {
    const [owner, creator] = c.label.split(' ⟵ ');
    return [owner, creator ?? ''];
  }
  if (c.kind === 'collection') return [c.label, c.key];
  if (c.kind === 'class') return [splitClassKey(c.key).name];
  return [c.label];
}

export function verdictRows(
  cands: Candidate[],
  cycles: ReadonlyArray<number | null> | null,
  snapshot: IHeapSnapshot | null,
  annotator: FamilyAnnotator | null,
): VerdictRow[] {
  return cands.map(c => {
    const shape = growthShape(c.driven, {cycles, settle: c.settle});
    const {owner, kind: ownerKind} =
      snapshot != null
        ? ownerOf(snapshot, c.exampleId)
        : {owner: '—', kind: 'unknown' as const};
    const artifact = artifactOf(c);
    // The owner path too: a minified class (`rc`) names nothing a family can
    // key on, but the buffer that holds it does (`history`).
    const keys = [...familyKeys(c), ...(owner !== '—' ? [owner] : [])];
    const family = annotator?.match(...keys) ?? null;
    const {type, name} = splitClassKey(c.key);
    const gate = leakGate({
      kind: c.kind,
      type,
      name,
      shape,
      settle: c.settle,
      ownerKind,
      artifact,
      family,
    });
    return {
      kind: c.kind,
      key: c.label,
      series: c.driven,
      settle: c.settle,
      shape,
      settleResidual: c.settle != null ? c.settle - c.driven[0] : null,
      owner,
      ownerKind,
      artifact,
      family,
      knownFamily: family != null ? (annotator?.note(...keys) ?? null) : null,
      gate,
      bound: null,
      classKey: c.kind === 'class' ? c.key : null,
      candidate: gate.pass,
      exampleId: c.exampleId,
    };
  });
}

/**
 * Bound evidence on each row's example node (`which`: the rows that pass the
 * gate so far, or all), and the gate again with it: a bound is a FAIL.
 */
export function applyBounds(
  snapshot: IHeapSnapshot,
  rows: VerdictRow[],
  which: 'pass' | 'all',
): void {
  for (const r of rows) {
    if (r.exampleId == null || (which === 'pass' && !r.gate.pass)) continue;
    const node = snapshot.getNodeById(r.exampleId);
    if (node == null) continue;
    r.bound = boundEvidence(snapshot, node);
    const {type, name} =
      r.classKey != null ? splitClassKey(r.classKey) : {type: '', name: ''};
    r.gate = leakGate({
      kind: r.kind,
      type,
      name,
      shape: r.shape,
      settle: r.settle,
      ownerKind: r.ownerKind,
      artifact: r.artifact,
      family: r.family,
      bound: {verdict: r.bound.verdict, detail: r.bound.summary},
    });
    r.candidate = r.gate.pass;
  }
}

/** The Bound cell: the verdict, and what decided it when it bounds. */
export function boundCell(b: BoundEvidence | null): string {
  if (b == null) return '—';
  return /^bounded/.test(b.verdict)
    ? `**${b.verdict}**: ${b.summary}`
    : b.verdict;
}

function signed(n: number): string {
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${formatNumber(Math.abs(n))}`;
}

function residualCell(r: VerdictRow): string {
  if (r.settleResidual == null) return '—';
  const kept = r.shape.settleKept;
  return (
    signed(r.settleResidual) +
    (kept != null ? ` (${Math.round(Math.max(0, kept) * 100)}% kept)` : '')
  );
}

export function verdictTable(rows: readonly VerdictRow[]): string {
  const hasSettle = rows.some(r => r.settle != null);
  return markdownTable(
    [
      'Kind',
      'Key',
      `Per rung${hasSettle ? ' (→ settle)' : ''}`,
      'Shape',
      'Last-interval Δ',
      'Settle residual',
      'Production owner (dev cut)',
      'Artifact',
      'Known family',
      'Candidate',
      'Validate',
      'Bound',
    ],
    rows.map(r => [
      r.kind,
      `\`${clampKey(r.key).replace(/\|/g, '\\|').replace(/`/g, "'")}\``,
      r.series.map(formatNumber).join(' → ') +
        (r.settle != null ? ` → ${formatNumber(r.settle)}` : ''),
      shapeCell(r.shape, hasSettle),
      lastDeltaCell(r.shape),
      residualCell(r),
      clampLabel(r.owner, 90).replace(/\|/g, '\\|'),
      r.artifact ?? '—',
      r.knownFamily ?? '—',
      r.candidate ? '**yes**' : '—',
      gateCell(r.gate).replace(/\|/g, '\\|'),
      clampLabel(boundCell(r.bound), 90).replace(/\|/g, '\\|'),
    ]),
    new Set([4, 5]),
  );
}

function scanCensus(
  snap: IHeapSnapshot,
  localPath: string,
): Omit<RungCensus, 'classes'> {
  const pending = new Map<
    string,
    {owner: string; creator: string; promises: number; root: number}
  >();
  for (const [k, r] of chainRows(snap)) {
    pending.set(k, {
      owner: r.owner,
      creator: r.creator,
      promises: r.promises,
      root: r.root,
    });
  }
  const updates = updateQueueCensus(snap);
  return {
    collections: collectionCensusFor(localPath, snap),
    detached: censusDetached(snap),
    listeners: censusListeners(snap),
    updates: {counts: updates.counts, total: updates.total},
    updateExamples: updates.examples,
    pending,
  };
}

// The last few rung censuses, by file and its size and mtime: a
// memlab_validate_finding call after the table reads the same rungs again.
const CENSUS_CACHE_MAX = 12;
// A longer ladder raises the cap to its length, up to this: read in order,
// a cap one short of the ladder evicts the rung the next call needs first,
// and every call scans every rung again.
const CENSUS_CACHE_LIMIT = 48;
let censusCacheMax = CENSUS_CACHE_MAX;
const censusCache = new Map<string, RungCensus>();

for (const tool of [
  'memlab_verdict_table',
  'memlab_validate_finding',
  'memlab_counterevidence',
  'memlab_report_lint',
]) {
  registerScanCache(tool, f => {
    const key = censusCacheKey(f);
    return key != null && censusCache.has(key);
  });
}

function censusCacheKey(localPath: string): string | null {
  try {
    const st = fs.statSync(localPath);
    return `${localPath}\0${st.size}\0${st.mtimeMs}`;
  } catch {
    return null;
  }
}

/** A census whose collections map is the caller's own (reconciling rewrites it). */
function copyCensus(c: RungCensus): RungCensus {
  return {...c, collections: new Map(c.collections)};
}

// Bumped when RungCensus changes shape, so an older file is not read.
const CENSUS_FILE_VERSION = 1;

type Pairs<V> = Array<[string, V]>;

export function readCensusFile(localPath: string): RungCensus | null {
  if (!indexCacheEnabled()) return null;
  try {
    const st = fs.statSync(localPath);
    const raw = JSON.parse(
      zlib
        .gunzipSync(fs.readFileSync(censusFileFor(localPath)))
        .toString('utf8'),
    ) as {
      version: number;
      sourceSize: number;
      sourceMtimeMs: number;
      classes: Pairs<{count: number; selfSize: number}>;
      collections: Pairs<Omit<CollectionStat, 'kinds'> & {kinds: string[]}>;
      detached: {counts: Pairs<number>; total: number};
      listeners: {counts: Pairs<number>; total: number};
      updates: {counts: Pairs<number>; total: number};
      updateExamples: Pairs<number>;
      pending: Pairs<{
        owner: string;
        creator: string;
        promises: number;
        root: number;
      }>;
    };
    if (
      raw.version !== CENSUS_FILE_VERSION ||
      raw.sourceSize !== st.size ||
      raw.sourceMtimeMs !== Math.round(st.mtimeMs)
    ) {
      return null;
    }
    const census = (c: {counts: Pairs<number>; total: number}): Census => ({
      counts: new Map(c.counts),
      total: c.total,
    });
    return {
      classes: new Map(raw.classes),
      collections: new Map(
        raw.collections.map(([k, v]) => [k, {...v, kinds: new Set(v.kinds)}]),
      ),
      detached: census(raw.detached),
      listeners: census(raw.listeners),
      updates: census(raw.updates),
      updateExamples: new Map(raw.updateExamples),
      pending: new Map(raw.pending),
    };
  } catch {
    return null;
  }
}

/**
 * Keep a rung's census beside it, stamped with the rung's size and mtime as
 * `before` (a stat taken before the scan) saw them: a rung rewritten during
 * the scan is not stamped with its new identity.
 */
export function writeCensusFile(
  localPath: string,
  c: RungCensus,
  before: {size: number; mtimeMs: number},
): void {
  if (!indexCacheEnabled()) return;
  let tmp: string | null = null;
  try {
    const st = fs.statSync(localPath);
    if (
      st.size !== before.size ||
      Math.round(st.mtimeMs) !== Math.round(before.mtimeMs)
    ) {
      return;
    }
    const census = (x: Census) => ({counts: [...x.counts], total: x.total});
    const body = JSON.stringify({
      version: CENSUS_FILE_VERSION,
      sourceSize: st.size,
      sourceMtimeMs: Math.round(st.mtimeMs),
      classes: [...c.classes],
      collections: [...c.collections].map(([k, v]) => [
        k,
        {...v, kinds: [...v.kinds]},
      ]),
      detached: census(c.detached),
      listeners: census(c.listeners),
      updates: census(c.updates),
      updateExamples: [...c.updateExamples],
      pending: [...c.pending],
    });
    const file = censusFileFor(localPath);
    tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(body), {mode: 0o600});
    fs.renameSync(tmp, file);
    tmp = null;
  } catch {
    // A rung directory that cannot be written only costs the next scan.
    if (tmp != null) fs.rmSync(tmp, {force: true});
  }
}

async function rungCensus(
  localPath: string,
  sizeMB: number,
  timeoutMs?: number,
): Promise<RungCensus> {
  const key = censusCacheKey(localPath);
  const hit = key != null ? censusCache.get(key) : undefined;
  if (hit != null) {
    censusCache.delete(key as string);
    censusCache.set(key as string, hit);
    // Read without a parse: the call's `rungs: k cached` counts it.
    noteRungCached(localPath);
    return copyCensus(hit);
  }
  const saved = readCensusFile(localPath);
  if (saved != null) {
    noteRungCached(localPath);
    if (key != null) {
      censusCache.set(key, saved);
      while (censusCache.size > censusCacheMax) {
        censusCache.delete(censusCache.keys().next().value as string);
      }
    }
    return copyCensus(saved);
  }
  armScanBudgetFor(scaledTimeoutMs(sizeMB, timeoutMs));
  const before = fs.statSync(localPath);
  const sidecar = await readSidecarAsync(localPath);
  const census = await withSnapshotAt(localPath, snap => ({
    classes: sidecar != null ? classMapOf(sidecar) : buildHistogram(snap).hist,
    ...scanCensus(snap, localPath),
  }));
  writeCensusFile(localPath, census, before);
  if (key != null) {
    censusCache.set(key, census);
    while (censusCache.size > censusCacheMax) {
      censusCache.delete(censusCache.keys().next().value as string);
    }
  }
  return copyCensus(census);
}

export interface VerdictTableInput {
  run_dir?: string;
  paths?: string[];
  handles?: string[];
  segment?: number;
  top: number;
  families?: string;
  include_settle: boolean;
  timeout_ms?: number;
  /**
   * What the Shape's per-interval rate is per: `cycles` (default), `time`
   * (run.json `elapsed_s` per rung) or `requests` (run.json request windows,
   * cumulative; `axis_path` keeps the paths containing it).
   */
  axis?: LadderAxis;
  axis_path?: string;
}

export type LadderAxis = 'cycles' | 'time' | 'requests';

/**
 * The rate axis a ladder's rungs are read against when it is not the cycle
 * count: an adaptive poller slows down once idle, so its records per cycle
 * fall while its records per request (or per second) stay one rate.
 */
export function alternateAxis(
  runDir: string,
  driven: readonly string[],
  axis: LadderAxis,
  axisPath?: string,
): {axis: number[]; note: string} {
  const file = path.join(runDir, 'run.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    rungs?: Array<Record<string, unknown>>;
  };
  const rungs = raw.rungs ?? [];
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
  if (at.some(i => i < 0)) {
    throw new Error(
      `\`axis: "${axis}"\` needs every driven rung in ${file}; a rung path was not found there.`,
    );
  }
  if (axis === 'time') {
    const secs = at.map(i => rungs[i].elapsed_s);
    if (secs.some(v => typeof v !== 'number')) {
      throw new Error(
        `\`axis: "time"\` needs \`elapsed_s\` on every rung of ${file}.`,
      );
    }
    return {
      axis: secs as number[],
      note: '_Rate axis: seconds since the round started (run.json `elapsed_s`), not cycles; the Shape reads each interval per second._',
    };
  }
  // A window counts the requests since the previous rung: the axis at a rung
  // is the sum of every window up to it.
  const windowCount = (r: Record<string, unknown>): number => {
    const req = r.requests as
      | {
          total?: unknown;
          top?: Array<{path?: unknown; count?: unknown}>;
          error?: unknown;
        }
      | undefined;
    if (req == null || req.error != null) {
      throw new Error(
        `\`axis: "requests"\` needs a readable \`requests\` window on every rung of ${file}.`,
      );
    }
    if (axisPath == null || axisPath === '') {
      if (typeof req.total === 'number') return req.total;
    }
    return (req.top ?? [])
      .filter(
        row =>
          axisPath == null ||
          axisPath === '' ||
          String(row.path ?? '').includes(axisPath),
      )
      .reduce(
        (n, row) => n + (typeof row.count === 'number' ? row.count : 0),
        0,
      );
  };
  const last = Math.max(...at);
  const cumulative: number[] = [];
  let sum = 0;
  for (let i = 0; i <= last; i++) {
    sum += windowCount(rungs[i]);
    cumulative.push(sum);
  }
  // A path no window lists is a flat axis: every interval zero wide.
  if (axisPath != null && axisPath !== '' && sum === 0) {
    throw new Error(
      `\`axis_path: "${axisPath}"\` matches no request path in the windows of ${file}; check the path against its \`requests.top\` rows.`,
    );
  }
  return {
    axis: at.map(i => cumulative[i]),
    note: `_Rate axis: requests${axisPath != null && axisPath !== '' ? ` whose path contains \`${axisPath}\`` : ''} since the round started (run.json request windows, cumulative), not cycles; the Shape reads each interval per request._`,
  };
}

export interface VerdictTableResult {
  rows: VerdictRow[];
  /** With a key: rows that only contain it (`kind:label`), not gated. */
  alsoMatching: string[];
  /** With a key: the rows match it exactly (not as a substring). */
  exactMatch?: boolean;
  /**
   * With a key whose exact match did not grow: the growing rows containing
   * it, gated beside it (`kind:label`).
   */
  widened?: string[];
  /** Driven rung file names, oldest first. */
  labels: string[];
  settleLabel: string | null;
  settleNote: string | null;
  /** Settle-named rungs before the last one: neither driven nor read. */
  settleSkipped?: string[];
  /** The last driven rung (owners and examples are read there). */
  lastPath: string;
  /**
   * Table mode: the saved-population name of each row whose instances were
   * saved on the last driven rung (class, detached and listener rows).
   */
  populations?: Map<VerdictRow, string>;
  /** Driven and settle rung files. */
  rungPaths: string[];
  settlePath: string | null;
  cycles: Array<number | null> | null;
  /** Growing rows of each kind not shown (table mode). */
  cut?: CutCounts;
  /** Rungs run.json lists that are gone from disk, or null. */
  missingNote?: string | null;
  /** The rate axis, when it is not cycles. */
  axisNote?: string;
}

/** The ladder's driven rungs, settle rung and cycle axis. */
export function ladderOf(input: VerdictTableInput): {
  driven: string[];
  settlePath: string | null;
  settleNote: string | null;
  settleSkipped?: string[];
  cycles: Array<number | null> | null;
  /** Rungs run.json lists that are gone from disk (a prune), or null. */
  missingNote?: string | null;
  /** The rate axis, when it is not cycles. */
  axisNote?: string;
} {
  const given = [...(input.paths ?? []), ...(input.handles ?? [])];
  if (input.run_dir != null && input.run_dir !== '') {
    const inputs = resolveLadderInputs({
      run_dir: input.run_dir,
      segment: input.segment,
    });
    const driven = inputs.paths;
    const alt =
      input.axis != null && input.axis !== 'cycles'
        ? alternateAxis(input.run_dir, driven, input.axis, input.axis_path)
        : null;
    const cycles =
      alt != null
        ? alt.axis
        : inputs.cyclesPerRung != null &&
            inputs.cyclesPerRung.length === driven.length
          ? inputs.cyclesPerRung
          : null;
    const axisNote = alt?.note;
    const missingNote = missingRungsNote(input.run_dir, inputs.missingRungs);
    if (!input.include_settle || inputs.manifest == null) {
      return {
        driven,
        settlePath: null,
        settleNote: null,
        cycles,
        missingNote,
        axisNote,
      };
    }
    const st = settleFor(inputs.manifest, inputs.segment, inputs.segmentCount);
    return {
      driven,
      settlePath: st.path,
      settleNote: st.note,
      cycles,
      missingNote,
      axisNote,
    };
  }
  if (input.axis != null && input.axis !== 'cycles') {
    throw new Error(
      `\`axis: "${input.axis}"\` reads run.json: pass \`run_dir\`.`,
    );
  }
  const {driven, settle, skipped} = splitSettle(given, p =>
    isSettleLabel(path.basename(p)),
  );
  const named = rungCycles(driven);
  return {
    driven,
    settlePath: settle,
    settleNote: null,
    settleSkipped: skipped.map(p => path.basename(p)),
    cycles: named.every(c => c != null) ? named : null,
  };
}

/**
 * The verdict rows of a ladder. With `select`, only the populations that key
 * names (exactly, else as a case-blind substring), whatever their growth.
 */
/** `12 row(s): class 8, collection 4`, for the progress line. */
export function candidateKinds(cands: ReadonlyArray<{kind: string}>): string {
  const by = new Map<string, number>();
  for (const c of cands) by.set(c.kind, (by.get(c.kind) ?? 0) + 1);
  const parts = [...by].map(([k, n]) => `${k} ${formatNumber(n)}`);
  return `${formatNumber(cands.length)} row(s)${parts.length > 0 ? `: ${parts.join(', ')}` : ''}`;
}

export async function computeVerdictTable(
  input: VerdictTableInput,
  select: VerdictSelect | null = null,
): Promise<VerdictTableResult> {
  const {
    driven,
    settlePath,
    settleNote,
    settleSkipped,
    cycles,
    missingNote,
    axisNote,
  } = ladderOf(input);
  if (driven.length < 2) {
    throw new Error(
      'needs at least two driven rungs (`run_dir`, or `paths` oldest first).',
    );
  }
  const {rungs} = resolveRungs(
    settlePath != null ? [...driven, settlePath] : driven,
  );
  const drivenRungs = rungs.slice(0, driven.length);
  const settleRung = settlePath != null ? (rungs[driven.length] ?? null) : null;
  censusCacheMax = Math.min(
    Math.max(censusCacheMax, rungs.length),
    CENSUS_CACHE_LIMIT,
  );
  // One phase per rung census, then one for the owner and gate pass, so a
  // long table on large rungs says where it is.
  const progress = currentProgress();
  const phases = rungs.length + 1;
  const censusOf = async (r: (typeof rungs)[number], step: number) => {
    progress.phase(
      step,
      phases,
      `census of ${path.basename(r.label)} (rung ${step} of ${rungs.length})`,
    );
    return rungCensus(r.localPath, r.sizeMB, input.timeout_ms);
  };
  const censuses: RungCensus[] = [];
  for (const r of drivenRungs) {
    censuses.push(await censusOf(r, censuses.length + 1));
  }
  const settleCensus =
    settleRung != null ? await censusOf(settleRung, rungs.length) : null;
  reconcileModuleKeys(
    [...censuses, ...(settleCensus != null ? [settleCensus] : [])].map(
      c => c.collections,
    ),
  );
  const cut: CutCounts = {};
  let cands =
    select != null
      ? candidatesOf(
          censuses,
          settleCensus,
          input.top,
          keyMatcher(select, false),
        )
      : candidatesOf(censuses, settleCensus, input.top, null, cycles, cut);
  // With an exact match, the rows that only contain the key are named, not
  // gated: `FontLoader` the class is not the pending chain its module owns.
  let alsoMatching: string[] = [];
  let exactMatch = select != null && cands.length > 0;
  let widened: string[] = [];
  if (select != null) {
    const loose = candidatesOf(
      censuses,
      settleCensus,
      input.top,
      keyMatcher(select, true),
    );
    if (cands.length === 0) cands = loose;
    else {
      const exact = new Set(cands.map(c => `${c.kind}\0${c.key}`));
      // Growing rows first, then a named population before a class.
      const grew = (c: Candidate) =>
        c.driven[c.driven.length - 1] - c.driven[0];
      // An exact match that did not grow is rarely what a key that also
      // names a growing population meant: `FontLoader` the flat class
      // FAILed "flat" while the growing chain its module owns passed. Gate
      // the growing ones too, so the answer is AMBIGUOUS, not a FAIL.
      if (cands.every(c => grew(c) <= 0)) {
        const growing = loose
          .filter(c => !exact.has(`${c.kind}\0${c.key}`) && grew(c) > 0)
          .sort((a, b) => grew(b) - grew(a))
          .slice(0, MAX_WIDENED);
        if (growing.length > 0) {
          widened = growing.map(c => `${c.kind}:${c.label}`);
          for (const c of growing) exact.add(`${c.kind}\0${c.key}`);
          cands = [...cands, ...growing];
          exactMatch = false;
        }
      }
      alsoMatching = loose
        .filter(c => !exact.has(`${c.kind}\0${c.key}`))
        .sort(
          (a, b) =>
            Number(grew(b) > 0) - Number(grew(a) > 0) ||
            Number(a.kind === 'class') - Number(b.kind === 'class') ||
            grew(b) - grew(a),
        )
        .map(c => `${c.kind}:${c.label}`);
    }
  }
  const last = drivenRungs[drivenRungs.length - 1];
  progress.phase(
    phases,
    phases,
    `censuses done, ${candidateKinds(cands)}; reading owners, families and the leak gate on ${path.basename(last.label)}`,
  );
  armScanBudgetFor(scaledTimeoutMs(last.sizeMB, input.timeout_ms));
  const annotator = await annotatorFor({
    file: input.families,
    runDir: input.run_dir,
    paths: drivenRungs.map(r => r.localPath),
  });
  const populations = new Map<VerdictRow, string>();
  const rows =
    cands.length === 0
      ? []
      : await withSnapshotAt(last.localPath, snap => {
          findExamples(snap, cands);
          const out = verdictRows(cands, cycles, snap, annotator);
          // A named population is read in full; a table only for its
          // candidates (a scan for timers per snapshot, cached).
          applyBounds(snap, out, select != null ? 'all' : 'pass');
          // Each row's instances, saved by name, so a retainer tool can
          // read that population on this rung (`population` / `from_result`).
          if (select == null) {
            const rungLabel = path.basename(last.label);
            const idsOf = rowPopulationIds(
              snap,
              cands,
              censuses[censuses.length - 1]?.collections ?? null,
            );
            const used = new Set<string>();
            cands.forEach((c, i) => {
              const ids = idsOf.get(c);
              if (ids == null || ids.length === 0) return;
              const name = uniqueRowPopulationName(
                c.kind,
                c.label,
                c.key,
                used,
              );
              savePopulationAcross(name, [
                {label: rungLabel, handle: null, file: last.localPath, ids},
              ]);
              populations.set(out[i], name);
            });
          }
          return out;
        });
  return {
    rows,
    alsoMatching,
    exactMatch,
    widened,
    labels: drivenRungs.map(r => r.label.replace(/^.*\//, '')),
    settleLabel: settleRung?.label.replace(/^.*\//, '') ?? null,
    settleNote,
    settleSkipped,
    lastPath: last.localPath,
    ...(select == null ? {populations} : {}),
    rungPaths: rungs.map(r => r.localPath),
    settlePath: settleRung?.localPath ?? null,
    cycles,
    cut,
    missingNote: missingNote ?? null,
    ...(axisNote != null ? {axisNote} : {}),
  };
}

/** The owner of the first production-reachable of a few ids. */
function ownerOfAny(
  snapshot: IHeapSnapshot,
  ids: readonly number[],
): {owner: string; kind: OwnerKind} {
  let devOnly = 0;
  let first: {owner: string; kind: OwnerKind} | null = null;
  for (const id of ids.slice(0, 5)) {
    const o = ownerOf(snapshot, id);
    if (o.kind === 'production' || o.kind === 'production-dev-shortest') {
      return o;
    }
    if (o.kind === 'dev-only') devOnly++;
    first ??= o;
  }
  return devOnly > 0 && first != null
    ? {owner: 'dev-only (no path after the cut)', kind: 'dev-only'}
    : (first ?? {owner: '—', kind: 'unknown'});
}

/** The class, owner and bound of a set of node ids on one snapshot. */
function seedOf(snap: IHeapSnapshot, ids: readonly number[]) {
  const classOf = new Map<number, string>();
  const votes = new Map<string, number>();
  for (const id of ids) {
    const n = snap.getNodeById(id);
    if (n == null) continue;
    const k = `${n.type}::${normalizeClassName(n.name)}`;
    classOf.set(id, k);
    votes.set(k, (votes.get(k) ?? 0) + 1);
  }
  const top = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const first = [...classOf.keys()][0];
  const firstNode = first != null ? snap.getNodeById(first) : null;
  return {
    classOf,
    top,
    owner: ownerOfAny(snap, [...classOf.keys()]),
    bound: firstNode != null ? boundEvidence(snap, firstNode) : null,
  };
}

type IdsSeed = ReturnType<typeof seedOf> & {top: string};

/** The gated `nodes` row of a node-id series. */
function idsRow(o: {
  seed: IdsSeed;
  key: string;
  series: number[];
  settle: number | null;
  cycles: Array<number | null> | null;
  annotator: FamilyAnnotator | null;
  renumbered: number;
  /** Driven rungs with no reading: the series has a gap. */
  unread?: number;
}): VerdictRow {
  const {seed, series, settle, annotator} = o;
  const {type, name} = splitClassKey(seed.top);
  const shape = growthShape(series, {cycles: o.cycles, settle});
  const k = classifyArtifactAt(name, series[series.length - 1] ?? 0);
  const artifact = k != null ? artifactLabel(k) : null;
  const family = annotator?.match(name) ?? null;
  // Ids from two id spaces, or a series with a gap, say nothing about growth.
  const ownShape =
    o.renumbered > 0 || (o.unread ?? 0) > 0
      ? {...shape, shape: 'unknown' as const, leakCandidate: false}
      : shape;
  const gate = leakGate({
    kind: 'nodes',
    type,
    name,
    shape: ownShape,
    settle,
    ownerKind: seed.owner.kind,
    artifact,
    family,
    bound:
      seed.bound != null
        ? {verdict: seed.bound.verdict, detail: seed.bound.summary}
        : null,
  });
  return {
    kind: 'nodes',
    key: o.key,
    series,
    settle,
    shape: ownShape,
    settleResidual: settle != null ? settle - series[0] : null,
    owner: seed.owner.owner,
    ownerKind: seed.owner.kind,
    artifact,
    family,
    knownFamily: family != null ? (annotator?.note(name) ?? null) : null,
    gate,
    bound: seed.bound,
    classKey: seed.top,
    candidate: gate.pass,
    exampleId: [...seed.classOf.keys()][0] ?? null,
  };
}

function mostlyName(seed: IdsSeed): string {
  const {type, name} = splitClassKey(seed.top);
  return name || `(${type})`;
}

/**
 * One verdict row for a set of node ids, read at every rung: how many of them
 * exist there (same id, same class). Heap ids hold for one object across the
 * rungs of one session, so ids taken from the last rung count up as they were
 * allocated, and the settle reading is how many survived. `renumbered` counts
 * ids found under a different class: the rungs do not share an id space.
 */
export async function computeIdsVerdict(
  input: VerdictTableInput,
  ids: readonly number[],
  snapshotRef: string | null,
): Promise<{row: VerdictRow; renumbered: number; t: VerdictTableResult}> {
  const {driven, settlePath, settleNote, settleSkipped, cycles, axisNote} =
    ladderOf(input);
  if (driven.length < 2) {
    throw new Error(
      'needs at least two driven rungs (`run_dir`, or `paths` oldest first).',
    );
  }
  const {rungs} = resolveRungs(
    settlePath != null ? [...driven, settlePath] : driven,
  );
  const drivenRungs = rungs.slice(0, driven.length);
  const settleRung = settlePath != null ? (rungs[driven.length] ?? null) : null;
  const source =
    snapshotRef != null
      ? resolveRungs([snapshotRef]).rungs[0]
      : drivenRungs[drivenRungs.length - 1];
  armScanBudgetFor(scaledTimeoutMs(source.sizeMB, input.timeout_ms));
  const seed = await withSnapshotAt(source.localPath, snap =>
    seedOf(snap, ids),
  );
  if (seed.top == null) {
    throw new Error(
      `none of the ${ids.length} node id(s) is in ${source.label.replace(/^.*\//, '')}; pass \`snapshot\` (the rung they come from) or a \`key\`.`,
    );
  }
  let renumbered = 0;
  const countAt = (localPath: string) =>
    localPath === source.localPath
      ? seed.classOf.size
      : withSnapshotAt(localPath, snap => {
          let n = 0;
          for (const [id, k] of seed.classOf) {
            const node = snap.getNodeById(id);
            if (node == null) continue;
            if (`${node.type}::${normalizeClassName(node.name)}` === k) n++;
            else renumbered++;
          }
          return n;
        });
  const series: number[] = [];
  for (const r of drivenRungs) series.push(await countAt(r.localPath));
  const settle =
    settleRung != null ? await countAt(settleRung.localPath) : null;
  const annotator = await annotatorFor({
    file: input.families,
    runDir: input.run_dir,
    paths: drivenRungs.map(r => r.localPath),
  });
  const s = seed as IdsSeed;
  const row = idsRow({
    seed: s,
    key: `${formatNumber(seed.classOf.size)} node(s), mostly ${mostlyName(s)}`,
    series,
    settle,
    cycles,
    annotator,
    renumbered,
  });
  return {
    row,
    renumbered,
    t: {
      rows: [row],
      alsoMatching: [],
      labels: drivenRungs.map(r => r.label.replace(/^.*\//, '')),
      settleLabel: settleRung?.label.replace(/^.*\//, '') ?? null,
      settleNote,
      settleSkipped,
      lastPath: drivenRungs[drivenRungs.length - 1].localPath,
      rungPaths: rungs.map(r => r.localPath),
      settlePath: settleRung?.localPath ?? null,
      cycles,
      ...(axisNote != null ? {axisNote} : {}),
    },
  };
}

/** A saved population's rungs, for {@link computePopulationVerdict}. */
export interface PopulationLadder {
  name: string;
  rungs: ReadonlyArray<{
    label: string;
    handle: string | null;
    file: string | null;
    ids: readonly number[];
  }>;
  /** Rungs with no node-id list (the code failed, or returned no list). */
  missing?: readonly string[];
  /** The `missing` rungs that are settle captures by file name. */
  missingSettle?: readonly string[];
}

/**
 * The missing rungs of a saved population that are driven rungs, a gap in
 * its series. A missing settle rung (by label, or by file name for a handle
 * label) is no settle reading instead.
 */
export function drivenGaps(pop: {
  missing?: readonly string[];
  missingSettle?: readonly string[];
}): string[] {
  const settle = new Set(pop.missingSettle ?? []);
  return (pop.missing ?? []).filter(l => !isSettleLabel(l) && !settle.has(l));
}

/**
 * The gated row of a per-rung saved population (`memlab_eval_across` with
 * `save_as`): its series is the id count each rung's code returned, a rung
 * named like a settle capture is the settle reading, and owner, class and
 * bound are read on the last driven rung.
 */
export async function computePopulationVerdict(
  pop: PopulationLadder,
  opts: {families?: string; timeout_ms?: number} = {},
): Promise<{row: VerdictRow; t: VerdictTableResult}> {
  const refOf = (r: PopulationLadder['rungs'][number]) =>
    r.file ?? r.handle ?? r.label;
  const isSettle = (r: PopulationLadder['rungs'][number]) =>
    isSettleLabel(r.label) || isSettleLabel(path.basename(refOf(r)));
  const {
    driven: drivenPop,
    settle: settlePop,
    skipped,
  } = splitSettle(pop.rungs, isSettle);
  if (drivenPop.length < 2) {
    throw new Error(
      `saved population "${pop.name}" has ${drivenPop.length} driven rung(s); the gate needs two or more (save it with memlab_eval_across over the ladder).`,
    );
  }
  const files = [...drivenPop, ...(settlePop != null ? [settlePop] : [])].map(
    refOf,
  );
  const {rungs} = resolveRungs(files);
  const drivenRungs = rungs.slice(0, drivenPop.length);
  const settleRung = settlePop != null ? rungs[drivenPop.length] : null;
  const last = drivenRungs[drivenRungs.length - 1];
  const lastIds = drivenPop[drivenPop.length - 1].ids;
  if (lastIds.length === 0) {
    throw new Error(
      `saved population "${pop.name}" is empty on its last driven rung (${drivenPop[drivenPop.length - 1].label}): nothing there to gate.`,
    );
  }
  armScanBudgetFor(scaledTimeoutMs(last.sizeMB, opts.timeout_ms));
  const seed = await withSnapshotAt(last.localPath, snap =>
    seedOf(snap, lastIds),
  );
  if (seed.top == null) {
    throw new Error(
      `none of the ${lastIds.length} saved id(s) of "${pop.name}" is in ${last.label.replace(/^.*\//, '')}: that file is no longer the capture the ids were read on.`,
    );
  }
  const named = rungCycles(drivenPop.map(r => path.basename(refOf(r))));
  const cycles = named.every(c => c != null) ? named : null;
  const annotator = await annotatorFor({
    file: opts.families,
    paths: drivenRungs.map(r => r.localPath),
  });
  const s = seed as IdsSeed;
  const row = idsRow({
    seed: s,
    key: `saved:${pop.name} (mostly ${mostlyName(s)})`,
    series: drivenPop.map(r => r.ids.length),
    settle: settlePop != null ? settlePop.ids.length : null,
    cycles,
    annotator,
    renumbered: 0,
    unread: drivenGaps(pop).length,
  });
  return {
    row,
    t: {
      rows: [row],
      alsoMatching: [],
      labels: drivenRungs.map(r => r.label.replace(/^.*\//, '')),
      settleLabel: settleRung?.label.replace(/^.*\//, '') ?? null,
      settleNote:
        settleRung == null ? 'no saved rung is a settle capture' : null,
      settleSkipped: skipped.map(r => r.label),
      lastPath: last.localPath,
      rungPaths: rungs.map(r => r.localPath),
      settlePath: settleRung?.localPath ?? null,
      cycles,
    },
  };
}

/** The header note for settle-named paths that were not read, or null. */
export function settleSkippedNote(t: VerdictTableResult): string | null {
  const skipped = t.settleSkipped ?? [];
  if (skipped.length === 0) return null;
  return `> ⚠️ ${formatNumber(skipped.length + 1)} paths are named like a settle capture: the last, \`${t.settleLabel}\`, is the settle rung; ${skipped.map(s => `\`${s}\``).join(', ')} ${skipped.length === 1 ? 'is' : 'are'} neither a driven rung nor read.`;
}

/** One row as JSON, for `structuredContent.rows`. */
/** Population names listed under the table; the rest are in the JSON. */
const LISTED_POPULATIONS = 12;

/**
 * The line naming the populations a table saved, leak candidates first, with
 * how to read one. Bold, not an italic note: the guardrail shortens a long
 * italic paragraph it has printed before, and these names are data.
 */
export function savedPopulationsNote(
  populations: ReadonlyMap<VerdictRow, string>,
  lastPath: string,
): string {
  const entries = [...populations];
  const ordered = [
    ...entries.filter(([r]) => r.candidate),
    ...entries.filter(([r]) => !r.candidate),
  ].map(([, name]) => name);
  const listed = ordered.slice(0, LISTED_POPULATIONS);
  const more = ordered.length - listed.length;
  return (
    `**Populations** (${formatNumber(populations.size)}, saved on \`${path.basename(lastPath)}\` for this session; pass one as \`population\` to memlab_retainer_summary, memlab_retainer_trace or memlab_trace_all, with \`snapshot\` set to that rung): ` +
    listed
      .map(n => (n.includes('`') ? `\`\` ${n} \`\`` : `\`${n}\``))
      .join(', ') +
    (more > 0
      ? ` (+${formatNumber(more)} more in \`structuredContent.rows[].population\`)`
      : '') +
    '.'
  );
}

export function verdictRowJson(r: VerdictRow): Record<string, unknown> {
  return {
    kind: r.kind,
    key: r.key,
    series: r.series,
    settle: r.settle,
    shape: r.shape.shape,
    last_interval_delta: r.shape.lastDelta,
    settle_residual: r.settleResidual,
    settle_kept: r.shape.settleKept,
    production_owner: r.owner,
    owner_kind: r.ownerKind,
    artifact: r.artifact,
    known_family: r.family != null ? r.family.id : null,
    known_family_note: r.knownFamily,
    candidate: r.candidate,
    validate: gateJson(r.gate),
    bound:
      r.bound != null
        ? {
            verdict: r.bound.verdict,
            summary: r.bound.summary,
            evidence: r.bound.lines,
            numbers_captured: r.bound.numbers,
          }
        : null,
    example_id: r.exampleId,
  };
}

export function registerVerdictTable(server: McpServer): void {
  server.tool(
    'memlab_verdict_table',
    'One verdict row per candidate population of a ladder: the top growing classes (V8 engine classes left out), collections, detached DOM element types, pending-promise chains, listener groups and React update queues (pending update records per component or setter, as memlab_react_update_queues names them) (`top` of each kind, by growth, then up to half as many more per kind whose Shape is a leak candidate — linear, last-interval Δ > 0, kept at settle — so a small steadily growing population is not crowded out; the rows cut are counted). Each row has its counts per rung and at settle, the growth Shape, the last-interval Δ, the settle residual, the owner on the production path once every dev edge is cut (or dev-only), the artifact class, the known family and its verdict, and the leak gate (`Validate`: PASS, or FAIL with the class to report the row as — one-time, transient, bounded, dev, flat, aggregate, artifact, unknown — and its first reason; the same gate as memlab_validate_finding). A candidate is a PASS. `Bound` is memlab_bound_evidence on the example node of each row that passes the rest of the gate (bounded-by-time, bounded-by-cap, no-bound-found, or numbers not captured); a bound fails the gate. Also returned as JSON (`structuredContent.rows`). Pass `run_dir` (the settle rung is read from run.json) or `paths` (oldest first; a file named `*settle*` is the settle rung; resident handles work too).',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          'Round directory with run.json: its driven rungs and its settle rung.',
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Rung files or resident snapshot handles, oldest first. A file whose name says `settle` is read as the settle rung, not as an interval.',
        ),
      handles: z
        .array(z.string())
        .optional()
        .describe('Resident snapshot handles, oldest first (same as `paths`).'),
      segment: z
        .number()
        .int()
        .optional()
        .describe(
          'For a run_dir split into segments (a reload, A/B arms): which one.',
        ),
      top: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(20)
        .describe('Rows per kind (default 20).'),
      families: z
        .string()
        .optional()
        .describe(
          'Known-families JSON file for the Known family column. Defaults to run.json `families_file`, else the `MEMLAB_FAMILIES_DIR` file whose app matches the rungs.',
        ),
      include_settle: z
        .boolean()
        .default(true)
        .describe('Read the settle rung named in run.json (default true).'),
      timeout_ms: z
        .number()
        .int()
        .optional()
        .describe('Scan budget per rung (default scaled from its size).'),
    },
    async ({
      run_dir,
      paths,
      handles,
      segment,
      top,
      families,
      include_settle,
      timeout_ms,
    }) => {
      try {
        const started = Date.now();
        const t = await computeVerdictTable({
          run_dir,
          paths,
          handles,
          segment,
          top,
          families,
          include_settle,
          timeout_ms,
        });
        const {rows, labels} = t;
        const candidates = rows.filter(r => r.candidate).length;
        const text = [
          `## Verdict table (${labels.length} rungs: ${labels[0]} → ${labels[labels.length - 1]}${t.settleLabel != null ? `, settle \`${t.settleLabel}\`` : ', no settle rung'})`,
          '',
          VERDICT_RULE,
          `**${formatNumber(candidates)} leak candidate(s)** of ${formatNumber(rows.length)} rows (top ${formatNumber(top)} per kind by growth${t.settleLabel != null ? `, then up to ${formatNumber(wideExtra(top))} more per kind whose Shape is a leak candidate` : ''}). \`*\` before an owner: the shortest path crosses a dev edge, and this production path survives the cut. \`Validate\` is the leak gate \`memlab_validate_finding\` applies to one population (FAIL <class>: first reason, (+N) more); only a PASS row may be written up as a production leak or "unbounded". \`Bound\` is memlab_bound_evidence, read only on rows that pass the rest of the gate (— elsewhere); a bound fails the gate, and \`numbers not captured\` means the capture cannot show a cap or a delay.` +
            (t.settleLabel == null
              ? ` No settle rung${t.settleNote != null ? ` (${t.settleNote})` : ''}, so nothing is a candidate: survival is unknown.`
              : ''),
          ...(settleSkippedNote(t) != null
            ? ['', settleSkippedNote(t) as string]
            : []),
          ...(t.missingNote != null ? ['', t.missingNote] : []),
          '',
          verdictTable(rows),
          ...(cutNote(t.cut) != null ? ['', cutNote(t.cut) as string] : []),
          ...(t.populations != null && t.populations.size > 0
            ? ['', savedPopulationsNote(t.populations, t.lastPath)]
            : []),
          '',
          `_${((Date.now() - started) / 1000).toFixed(0)} s._`,
        ].join('\n');
        return structuredResult(text, {
          rule: VERDICT_RULE,
          rungs: labels,
          settle: t.settleLabel,
          rows: rows.map(r => ({
            ...verdictRowJson(r),
            population: t.populations?.get(r) ?? null,
          })),
          cut: t.cut ?? {},
        });
      } catch (error) {
        return errorResult(
          `memlab_verdict_table failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );
}

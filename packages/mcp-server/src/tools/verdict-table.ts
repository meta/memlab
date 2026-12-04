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
import path from 'path';
import {z} from 'zod';
import {annotatorFor, type FamilyAnnotator} from '../app-families.js';
import {
  artifactLabel,
  classifyArtifact,
  isEngineClass,
} from '../artifact-classes.js';
import {devRouteOf, shortestPathAvoidingDevEdges} from '../dev-edges.js';
import type {KnownFamily} from '../known-families.js';
import {
  growthShape,
  type GrowthShapeResult,
  isSettleLabel,
  lastDeltaCell,
  shapeCell,
} from '../ladder-shape.js';
import {resolveLadderInputs} from '../run-manifest.js';
import {
  armScanBudgetFor,
  resolveRungs,
  scaledTimeoutMs,
  withSnapshotAt,
} from '../snapshot-borrow.js';
import {classMapOf, readSidecarAsync} from '../snapshot-index.js';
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
import {
  type CollectionStat,
  censusCollections,
  reconcileModuleKeys,
} from './collection-diff.js';
import {
  extractElementTag,
  isDetachedDOMNode,
  isPinned,
} from './detached-dom.js';
import {rungCycles} from './eval-across.js';
import {chainRows, settleFor} from './pending-promises.js';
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
  'class' | 'collection' | 'detached' | 'pending' | 'listener';

interface RungCensus {
  classes: Map<string, {count: number; selfSize: number}>;
  collections: Map<string, CollectionStat>;
  detached: Census;
  listeners: Census;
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
  ownerKind: 'production' | 'production-dev-shortest' | 'dev-only' | 'unknown';
  artifact: string | null;
  family: KnownFamily | null;
  knownFamily: string | null;
  candidate: boolean;
  exampleId: number | null;
}

/** The rule printed above the table. */
export const VERDICT_RULE =
  '_Leak candidate (`yes`) = Shape `linear` with a non-zero last-interval Δ that is kept at settle, a production owner after the dev cut, no artifact class, and no known family that is bounded, transient or dev-only. Every other row is not a leak on this evidence; its columns say why._';

interface Candidate {
  kind: VerdictKind;
  key: string;
  label: string;
  driven: number[];
  settle: number | null;
  exampleId: number | null;
}

/** Keys of one kind that grew first → last, largest Δ first. */
function topKeys(
  keys: Iterable<string>,
  valueAt: (r: RungCensus, k: string) => number,
  rungs: readonly RungCensus[],
  top: number,
): Array<{key: string; driven: number[]}> {
  const out: Array<{key: string; driven: number[]; delta: number}> = [];
  for (const key of keys) {
    const driven = rungs.map(r => valueAt(r, key));
    const delta = driven[driven.length - 1] - driven[0];
    if (delta > 0) out.push({key, driven, delta});
  }
  out.sort((a, b) => b.delta - a.delta);
  return out.slice(0, top);
}

function candidatesOf(
  rungs: readonly RungCensus[],
  settle: RungCensus | null,
  top: number,
): Candidate[] {
  const last = rungs[rungs.length - 1];
  const out: Candidate[] = [];
  const union = <T>(pick: (r: RungCensus) => Map<string, T>) =>
    new Set(rungs.flatMap(r => [...pick(r).keys()]));

  // V8 machinery (code, feedback, maps) grows with every new code path and
  // would fill the class rows; it is not app memory.
  const appClasses = [...union(r => r.classes)].filter(k => {
    const {type, name} = splitClassKey(k);
    return !isEngineClass(name, type);
  });
  const classRows = topKeys(
    appClasses,
    (r, k) => r.classes.get(k)?.count ?? 0,
    rungs,
    top,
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
  for (const {key, driven} of topKeys(
    union(r => r.collections),
    (r, k) => r.collections.get(k)?.entries ?? 0,
    rungs,
    top,
  )) {
    const stat = last.collections.get(key);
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
  for (const {key, driven} of topKeys(
    union(r => r.detached.counts),
    (r, k) => r.detached.counts.get(k) ?? 0,
    rungs,
    top,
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
  for (const {key, driven} of topKeys(
    union(r => r.pending),
    (r, k) => r.pending.get(k)?.promises ?? 0,
    rungs,
    top,
  )) {
    const row = last.pending.get(key);
    out.push({
      kind: 'pending',
      key,
      label: row != null ? `${row.owner} ⟵ ${row.creator}` : key,
      driven,
      settle: settle != null ? (settle.pending.get(key)?.promises ?? 0) : null,
      exampleId: row?.root ?? null,
    });
  }
  for (const {key, driven} of topKeys(
    union(r => r.listeners.counts),
    (r, k) => r.listeners.counts.get(k) ?? 0,
    rungs,
    top,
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
  const k = classifyArtifact(name);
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
    const family = annotator?.match(...familyKeys(c)) ?? null;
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
      knownFamily:
        family != null ? (annotator?.note(...familyKeys(c)) ?? null) : null,
      candidate:
        shape.leakCandidate &&
        c.settle != null &&
        ownerKind !== 'dev-only' &&
        ownerKind !== 'unknown' &&
        artifact == null &&
        !familyRulesOut(family),
      exampleId: c.exampleId,
    };
  });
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
      '—',
      '—',
    ]),
    new Set([4, 5]),
  );
}

async function rungCensus(
  localPath: string,
  sizeMB: number,
  timeoutMs?: number,
): Promise<RungCensus> {
  armScanBudgetFor(scaledTimeoutMs(sizeMB, timeoutMs));
  const sidecar = await readSidecarAsync(localPath);
  return withSnapshotAt(localPath, snap => {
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
    return {
      classes:
        sidecar != null ? classMapOf(sidecar) : buildHistogram(snap).hist,
      collections: censusCollections(snap),
      detached: censusDetached(snap),
      listeners: censusListeners(snap),
      pending,
    };
  });
}

export function registerVerdictTable(server: McpServer): void {
  server.tool(
    'memlab_verdict_table',
    'One verdict row per candidate population of a ladder: the top growing classes (V8 engine classes left out), collections, detached DOM element types, pending-promise chains and listener groups (`top` of each kind, by growth). Each row has its counts per rung and at settle, the growth Shape, the last-interval Δ, the settle residual, the owner on the production path once every dev edge is cut (or dev-only), the artifact class, the known family and its verdict, and whether it is a leak candidate. `Validate` and `Bound` columns are placeholders. Also returned as JSON (`structuredContent.rows`). Pass `run_dir` (the settle rung is read from run.json) or `paths` (oldest first; a file named `*settle*` is the settle rung; resident handles work too).',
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
        const given = [...(paths ?? []), ...(handles ?? [])];
        let driven: string[];
        let settlePath: string | null = null;
        let settleNote: string | null = null;
        let cycles: Array<number | null> | null = null;
        if (run_dir != null && run_dir !== '') {
          const inputs = resolveLadderInputs({run_dir, segment});
          driven = inputs.paths;
          cycles =
            inputs.cyclesPerRung != null &&
            inputs.cyclesPerRung.length === driven.length
              ? inputs.cyclesPerRung
              : null;
          if (include_settle && inputs.manifest != null) {
            const s = settleFor(
              inputs.manifest,
              inputs.segment,
              inputs.segmentCount,
            );
            settlePath = s.path;
            settleNote = s.note;
          }
        } else {
          const settleIdx = given.findIndex(p =>
            isSettleLabel(path.basename(p)),
          );
          driven = given.filter((_, i) => i !== settleIdx);
          settlePath = settleIdx >= 0 ? given[settleIdx] : null;
          const named = rungCycles(driven);
          cycles = named.every(c => c != null) ? named : null;
        }
        if (driven.length < 2) {
          return errorResult(
            new Error(
              'memlab_verdict_table needs at least two driven rungs (`run_dir`, or `paths` oldest first).',
            ),
          );
        }
        const {rungs} = resolveRungs(
          settlePath != null ? [...driven, settlePath] : driven,
        );
        const drivenRungs = rungs.slice(0, driven.length);
        const settleRung =
          settlePath != null ? (rungs[driven.length] ?? null) : null;
        const censuses: RungCensus[] = [];
        for (const r of drivenRungs) {
          censuses.push(await rungCensus(r.localPath, r.sizeMB, timeout_ms));
        }
        const settleCensus =
          settleRung != null
            ? await rungCensus(
                settleRung.localPath,
                settleRung.sizeMB,
                timeout_ms,
              )
            : null;
        reconcileModuleKeys(
          [...censuses, ...(settleCensus != null ? [settleCensus] : [])].map(
            c => c.collections,
          ),
        );
        const cands = candidatesOf(censuses, settleCensus, top);
        const last = drivenRungs[drivenRungs.length - 1];
        armScanBudgetFor(scaledTimeoutMs(last.sizeMB, timeout_ms));
        const annotator = await annotatorFor({
          file: families,
          runDir: run_dir,
          paths: drivenRungs.map(r => r.localPath),
        });
        const rows = await withSnapshotAt(last.localPath, snap => {
          findExamples(snap, cands);
          return verdictRows(cands, cycles, snap, annotator);
        });
        const labels = drivenRungs.map(r => r.label.replace(/^.*\//, ''));
        const candidates = rows.filter(r => r.candidate).length;
        const text = [
          `## Verdict table (${labels.length} rungs: ${labels[0]} → ${labels[labels.length - 1]}${settleRung != null ? `, settle \`${settleRung.label.replace(/^.*\//, '')}\`` : ', no settle rung'})`,
          '',
          VERDICT_RULE,
          `**${formatNumber(candidates)} leak candidate(s)** of ${formatNumber(rows.length)} rows (top ${formatNumber(top)} per kind by growth). \`*\` before an owner: the shortest path crosses a dev edge, and this production path survives the cut. \`Validate\` and \`Bound\` are placeholders (—) that later versions fill.` +
            (settleRung == null
              ? ` No settle rung${settleNote != null ? ` (${settleNote})` : ''}, so nothing is a candidate: survival is unknown.`
              : ''),
          '',
          verdictTable(rows),
          '',
          `_${((Date.now() - started) / 1000).toFixed(0)} s._`,
        ].join('\n');
        return structuredResult(text, {
          rule: VERDICT_RULE,
          rungs: labels,
          settle: settleRung?.label ?? null,
          rows: rows.map(r => ({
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
            validate: null,
            bound: null,
            example_id: r.exampleId,
          })),
        });
      } catch (error) {
        return errorResult(
          `memlab_verdict_table failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );
}

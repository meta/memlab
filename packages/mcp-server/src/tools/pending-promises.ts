/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapNode} from '@memlab/core';
import memlabCore from '@memlab/core';
import fs from 'fs';
import path from 'path';
const {utils, NumericSet} = memlabCore;
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {
  annotatorFor,
  knownFamiliesLine,
  withKnownColumn,
} from '../app-families.js';
import {getSnapshot} from '../heap-state.js';
import {resolveRungs, withSnapshotAt} from '../snapshot-borrow.js';
import {
  loadRunManifest,
  settleRungForSegment,
  type LadderSegment,
  type RunManifest,
} from '../run-manifest.js';
import {snapshotExists} from '../snapshot-index.js';
import {settleVerdict, type SettleVerdict} from '../ladder-shape.js';
import {cachedPathLabeler} from '../heap-families.js';
import {
  isPendingPromise,
  pendingPromises,
  promiseChains,
  promiseReactions,
  reactionChain,
  reactionChainRoots,
  reactionHandlers,
  reactionNativeCost,
} from '../promise-chains.js';
import {ladderSegments} from '../run-manifest.js';
import {readArms} from './ab-compare.js';
import {whereOf} from './error-callsites.js';
import type {IHeapSnapshot} from '@memlab/core';
import {resolveLadderPaths} from './ladder.js';
import {linearFit} from './ladder-probe.js';
import {ownerLabel} from './async-census.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';

/**
 * The unsettled promises with the longest reaction chains, tracked by node id
 * across a ladder. Heap-snapshot ids are stable for one object within one V8
 * isolate, so the same promise can be read at every rung and its chain fitted
 * per cycle — the signature of a promise that never settles while every
 * interaction attaches another `.then`.
 */
function nativeCell(c: ReturnType<typeof reactionNativeCost>): string {
  if (c.attributions === 0) return '—';
  return (
    `${formatBytes(c.bytes)} (${formatNumber(c.attributions)} task-attribution` +
    (c.softNavContexts > 0
      ? `, ${formatNumber(c.softNavContexts)} soft-nav context(s)`
      : '') +
    ')'
  );
}

const NATIVE_NOTE =
  '_Native via reactions: Blink objects each `.then` keeps alive through its task-attribution record (`PromiseReaction → CppHeapExternal → blink::TaskAttributionInfoImpl → SoftNavigationContext`). They are on no JS retainer path, so a never-settling promise costs this much more per reaction. A `Promise.all` attaches one reaction to each input, so promises it spans can share these objects: do not sum the column. Check whether the promise ever settles in production before calling it a leak._';

/** The first `.then` handler of a promise: function and where it lives. */
function creatorOf(snapshot: IHeapSnapshot, promise: IHeapNode): string {
  const [fn] = reactionHandlers(promise, 1);
  if (fn == null) return '—';
  return `${fn.name || '(anonymous)'} — ${whereOf(snapshot, fn)}`;
}

/**
 * A table with a `Known family` column (and its note) when a row's text
 * cells match the app's known families.
 */
async function knownTable(
  rungPaths: readonly string[],
  headers: string[],
  rows: string[][],
  keysOf: (row: string[]) => string[],
  right?: Set<number>,
): Promise<string[]> {
  const annotator = await annotatorFor({paths: rungPaths});
  const known = withKnownColumn(
    headers,
    rows,
    rows.map(
      r => annotator?.note(...keysOf(r).map(k => k.replace(/`/g, ''))) ?? null,
    ),
  );
  return [
    markdownTable(known.headers, known.rows, right),
    ...(annotator != null && known.matched > 0
      ? ['', knownFamiliesLine(annotator, known.matched)]
      : []),
  ];
}

/**
 * Reactions per first-handler creator at every rung. A label, unlike a node
 * id, means the same thing in every rung and every isolate.
 */
async function creatorLadder(
  rungPaths: string[],
  axisIn: number[] | null,
  top: number,
  title: string,
  settle: Settle = NO_SETTLE,
): Promise<string[]> {
  if (rungPaths.length < 2) return [title, '', 'Need at least two rungs.'];
  type CreatorRow = {
    promises: number;
    reactions: number;
    chain: number;
    /** The chain walk stopped at its cap: `chain` is a floor. */
    chainCapped?: boolean;
  };
  const perRung: Array<Map<string, CreatorRow>> = [];
  const byCreator = (p: string) =>
    withSnapshotAt(p, snap => {
      const m = new Map<string, CreatorRow>();
      const nodes = new Map<string, IHeapNode[]>();
      for (const {node, reactions} of pendingPromises(snap)) {
        const c = creatorOf(snap, node);
        const row = m.get(c) ?? {promises: 0, reactions: 0, chain: 0};
        row.promises++;
        row.reactions += reactions;
        m.set(c, row);
        const list = nodes.get(c);
        if (list == null) nodes.set(c, [node]);
        else list.push(node);
      }
      // The union of every member's reaction chain, walked once per creator.
      for (const [c, list] of nodes) {
        const rc = reactionChain(list);
        const row = m.get(c) as CreatorRow;
        row.chain = rc.reactions;
        row.chainCapped = rc.truncated;
      }
      return m;
    });
  for (const p of rungPaths) perRung.push(await byCreator(p));
  const atSettle = settle.path != null ? await byCreator(settle.path) : null;
  const axis =
    axisIn != null && axisIn.length === rungPaths.length ? axisIn : null;
  const xs = axis ?? rungPaths.map((_, i) => i);
  const unit = axis != null ? 'cycle' : 'rung';
  const last = perRung[perRung.length - 1];
  const creators = [...last.entries()]
    .sort((a, b) => b[1].reactions - a[1].reactions)
    .slice(0, top)
    .map(([c]) => c);
  let growing = 0;
  let drainedGrowers = 0;
  const lengths: ChainLengthRow[] = [];
  const rows = creators.map(c => {
    const series = perRung.map(m => m.get(c)?.reactions ?? 0);
    const slope = linearFit(xs, series).slope;
    const settled = atSettle != null ? (atSettle.get(c)?.reactions ?? 0) : null;
    lengths.push({
      label: `\`${c}\``,
      series: perRung.map(m => m.get(c)?.chain ?? 0),
      settle: atSettle != null ? (atSettle.get(c)?.chain ?? 0) : null,
      settleCapped: atSettle?.get(c)?.chainCapped === true,
      settlePending: atSettle != null ? (atSettle.get(c)?.promises ?? 0) : null,
      settleShown: settled,
    });
    const verdict = settleVerdict(
      series[0],
      series[series.length - 1],
      settled,
    );
    // A positive slope alone counts a creator back at its baseline
    // (0 → 50 → 100 → 0) as one that holds its reactions.
    if (slope > 0 && series[series.length - 1] > series[0]) {
      if (verdict === 'DRAINED') drainedGrowers++;
      else growing++;
    }
    return [
      c,
      ...perRung.map(m =>
        withChain(
          m.get(c)?.reactions ?? 0,
          m.get(c)?.chain,
          m.get(c)?.chainCapped,
        ),
      ),
      ...(atSettle != null
        ? [
            withChain(
              settled ?? 0,
              atSettle.get(c)?.chain,
              atSettle.get(c)?.chainCapped,
            ),
          ]
        : []),
      `${slope >= 0 ? '+' : ''}${slope.toFixed(3)}`,
      ...(atSettle != null ? [verdict ?? '—'] : []),
      formatNumber(last.get(c)?.promises ?? 0),
    ];
  });
  const n = rungPaths.length;
  return [
    title,
    '',
    ...settleNoteLines(settle),
    ...(await knownTable(
      rungPaths,
      [
        'First handler (creator)',
        ...rungPaths.map((p, i) =>
          axis != null ? `c${xs[i]}` : p.replace(/^.*\//, ''),
        ),
        ...(atSettle != null ? ['settle'] : []),
        `Δ reactions/${unit}`,
        ...(atSettle != null ? ['At settle'] : []),
        'Promises (last rung)',
      ],
      rows,
      row => [row[0]],
      new Set(
        atSettle != null
          ? rungPaths.map((_, i) => i + 1).concat([n + 1, n + 2, n + 4])
          : rungPaths.map((_, i) => i + 1).concat([n + 1, n + 2]),
      ),
    )),
    '',
    growing > 0
      ? `**${growing} creator(s) gain reactions every ${unit}${atSettle != null ? ' and HOLD them at settle' : ''}.** Each row sums every pending promise whose first \`.then\` handler is that function; a never-settling promise that each interaction attaches to grows like this.`
      : '_No creator gains reactions across the ladder' +
        (drainedGrowers > 0 ? ' and keeps them at settle' : '') +
        '._',
    ...(drainedGrowers > 0
      ? [
          '',
          `**${drainedGrowers} creator(s) gained reactions while driven but DRAINED at settle** — in-flight work (requests, retries) that resolved once the app went idle, not a leak.`,
        ]
      : []),
    ...chainFlagLines(lengths, axis, rungPaths, settle),
    ...(atSettle != null ? ['', VERDICT_NOTE] : []),
    '',
    CHAIN_LENGTH_NOTE,
  ];
}

/** How many of a rung's longest chains an owner-path match looks through. */
const OWNER_MATCH_POOL = 200;

/** A rung's cell where two promises share the tracked one's owner path. */
const AMBIGUOUS = 'ambiguous';

/** An owner label specific enough to identify one promise across rungs. */
function matchableOwner(owner: string): boolean {
  return owner !== '(no retainer path)' && owner !== '(root)';
}

/**
 * The settle rung a ladder (or one segment of it) is read against: a local
 * path, or why there is none. A ladder that stops at its last driven rung
 * reads in-flight work as a pin: one round showed 32 -> 2,201 -> 2,201 ->
 * 2,201 pending promises, and the settle rung held 25.
 */
type Settle = {
  path: string | null;
  label: string | null;
  note: string | null;
  /** run.json `faults.window` (`[start, end)` cycles), when the round had one. */
  window?: [number, number] | null;
};

/** run.json `faults.window` of a round, or null. */
export function faultWindowOf(runDir: string): [number, number] | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
    ) as {faults?: {window?: unknown} | null};
    const w = raw.faults?.window;
    return Array.isArray(w) &&
      w.length === 2 &&
      w.every(x => typeof x === 'number' && Number.isFinite(x))
      ? [w[0] as number, w[1] as number]
      : null;
  } catch {
    return null;
  }
}

/** One row's reaction-chain length at each driven rung and at settle. */
export interface ChainLengthRow {
  label: string;
  series: Array<number | null>;
  settle: number | null;
  /** Pending promises of the row at settle (a single loop is 1). */
  settlePending: number | null;
  /** What the row's own cell counts at settle (reactions, or depth). */
  settleShown: number | null;
  /** The settle chain walk stopped at its cap: `settle` is a floor. */
  settleCapped?: boolean;
}

/**
 * The rung the chain lengths are compared against: the last one before the
 * fault window starts, else the first.
 */
export function chainBaselineIndex(
  axis: readonly number[] | null,
  window: readonly [number, number] | null | undefined,
): number {
  if (window == null || axis == null) return 0;
  let at = 0;
  axis.forEach((c, i) => {
    if (c <= window[0]) at = i;
  });
  return at;
}

/**
 * Rows still pending at settle with a longer reaction chain than at the
 * baseline rung, where the chain is more than twice what the row's own cell
 * counts: a loop a fault (or a stall) left waiting, whose queued steps a
 * count of roots or of the root's own reactions hides. A row whose own count
 * already shows the growth is the HELD line's, not this one's.
 */
/**
 * The settle chain against the baseline. A chain at the walk cap is a floor:
 * only a baseline at or above it cannot be compared; below it, the floor
 * still proves at least that much growth.
 */
function settleVsBaseline(
  settle: number,
  base: number,
  atCap: boolean,
  baselineLabel: string,
): string {
  if (!atCap) return `+${formatNumber(settle - base)} over ${baselineLabel}`;
  return base >= settle
    ? `at the walk cap, so not comparable with ${baselineLabel}`
    : `at least +${formatNumber(settle - base)} over ${baselineLabel}, the walk stopped at its cap`;
}

export function settleChainFlags(
  rows: readonly ChainLengthRow[],
  baselineIdx: number,
  baselineLabel: string,
  window: readonly [number, number] | null | undefined,
): string[] {
  // A settle chain at the walk cap is at least that long: at or above the
  // baseline it is flagged, since the two cannot be told apart.
  const hits = rows.filter(r => {
    const base = r.series[baselineIdx] ?? 0;
    return (
      r.settle != null &&
      r.settle > 0 &&
      (r.settle > base || (r.settleCapped === true && r.settle >= base)) &&
      r.settle > 2 * (r.settleShown ?? 0)
    );
  });
  if (hits.length === 0) return [];
  const why =
    window != null
      ? `after the fault window c${window[0]}–c${window[1]}`
      : 'after the driven cycles';
  return [
    `**${hits.length} root(s) still pending at settle with a reaction chain above ${baselineLabel}** — a loop left waiting ${why}, holding more queued reactions than before, behind a count that shows few of them:`,
    ...hits.map(r => {
      const base = r.series[baselineIdx] ?? 0;
      const single =
        r.settlePending === 1
          ? '; a single pending loop at settle'
          : r.settlePending != null
            ? `; ${formatNumber(r.settlePending)} promises pending at settle`
            : '';
      const s = r.settle as number;
      const atCap = r.settleCapped === true;
      return `- ${r.label}: chain ${r.series.map(v => (v == null ? '—' : formatNumber(v))).join(' → ')} → ${atCap ? '≥' : ''}${formatNumber(s)} at settle (${settleVsBaseline(s, base, atCap, baselineLabel)}; the row itself reads ${formatNumber(r.settleShown ?? 0)})${single}`;
    }),
  ];
}

/**
 * `N`, or `N (chain M)` when the reaction chain is longer than N; `≥M` when
 * the chain walk stopped at its cap.
 */
export function withChain(
  n: number,
  chain: number | null | undefined,
  capped = false,
): string {
  return chain != null && chain > n
    ? `${formatNumber(n)} (chain ${capped ? '≥' : ''}${formatNumber(chain)})`
    : formatNumber(n);
}

export function settleFor(
  manifest: RunManifest,
  segment: LadderSegment | null,
  segmentCount: number,
): Settle {
  const seg = settleRungForSegment(manifest, segment, segmentCount);
  if (seg.path == null) return {path: null, label: null, note: seg.note};
  if (!snapshotExists(seg.path)) {
    return {
      path: null,
      label: null,
      note: `the settle rung named in run.json (${seg.path}) is missing, so no row is adjudicated.`,
    };
  }
  // Through `resolveRungs`: a compressed settle rung only resolves there.
  const {rungs} = resolveRungs([seg.path]);
  if (rungs.length === 0) {
    return {
      path: null,
      label: null,
      note: `the settle rung ${seg.path} did not resolve, so no row is adjudicated.`,
    };
  }
  return {
    path: rungs[0].localPath,
    label: rungs[0].label.replace(/^.*\//, ''),
    note: null,
  };
}

const NO_SETTLE: Settle = {path: null, label: null, note: null};

const CHAIN_LENGTH_NOTE =
  "_`N (chain M)`: M reactions hang off the row's pending promises once the walk follows each reaction to the next pending promise — its derived promise, a capability, or a promise its handler keeps in scope (a retry step's next attempt). One root with one reaction can hold a long chain._";

/** The settle flag lines for a ladder's chain lengths, with a leading blank. */
function chainFlagLines(
  lengths: readonly ChainLengthRow[],
  axis: readonly number[] | null,
  rungPaths: readonly string[],
  settle: Settle,
): string[] {
  const at = chainBaselineIndex(axis, settle.window);
  const label =
    axis != null && axis[at] != null
      ? `c${axis[at]}`
      : (rungPaths[at]?.replace(/^.*\//, '') ?? 'the first rung');
  const lines = settleChainFlags(lengths, at, label, settle.window);
  return lines.length > 0 ? ['', ...lines] : [];
}

function settleNoteLines(settle: Settle): string[] {
  return settle.note != null ? [`> ⚠️ **Settle:** ${settle.note}`, ''] : [];
}

const VERDICT_NOTE =
  '_**At settle**: `HELD` = more than a tenth of the growth was still pending after idle + GC; `DRAINED` = it settled (in-flight work, not a leak). Only a HELD grower is a leak candidate._';

/** One chain's row key and size, as a ladder reads it across rungs. */
interface ChainRow {
  owner: string;
  creator: string;
  chains: number;
  depth: number;
  promises: number;
  retained: number;
  root: number;
  /** Reactions on the reaction chain of every chain with this key. */
  length: number;
  /** A chain walk stopped at its cap: `length` is a floor. */
  lengthCapped?: boolean;
}

function chainKey(owner: string, creator: string): string {
  return `${owner} ⟵ ${creator}`;
}

/**
 * The pending promises of every chain whose `chainRows` key is in `keys`,
 * by key.
 */
export function chainMemberIds(
  snapshot: IHeapSnapshot,
  keys: ReadonlySet<string>,
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (keys.size === 0) return out;
  const labeler = cachedPathLabeler(snapshot);
  for (const c of promiseChains(snapshot)) {
    const key = chainKey(labeler.labelOf(c.root), creatorOf(snapshot, c.head));
    if (!keys.has(key)) continue;
    const ids = out.get(key) ?? [];
    for (const id of c.memberIds) ids.push(id);
    out.set(key, ids);
  }
  return out;
}

/**
 * Chains by `<root owner> ⟵ <head creator>`: the root promise's owner path
 * label (what the app holds) and the first `.then` handler of the head (what
 * is waiting). Both mean the same thing in every rung and isolate.
 */
export function chainRows(snapshot: IHeapSnapshot): Map<string, ChainRow> {
  const labeler = cachedPathLabeler(snapshot);
  const out = new Map<string, ChainRow>();
  const walked = new Map<string, Set<number>>();
  for (const c of promiseChains(snapshot)) {
    const owner = labeler.labelOf(c.root);
    const creator = creatorOf(snapshot, c.head);
    const key = chainKey(owner, creator);
    const ids = new NumericSet();
    for (const id of c.memberIds) ids.add(id);
    const retained = utils.aggregateDominatorMetrics(
      ids,
      snapshot,
      () => true,
      (n: IHeapNode) => n.retainedSize,
    );
    const visited = walked.get(key) ?? new Set<number>();
    walked.set(key, visited);
    const members: IHeapNode[] = [];
    for (const id of c.memberIds) {
      const n = snapshot.getNodeById(id);
      if (n != null) members.push(n);
    }
    const walk = reactionChain(members, {visited});
    const length = walk.reactions;
    const row = out.get(key);
    if (row == null) {
      out.set(key, {
        owner,
        creator,
        chains: 1,
        depth: c.depth,
        promises: c.promises,
        retained,
        root: c.root.id,
        length,
        lengthCapped: walk.truncated,
      });
    } else {
      row.chains++;
      row.promises += c.promises;
      row.retained += retained;
      row.length += length;
      if (walk.truncated) row.lengthCapped = true;
      if (c.depth > row.depth) {
        row.depth = c.depth;
        row.root = c.root.id;
      }
    }
  }
  return out;
}

const CHAIN_NOTE =
  "_A chain is pending promises linked because one settles when another does: a reaction's derived promise (what `.then` returns) or the promise its resolving functions settle (a promise resolved with another promise). **Depth** is the longest such path in promises. A depth that grows by one per turn of some loop and is still there at settle is the recursive `step().then(() => step())` retry/poll anti-pattern: each turn returns a new pending promise the previous one waits on, so the first one never settles. Every link has one reaction, so a ranking by reactions per promise does not see it._";

function chainCell(r: ChainRow | undefined): string {
  return r == null ? '—' : withChain(r.depth, r.length, r.lengthCapped);
}

/**
 * Whether a chain row grows across the driven rungs, in depth or in length
 * (a root whose depth stays 2 while its chain goes 6 → 102 → 174 → 225
 * grows), and whether it drained at settle: only when every measure that grew
 * drained. A depth back at its baseline beside a chain length still held is
 * a held chain, named by its length (`byDepth` false).
 */
export function chainGrowth(
  xs: readonly number[],
  depths: readonly number[],
  settledDepth: number | null,
  lengths: readonly number[],
  settledLength: number | null,
): {grows: boolean; drained: boolean; byDepth: boolean} {
  const grew = (v: readonly number[]): boolean =>
    v[v.length - 1] > v[0] && linearFit([...xs], [...v]).slope > 0;
  const drainedOf = (v: readonly number[], at: number | null): boolean =>
    settleVerdict(v[0], v[v.length - 1], at) === 'DRAINED';
  const depthGrows = grew(depths);
  const lengthGrows = grew(lengths);
  const depthDrained = drainedOf(depths, settledDepth);
  const lengthDrained = drainedOf(lengths, settledLength);
  return {
    grows: depthGrows || lengthGrows,
    drained: (!depthGrows || depthDrained) && (!lengthGrows || lengthDrained),
    byDepth: depthGrows && !(depthDrained && lengthGrows),
  };
}

/** Chain depth per `<owner> ⟵ <creator>` at every rung, with settle. */
async function chainLadder(
  rungPaths: string[],
  axisIn: number[] | null,
  top: number,
  title: string,
  settle: Settle = NO_SETTLE,
): Promise<string[]> {
  if (rungPaths.length < 2) return [title, '', 'Need at least two rungs.'];
  const perRung: Array<Map<string, ChainRow>> = [];
  for (const p of rungPaths) perRung.push(await withSnapshotAt(p, chainRows));
  const atSettle =
    settle.path != null ? await withSnapshotAt(settle.path, chainRows) : null;
  const axis =
    axisIn != null && axisIn.length === rungPaths.length ? axisIn : null;
  const xs = axis ?? rungPaths.map((_, i) => i);
  const unit = axis != null ? 'cycle' : 'rung';
  const last = perRung[perRung.length - 1];
  const keys = [...last.entries()]
    .sort((a, b) => b[1].depth - a[1].depth || b[1].promises - a[1].promises)
    .slice(0, top)
    .map(([k]) => k);
  let growing = 0;
  let drained = 0;
  const flagged: string[] = [];
  const lengths: ChainLengthRow[] = [];
  const rows = keys.map(k => {
    const r = last.get(k) as ChainRow;
    lengths.push({
      label: `\`${r.owner}\` ⟵ ${r.creator}`,
      series: perRung.map(m => m.get(k)?.length ?? null),
      settle: atSettle != null ? (atSettle.get(k)?.length ?? 0) : null,
      settlePending: atSettle != null ? (atSettle.get(k)?.promises ?? 0) : null,
      settleShown: atSettle != null ? (atSettle.get(k)?.depth ?? 0) : null,
      settleCapped: atSettle?.get(k)?.lengthCapped === true,
    });
    const series = perRung.map(m => m.get(k)?.depth ?? 0);
    const slope = linearFit(xs, series).slope;
    const settled = atSettle != null ? (atSettle.get(k)?.depth ?? 0) : null;
    const verdict = settleVerdict(
      series[0],
      series[series.length - 1],
      settled,
    );
    const lens = perRung.map(m => m.get(k)?.length ?? 0);
    const settledLen = atSettle != null ? (atSettle.get(k)?.length ?? 0) : null;
    const growth = chainGrowth(xs, series, settled, lens, settledLen);
    if (growth.grows && growth.drained) drained++;
    else if (growth.grows) {
      growing++;
      flagged.push(
        `\`${r.owner}\` ⟵ ${r.creator}: ` +
          (growth.byDepth
            ? `depth ${series.map(formatNumber).join(' → ')}` +
              (settled != null ? ` → ${formatNumber(settled)} at settle` : '')
            : `chain length ${lens.map(formatNumber).join(' → ')}` +
              (settledLen != null
                ? ` → ${formatNumber(settledLen)} at settle`
                : '') +
              ` (depth ${formatNumber(series[series.length - 1])})`) +
          ` (root @${r.root})`,
      );
    }
    return [
      `\`${r.owner}\``,
      r.creator,
      ...perRung.map(m => chainCell(m.get(k))),
      ...(atSettle != null ? [chainCell(atSettle.get(k))] : []),
      `${slope >= 0 ? '+' : ''}${slope.toFixed(3)}`,
      ...(atSettle != null ? [verdict ?? '—'] : []),
      formatNumber(r.promises),
      formatBytes(r.retained),
    ];
  });
  if (rows.length === 0) {
    return [
      title,
      '',
      ...settleNoteLines(settle),
      'No chain of linked pending promises on the last rung.',
    ];
  }
  const n = rungPaths.length;
  const s = atSettle != null ? 1 : 0;
  return [
    title,
    '',
    ...settleNoteLines(settle),
    ...(await knownTable(
      rungPaths,
      [
        'Root owner',
        'Head creator (first handler)',
        ...rungPaths.map((p, i) =>
          axis != null ? `c${xs[i]}` : p.replace(/^.*\//, ''),
        ),
        ...(atSettle != null ? ['settle'] : []),
        `Δ depth/${unit}`,
        ...(atSettle != null ? ['At settle'] : []),
        'Promises (last rung)',
        'Retained (last rung)',
      ],
      rows,
      row => [row[0], row[1]],
      new Set(
        Array.from({length: n + s + 1}, (_, i) => i + 2).concat([
          n + 2 * s + 3,
          n + 2 * s + 4,
        ]),
      ),
    )),
    '',
    growing > 0
      ? `**${growing} chain(s) grow every ${unit} in depth or length${atSettle != null ? ' and survive settle' : ''}** — the recursive retry/poll loop signature:\n${flagged.map(f => `- ${f}`).join('\n')}`
      : '_No chain grows in depth or length across the ladder' +
        (drained > 0 ? ' and survives settle' : '') +
        '._',
    ...(drained > 0
      ? [
          '',
          `**${drained} chain(s) grew while driven but DRAINED at settle** — in-flight work, not a leak.`,
        ]
      : []),
    ...chainFlagLines(lengths, axis, rungPaths, settle),
    '',
    CHAIN_NOTE,
    '',
    CHAIN_LENGTH_NOTE,
    ...(atSettle != null ? ['', VERDICT_NOTE] : []),
  ];
}

/** The loaded snapshot's deepest chains. */
function chainTable(snapshot: IHeapSnapshot, top: number): string[] {
  const rows = [...chainRows(snapshot).values()]
    .sort((a, b) => b.depth - a.depth || b.promises - a.promises)
    .slice(0, top);
  if (rows.length === 0) {
    return ['No chain of linked pending promises in this snapshot.'];
  }
  return [
    markdownTable(
      [
        'Root owner',
        'Head creator (first handler)',
        'Depth',
        'Reaction chain',
        'Chains',
        'Promises',
        'Retained',
        'Root',
      ],
      rows.map(r => [
        `\`${r.owner}\``,
        r.creator,
        formatNumber(r.depth),
        formatNumber(r.length),
        formatNumber(r.chains),
        formatNumber(r.promises),
        formatBytes(r.retained),
        `@${r.root}`,
      ]),
      new Set([2, 3, 4, 5, 6]),
    ),
    '',
    CHAIN_NOTE,
    '',
    '_Pass `run_dir` to see whether a chain deepens per cycle and survives settle._',
  ];
}

export function registerPendingPromises(server: McpServer): void {
  server.tool(
    'memlab_pending_promises',
    'Unsettled Promises ranked by REACTION-CHAIN length, with retained size, the native (Blink task-attribution / soft-navigation) memory their reactions keep alive, and the production owner path. One promise that never settles keeps every `.then` callback attached to it, so the leak is a long chain on ONE promise — invisible to a count of unsettled promises. ' +
      'With `run_dir` (or `paths`) it takes the top promises on the last rung and reads each one at every rung, by node id or else by owner path: "+N reactions/cycle on one promise" is a promise that never settles while every interaction attaches to it. With `run_dir`, the round\'s settle rung is read too and each grower is marked HELD or DRAINED at settle. Without either it ranks the loaded snapshot. ' +
      "Every view also reads the REACTION CHAIN of each root (the reactions reached by walking reaction → derived promise / capability / a promise its handler keeps in scope → that promise's reactions): a cell reads `1 (chain 2,232)` when one reaction hides a long chain, and a root still pending at settle with a longer chain than at the baseline rung (the last before run.json `faults.window`, else the first) is flagged — a retry or poll loop a fault left waiting.",
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          'A leak-hunt run directory: track the top promises across its rungs.',
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe('Ordered snapshot paths, oldest first, instead of run_dir.'),
      top: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(10)
        .describe('How many promises to report (default 10).'),
      group_by: z
        .enum(['promise', 'creator', 'chain'])
        .optional()
        .default('promise')
        .describe(
          'With `run_dir` / `paths`: "promise" (default) tracks the top promises by id or owner path; "creator" sums every pending promise\'s reactions per first `.then` handler (function and module), which is stable across rungs and isolates. "chain" (also on the loaded snapshot) collapses linked pending promises — a reaction\'s derived promise, or the promise its resolving functions settle — into chains, keyed by the root promise\'s owner path and the head\'s first handler, with depth, promises and retained size per rung; a chain that deepens across rungs and survives settle is flagged (the recursive `step().then(() => step())` retry/poll loop).',
        ),
      include_settle: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'With `run_dir`: when the round captured a settle rung (idle + forced GC after the last driven rung), add it as a final column and mark every grown row `HELD` (still pending after idle) or `DRAINED` (it settled: in-flight work, not a leak). A split run reads each segment against its own settle rung. Costs one extra rung load; set false to skip it.',
        ),
    },
    async ({run_dir, paths, top, group_by, include_settle}) => {
      try {
        if (run_dir == null && (paths == null || paths.length === 0)) {
          const snapshot = getSnapshot();
          if (group_by === 'chain') {
            return toolResult(
              [
                '## Pending promise chains',
                '',
                ...chainTable(snapshot, top),
              ].join('\n'),
            );
          }
          const all = pendingPromises(snapshot);
          const rows = all
            .slice(0, top)
            .map(({node, reactions}) => [
              `@${node.id}`,
              formatNumber(reactions),
              formatBytes(node.retainedSize),
              nativeCell(reactionNativeCost(node)),
              ownerLabel(snapshot, node),
            ]);
          return toolResult(
            [
              `## Unsettled promises — ${formatNumber(all.length)} pending`,
              '',
              markdownTable(
                [
                  'Promise',
                  'Reactions',
                  'Retained',
                  'Native via reactions',
                  'Owner (production path tail)',
                ],
                rows,
                new Set([1, 2]),
              ),
              '',
              NATIVE_NOTE,
              '',
              '_Pass `run_dir` to see whether a chain grows per cycle._',
            ].join('\n'),
          );
        }

        let rungPaths: string[];
        let axis: number[] | null = null;
        let segments: Array<{
          paths: string[];
          axis: number[];
          title: string;
          settle: Settle;
        }> | null = null;
        let settle: Settle = NO_SETTLE;
        if (run_dir != null) {
          const manifest = loadRunManifest(run_dir);
          rungPaths = manifest.paths;
          axis = manifest.cyclesPerRung;
          const segs = ladderSegments(manifest);
          const window = faultWindowOf(run_dir);
          if (include_settle !== false && segs.length <= 1) {
            settle = {...settleFor(manifest, null, 1), window};
          }
          // A reload splits the run into isolates (an A/B round's arms): each
          // is tracked on its own, over its own cycles.
          if (segs.length > 1) {
            let arms: Array<{name: string; paths: string[]}> = [];
            try {
              arms = readArms(run_dir);
            } catch {
              arms = [];
            }
            // By file name: run.json may record a rung relative to the round
            // while the manifest resolves it.
            const base = (p: string) => p.replace(/^.*\//, '');
            segments = segs.map(seg => {
              const arm = arms.find(a =>
                a.paths.some(p => base(p) === base(seg.paths[0])),
              );
              return {
                paths: seg.paths,
                axis: seg.cyclesPerRung,
                title: `### Segment ${seg.index}${arm != null ? ` (${arm.name.toUpperCase()} arm)` : ''}: rungs ${seg.firstRung}-${seg.lastRung}`,
                settle:
                  include_settle !== false
                    ? {...settleFor(manifest, seg, segs.length), window}
                    : NO_SETTLE,
              };
            });
          }
        } else {
          rungPaths = resolveLadderPaths(paths as string[]).paths;
        }
        if (segments == null && rungPaths.length < 2) {
          return errorResult(new Error('Need at least two rungs.'));
        }
        const run =
          group_by === 'creator'
            ? creatorLadder
            : group_by === 'chain'
              ? chainLadder
              : promiseLadder;
        if (segments != null) {
          const out: string[] = [
            `## Unsettled promises: ${segments.length} isolate segments`,
            '',
            '_The page reloaded mid-run, so each segment is a different V8 isolate and is read on its own._',
          ];
          for (const seg of segments) {
            out.push(
              '',
              ...(await run(seg.paths, seg.axis, top, seg.title, seg.settle)),
            );
          }
          return toolResult(out.join('\n'));
        }
        return toolResult(
          (
            await run(
              rungPaths,
              axis,
              top,
              `## Unsettled promises across ${rungPaths.length} rungs`,
              settle,
            )
          ).join('\n'),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

async function promiseLadder(
  rungPaths: string[],
  axisIn: number[] | null,
  top: number,
  title: string,
  settle: Settle = NO_SETTLE,
): Promise<string[]> {
  let axis = axisIn;
  if (rungPaths.length < 2) {
    return [title, '', 'Need at least two rungs.'];
  }
  type Chain = {
    count: number;
    capped: boolean;
    byOwner?: boolean;
    /** Reactions on its whole reaction chain. */
    chain: number;
    /** The chain walk stopped at its cap: `chain` is a floor. */
    chainCapped: boolean;
  };
  type Cell = Chain | null | typeof AMBIGUOUS;
  const chainOf = (node: IHeapNode): Chain => {
    const {count, truncated} = promiseReactions(node);
    const rc = reactionChain([node]);
    return {
      count,
      capped: truncated,
      chain: rc.reactions,
      chainCapped: rc.truncated,
    };
  };
  // The last rung picks the promises to track, and the same load gives
  // its own column and pending total. A root whose reaction chain is long
  // is tracked even when it holds a single reaction itself.
  const last = rungPaths[rungPaths.length - 1];
  const {tracked, lastCounts, lastTotal} = await withSnapshotAt(last, snap => {
    const pending = pendingPromises(snap);
    const roots = new Map(
      reactionChainRoots(snap).map(r => [r.node.id, r.chain]),
    );
    const rank = (p: {node: IHeapNode; reactions: number}) =>
      Math.max(p.reactions, roots.get(p.node.id) ?? 0);
    const head = [...pending]
      .sort((a, b) => rank(b) - rank(a) || b.reactions - a.reactions)
      .slice(0, top);
    return {
      tracked: head.map(({node}) => ({
        id: node.id,
        owner: ownerLabel(snap, node),
        creator: creatorOf(snap, node),
        retained: node.retainedSize,
        native: nativeCell(reactionNativeCost(node)),
      })),
      lastCounts: head.map(({node}) => chainOf(node)),
      lastTotal: pending.length,
    };
  });
  if (tracked.length === 0) {
    return [title, '', 'No unsettled promise on the last rung.'];
  }
  // An owner path shared by two tracked promises cannot tell them apart.
  const trackedPerOwner = new Map<string, number>();
  for (const t of tracked) {
    trackedPerOwner.set(t.owner, (trackedPerOwner.get(t.owner) ?? 0) + 1);
  }
  const perRung: Array<Array<Cell>> = [];
  const pendingTotals: number[] = [];
  const lookupAt = (p: string) =>
    withSnapshotAt(p, snap => {
      // By id first: no walk. A promise that exists but has settled
      // reads 0, not "absent".
      const out: Array<Cell> = tracked.map(t => {
        const node = snap.getNodeById(t.id);
        return node != null && node.type === 'object' && node.name === 'Promise'
          ? chainOf(node)
          : null;
      });
      // Ids are not stable across rungs, so a promise the id misses is
      // looked for by its owner path among this rung's longest chains.
      // Without this, a promise that grew all ladder long read absent
      // on every rung but the last.
      // A match needs the owner path to name one promise on both sides:
      // with two candidates either could be the tracked one, and the
      // cell reads `?` rather than another promise's chain.
      if (out.some(c => c == null)) {
        const byId = new Set(
          tracked.filter((_, i) => out[i] != null).map(t => t.id),
        );
        const byOwner = new Map<string, IHeapNode[]>();
        for (const {node} of pendingPromises(snap).slice(0, OWNER_MATCH_POOL)) {
          if (byId.has(node.id)) continue;
          const owner = ownerLabel(snap, node);
          const nodes = byOwner.get(owner);
          if (nodes == null) byOwner.set(owner, [node]);
          else nodes.push(node);
        }
        tracked.forEach((t, i) => {
          if (out[i] != null || !matchableOwner(t.owner)) return;
          const nodes = byOwner.get(t.owner);
          if (nodes == null) return;
          if (nodes.length > 1 || (trackedPerOwner.get(t.owner) ?? 0) > 1) {
            out[i] = AMBIGUOUS;
            return;
          }
          out[i] = {...chainOf(nodes[0]), byOwner: true};
        });
      }
      let n = 0;
      snap.nodes.forEach(node => {
        if (isPendingPromise(node)) n++;
      });
      return {counts: out, total: n};
    });
  for (const p of rungPaths.slice(0, -1)) {
    const {counts, total} = await lookupAt(p);
    perRung.push(counts);
    pendingTotals.push(total);
  }
  perRung.push(lastCounts);
  pendingTotals.push(lastTotal);
  // The settle rung is read like any other rung (by id, then owner path) but
  // stays out of the rate: it is a verdict on the growth, not a point on it.
  const atSettle = settle.path != null ? await lookupAt(settle.path) : null;
  // An axis that does not match the rungs is dropped, so the rate is
  // labeled per rung rather than mislabeled per cycle.
  if (axis != null && axis.length !== rungPaths.length) axis = null;
  const xs = axis ?? rungPaths.map((_, i) => i);
  const unit = axis != null ? 'cycle' : 'rung';
  // Raw slopes, so the "growing" count does not re-read a rounded cell.
  const slopes: Array<number | null> = [];
  const verdicts: Array<SettleVerdict | null> = [];
  let atCap = 0;
  const cellText = (c: Cell): string =>
    c == null
      ? '—'
      : c === AMBIGUOUS
        ? '?'
        : `${c.capped ? '≥' : ''}${withChain(c.count, c.chain, c.chainCapped)}${c.byOwner === true ? '*' : ''}`;
  const lengths: ChainLengthRow[] = [];
  const rows = tracked.map((t, ti) => {
    const cells = perRung.map(r => r[ti]);
    const chains = cells.map(c => (c === AMBIGUOUS ? null : c));
    const settleChain = atSettle?.counts[ti];
    lengths.push({
      label: `@${t.id} (${t.creator})`,
      series: chains.map(c => c?.chain ?? null),
      settle:
        atSettle == null || settleChain === AMBIGUOUS
          ? null
          : (settleChain?.chain ?? 0),
      settlePending:
        atSettle == null || settleChain === AMBIGUOUS
          ? null
          : settleChain != null && settleChain.count > 0
            ? 1
            : 0,
      settleShown:
        atSettle == null || settleChain === AMBIGUOUS
          ? null
          : (settleChain?.count ?? 0),
      settleCapped:
        settleChain != null &&
        settleChain !== AMBIGUOUS &&
        settleChain.chainCapped,
    });
    const series = chains.map(c => c?.count ?? null);
    // A chain at the walk cap is at least that long, so its flat
    // series says nothing about growth.
    const capped = chains.some(c => c?.capped === true);
    const present = series
      .map((v, i) => ({v, x: xs[i]}))
      .filter((p): p is {v: number; x: number} => p.v != null);
    const slope =
      present.length >= 2 && new Set(present.map(p => p.x)).size >= 2
        ? linearFit(
            present.map(p => p.x),
            present.map(p => p.v),
          ).slope
        : null;
    // Its growth is unknown, so it is reported apart from the growers.
    if (capped) atCap++;
    slopes.push(capped ? null : slope);
    // Absent at settle = settled and collected (0 reactions); an ambiguous
    // cell has no verdict. Absent at the first rung = not created yet.
    const settleCell = atSettle?.counts[ti];
    const verdict =
      atSettle == null || settleCell === AMBIGUOUS
        ? null
        : settleVerdict(
            series[0] ?? 0,
            series[series.length - 1],
            settleCell?.count ?? 0,
          );
    verdicts.push(verdict);
    return [
      `@${t.id}`,
      ...cells.map(cellText),
      ...(atSettle != null ? [cellText(settleCell ?? null)] : []),
      capped
        ? '? (at cap)'
        : slope == null
          ? '—'
          : `${slope >= 0 ? '+' : ''}${slope.toFixed(3)}`,
      ...(atSettle != null ? [verdict ?? '—'] : []),
      formatBytes(t.retained),
      t.native,
      t.creator,
      t.owner,
    ];
  });
  const isGrower = (i: number) => {
    const sl = slopes[i];
    return sl != null && sl > 0;
  };
  const growing = slopes.filter(
    (_, i) => isGrower(i) && verdicts[i] !== 'DRAINED',
  ).length;
  const drainedGrowers = slopes.filter(
    (_, i) => isGrower(i) && verdicts[i] === 'DRAINED',
  ).length;
  const firstTotal = pendingTotals[0];
  const totalVerdict =
    atSettle != null
      ? settleVerdict(firstTotal, lastTotal, atSettle.total)
      : null;
  const totalsLine =
    `Pending promises per rung: ${pendingTotals.map(formatNumber).join(' → ')}` +
    (atSettle != null
      ? ` → **${formatNumber(atSettle.total)} at settle** (\`${settle.label}\`)${totalVerdict != null ? ` → **${totalVerdict}**` : ''}`
      : '') +
    '.';
  const drainedLine =
    atSettle != null && lastTotal > firstTotal
      ? atSettle.total <= firstTotal
        ? `**DRAINED at settle — not a leak:** pending promises grew ${formatNumber(firstTotal)} → ${formatNumber(lastTotal)} over the driven ladder and the settle rung holds ${formatNumber(atSettle.total)} (at or under the first rung). They were in-flight work that resolved once the app went idle.`
        : totalVerdict === 'DRAINED'
          ? `**Mostly DRAINED at settle:** pending promises grew ${formatNumber(firstTotal)} → ${formatNumber(lastTotal)} and the settle rung holds ${formatNumber(atSettle.total)}; only the ${formatNumber(atSettle.total - firstTotal)} above the first rung can be retention.`
          : null
      : null;
  return [
    title,
    '',
    ...settleNoteLines(settle),
    totalsLine,
    '',
    ...(drainedLine != null ? [drainedLine, ''] : []),
    ...(await knownTable(
      rungPaths,
      [
        'Promise',
        ...rungPaths.map((p, i) =>
          axis != null ? `c${xs[i]}` : p.replace(/^.*\//, ''),
        ),
        ...(atSettle != null ? ['settle'] : []),
        `Δ reactions/${unit}`,
        ...(atSettle != null ? ['At settle'] : []),
        'Retained',
        'Native via reactions (last rung)',
        'First handler',
        'Owner (production path tail)',
      ],
      rows,
      row => row.slice(-2),
    )),
    '',
    growing > 0
      ? `**${growing} promise(s) gain reactions every ${unit}${atSettle != null ? ' and HOLD them at settle' : ''}.** A promise that never settles while each interaction attaches a \`.then\` grows exactly like this; find what should resolve or reject it (a load that can fail without rejecting, a missing timeout).`
      : '_No tracked promise gains reactions across the ladder' +
        (drainedGrowers > 0 ? ' and keeps them at settle' : '') +
        '._',
    ...(drainedGrowers > 0
      ? [
          '',
          `**${drainedGrowers} promise(s) gained reactions while driven but DRAINED at settle** — in-flight work that settled once the app went idle, not a leak.`,
        ]
      : []),
    ...chainFlagLines(lengths, axis, rungPaths, settle),
    ...(atSettle != null ? ['', VERDICT_NOTE] : []),
    '',
    CHAIN_LENGTH_NOTE,
    ...(atCap > 0
      ? [
          '',
          `**${atCap} promise(s) hold a chain at the walk cap** — at least that many reactions on one promise, growth unknown. Treat each as a leak until \`helpers.promiseReactions(id)\` says otherwise.`,
        ]
      : []),
    '',
    NATIVE_NOTE,
    '',
    '_`—` = no promise with that id or owner path at that rung (created later, or settled and collected). `N*` = matched by owner path, because node ids change between rungs. `?` = more than one promise has that owner path at that rung, so none is matched. `≥N` = the chain walk stopped at its cap._',
  ];
}

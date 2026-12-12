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
  annotatorFor,
  knownFamiliesLine,
  withKnownColumn,
} from '../app-families.js';
import {moduleHeadOf, RAW_PATH_DESCRIPTION} from '../module-labels.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {ladderShape, settleVerdict, shapeWithSettle} from '../ladder-shape.js';
import {snapshotExists} from '../snapshot-index.js';
import {normalizeClassName} from '../snapshot-index.js';
import {z} from 'zod';
import {jsonFormatParam} from '../terse-output.js';
import {isDetachedElementName} from '../dom-names.js';
import {getFilePath, getSnapshot, getSnapshotEnv} from '../heap-state.js';
import {noteSnapshotRead} from '../read-scope.js';
import type {IHeapNode, IHeapEdge, IHeapSnapshot} from '@memlab/core';
import {
  queryNodes,
  formatQueryNodesResult,
  formatBytes,
  formatNumber,
  isNodeWorthInspecting,
  markdownTable,
  truncateNodeName,
  clampLabel,
  errorResult,
  toolResult,
  boundedDominatorRetainedSize,
  heldByLabel,
} from '../utils.js';
import memlabCore from '@memlab/core';
import type {ModuleProvenance} from '../dev-modules.js';
import {
  DEV_ONLY_FOOTNOTE,
  GATED_FOOTNOTE,
  moduleProvenanceOf,
  provenanceCell,
} from '../dev-modules.js';
import {
  resolveRungs,
  withSnapshotAt,
  armScanBudgetFor,
  scaledTimeoutMs,
} from '../snapshot-borrow.js';
import {
  describeSegmentSelection,
  resolveLadderInputs,
  segmentEachArg,
  settleRungForSegment,
} from '../run-manifest.js';
import {
  formatDevRoute,
  formatProductionPath,
  shortestPathAvoidingDevEdges,
} from '../dev-edges.js';
import {getRegisteredTool} from '../tool-registry.js';
import {fixPatternPointer, pathFixPattern} from '../fix-knowledge.js';
import {cachedModuleScopes, sourceOfNode} from './module-attribution.js';
import {
  beginAnalysisBudget,
  partialReserveMs,
  phaseBudget,
  ScanTimeoutError,
} from '../analysis-budget.js';
const {NumericSet} = memlabCore;

/**
 * Detached population per rung, with the per-class breakdown of what grew.
 *
 * A single census answers "how many are detached", which is a working-set
 * number; the ladder answers "how many per interaction", which is the leak.
 * Assembling the second from the first meant N calls and a hand-diff, on the
 * detector most likely to be carrying the finding.
 */
type GroupBy = 'element' | 'retainer' | 'testid' | 'dominator';

/**
 * What identifies an owner in ANOTHER capture of the same page. Node ids do
 * not: one round's rungs renumbered every object between captures. A scope
 * context is named by the closures over it, since all contexts share one
 * class name.
 */
function stableOwnerLabel(owner: IHeapNode | null): string {
  if (owner == null) return '(no single owner)';
  if (owner.name.startsWith('system / Context')) {
    // Every closure over it, sorted: referrer order differs between captures.
    const fns = new Set<string>();
    owner.forEachReferrer(edge => {
      if (
        edge.name_or_index === 'context' &&
        edge.fromNode.type === 'closure' &&
        edge.fromNode.name !== ''
      ) {
        fns.add(edge.fromNode.name);
      }
    });
    if (fns.size > 0) return `scope of ${[...fns].sort().join(', ')}`;
  }
  return normalizeClassName(owner.name);
}

/** The node's shortest path from a GC root, root first, as path steps. */
function shortestPathSteps(
  node: IHeapNode,
): Array<{node: IHeapNode; edgeName: string}> {
  const up: Array<{node: IHeapNode; edgeName: string}> = [{node, edgeName: ''}];
  let cur = node;
  for (let i = 0; i < 200; i++) {
    const edge: IHeapEdge | null = cur.pathEdge ?? null;
    if (edge == null) break;
    up.push({node: edge.fromNode, edgeName: String(edge.name_or_index)});
    cur = edge.fromNode;
  }
  return up.reverse();
}

function groupKeyOf(
  groupBy: GroupBy,
  node: IHeapNode,
  owner: IHeapNode | null,
): string {
  switch (groupBy) {
    case 'element':
      return extractElementTag(node.name);
    case 'retainer':
      return getFirstNonFrameworkRetainer(node);
    case 'testid':
      return extractTestId(node);
    case 'dominator':
      // No owner = the dominator is the GC root itself, i.e. the node is
      // reachable through two or more independent paths. Naming that outcome
      // matters more than the others: it is precisely the case where "fix
      // this retainer and X is freed" is false.
      return owner
        ? `@${owner.id} ${truncateNodeName(owner.name, owner.type, owner.self_size, 60)}`
        : '(no single owner — dominated by the GC root, i.e. reachable via ≥2 independent paths)';
  }
}

/**
 * The label that matches a group in another capture: its key, except that a
 * dominator group's key holds the owner's node id. Memoized per owner.
 */
function makeGroupLabeler(
  groupBy: GroupBy,
): (key: string, owner: IHeapNode | null) => string {
  const byOwner = new Map<number, string>();
  return (key, owner) => {
    if (groupBy !== 'dominator') return key;
    if (owner == null) return stableOwnerLabel(null);
    let label = byOwner.get(owner.id);
    if (label == null) {
      label = stableOwnerLabel(owner);
      byOwner.set(owner.id, label);
    }
    return label;
  };
}

/**
 * Re-arm the scan budget for one more snapshot file, unless the caller passed
 * `timeout_ms`: that is the budget of the whole call, and a fresh budget per
 * rung would let a ladder run several of them long.
 */
function armRungBudget(largestMB: number, explicitTimeout: boolean): void {
  if (!explicitTimeout) armScanBudgetFor(scaledTimeoutMs(largestMB));
}

/**
 * Why a rung could not be read, naming the call's budget when it ran out.
 * `callMs`: the call's whole `timeout_ms`, when the read had only a share.
 */
function rungFailure(
  err: unknown,
  explicitTimeout: boolean,
  callMs?: number,
): string {
  if (err instanceof ScanTimeoutError) {
    const secs = (ms: number) => `${Math.round(ms / 1000)}s`;
    if (explicitTimeout && callMs != null && callMs > err.timeoutMs) {
      return `ran out of its ${secs(err.timeoutMs)} share of the call's ${secs(callMs)} \`timeout_ms\``;
    }
    return `ran out of ${explicitTimeout ? "the call's `timeout_ms`" : 'its'} ${secs(err.timeoutMs)} budget`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Detached nodes per group label in the snapshot at `filePath`. */
async function detachedGroupCountsAt(
  filePath: string,
  groupBy: GroupBy,
  onlyPinned: boolean,
  explicitTimeout: boolean,
): Promise<Map<string, number>> {
  const {rungs, largestMB} = resolveRungs([filePath]);
  armRungBudget(largestMB, explicitTimeout);
  return withSnapshotAt(rungs[0].localPath, snap => {
    const resolveOwner = makeDominatorResolver();
    const labelOf = makeGroupLabeler(groupBy);
    const counts = new Map<string, number>();
    snap.nodes.forEach(node => {
      if (!isDetachedDOMNode(node)) return;
      if (onlyPinned && !isPinned(node)) return;
      const owner = resolveOwner(node);
      const label = labelOf(groupKeyOf(groupBy, node, owner), owner);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    });
    return counts;
  });
}

async function detachedLadder(args: {
  run_dir?: string;
  paths?: string[];
  segment?: number | 'all';
  limit: number;
  includeSettle?: boolean;
  explicitTimeout: boolean;
}): Promise<ReturnType<typeof toolResult>> {
  const inputs = resolveLadderInputs({
    run_dir: args.run_dir,
    paths: args.paths,
    segment: args.segment,
  });
  if (inputs.paths.length < 2) {
    return errorResult(
      new Error(
        'A ladder needs at least 2 rungs; with one, a census cannot be turned into a rate.',
      ),
    );
  }
  const {rungs, largestMB} = resolveRungs(inputs.paths);

  // One unreadable rung must not discard the rungs that DID scan. These are
  // the largest snapshots a hunt produces — the ones this mode exists for are
  // exactly the ones most likely to throw — so a rung that fails is recorded
  // and the ladder continues with a hole in it.
  const totals: Array<number | null> = [];
  const read: Array<{
    index: number;
    total: number;
    elements: number;
    byClass: Map<string, number>;
  }> = [];
  const elementKeys = new Set<string>();
  const failures: string[] = [];
  const countAt = (localPath: string) =>
    withSnapshotAt(localPath, snap => {
      const byClass = new Map<string, number>();
      let total = 0;
      let elements = 0;
      snap.nodes.forEach(node => {
        if (!isDetachedDOMNode(node)) return;
        total++;
        const key = truncateNodeName(node.name, node.type, node.self_size, 48);
        if (isDetachedElementName(node.name)) {
          elements++;
          elementKeys.add(key);
        }
        byClass.set(key, (byClass.get(key) ?? 0) + 1);
      });
      return {total, elements, byClass};
    });
  for (const [index, rung] of rungs.entries()) {
    armRungBudget(largestMB, args.explicitTimeout);
    try {
      const counts = await countAt(rung.localPath);
      totals.push(counts.total);
      read.push({index, ...counts});
    } catch (err) {
      totals.push(null);
      failures.push(
        `${rung.label.replace(/^.*\//, '')}: ${rungFailure(err, args.explicitTimeout)}`,
      );
    }
  }

  if (read.length < 2) {
    return errorResult(
      new Error(
        `only ${read.length} of ${rungs.length} rungs could be read, and a rate needs 2.\n\n` +
          failures.map(f => `- ${f}`).join('\n'),
      ),
    );
  }
  const firstRead = read[0];
  const lastRead = read[read.length - 1];

  // The settle rung (idle + forced GC after the last driven rung), from the
  // same isolate as the segment read. Without it a population that was
  // in-flight at the last driven rung reads as a STEP: one round showed
  // 18 -> 1,239 -> 1,239 -> 1,239 detached nodes and held none of them at
  // settle.
  let settle: Awaited<ReturnType<typeof countAt>> | null = null;
  let settleLabel: string | null = null;
  let settleNote: string | null = null;
  if (args.includeSettle !== false && inputs.manifest != null) {
    const seg = settleRungForSegment(
      inputs.manifest,
      inputs.segment,
      inputs.segmentCount,
    );
    settleNote = seg.note;
    if (seg.path != null && !inputs.paths.includes(seg.path)) {
      if (!snapshotExists(seg.path)) {
        settleNote = `the settle rung named in run.json (${seg.path}) is missing, so no row is adjudicated.`;
      } else {
        try {
          const {rungs: resolved, largestMB: settleMB} = resolveRungs([
            seg.path,
          ]);
          if (resolved.length === 0) {
            throw new Error('it did not resolve');
          }
          armRungBudget(settleMB, args.explicitTimeout);
          settle = await countAt(resolved[0].localPath);
          settleLabel = resolved[0].label.replace(/^.*\//, '');
        } catch (err) {
          settleNote = `the settle rung could not be read (${rungFailure(err, args.explicitTimeout)}), so no row is adjudicated.`;
        }
      }
    }
  }
  const verdictOf = (a: number, b: number, z: number | undefined) =>
    settle == null ? null : settleVerdict(a, b, z ?? 0);

  const axis = inputs.cyclesPerRung;
  // The span is between the rungs actually READ, not the first and last rung
  // requested: dividing by the full span after a rung dropped out would
  // understate every rate on the page.
  const span =
    axis != null && axis.length === totals.length
      ? axis[lastRead.index] - axis[firstRead.index]
      : null;
  const rate = (a: number, b: number): string =>
    span != null && span > 0 ? ((b - a) / span).toFixed(3) : '—';

  // Per rung, with null for a rung that could not be read, so the shape is
  // judged on the actual series rather than on its two ends.
  const seriesOf = (
    name: string | null,
    pick: (r: (typeof read)[number]) => number = r => r.total,
  ): Array<number | null> =>
    rungs.map((_, i) => {
      const r = read.find(x => x.index === i);
      if (r == null) return null;
      return name == null ? pick(r) : (r.byClass.get(name) ?? 0);
    });
  const internalsOf = (r: (typeof read)[number]) => r.total - r.elements;
  const shapeAxis =
    axis != null && axis.length === rungs.length ? axis : undefined;
  const first = firstRead.byClass;
  const last = lastRead.byClass;
  const names = new Set<string>([...first.keys(), ...last.keys()]);
  const changed = [...names]
    .map(n => ({
      name: n,
      a: first.get(n) ?? 0,
      b: last.get(n) ?? 0,
    }))
    .filter(r => r.b !== r.a);
  // Sorted by the MAGNITUDE of the change, not its sign. Ranking by signed
  // delta sorts every class that SHRANK to the bottom of the list, so on a
  // ladder with more changed classes than `limit` the largest decreases are
  // the first rows cut from a table headed "what changed".
  // Element rows first: they are what a leak strands, the rest rides along.
  const rows = changed.sort(
    (x, y) =>
      Number(elementKeys.has(y.name)) - Number(elementKeys.has(x.name)) ||
      Math.abs(y.b - y.a) - Math.abs(x.b - x.a),
  );

  const segmentNote = describeSegmentSelection(inputs.segment, inputs.manifest);
  const lines: string[] = ['## Detached DOM across the ladder', ''];
  if (segmentNote != null) lines.push(segmentNote, '');
  if (settleNote != null) lines.push(`> ⚠️ **Settle:** ${settleNote}`, '');
  const settleCell = (pick: (r: NonNullable<typeof settle>) => number) =>
    settle == null ? [] : [formatNumber(pick(settle))];
  const elementVerdict = verdictOf(
    firstRead.elements,
    lastRead.elements,
    settle?.elements,
  );
  const internalsVerdict = verdictOf(
    internalsOf(firstRead),
    internalsOf(lastRead),
    settle != null ? settle.total - settle.elements : undefined,
  );
  const settleTail = (
    verdict: ReturnType<typeof verdictOf>,
    n: number | undefined,
  ): string =>
    settle == null || n == null
      ? ''
      : `, **${formatNumber(n)} at settle**${verdict != null ? ` → **${verdict}**` : ''}`;
  lines.push(
    `_${rungs.length} rungs${axis != null ? `, cycle axis [${axis.join(', ')}] (${inputs.source === 'assumed-even' ? 'ASSUMED even — pass `run_dir` for the measured axis' : 'measured'})` : ', no cycle axis — pass `run_dir` for per-cycle rates'}${settle != null ? `, then the settle rung \`${settleLabel}\` (idle + GC after the last driven rung)` : ''}._`,
    '',
    markdownTable(
      [
        'Rung',
        ...rungs.map(r => r.label.replace(/^.*\//, '')),
        ...(settle != null ? [`${settleLabel} (settle)`] : []),
      ],
      [
        [
          'Detached nodes',
          ...totals.map(v => (v == null ? '—' : formatNumber(v))),
          ...settleCell(r => r.total),
        ],
        [
          'DOM elements',
          ...seriesOf(null, r => r.elements).map(v =>
            v == null ? '—' : formatNumber(v),
          ),
          ...settleCell(r => r.elements),
        ],
        [
          'Blink internals',
          ...seriesOf(null, internalsOf).map(v =>
            v == null ? '—' : formatNumber(v),
          ),
          ...settleCell(r => r.total - r.elements),
        ],
      ],
      new Set(
        rungs
          .map((_, i) => i + 1)
          .concat(settle != null ? [rungs.length + 1] : []),
      ),
    ),
    '',
    `**DOM elements: ${formatNumber(firstRead.elements)} → ${formatNumber(lastRead.elements)}** (${rate(firstRead.elements, lastRead.elements)}/cycle, shape **${shapeWithSettle(
      ladderShape(
        seriesOf(null, r => r.elements),
        shapeAxis,
      ),
      elementVerdict,
    )}**${settleTail(elementVerdict, settle?.elements)})`,
    `Blink internals: ${formatNumber(internalsOf(firstRead))} → ${formatNumber(internalsOf(lastRead))} (${rate(internalsOf(firstRead), internalsOf(lastRead))}/cycle, shape ${shapeWithSettle(ladderShape(seriesOf(null, internalsOf), shapeAxis), internalsVerdict)}${settle != null ? `, ${formatNumber(settle.total - settle.elements)} at settle${internalsVerdict != null ? ` → ${internalsVerdict}` : ''}` : ''}). These are the records attached to detached elements (\`blink::NodeRareData\`, SVG and CSS values, listener entries); they show the size of what is stranded, not how many nodes were.`,
    '',
  );
  // The cross-check a reader needs before calling a detached ladder a leak,
  // as one line the battery lifts into its headline.
  if (settle != null && lastRead.elements > firstRead.elements) {
    if (settle.elements <= firstRead.elements) {
      lines.push(
        `**DRAINED at settle — not a leak:** DOM elements grew ${formatNumber(firstRead.elements)} → ${formatNumber(lastRead.elements)} over the driven ladder, and the settle rung holds ${formatNumber(settle.elements)} (at or under the first rung). The growth was in-flight work (pending requests, retries, exit animations) that idle + GC released.`,
        '',
      );
    } else if (elementVerdict === 'DRAINED') {
      lines.push(
        `**Mostly DRAINED at settle:** DOM elements grew ${formatNumber(firstRead.elements)} → ${formatNumber(lastRead.elements)} and the settle rung holds ${formatNumber(settle.elements)}; only the ${formatNumber(settle.elements - firstRead.elements)} above the first rung can be retention.`,
        '',
      );
    }
  }
  if (failures.length > 0) {
    lines.push(
      `_${failures.length} of ${rungs.length} rungs could not be read and are shown as \`—\`; the rate above spans the rungs that were. ${failures.join('; ')}._`,
      '',
    );
  }

  if (rows.length > 0) {
    // Settle columns BEFORE the shape, so the shape stays the last cell: a
    // digest lifts rows by it, and a drained row's shape no longer matches.
    let heldRows = 0;
    let drainedRows = 0;
    const tableRows = rows.slice(0, args.limit).map(r => {
      const z = settle?.byClass.get(r.name) ?? 0;
      const verdict = verdictOf(r.a, r.b, z);
      if (verdict === 'HELD') heldRows++;
      if (verdict === 'DRAINED') drainedRows++;
      return [
        r.name,
        elementKeys.has(r.name) ? 'element' : 'internal',
        formatNumber(r.a),
        formatNumber(r.b),
        ...(settle != null ? [formatNumber(z)] : []),
        formatNumber(r.b - r.a),
        rate(r.a, r.b),
        ...(settle != null ? [verdict ?? '—'] : []),
        shapeWithSettle(ladderShape(seriesOf(r.name), shapeAxis), verdict),
      ];
    });
    // The known-family column goes after the element, so the shape stays
    // the last cell.
    const annotator = await annotatorFor({
      runDir: args.run_dir,
      paths: inputs.paths,
    });
    const known = withKnownColumn(
      [
        'Element',
        'Kind',
        'First',
        'Last',
        ...(settle != null ? ['Settle'] : []),
        'Δ',
        'Δ/cycle',
        ...(settle != null ? ['At settle'] : []),
        'Shape',
      ],
      tableRows,
      rows.slice(0, args.limit).map(r => annotator?.note(r.name) ?? null),
      1,
    );
    lines.push(
      '### What changed, by element',
      '',
      markdownTable(
        known.headers,
        known.rows,
        known.cols(new Set(settle != null ? [2, 3, 4, 5, 6] : [2, 3, 4, 5])),
      ),
      ...(annotator != null && known.matched > 0
        ? ['', knownFamiliesLine(annotator, known.matched)]
        : []),
      '',
    );
    if (settle != null) {
      lines.push(
        `_**At settle**: \`HELD\` = more than a tenth of the row's growth was still there after idle + GC (retention, or a slow drain); \`DRAINED\` = it fell back (in-flight work, not a leak). ${formatNumber(heldRows)} HELD / ${formatNumber(drainedRows)} DRAINED of the rows shown. A drained row's shape reads \`DRAINS at settle\`, never a growth shape._`,
        '',
      );
    } else if (inputs.manifest == null) {
      lines.push(
        '_No settle rung read: pass `run_dir` (not `paths`) for a round that captured one, and each row gets a HELD/DRAINED verdict._',
        '',
      );
    }
    if (rows.length > args.limit) {
      lines.push(
        `_Showing ${args.limit} of ${rows.length} changed element types, DOM elements first, then largest absolute change — raise \`limit\` for the rest._`,
        '',
      );
    }
    lines.push(
      '_**Shape** is read off every rung: `STEP` = a one-time jump at the first rung (first-mount cost), `STEP+LINEAR` = that jump and then steady per-cycle growth (the slope after the step is the leak), `LINEAR` = steady from the start, `ONSET` = flat, then rising from mid-ladder (a leak that started late), `SATURATING` = still rising but bending toward a bound (extend the ladder, then `memlab_rate_model`), `DRAINS` = fell back by the end (backlog, not retention). A dead-exact integer rate is the signature of a fixed number of nodes stranded per interaction — count the elements the surface actually mints per cycle and see whether they match. Rows that did not change are omitted._',
      '',
      '_This is a COUNT ladder. It does not say who retains them: load the largest rung that fits and run `memlab_detached_dom({group_by: "dominator"})` for the owner, which also flags a dev-only or flag-gated owner before the bytes get quoted as production impact._',
    );
  } else {
    lines.push(
      '_No element type changed count across the ladder — the detached population is the same shape at both ends. Equal totals are not identity, but an unchanged per-class distribution is much stronger than an unchanged total._',
    );
  }
  // The census options are not silently dropped: a caller who asks for
  // `group_by: "dominator"` here — which the closing line above tells them to
  // run — would otherwise get the count ladder back with no indication that
  // the grouping was ignored.
  lines.push(
    '',
    '_Ladder mode reports COUNTS only. `output_mode`, `group_by`, `offset`, `classify_dev_only` and `only_with_retainer_path` apply to a single-snapshot census and are ignored here; load one rung without `run_dir`/`paths` to use them. Because of that, these totals count every detached node, including the GC-eligible, dev-only and browser-owned ones that the single-census path splits out and excludes from its leak total — expect this ladder to read higher than a census of the same rung._',
  );
  return toolResult(lines.join('\n'));
}
import type {OutputMode} from '../utils.js';
import {
  cachedDevCutGraph,
  cachedDevReach,
  classifyDevOnly,
  summarizeDevRoots,
  type DevRoots,
} from './dev-artifacts.js';

/**
 * The dev roots and the dev-cut reachability a census classifies with. The
 * cut graph is read even on a snapshot with no dev signal: a `_debugOwner`
 * edge is cut there too, and `cachedDevReach().reached` is null on it, so a
 * node held only through one would count as production while its printed
 * route reads dev-only.
 */
export function detachedDevReach(snapshot: IHeapSnapshot): {
  devRoots: DevRoots;
  reached: Uint8Array;
} {
  return {
    devRoots: cachedDevReach(snapshot).devRoots,
    reached: cachedDevCutGraph(snapshot).reached,
  };
}

export function isDetachedDOMNode(node: IHeapNode): boolean {
  if (node.id <= 3) return false;
  if (node.is_detached) return true;
  return node.name.startsWith('Detached ');
}

// A detached node is only an actual leak if it is still reachable from a GC
// root — i.e. it has a shortest-path retainer edge. Detached nodes with NO
// retainer path found are typically GC-eligible (about to be collected) or
// retained only through weak references, and should not be counted toward a
// leak total. This distinguishes the "which half is real" problem where a
// snapshot's detached-node list mixes genuinely-pinned nodes with transient
// ones. `hasPathEdge` is the same reachability signal used to walk retainers.
export function isPinned(node: IHeapNode): boolean {
  return Boolean(node.hasPathEdge);
}

/**
 * Detached browsing contexts (iframes) that no application object references.
 *
 * A detached `Window` / `HTMLDocument` / `NativeContext` whose only referrers
 * are other detached natives is retained by Blink's own binding layer — on one
 * measured capture the only path to a GC root ran
 * `Window -> History -> History.prototype -> get state (FunctionTemplateInfo)
 * -> WeakMap -> History -> .context -> Detached NativeContext -> Detached
 * Window -> Detached HTMLDocument`, with zero application referrers anywhere.
 *
 * These satisfy `isPinned` and were therefore reported as "actionable leak",
 * which on that capture was 274,935 of 330,334 detached nodes and roughly half
 * the reclaimable bytes. No application change can free them, so counting them
 * in a leak total overstates it by however many stale iframes the page has.
 */
const BROWSING_CONTEXT_NAMES = [
  'Detached Window',
  'Detached HTMLDocument',
  'Detached system / NativeContext',
];

export function findBrowserOwnedContexts(snapshot: IHeapSnapshot): Set<number> {
  const roots = new Set<number>();
  snapshot.nodes.forEach(node => {
    if (!BROWSING_CONTEXT_NAMES.some(n => node.name.startsWith(n))) return;
    // "No application referrer" is the whole test: if app code holds it, the
    // app can let go of it and it is a real leak.
    let appReferrer = false;
    for (const ref of node.referrers) {
      const from = ref.fromNode;
      // `system / …` nodes are V8/Blink bookkeeping, not application
      // ownership; counting them as an app referrer would suppress the bucket
      // for exactly the contexts it exists to find.
      if (
        !from.name.startsWith('Detached ') &&
        !from.name.startsWith('system /') &&
        from.type !== 'synthetic'
      ) {
        appReferrer = true;
        break;
      }
    }
    if (!appReferrer) roots.add(node.id);
  });
  return roots;
}

/** Is this node inside one of those contexts? Bounded dominator walk. */
export function isBrowserOwned(node: IHeapNode, roots: Set<number>): boolean {
  if (roots.size === 0) return false;
  let cur: IHeapNode | null = node;
  for (let i = 0; i < 30 && cur; i++) {
    if (roots.has(cur.id)) return true;
    cur = cur.dominatorNode ?? null;
  }
  return false;
}

interface ReachabilitySplit {
  pinnedCount: number;
  // Plain sum of per-node retained size. Nested detached subtrees are counted
  // once per ancestor AND once per descendant, so this OVERSTATES what freeing
  // the detached set would actually reclaim — see formatReachabilitySplit.
  pinnedRetained: number;
  noPathCount: number;
  noPathRetained: number;
  noPathIds: number[];
  pinnedIds: number[];
  browserOwnedCount: number;
  browserOwnedIds: number[];
  /** Pinned, but every path runs through a dev root: absent in production. */
  devOnlyIds: number[];
}

function emptySplit(): ReachabilitySplit {
  return {
    pinnedCount: 0,
    pinnedRetained: 0,
    noPathCount: 0,
    noPathRetained: 0,
    noPathIds: [],
    pinnedIds: [],
    browserOwnedCount: 0,
    browserOwnedIds: [],
    devOnlyIds: [],
  };
}

/** The label on every plain per-node sum this tool prints. */
const NAIVE_LABEL = 'double-counted; do not quote';

/**
 * Two different numbers, and quoting the wrong one has produced published
 * errors: on one round the plain sum read 9.7 MB where the amount actually
 * reclaimable was 308 KB, and a report quoted a 63 MB sum where the detached
 * nodes' own size was 9.3 MB, with the warning printed beside it. Only the
 * dominator-deduped figure is printed unless the caller asks for the sum.
 */
function formatReachabilitySplit(
  split: ReachabilitySplit,
  snapshot: IHeapSnapshot,
  opts: {partial?: boolean; includeNaive?: boolean} = {},
): string[] {
  // The headline is what a production build would still hold: a pinned node
  // reached only through a dev root (React `_debugStack`, Fast Refresh) or
  // sitting in a detached browsing context is no application leak. Leading
  // with all pinned nodes called 71-73% dev-only detached DOM "actionable".
  const devOnly = new Set(split.devOnlyIds);
  const browserOnly = split.browserOwnedIds.filter(id => !devOnly.has(id));
  const excluded = new Set([...devOnly, ...browserOnly]);
  const productionIds = split.pinnedIds.filter(id => !excluded.has(id));
  const deduped = boundedDominatorRetainedSize(
    new NumericSet(productionIds),
    snapshot,
  );
  const bound = deduped.exact ? '' : ' (upper bound; deep dominator chain)';
  const dedupe = (ids: number[]) => {
    const d = boundedDominatorRetainedSize(new NumericSet(ids), snapshot);
    return `${d.exact ? '' : '≤ '}${formatBytes(d.retained)}`;
  };
  // On the headline itself: a digest lifts this line without the banner.
  const lowerBound = opts.partial === true ? 'PARTIAL, at least — ' : '';
  return [
    excluded.size > 0
      ? `**${lowerBound}Actionable (pinned, production): ${formatNumber(productionIds.length)} nodes, ${formatBytes(deduped.retained)} reclaimable**${bound} (dominator-deduped), of ${formatNumber(split.pinnedCount)} pinned`
      : `**${lowerBound}Actionable (pinned: retainer path to a GC root): ${formatNumber(productionIds.length)} nodes, ${formatBytes(deduped.retained)} reclaimable**${bound} (dominator-deduped)`,
    ...(devOnly.size > 0
      ? [
          `- also pinned, but only through dev roots (React \`_debugStack\`, Fast Refresh, DevTools; absent in production): ${formatNumber(devOnly.size)} nodes, ${dedupe([...devOnly])}`,
        ]
      : []),
    ...(browserOnly.length > 0
      ? [
          `- also pinned, but inside DETACHED BROWSING CONTEXTS with no application referrer (stale iframes held by Blink's binding layer; no application change frees them): ${formatNumber(browserOnly.length)} nodes, ${dedupe(browserOnly)}`,
        ]
      : []),
    ...(opts.includeNaive === true
      ? [
          `- sum over all pinned nodes (${NAIVE_LABEL}): ${formatBytes(split.pinnedRetained)} — counts a nested detached subtree once per ancestor, so it is not the size of the leak`,
        ]
      : []),
    `- No retainer path found (likely GC-eligible / weak-only — exclude from leak totals): ${formatNumber(split.noPathCount)} nodes, ${dedupe(split.noPathIds)}`,
  ];
}

export function extractElementTag(name: string): string {
  // V8 names detached DOM as "Detached <div>" or "Detached <div class="...">"
  const match = name.match(/^(?:Detached\s+)?<(\w+)/);
  return match ? match[1] : name;
}

function extractTestId(node: IHeapNode): string {
  // Look for data-testid in the node name (V8 includes attributes)
  const testIdMatch = node.name.match(/data-testid="([^"]+)"/);
  if (testIdMatch) return testIdMatch[1];
  return '(no testid)';
}

export function getFirstNonFrameworkRetainer(node: IHeapNode): string {
  const frameworkNames = new Set([
    'system / Context',
    '(GC roots)',
    '(Strong roots)',
    '(Builtins)',
    '(Startup object cache)',
  ]);
  let cur: IHeapNode | null = node;
  const visited = new Set<number>([node.id]);

  while (cur && cur.hasPathEdge) {
    const edge: IHeapEdge | null = cur.pathEdge;
    if (!edge) break;
    const from: IHeapNode = edge.fromNode;
    if (visited.has(from.id)) break;
    visited.add(from.id);

    if (
      !frameworkNames.has(from.name) &&
      !from.name.startsWith('system / ') &&
      from.type !== 'hidden' &&
      from.type !== 'array' &&
      from.type !== 'synthetic' &&
      from.type !== 'native'
    ) {
      // Both halves are clamped: for a `string`-typed retainer the NAME is the
      // string's content, and an edge name can be a long key, so an
      // un-clamped label here carries unbounded payload into every caller's
      // output.
      const edgeName = clampLabel(String(edge.name_or_index), 60);
      // V8 leaves anonymous functions/objects unnamed; printing the empty
      // string renders as a leading blank that reads like a formatting bug.
      const fromName =
        from.name.length > 0 ? clampLabel(from.name, 120) : '(anonymous)';
      return `${fromName} (${from.type}) .${edgeName}`;
    }
    cur = from;
  }
  return '(unknown)';
}

// Climbing more than this many dominator hops means the detached subtree is
// pathologically deep; give up rather than pay for it on every node.
const MAX_DOMINATOR_HOPS = 64;

// Distinct owners tracked per group before the count is reported as "N+".
// Bounds memory when a group spans one owner per node (100k+ detached nodes).
const MAX_TRACKED_OWNERS = 1000;

/**
 * Resolve the node that is ACCOUNTABLE for a detached node: the nearest
 * dominator above it that is not itself detached DOM and is worth naming.
 *
 * Why this is not the same as `getFirstNonFrameworkRetainer`: that walks the
 * shortest RETAINER path, which is only one of possibly many references and need
 * not dominate the node at all. Grouping by it and then saying "fixing this
 * frees X" is wrong whenever the group's nodes are also held elsewhere — the
 * whole point of the dominator tree is that freeing a dominator DOES free
 * everything below it.
 *
 * Returns a resolver closure rather than a bare function so the walk can be
 * memoized: sibling detached nodes share ancestors, and every chain member's
 * answer is the same node. Cached entries are per-load only (the closure lives
 * for one tool call).
 */
function makeDominatorResolver(): (node: IHeapNode) => IHeapNode | null {
  const cache = new Map<number, IHeapNode | null>();
  return function resolve(node: IHeapNode): IHeapNode | null {
    const chain: number[] = [];
    const seen = new Set<number>([node.id]);
    let cur: IHeapNode | null = node.dominatorNode ?? null;
    let owner: IHeapNode | null = null;
    let hops = 0;
    // Whether the walk ended for a reason intrinsic to the graph (found an
    // owner, or ran out of dominators) rather than because THIS walk ran out of
    // budget. Only an intrinsic result may be memoized — see below.
    let conclusive = false;

    while (cur && hops < MAX_DOMINATOR_HOPS) {
      const cached = cache.get(cur.id);
      if (cached !== undefined) {
        owner = cached;
        conclusive = true;
        break;
      }
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
      chain.push(cur.id);
      if (
        !isDetachedDOMNode(cur) &&
        cur.name !== '(GC roots)' &&
        isNodeWorthInspecting(cur)
      ) {
        owner = cur;
        conclusive = true;
        break;
      }
      const next: IHeapNode | null = cur.dominatorNode ?? null;
      if (!next || next.id === cur.id) {
        // The chain genuinely ends here: there is no owner above, and that is a
        // property of the graph, not of this walk.
        conclusive = true;
        break;
      }
      cur = next;
      hops++;
    }

    // Memoize ONLY a conclusive result. Caching a hop-cap or cycle-break exit
    // would store "no owner" — a fact about this walk's 64-hop budget — as if it
    // were a fact about the node. A later, deeper node whose own budget WOULD
    // have reached a real owner then short-circuits on the poisoned entry and is
    // reported as "no single owner", which is precisely the unsound ownership
    // claim this grouping exists to eliminate.
    if (conclusive) {
      for (const id of chain) cache.set(id, owner);
    }
    return owner;
  };
}

/** Detached nodes in a group before its doors are listed unasked. */
const ISLAND_DOORS_MIN_NODES = 1000;

/**
 * The door count, table and verdict from `memlab_island_doors` for the island
 * around `seedId`. A fix sized against the shortest path alone measured zero
 * once, because a second, independent holder kept the same island alive.
 */
async function doorsInto(seedId: number): Promise<string[]> {
  const entry = getRegisteredTool('memlab_island_doors');
  if (entry == null) return [];
  // A listing that failed must not read as one that found nothing: the reader
  // would size the fix against the shortest path alone.
  const failed = (why: string): string[] => [
    '',
    `_The doors into the top owner's island could not be listed (${why}); run \`memlab_island_doors({seed_node_ids: [${seedId}]})\` before sizing a fix._`,
  ];
  try {
    const args = {seed_node_ids: [seedId], limit: 5};
    const parsed =
      entry.shape != null ? z.object(entry.shape as never).parse(args) : args;
    const res = (await entry.handler(parsed, {})) as {
      isError?: boolean;
      content?: Array<{text?: string}>;
    };
    const text = (res?.content ?? []).map(c => c.text ?? '').join('\n');
    if (res?.isError === true) {
      return failed(text.replace(/^Error:\s*/, '').split('\n')[0]);
    }
    const body = text.split('\n');
    // Every successful listing has this count line, `**0 …**` included.
    const start = body.findIndex(l =>
      /^\*\*[\d,]+ application-side door\(s\)\*\*/.test(l),
    );
    if (start < 0) return failed('no door count in its output');
    const end = body.findIndex((l, i) => i > start && l.startsWith('### '));
    return [
      '',
      `### Doors into the top owner's island (\`memlab_island_doors({seed_node_ids: [${seedId}]})\`)`,
      '',
      ...body.slice(start, end < 0 ? undefined : end),
    ];
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export interface GroupStats {
  count: number;
  // Plain sum of the members' retained sizes: double-counts nested subtrees.
  totalRetained: number;
  // The members, for the dominator-deduped figure of the rows shown.
  ids: number[];
  exampleId: number;
  maxRetainedSize: number;
  // How many nodes in this group are retained ONLY via dev/automation roots.
  devOnlyCount: number;
  // Pinned members that are not dev-only: the production population.
  prodPinnedCount: number;
  // One dev-only and one pinned production member, for the evidence lines.
  devExampleId: number | null;
  prodExampleId: number | null;
  // Distinct accountable dominators across the group's nodes, capped at
  // MAX_TRACKED_OWNERS. A group with more than one is NOT freed by fixing a
  // single owner — the headline "fixing this frees X" only holds at 1.
  ownerIds: Set<number>;
  ownersTruncated: boolean;
  // Nodes whose accountable dominator could not be resolved (GC-root-dominated,
  // or the hop cap was hit).
  ownerlessCount: number;
  // Dominator mode only: what the owner itself retains — the amount actually
  // freed by releasing it, which includes whatever else it holds besides this
  // group's detached DOM.
  ownerRetained: number;
  // Matches the same group in another capture (`groupKeysOf`).
  label: string;
  // Provenance of the accountable owner, so a dominator that is dev-only or
  // flag-gated is visible in the row rather than only after someone thinks to
  // check the gate by hand. This table is where a 116.4 MB "production leak"
  // was read off an accessibility auditor's Map whose gate passes 0.0000% of
  // production.
  provenance: ModuleProvenance | null;
}

const DEV_EVIDENCE_ROWS = 3;

/**
 * The evidence behind the Dev-only column, for its first rows: a dev-only
 * member's dev hop (no production path survives the cut), and for a row that
 * also has production members, the production path one of them keeps. A
 * fraction in the column means the row is a production population with some
 * dev-held copies; the fraction alone read as "dev-only" and hid real leaks.
 */
export function devOnlyEvidence(
  snapshot: IHeapSnapshot,
  sorted: Array<[string, GroupStats]>,
): string[] {
  const out: string[] = [];
  for (const [key, st] of sorted) {
    if (out.length >= DEV_EVIDENCE_ROWS) break;
    if (st.devOnlyCount === 0 || st.devExampleId == null) continue;
    const row = clampLabel(key, 60);
    const devNode = snapshot.getNodeById(st.devExampleId);
    const devLine = devNode != null ? formatDevRoute(snapshot, devNode) : null;
    const prodNode =
      st.prodExampleId != null ? snapshot.getNodeById(st.prodExampleId) : null;
    const prod =
      prodNode != null
        ? shortestPathAvoidingDevEdges(snapshot, prodNode)
        : null;
    out.push(
      `- \`${row}\` (${formatNumber(st.devOnlyCount)}/${formatNumber(st.count)} dev-only): ` +
        (devLine ?? `@${st.devExampleId} is dev-only`) +
        (prod?.kind === 'found' && prodNode != null
          ? ` **The row also holds ${formatNumber(st.prodPinnedCount)} production-reachable node(s)**, so it is a production population: @${prodNode.id} keeps ${formatProductionPath(prod.steps, 10)}`
          : ''),
    );
  }
  return out.length === 0
    ? []
    : [
        '',
        '**Dev-only evidence** (dev-only = no path from a GC root or a module scope once every dev edge is cut; a shortest path through Fast Refresh or `_debugStack` alone proves nothing):',
        ...out,
      ];
}

/**
 * The lines that say a census is not the whole answer: it ran out of budget
 * part-way (PARTIAL, a lower bound), or skipped a phase to stay within it.
 */
export function budgetBanner(args: {
  partial: boolean;
  scanned: number;
  totalNodes: number;
  budgetMs: number;
  skipped: string[];
}): string[] {
  const out: string[] = [];
  if (args.partial) {
    const pct =
      args.totalNodes > 0
        ? ((args.scanned / args.totalNodes) * 100).toFixed(1)
        : '0';
    out.push(
      `> ⚠️ **PARTIAL — a lower bound, not the total.** The census ran out of its ${args.budgetMs >= 1000 ? `${Math.round(args.budgetMs / 1000)}s` : `${args.budgetMs} ms`} budget after scanning ${formatNumber(args.scanned)} of ${formatNumber(args.totalNodes)} nodes (${pct}%), so every count, group and byte figure below covers only that part of the heap. Pass a larger \`timeout_ms\` (0 = no limit) for the full census, or run \`memlab_island_doors({top_islands: 10})\` for the largest detached islands and the doors into each, which needs no census.`,
    );
  }
  if (args.skipped.length > 0) {
    out.push(
      `> ⚠️ **Skipped to stay within the budget:** ${args.skipped.join('; ')}.`,
    );
  }
  return out.length > 0 ? [...out, ''] : out;
}

/** Detached nodes a census saw, largest retained first, in an output mode. */
function listFoundNodes(
  snapshot: IHeapSnapshot,
  seen: Array<[number, number]>,
  opts: {outputMode: OutputMode; offset: number; limit: number},
): string {
  if (opts.outputMode === 'count') {
    return `Detached DOM nodes found: ${formatNumber(seen.length)}`;
  }
  const page = [...seen]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(opts.offset, opts.offset + opts.limit);
  const range = `${formatNumber(page.length)} of ${formatNumber(seen.length)} found, largest retained first`;
  if (opts.outputMode === 'ids') {
    return `Detached DOM node IDs (${range}): ${page.map(([id]) => id).join(', ')}`;
  }
  const rows = page.flatMap(([id]) => {
    const n = snapshot.getNodeById(id);
    return n == null
      ? []
      : [
          [
            `@${n.id}`,
            truncateNodeName(n.name, n.type, n.self_size, 60),
            formatBytes(n.self_size),
            formatBytes(n.retainedSize),
          ],
        ];
  });
  return [
    `**Detached DOM nodes** (${range}):`,
    '',
    markdownTable(['ID', 'Name', 'Self', 'Retained'], rows, new Set([2, 3])),
  ].join('\n');
}

export function registerDetachedDom(server: McpServer): void {
  server.tool(
    'memlab_detached_dom',
    'Find detached DOM elements still retained in memory. These are common sources of memory leaks — DOM nodes removed from the document but kept alive by JavaScript references. Supports count-only and ids-only modes for large result sets. Use group_by to aggregate by dominator (accountable owner), element tag, retainer pattern, or data-testid. ' +
      'Prefer group_by: "dominator" when you intend to act on the result: it groups by the nearest non-detached DOMINATOR, so releasing the owner provably frees the whole group; owners of one class (a scope by its closures) and module share a row, marked ×N. The other groupings key on a shortest retainer path, which need not dominate the nodes — they report an "Owners" column (distinct accountable dominators) so a group split across many owners is not mistaken for a single fix. ' +
      'Reports a pinned-vs-GC-eligible split: detached nodes with a retainer path to a GC root are actual leaks, while nodes with no retainer path found are typically GC-eligible (transient / weak-only) and should be excluded from leak totals — set only_with_retainer_path to list/aggregate just the pinned ones. ' +
      'Byte figures are dominator-deduped (each detached node counted once); the plain per-node sums double-count nested subtrees and print only with include_naive_sum, labelled "double-counted; do not quote". ' +
      "Pass `run_dir` (or `paths`) for a LADDER: the detached population per rung with a per-cycle rate and the per-element breakdown of what grew. A single census is a working-set number; the rate is what makes it a leak. With `run_dir`, the round's settle rung is read too and every grown row is marked HELD or DRAINED at settle. " +
      '⚠ Full-heap scan — slow on very large heaps (millions of nodes); use count-only / ids-only modes and group_by to bound output. A census that runs out of its budget returns the groups or nodes found so far, labelled PARTIAL with the fraction of the heap scanned: a lower bound, not the total. `timeout_ms` is the budget of the whole call, ladder rungs and `baseline` included.',
    {
      output_mode: z
        .enum(['full', 'count', 'ids'])
        .optional()
        .default('full')
        .describe(
          'Output verbosity: "full" returns node summaries (default), "count" returns only the total count, "ids" returns only node IDs',
        ),
      group_by: z
        .enum(['element', 'retainer', 'testid', 'dominator'])
        .optional()
        .describe(
          'Group detached DOM nodes instead of listing individually. "dominator" groups by the nearest non-detached dominator — the object that provably frees the whole group when released (use this to decide what to fix); "element" groups by HTML tag (div, span, button); "retainer" groups by first non-framework retainer on the shortest path (which need not dominate the nodes); "testid" groups by data-testid attribute.',
        ),
      offset: z
        .number()
        .optional()
        .default(0)
        .describe('Skip the first N results (for pagination)'),
      limit: z
        .number()
        .optional()
        .default(20)
        .describe(
          'Maximum number of results (default 20, up to 10000 for ids mode)',
        ),
      classify_dev_only: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Report how much detached DOM is retained ONLY via dev/automation artifacts — dev/extension globals (__REACT_DEVTOOLS_GLOBAL_HOOK__, window.Debug, …) or the Blink a11y/CDP cache (AXObjectCacheImpl, which co-retains detached DOM under automation) — and so should be excluded from production leak totals (default true). Use memlab_dev_artifacts for the full breakdown.',
        ),
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's output directory (the one holding run.json and snapshots/). Reports the detached population PER RUNG with a per-cycle rate and the per-class breakdown of what grew, instead of a single census that cannot distinguish a leak from a working set. DOM elements and the Blink records attached to them are counted separately, and the rate and shape headline is the element line.",
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Ordered snapshot paths (oldest first), as an alternative to `run_dir`. Ignored when `run_dir` is given.',
        ),
      segment: segmentEachArg(),
      include_settle: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "Ladder mode with `run_dir`: when the round captured a settle rung (idle + forced GC after the last driven rung), add it as a final column and give every grown row a verdict: `HELD` (more than a tenth of its growth survived) or `DRAINED` (in-flight work, not a leak). A drained row's shape reads `DRAINS at settle`, never STEP or LINEAR. Costs one extra rung load; set false to skip it.",
        ),
      only_with_retainer_path: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Only include detached nodes that have a retainer path to a GC root (i.e. actually pinned / leaked). When false (default) all detached nodes are included, but the summary always reports the pinned-vs-GC-eligible split so transient / weak-only detached DOM is not mistaken for a leak.',
        ),
      baseline: z
        .string()
        .optional()
        .describe(
          'With `group_by`: an earlier snapshot of the same page session, e.g. the first rung: a resident handle or a snapshot path. Each group then shows how many of its nodes were already detached there ("At baseline") and how many are new, and groups are sorted by new nodes: a group that was all there at baseline is a standing population, not what the round grew. Node ids are compared, so there must be no reload between the two.',
        ),
      raw_paths: z.boolean().optional().describe(RAW_PATH_DESCRIPTION),
      island_doors: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          `With \`group_by: "dominator"\`: when the top owner's group has at least ${ISLAND_DOORS_MIN_NODES.toLocaleString('en-US')} detached nodes, also list every application-side reference into it (\`memlab_island_doors\`), so a fix is sized against all of them (default true). It costs one walk of the heap.`,
        ),
      format: jsonFormatParam,
      include_naive_sum: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Also print the plain per-node sums of retained size: the "sum over all pinned nodes" line, the summed total in the header and, with `group_by`, the `Total Retained` and `% of Detached` columns (default false). Each counts a nested detached subtree once per ancestor, so it overstates what a fix frees, and is labelled "double-counted; do not quote". The dominator-deduped figures are printed either way. `format: "json"` keeps the two columns for existing readers.',
        ),
      timeout_ms: z
        .number()
        .optional()
        .describe(
          "Wall-clock budget for the WHOLE call in ms, a ladder's rungs and a `baseline` read included (default: 90 s for a census, more on heaps over 10M nodes; a ladder or baseline rung gets a budget scaled to its file size; 0 disables). A census that runs out returns what it found so far, labelled PARTIAL: a lower bound, not the total.",
        ),
    },
    async ({
      output_mode,
      group_by,
      offset,
      limit,
      classify_dev_only,
      only_with_retainer_path,
      run_dir,
      paths,
      segment,
      include_settle,
      baseline,
      island_doors,
      raw_paths,
      include_naive_sum,
      format,
      timeout_ms,
    }) => {
      const includeNaive = include_naive_sum === true;
      const explicitTimeout = typeof timeout_ms === 'number';
      // Set once the census has data: what to print if the report itself
      // then runs out of budget, instead of an error that drops the scan.
      let fallback: (() => string) | null = null;
      try {
        // Ladder mode. A single detached census is a population; the RATE is
        // what says whether it is a leak, and assembling that meant one call
        // per rung plus arithmetic by hand — on the detector most likely to
        // carry the finding.
        if (
          (paths != null && paths.length > 0) ||
          (run_dir != null && run_dir !== '')
        ) {
          return await detachedLadder({
            run_dir,
            paths,
            segment: segment === 'each' ? undefined : segment,
            limit,
            includeSettle: include_settle,
            explicitTimeout,
          });
        }
        const env = getSnapshotEnv();
        if (env === 'node') {
          return toolResult(
            'This is a Node.js snapshot — DOM nodes do not exist in this environment.\n\n' +
              'For Node.js memory investigation, try instead:\n' +
              '- `memlab_duplicated_strings` — find duplicated string instances\n' +
              '- `memlab_closure_inspection` — inspect closure captured variables\n' +
              '- `memlab_largest_objects` — find objects consuming the most memory\n' +
              '- `memlab_class_histogram` — per-class instance counts and sizes',
          );
        }
        const snapshot = getSnapshot();
        // One deadline for every phase below, with a reserve held back so a
        // scan that runs out still reports what it found.
        let budget = phaseBudget();
        let reserveMs = partialReserveMs(budget.totalMs);
        const skipped: string[] = [];
        // Reachability pass (dev roots as sinks) so co-retention via multiple
        // dev roots — e.g. detached DOM held by BOTH the DevTools console and
        // the a11y cache — is correctly counted as a dev/automation artifact.
        // Capped at 60% of the budget: past that, there would be no census.
        let devReach: ReturnType<typeof detachedDevReach> | null = null;
        if (classify_dev_only) {
          budget.arm(0.6, reserveMs);
          try {
            devReach = detachedDevReach(snapshot);
          } catch (err) {
            if (!(err instanceof ScanTimeoutError)) throw err;
            skipped.push(
              'dev-only classification (its reachability pass did not finish in 60% of the budget), so dev-held nodes count as production here',
            );
          }
        }
        const devRoots = devReach?.devRoots ?? null;
        const reached = devReach?.reached ?? undefined;
        const browserContextsOf = (): Set<number> => {
          budget.arm(0.25, reserveMs);
          try {
            return findBrowserOwnedContexts(snapshot);
          } catch (err) {
            if (!(err instanceof ScanTimeoutError)) throw err;
            skipped.push(
              'the detached-browsing-context split (it did not finish in its share of the budget)',
            );
            return new Set();
          }
        };
        const totalNodes = snapshot.nodes.length;

        if (group_by) {
          // Without this the header names only the baseline, as if the
          // table were about it.
          const active = getFilePath();
          if (baseline != null && baseline !== '' && active != null) {
            noteSnapshotRead(active);
          }
          let baselineCounts: Map<string, number> | null = null;
          if (baseline != null && baseline !== '') {
            if (explicitTimeout) budget.arm(0.5, reserveMs);
            try {
              baselineCounts = await detachedGroupCountsAt(
                baseline,
                group_by,
                only_with_retainer_path,
                explicitTimeout,
              );
            } catch (err) {
              if (!(err instanceof ScanTimeoutError)) throw err;
              skipped.push(
                `the \`baseline\` comparison (${rungFailure(err, explicitTimeout, budget.totalMs)} reading it), so no group is compared with it`,
              );
            }
            if (!explicitTimeout && budget.totalMs > 0) {
              // The baseline read had a budget sized to its file; the census
              // gets the call's own, not what the baseline left of it.
              beginAnalysisBudget(budget.totalMs);
              budget = phaseBudget();
              reserveMs = partialReserveMs(budget.totalMs);
            }
          }
          const groups = new Map<string, GroupStats>();
          const resolveOwner = makeDominatorResolver();
          const labelOf = makeGroupLabeler(group_by);
          // Dominator rows are one per owner CLASS (a scope by its closures)
          // and module, not per owner object: a component that leaks once per
          // mount has one owner per mount, and listing each printed the same
          // row 19 times.
          const ownerGroupKey = new Map<number, string>();
          // The module index is a whole-heap pass of its own. Built lazily
          // inside the census, it spent the census's budget on its first row.
          let moduleLabels = group_by === 'dominator';
          if (moduleLabels) {
            budget.arm(0.25, reserveMs);
            try {
              cachedModuleScopes(snapshot);
            } catch (err) {
              if (!(err instanceof ScanTimeoutError)) throw err;
              moduleLabels = false;
              skipped.push(
                "the owner rows' module labels (the module index did not finish in its share of the budget)",
              );
            }
          }
          const keyFor = (node: IHeapNode, owner: IHeapNode | null): string => {
            if (group_by !== 'dominator' || owner == null) {
              return groupKeyOf(group_by, node, owner);
            }
            let k = ownerGroupKey.get(owner.id);
            if (k == null) {
              const module = moduleLabels
                ? sourceOfNode(snapshot, owner).module
                : null;
              k = `${stableOwnerLabel(owner)}${module != null ? ` · ${module}` : ''}`;
              ownerGroupKey.set(owner.id, k);
            }
            return k;
          };
          let totalDetached = 0;
          let totalRetainedAll = 0;
          let devOnlyRetained = 0;
          const split: ReachabilitySplit = emptySplit();
          const browserContexts = browserContextsOf();

          budget.arm(1, reserveMs);
          let scanned = 0;
          let partial = false;
          try {
            snapshot.nodes.forEach(node => {
              scanned++;
              if (!isDetachedDOMNode(node)) return;
              totalDetached++;
              totalRetainedAll += node.retainedSize;
              const pinned = isPinned(node);
              // No retainer path at all is GC-eligible, not dev-only.
              const nodeIsDevOnly =
                devRoots != null && pinned
                  ? classifyDevOnly(node, devRoots, reached).devOnly
                  : false;
              if (pinned) {
                split.pinnedCount++;
                split.pinnedRetained += node.retainedSize;
                split.pinnedIds.push(node.id);
                if (nodeIsDevOnly) split.devOnlyIds.push(node.id);
                if (isBrowserOwned(node, browserContexts)) {
                  split.browserOwnedCount++;
                  split.browserOwnedIds.push(node.id);
                }
              } else {
                split.noPathCount++;
                split.noPathRetained += node.retainedSize;
                split.noPathIds.push(node.id);
              }
              if (nodeIsDevOnly) {
                devOnlyRetained += node.retainedSize;
              }

              // With only_with_retainer_path, exclude GC-eligible (no-path) nodes
              // from the group aggregation — they are still counted in the split.
              if (only_with_retainer_path && !pinned) return;

              // Resolved for every grouping, not just 'dominator': the other keys
              // need it to report how many distinct owners they span.
              const owner = resolveOwner(node);

              const key = keyFor(node, owner);
              const label = baselineCounts != null ? labelOf(key, owner) : key;

              const existing = groups.get(key);
              if (existing) {
                existing.count++;
                existing.totalRetained += node.retainedSize;
                existing.ids.push(node.id);
                if (nodeIsDevOnly) {
                  existing.devOnlyCount++;
                  existing.devExampleId ??= node.id;
                } else if (pinned) {
                  existing.prodPinnedCount++;
                  existing.prodExampleId ??= node.id;
                }
                if (owner) {
                  if (!existing.ownerIds.has(owner.id)) {
                    if (existing.ownerIds.size < MAX_TRACKED_OWNERS) {
                      existing.ownerIds.add(owner.id);
                      existing.ownerRetained += owner.retainedSize;
                    } else {
                      existing.ownersTruncated = true;
                    }
                  }
                } else {
                  existing.ownerlessCount++;
                }
                if (node.retainedSize > existing.maxRetainedSize) {
                  existing.exampleId = node.id;
                  existing.maxRetainedSize = node.retainedSize;
                }
              } else {
                groups.set(key, {
                  count: 1,
                  totalRetained: node.retainedSize,
                  ids: [node.id],
                  exampleId: node.id,
                  maxRetainedSize: node.retainedSize,
                  devOnlyCount: nodeIsDevOnly ? 1 : 0,
                  prodPinnedCount: !nodeIsDevOnly && pinned ? 1 : 0,
                  devExampleId: nodeIsDevOnly ? node.id : null,
                  prodExampleId: !nodeIsDevOnly && pinned ? node.id : null,
                  ownerIds: new Set(owner ? [owner.id] : []),
                  ownersTruncated: false,
                  ownerlessCount: owner ? 0 : 1,
                  // The owner's own retained size, not the sum of the group's
                  // detached nodes: releasing it frees everything it dominates.
                  ownerRetained: owner ? owner.retainedSize : 0,
                  label,
                  provenance: owner ? moduleProvenanceOf(owner) : null,
                });
              }
            });
          } catch (err) {
            if (!(err instanceof ScanTimeoutError)) throw err;
            partial = true;
          }
          if (partial && baselineCounts != null) {
            baselineCounts = null;
            skipped.push(
              'the `baseline` comparison (the census is partial: groups past where it stopped would read as shrunk)',
            );
          }
          budget.arm(1);
          const banner = budgetBanner({
            partial,
            scanned,
            totalNodes,
            budgetMs: budget.totalMs,
            skipped,
          });
          fallback = () =>
            [
              ...banner,
              '> ⚠️ The report itself ran out of budget, so only the raw group counts are shown.',
              '',
              `Detached DOM grouped by ${group_by}: ${formatNumber(totalDetached)} nodes${partial ? ' found so far' : ''}, ${formatNumber(split.pinnedCount)} pinned`,
              '',
              markdownTable(
                ['Group', 'Count', 'Example ID'],
                [...groups.entries()]
                  .sort((a, b) => b[1].count - a[1].count)
                  .slice(0, limit)
                  .map(([k, st]) => [
                    clampLabel(k, 60),
                    formatNumber(st.count),
                    `@${st.exampleId}`,
                  ]),
                new Set([1]),
              ),
            ].join('\n');

          const naiveTotal = includeNaive
            ? `, ${formatBytes(totalRetainedAll)} summed retained (${NAIVE_LABEL})`
            : '';
          if (groups.size === 0) {
            if (totalDetached > 0) {
              return toolResult(
                [
                  ...banner,
                  `Detached DOM grouped by ${group_by}: ${formatNumber(totalDetached)} total nodes${naiveTotal}`,
                  ...formatReachabilitySplit(split, snapshot, {
                    partial,
                    includeNaive,
                  }),
                  only_with_retainer_path
                    ? '_No pinned (retainer-path) detached nodes — all detached DOM is GC-eligible / weak-only, not a leak._'
                    : '',
                ].join('\n'),
              );
            }
            return toolResult(
              [
                ...banner,
                partial
                  ? 'No detached DOM nodes in the part of the heap scanned.'
                  : 'No detached DOM nodes found.',
              ].join('\n'),
            );
          }

          // Per label, not per row: two owners of one class (two `Object`s)
          // are one population to compare with the baseline.
          const byLabel = new Map<string, {count: number; rows: number}>();
          for (const st of groups.values()) {
            const e = byLabel.get(st.label) ?? {count: 0, rows: 0};
            e.count += st.count;
            e.rows++;
            byLabel.set(st.label, e);
          }
          const atBaselineOf = (st: GroupStats) =>
            baselineCounts?.get(st.label) ?? 0;
          const newOf = (st: GroupStats) =>
            (byLabel.get(st.label)?.count ?? 0) - atBaselineOf(st);
          // Ranked by the deduped figure the table shows, not the hidden
          // per-node sum, so every group is deduped before the cut.
          const dedupedOf = new Map(
            [...groups.entries()].map(([key, st]) => [
              key,
              boundedDominatorRetainedSize(new NumericSet(st.ids), snapshot),
            ]),
          );
          const dedupedRetainedOf = (key: string) =>
            dedupedOf.get(key)?.retained ?? 0;
          const sorted = [...groups.entries()]
            .sort(
              (a, b) =>
                (baselineCounts != null ? newOf(b[1]) - newOf(a[1]) : 0) ||
                dedupedRetainedOf(b[0]) - dedupedRetainedOf(a[0]) ||
                b[1].totalRetained - a[1].totalRetained,
            )
            .slice(0, limit);

          const groupLabel =
            group_by === 'element'
              ? 'Element'
              : group_by === 'retainer'
                ? 'Retainer'
                : group_by === 'dominator'
                  ? 'Dominator (accountable owner)'
                  : 'data-testid';

          // Per-group dev-only share. Without this the caller has to run
          // dev_artifacts separately and mentally join the two outputs, which is
          // exactly the step that gets skipped before a group is reported as a
          // production leak.
          const showDevOnly =
            devRoots != null &&
            sorted.some(([, stats]) => stats.devOnlyCount > 0);
          // In dominator mode the owner count is 1 by construction, so the
          // interesting column is what that owner frees; for every other
          // grouping it is how many owners the group is split across.
          const isDominatorMode = group_by === 'dominator';
          // Only widen the table when there is something to say: on a heap with
          // no dev-only or flag-gated owner the column is dead weight.
          const anyFlaggedProvenance = sorted.some(
            ([, st]) =>
              st.provenance != null &&
              (st.provenance.prodReachable === 'no' ||
                st.provenance.prodReachable === 'gated'),
          );
          const ownerCountLabel = (stats: GroupStats): string => {
            const n = stats.ownerIds.size;
            const shown = stats.ownersTruncated ? `${n}+` : String(n);
            if (n === 0) return stats.ownerlessCount > 0 ? 'none' : '-';
            return stats.ownerlessCount > 0 ? `${shown} (+unowned)` : shown;
          };
          // A dominator row names the owner's CLASS (`Array ×21`), which is
          // the stable key across captures but not something to grep for; the
          // edge that holds the owner is (`Context.EVENT_LISTENERS`).
          const heldByOf = (stats: GroupStats): string => {
            const first = stats.ownerIds.values().next();
            if (first.done === true) return '-';
            const owner = snapshot.getNodeById(first.value);
            return owner == null ? '-' : heldByLabel(owner, 40);
          };
          // The plain sums double-count nested subtrees and were quoted as the
          // leak size; JSON readers keep their columns under the old names.
          const isJson = format === 'json';
          const showNaive = includeNaive || isJson;
          const naiveHeaders = showNaive
            ? isJson
              ? ['Total Retained', '% of Detached']
              : [`Total Retained (${NAIVE_LABEL})`, '% of Detached']
            : [];
          const headers = [
            groupLabel,
            ...(isDominatorMode ? ['Held by'] : []),
            'Count',
            ...(baselineCounts != null ? ['At baseline', 'Δ since'] : []),
            ...(showDevOnly ? ['Dev-only'] : []),
            'Deduped Retained',
            ...naiveHeaders,
            ...(isDominatorMode ? ['Owner Frees'] : ['Owners']),
            ...(anyFlaggedProvenance ? ['Owner is'] : []),
            'Example ID',
          ];
          const rightCols = new Set(
            headers.flatMap((h, i) =>
              i > 0 && h !== 'Owner is' && h !== 'Example ID' && h !== 'Held by'
                ? [i]
                : [],
            ),
          );
          const labelShown = new Set<string>();
          const sharedShown = sorted.some(
            ([, st]) => (byLabel.get(st.label)?.rows ?? 1) > 1,
          );
          const rows = sorted.map(([key, stats]) => {
            const pct =
              totalRetainedAll > 0
                ? ((stats.totalRetained / totalRetainedAll) * 100).toFixed(1) +
                  '%'
                : '-';
            const owners =
              isDominatorMode && stats.ownerIds.size > 1
                ? ` ×${ownerCountLabel(stats)}`
                : '';
            const shown = key.length > 60 ? key.slice(0, 57) + '...' : key;
            return [
              `${shown}${owners}`,
              ...(isDominatorMode ? [heldByOf(stats)] : []),
              formatNumber(stats.count),
              ...(baselineCounts != null
                ? (() => {
                    const isShared = (byLabel.get(stats.label)?.rows ?? 1) > 1;
                    // A shared label's counts cover all its rows, so they are
                    // printed once, on its first row.
                    if (isShared && labelShown.has(stats.label)) {
                      return ['″', '″'];
                    }
                    labelShown.add(stats.label);
                    const shared = isShared ? '*' : '';
                    const d = newOf(stats);
                    return [
                      `${formatNumber(atBaselineOf(stats))}${shared}`,
                      `${d >= 0 ? '+' : '−'}${formatNumber(Math.abs(d))}${shared}`,
                    ];
                  })()
                : []),
              ...(showDevOnly
                ? [
                    stats.devOnlyCount === 0
                      ? '—'
                      : stats.devOnlyCount === stats.count
                        ? 'ALL'
                        : `${formatNumber(stats.devOnlyCount)}/${formatNumber(stats.count)}`,
                  ]
                : []),
              (() => {
                const d = dedupedOf.get(key);
                return d == null
                  ? '-'
                  : `${d.exact ? '' : '≤ '}${formatBytes(d.retained)}`;
              })(),
              ...(showNaive ? [formatBytes(stats.totalRetained), pct] : []),
              isDominatorMode
                ? stats.ownerRetained > 0
                  ? // Past the owner cap the sum stops: owners beyond it cannot
                    // be told apart from ones already counted.
                    `${stats.ownersTruncated ? '≥ ' : ''}${formatBytes(stats.ownerRetained)}`
                  : '-'
                : ownerCountLabel(stats),
              ...(anyFlaggedProvenance
                ? [
                    stats.provenance == null
                      ? ''
                      : provenanceCell(stats.provenance),
                  ]
                : []),
              `@${stats.exampleId}`,
            ];
          });

          // The dev-only share belongs in the HEADER, not only in a per-group
          // column. A reader who takes the total at face value files a finding:
          // one measured capture was 98.3% React Fast Refresh, and another was
          // 83% browser-owned `History .context`, in both cases with a real
          // GC-root path so the per-node classification said "pinned —
          // actionable leak". The share is the first thing that decides whether
          // the total means anything.
          const devOnlyTotal = sorted.reduce(
            (sum, [, st]) => sum + st.devOnlyCount,
            0,
          );
          const devOnlyPct =
            totalDetached > 0 ? (devOnlyTotal / totalDetached) * 100 : 0;
          const lines = [
            ...banner,
            `Detached DOM grouped by ${group_by}: ${formatNumber(totalDetached)} total nodes${naiveTotal}`,
            ...(devOnlyTotal > 0
              ? [
                  `**${formatNumber(devOnlyTotal)} of them (${devOnlyPct.toFixed(1)}%) are dev-only** ` +
                    '(React Fast Refresh, DevTools, or the automation bridge) and do not exist in ' +
                    'production. Subtract them before quoting a total: a measured capture read 98.3% ' +
                    'Fast Refresh while every per-node check still said "pinned — actionable leak". ' +
                    `**${formatNumber(split.pinnedCount - split.devOnlyIds.length)} pinned node(s) stay held by the app** once those holders are removed: ` +
                    'an "artifact" verdict covers only the dev-only part.',
                ]
              : []),
            ...formatReachabilitySplit(split, snapshot, {
              partial,
              includeNaive,
            }),
            ...(baselineCounts != null
              ? (() => {
                  const base = [...baselineCounts.values()].reduce(
                    (n, c) => n + c,
                    0,
                  );
                  const counted = [...groups.values()].reduce(
                    (n, st) => n + st.count,
                    0,
                  );
                  return [
                    `**${formatNumber(base)} detached node(s) at the baseline, ${formatNumber(counted)} here (${counted - base >= 0 ? '+' : '−'}${formatNumber(Math.abs(counted - base))}).** ` +
                      'Groups are sorted by **Δ since** the baseline: a group whose nodes were all there already is a standing population, not what this round grew.' +
                      (sharedShown
                        ? ' `*`: several rows share this owner label, and its counts are for all of them together (`″` on the others).'
                        : ''),
                  ];
                })()
              : []),
          ];
          if (only_with_retainer_path) {
            lines.push('_(groups below show pinned nodes only)_');
          }
          const annotator = await annotatorFor({snapshot});
          const known = withKnownColumn(
            headers,
            rows,
            sorted.map(
              ([key, stats]) => annotator?.note(key, stats.label) ?? null,
            ),
            1,
          );
          lines.push(
            '',
            markdownTable(known.headers, known.rows, known.cols(rightCols)),
          );
          if (annotator != null && known.matched > 0) {
            lines.push('', knownFamiliesLine(annotator, known.matched));
          }
          if (
            baselineCounts != null &&
            sorted.some(([, st]) => (byLabel.get(st.label)?.rows ?? 1) > 1)
          ) {
            lines.push(
              '',
              `_* Shared by several owners of the same ${isDominatorMode ? 'class' : 'key'}; the baseline figures are for all of them together. Owners are matched across snapshots by class (a scope by its closure), not node id, because ids change between captures._`,
            );
          }

          if (isDominatorMode) {
            const ownerless = sorted.find(
              ([, s]) => s.ownerIds.size === 0 && s.ownerlessCount > 0,
            );
            lines.push(
              '',
              "_Grouped by the nearest non-detached **dominator**, one row per owner class (a scope by the closures over it) and module; `×N` is how many owner objects the row covers. Releasing the owners frees every detached node in the row. **Owner Frees** is the owners' own retained size — the true, non-overlapping figure, and the amount actually reclaimed (it also covers whatever else the owners hold); `≥` marks a row with more than 1,000 owners, where it is a lower bound. **Deduped Retained** is the row's detached nodes counted once each (a node inside another member's subtree is not added again)._",
              ...(anyFlaggedProvenance
                ? ['', DEV_ONLY_FOOTNOTE, GATED_FOOTNOTE]
                : []),
            );
            // The single most decision-relevant question about any owner is
            // whether cutting ONE edge actually reclaims it. A measured case in
            // this workstream had the same detached subtree held by two
            // independent owners, and an A/B proved that fixing either alone
            // re-attributed the bytes 1:1 and reclaimed nothing. The full
            // independence walk is O(V+E) per node and far too slow to run for
            // every row here, so prefill the call instead of leaving the reader
            // to know it exists.
            const topOwner = sorted.find(([, st]) => st.ownerIds.size > 0);
            if (topOwner != null) {
              // The LARGEST owner, not whichever one happened to be inserted
              // first: `ownerIds` is a Set in traversal order, so taking [0]
              // names a different object on a re-capture of the same page and
              // sends the reader's fix at an arbitrary member of the group.
              // Ties fall back to the lowest id so the pick is total.
              const ownerId = [...topOwner[1].ownerIds].sort((a, b) => {
                const ra = snapshot.getNodeById(a)?.retainedSize ?? 0;
                const rb = snapshot.getNodeById(b)?.retainedSize ?? 0;
                return rb - ra || a - b;
              })[0];
              const ownerNode = snapshot.getNodeById(ownerId);
              const refs = ownerNode?.numOfReferrers ?? 0;
              const path =
                ownerNode != null ? shortestPathSteps(ownerNode) : [];
              if (path.length > 1) {
                // The minified-build check is a whole-heap pass of its own.
                const head =
                  raw_paths === true || partial
                    ? null
                    : moduleHeadOf(
                        snapshot,
                        path.map(st => st.node.id),
                      );
                const shown =
                  head != null
                    ? `module:${head.module}.${path[head.index]?.edgeName ?? '?'} → ${formatProductionPath(path.slice(head.index + 1), 10)}`
                    : formatProductionPath(path, 10);
                lines.push(
                  '',
                  `**Top row's largest owner, shortest path:** ${shown}`,
                );
                // A route walk is a graph search: not on a scan's leftover.
                const route =
                  ownerNode != null && !partial
                    ? formatDevRoute(snapshot, ownerNode)
                    : null;
                if (route != null) lines.push('', route);
                const family = pathFixPattern(shown);
                if (family != null) lines.push('', fixPatternPointer(family));
              }
              lines.push(
                '',
                `**Before sizing a fix against the top owner, check it is the only door:** ` +
                  `\`memlab_retainer_layers({node_id: ${ownerId}})\`` +
                  (refs > 1
                    ? ` — it has **${formatNumber(refs)} referrers**, so more than one may be keeping it alive. ` +
                      `An object with several independent retainers RE-ATTRIBUTES rather than reclaims: cutting one edge moves the bytes to the next holder and the A/B measures zero.`
                    : ' — it reports whether cutting one edge frees the object or merely re-attributes it.'),
              );
              if (
                island_doors &&
                !partial &&
                topOwner[1].count >= ISLAND_DOORS_MIN_NODES
              ) {
                lines.push(...(await doorsInto(topOwner[1].exampleId)));
              }
            }
            if (ownerless) {
              const d = dedupedOf.get(ownerless[0]);
              lines.push(
                `_⚠ ${formatNumber(ownerless[1].count)} node(s) (${d != null && !d.exact ? '≤ ' : ''}${formatBytes(d?.retained ?? 0)}) have **no single owner** — their dominator is the GC root, so they are reachable through two or more independent paths and no one object frees them. Use \`memlab_retainer_summary\` / \`memlab_get_referrers\` to enumerate every path; all of them must be cut._`,
              );
            }
          } else {
            const notSingleOwner = sorted.filter(
              ([, s]) =>
                s.ownerIds.size === 0 ||
                s.ownerIds.size + (s.ownerlessCount > 0 ? 1 : 0) > 1,
            ).length;
            lines.push(
              '',
              `_**Owners** = distinct accountable dominators the group spans (\`none\` = dominated by the GC root, i.e. reachable via ≥2 independent paths). This grouping keys on ${group_by === 'retainer' ? 'the first non-framework retainer along the SHORTEST retainer path, which need not dominate the nodes' : `the node's ${group_by}`}, so only a group with **Owners = 1** is freed by fixing one object.${notSingleOwner > 0 ? ` ${formatNumber(notSingleOwner)} of the ${formatNumber(sorted.length)} groups below are not single-owner — for those, "fixing this frees X" is wrong; re-run with \`group_by: "dominator"\` to see what actually frees them.` : ''} **Deduped Retained** is the group's detached nodes counted once each (a node inside another member's subtree is not added again)._`,
            );
          }
          if (showNaive) {
            lines.push(
              '',
              `_**Total Retained** and **% of Detached** are plain sums over the group (${NAIVE_LABEL}): a nested detached subtree is counted once per ancestor, so they overstate what a fix frees${isDominatorMode ? ' and can exceed Owner Frees' : ''}. Quote **Deduped Retained**${isDominatorMode ? ' or **Owner Frees**' : ''} instead._`,
            );
          }

          if (!partial) lines.push(...devOnlyEvidence(snapshot, sorted));

          if (devRoots != null && devOnlyRetained > 0) {
            const devDeduped = boundedDominatorRetainedSize(
              new NumericSet(split.devOnlyIds),
              snapshot,
            );
            const pct =
              includeNaive && totalRetainedAll > 0
                ? ` (${((devOnlyRetained / totalRetainedAll) * 100).toFixed(0)}% of the summed retained, ${NAIVE_LABEL})`
                : '';
            lines.push(
              '',
              `⚠ **${devDeduped.exact ? '' : '≤ '}${formatBytes(devDeduped.retained)} (dominator-deduped)${pct} of this detached DOM is retained ONLY via dev/automation artifacts** (${devRoots.byId.size > 0 ? summarizeDevRoots(devRoots) : 'dev-only edges such as `_debugOwner`'}) — dev-global retention would be GC'd in production, and a11y/CDP-cache retention is automation-inflated (not present at that scale in a normal session). Exclude it from leak totals; run \`memlab_dev_artifacts\` for the breakdown. The rest is app-held and needs its own explanation; \`memlab_dev_artifacts({node_ids: [<owner>]})\` splits one owner into its tooling-only and app-held bytes.`,
            );
          }

          if (sorted.length > 0) {
            // In dominator mode point at the largest row that HAS an owner —
            // the ownerless bucket can top the table, and "run dominator_chain
            // on it" is meaningless there (it is already at the root).
            const topOwned = isDominatorMode
              ? sorted.find(([, s]) => s.ownerIds.size > 0)
              : undefined;
            lines.push(
              '',
              isDominatorMode
                ? topOwned
                  ? `**Suggested action:** Run \`memlab_dominator_chain\` on the largest owned group's owner to find the accountable application object, then \`memlab_retainer_summary\` on its example (\`@${topOwned[1].exampleId}\`) for the reference that holds it.`
                  : '**Suggested action:** No group has a single owner — every detached node here is reachable via multiple independent paths. Use `memlab_retainer_summary` on an example to enumerate the paths; each one must be cut.'
                : `**Suggested action:** Use \`memlab_retainer_summary\` with node_ids from the top group's example to trace the common retention pattern. Before acting on a group, confirm its **Owners** is 1 — or re-run with \`group_by: "dominator"\`, which groups by what a fix actually frees.`,
            );
          }

          return toolResult(lines.join('\n'));
        }

        const split: ReachabilitySplit = emptySplit();
        const browserContexts2 = browserContextsOf();
        const effectiveLimit =
          output_mode === 'ids' ? Math.min(limit, 10000) : Math.min(limit, 500);
        // [id, retained] of each listed node the census sees: the listing when
        // the census, or the listing pass after it, runs out of budget.
        const seen: Array<[number, number]> = [];
        budget.arm(1, reserveMs);
        let scanned = 0;
        let partial = false;
        try {
          snapshot.nodes.forEach(node => {
            scanned++;
            if (!isDetachedDOMNode(node)) return;
            if (!only_with_retainer_path || isPinned(node)) {
              seen.push([node.id, node.retainedSize]);
            }
            if (isPinned(node)) {
              split.pinnedCount++;
              split.pinnedRetained += node.retainedSize;
              split.pinnedIds.push(node.id);
              if (
                devRoots &&
                classifyDevOnly(node, devRoots, reached).devOnly
              ) {
                split.devOnlyIds.push(node.id);
              }
              if (isBrowserOwned(node, browserContexts2)) {
                split.browserOwnedCount++;
                split.browserOwnedIds.push(node.id);
              }
            } else {
              split.noPathCount++;
              split.noPathRetained += node.retainedSize;
              split.noPathIds.push(node.id);
            }
          });
        } catch (err) {
          if (!(err instanceof ScanTimeoutError)) throw err;
          partial = true;
        }
        budget.arm(1);
        const banner = budgetBanner({
          partial,
          scanned,
          totalNodes,
          budgetMs: budget.totalMs,
          skipped,
        });
        const listSeen = (): string =>
          listFoundNodes(snapshot, seen, {
            outputMode: output_mode as OutputMode,
            offset,
            limit: effectiveLimit,
          });
        if (partial) {
          fallback = () =>
            [
              ...banner,
              '> ⚠️ The report itself ran out of budget, so only the nodes found so far are listed.',
              '',
              listSeen(),
            ].join('\n');
          return toolResult(
            [
              ...banner,
              ...(output_mode === 'ids'
                ? []
                : [
                    ...formatReachabilitySplit(split, snapshot, {
                      partial,
                      includeNaive,
                    }),
                    '',
                  ]),
              listSeen(),
            ].join('\n'),
          );
        }
        fallback = () =>
          [
            ...banner,
            `> ⚠️ The census finished but the listing ran out of budget: ${formatNumber(split.pinnedCount)} pinned and ${formatNumber(split.noPathCount)} no-path detached node(s), listed below from the census.`,
            '',
            listSeen(),
          ].join('\n');

        const predicate = only_with_retainer_path
          ? (n: IHeapNode): boolean => isDetachedDOMNode(n) && isPinned(n)
          : isDetachedDOMNode;

        const result = queryNodes(snapshot, predicate, {
          limit: effectiveLimit,
          offset,
          outputMode: output_mode as OutputMode,
        });

        const splitBlock =
          output_mode === 'ids'
            ? ''
            : formatReachabilitySplit(split, snapshot, {includeNaive}).join(
                '\n',
              ) + '\n\n';
        const output =
          (banner.length > 0 ? banner.join('\n') + '\n\n' : '') +
          splitBlock +
          formatQueryNodesResult(result, offset, effectiveLimit);
        if (result.total_count > 0 && output_mode === 'full') {
          const devNote =
            devRoots && devRoots.byId.size > 0
              ? ` Dev/extension globals (${summarizeDevRoots(devRoots)}) are present — run \`memlab_dev_artifacts\` to exclude DevTools-only retention from leak totals.`
              : '';
          const pinnedNote =
            split.noPathCount > 0
              ? ` ${formatNumber(split.noPathCount)} detached node(s) have no retainer path (likely GC-eligible / weak-only) — pass only_with_retainer_path to focus on the ${formatNumber(split.pinnedCount)} pinned one(s).`
              : '';
          return toolResult(
            output +
              '\n\n---\n\n' +
              '**Suggested action:** Check for missing `removeEventListener` calls, ' +
              'React component cleanup in `useEffect` return, or refs not cleared on unmount. ' +
              'Use `memlab_retainer_trace` on top entries to find the retention path. ' +
              'Use `group_by: "dominator"` to see which objects are accountable for the most detached DOM (releasing one frees its whole group), or `group_by: "retainer"` for the shortest-path view.' +
              pinnedNote +
              devNote,
          );
        }
        return toolResult(output);
      } catch (err) {
        if (err instanceof ScanTimeoutError && fallback != null) {
          return toolResult(fallback());
        }
        return errorResult(err);
      }
    },
  );
}

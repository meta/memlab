/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import {
  boundFiber,
  describeQueue,
  dispatchSetter,
  fiberRenderFunction,
} from '../react-shapes.js';
import {fixPatternPointer} from '../fix-knowledge.js';
import {
  PROBE_R2_MIN,
  probeFindingLines,
  probeFindings,
  rememberProbeFindings,
} from '../probe-findings.js';
import type {ProbeFinding} from '../probe-findings.js';
import {structuredResult} from '../structured.js';
import {fitSlope} from '../slope-stats.js';
import {sourceOfNode} from './module-attribution.js';
import {
  compactRetainerHops,
  formatCompactHops,
  pathEdgeSteps,
} from './retainer-trace.js';
import {findModuleSpans} from './module-source.js';
import fs from 'fs';
import {z} from 'zod';
import {jsonFormatParam} from '../terse-output.js';
import {getSnapshot} from '../heap-state.js';
import {
  resolveRungs,
  withSnapshotAt,
  armScanBudgetFor,
  scaledTimeoutMs,
} from '../snapshot-borrow.js';
import {resolveLadderInputs, segmentEachArg} from '../run-manifest.js';
import {snapshotParam, withSnapshotRef} from '../snapshot-ref.js';
import {
  nearestFiber,
  fiberComponentName,
  isUpdateRecord,
  pendingChain,
} from '../react-shapes.js';
import {
  errorResult,
  escapeRegExp,
  toolResult,
  formatBytes,
  formatNumber,
  markdownTable,
  suggestionsSuppressed,
} from '../utils.js';

interface QueueReport {
  queueId: number;
  component: string;
  length: number;
  /** Self size of the chain's records. */
  bytes: number;
  terminated: 'cycle' | 'end' | 'cap';
}

interface Bucket {
  component: string;
  queues: number;
  records: number;
  bytes: number;
  longest: number;
  capped: number;
  example: number;
}

interface ScanResult {
  reports: QueueReport[];
  totalRecords: number;
  ranked: Bucket[];
  pendingRecords: number;
}

/** A ladder whose records rise less than this share, off a line, is level. */
const RECORDS_NOISE_SHARE = 0.1;

/**
 * The whole per-snapshot measurement, factored out so a ladder can run it on
 * every rung.
 *
 * It was inline in the handler, which made this a single-snapshot tool — and
 * the breadth-vs-length split it exists to report is only meaningful ACROSS
 * rungs. Every round therefore called it once per rung and diffed the tables by
 * hand, which is where the finding actually came from: three hand-copied rows
 * showing one component at exactly +1.000 records/cycle while breadth stayed
 * flat.
 */
/** `setX @ Module` for a queue's setter, or null when none is held by name. */
export function setterLabel(
  snapshot: IHeapSnapshot,
  queue: IHeapNode,
): string | null {
  const setter = dispatchSetter(queue);
  if (setter == null) return null;
  const module =
    setter.context != null
      ? sourceOfNode(snapshot, setter.context).module
      : null;
  return `(no fiber) ${setter.variable}${module != null ? ` @ ${module}` : ''}`;
}

/** Longest compact retainer path printed for an owning fiber. */
const FIBER_PATH_MAX = 240;

/**
 * The owning fiber's shortest retainer path, compact (`root → … → holder →
 * fiber`), so a finding has the holder beside its figure without a second
 * `memlab_retainer_trace` call.
 */
function fiberRetainerPath(fiber: IHeapNode | null): string | null {
  if (fiber == null) return null;
  const steps = pathEdgeSteps(fiber);
  if (steps.length < 2) return null;
  return clipFiberPath(
    `root → ${formatCompactHops(compactRetainerHops(steps))}`,
  );
}

/**
 * `line` cut to `max` characters by dropping hops from its middle: the
 * holder → fiber end is what the section shows, so the tail is kept whole
 * and the cut falls on a hop boundary when there is one.
 */
export function clipFiberPath(line: string, max = FIBER_PATH_MAX): string {
  if (line.length <= max) return line;
  const head = 'root → …';
  let tail = line.slice(line.length - (max - head.length));
  const hop = tail.indexOf(' → ');
  if (hop >= 0) tail = tail.slice(hop);
  return `${head}${tail}`;
}

/** `32.2 KB (40 B/record)`: a component's pending bytes and the unit cost. */
function pendingBytesCell(bytes: number, records: number): string {
  if (records <= 0) return '—';
  return `${formatBytes(bytes)} (${formatBytes(Math.round(bytes / records))}/record)`;
}

/** The queue's fiber: exact from its setter's bound arguments, else searched. */
function queueFiber(queue: IHeapNode, maxHops: number): IHeapNode | null {
  return boundFiber(queue) ?? nearestFiber(queue, maxHops);
}

interface SiteDetail {
  /** `setX(value)` as it would be written at the call site. */
  call: string;
  setter: string | null;
  module: string | null;
  bailout: boolean | null;
  statefulOrdinal: number | null;
  /** The owning fiber's compact retainer path, null without a fiber. */
  fiberPath: string | null;
  fiberId: number | null;
}

/**
 * Hook, setter and bailout verdict for each component's longest queue.
 *
 * Single-snapshot mode prints these for the snapshot it was given; a ladder
 * read them nowhere, so the rows that grew named a component but not the
 * `setState` call to guard, and every finding re-ran the single-snapshot mode
 * on the last rung to get it.
 */
function siteDetails(
  snapshot: IHeapSnapshot,
  ranked: readonly Bucket[],
  maxHops: number,
  cap: number,
): Map<string, SiteDetail> {
  const out = new Map<string, SiteDetail>();
  for (const b of ranked.slice(0, cap)) {
    const queue = snapshot.getNodeById(b.example);
    if (queue == null) continue;
    const fiber = queueFiber(queue, maxHops);
    const d = describeQueue(queue, fiber);
    const setter = dispatchSetter(queue);
    const module =
      setter?.context != null
        ? sourceOfNode(snapshot, setter.context).module
        : null;
    out.set(b.component, {
      call: `${setter?.variable ?? 'setState'}(${d.lastRenderedState})`,
      setter: setter?.variable ?? null,
      module,
      bailout: d.bailout,
      statefulOrdinal: d.hook?.statefulOrdinal ?? null,
      fiberPath: fiberRetainerPath(fiber),
      fiberId: fiber?.id ?? null,
    });
  }
  return out;
}

/** The ladder table's cell for one component's site. */
function siteCell(site: SiteDetail | undefined): string {
  if (site == null) return '—';
  const verdict =
    site.bailout === true
      ? '**no-op**'
      : site.bailout === false
        ? 'changes value'
        : '?';
  const where = [
    site.statefulOrdinal != null ? `state #${site.statefulOrdinal}` : null,
    site.module,
  ]
    .filter(Boolean)
    .join(', ');
  return `\`${site.call}\` ${verdict}${where !== '' ? ` (${where})` : ''}`;
}

/**
 * The component name, with its module when the name is minified.
 *
 * A production bundle names components `C`, `r`, `b`; several components in
 * one table then share a name and none of them can be looked up. The module
 * is read from the render function's scope chain, which minification keeps.
 */
function componentLabel(
  snapshot: IHeapSnapshot,
  fiber: IHeapNode,
  moduleCache: Map<number, string | null>,
): string | null {
  const name = fiberComponentName(fiber);
  if (name == null || name.replace(/[<>]/g, '').length > 2) return name;
  const fn = fiberRenderFunction(fiber);
  if (fn == null) return name;
  let module = moduleCache.get(fn.id);
  if (module === undefined) {
    module = sourceOfNode(snapshot, fn).module;
    moduleCache.set(fn.id, module);
  }
  return module != null ? `${name} [${module}]` : name;
}

function scanUpdateQueues(
  snapshot: IHeapSnapshot,
  maxChain: number,
  maxHops: number,
): ScanResult {
  // A queue is recognised by holding a `pending` edge to an update
  // record, rather than by name: `queue` is minified and the hook object
  // it hangs off is a plain Object.
  const queues: IHeapNode[] = [];
  let totalRecords = 0;
  snapshot.nodes.forEach(node => {
    if (node.type !== 'object') return;
    if (isUpdateRecord(node)) totalRecords++;
    for (const edge of node.references) {
      if (edge.type !== 'property') continue;
      if (String(edge.name_or_index) !== 'pending') continue;
      if (isUpdateRecord(edge.toNode)) queues.push(node);
      break;
    }
  });

  const reports: QueueReport[] = [];
  const moduleCache = new Map<number, string | null>();
  for (const queue of queues) {
    let head: IHeapNode | null = null;
    for (const edge of queue.references) {
      if (String(edge.name_or_index) === 'pending') {
        head = edge.toNode;
        break;
      }
    }
    if (head == null) continue;
    const {length, bytes, terminated} = pendingChain(head, maxChain);
    const fiber = queueFiber(queue, maxHops);
    const name =
      fiber != null ? componentLabel(snapshot, fiber, moduleCache) : null;
    reports.push({
      queueId: queue.id,
      // With no fiber in reach, the setter's variable (and the module whose
      // scope holds it — the custom hook's file) is what names the state.
      // Lumping such queues as one "(unattributed)" row hid four different
      // setters behind one rate.
      component: name ?? setterLabel(snapshot, queue) ?? '(unattributed)',
      length,
      bytes,
      terminated,
    });
  }

  const byComponent = new Map<string, Bucket>();
  for (const r of reports) {
    let b = byComponent.get(r.component);
    if (!b) {
      b = {
        component: r.component,
        queues: 0,
        records: 0,
        bytes: 0,
        longest: 0,
        capped: 0,
        example: r.queueId,
      };
      byComponent.set(r.component, b);
    }
    b.queues++;
    b.records += r.length;
    b.bytes += r.bytes;
    if (r.length > b.longest) {
      b.longest = r.length;
      b.example = r.queueId;
    }
    if (r.terminated === 'cap') b.capped++;
  }

  const ranked = [...byComponent.values()].sort(
    (a, b) => b.records - a.records,
  );
  return {
    reports,
    totalRecords,
    ranked,
    pendingRecords: reports.reduce((s, r) => s + r.length, 0),
  };
}

/** The longest pending chain a census walks. */
const CENSUS_MAX_CHAIN = 100000;

/**
 * Pending React update records per component (or setter) label, as the
 * `memlab_react_update_queues` table names them, with the queue holding the
 * longest chain of each: the census a leak-gate `update` row counts.
 */
export function updateQueueCensus(snapshot: IHeapSnapshot): {
  counts: Map<string, number>;
  total: number;
  examples: Map<string, number>;
} {
  const scan = scanUpdateQueues(snapshot, CENSUS_MAX_CHAIN, 12);
  const counts = new Map<string, number>();
  const examples = new Map<string, number>();
  for (const b of scan.ranked) {
    counts.set(b.component, b.records);
    examples.set(b.component, b.example);
  }
  return {counts, total: scan.pendingRecords, examples};
}

/**
 * The pending update records of every queue of the components (or setters)
 * `components` names, as `updateQueueCensus` names them, by name.
 */
export function updateRecordIds(
  snapshot: IHeapSnapshot,
  components: ReadonlySet<string>,
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (components.size === 0) return out;
  for (const r of scanUpdateQueues(snapshot, CENSUS_MAX_CHAIN, 12).reports) {
    if (!components.has(r.component)) continue;
    const queue = snapshot.getNodeById(r.queueId);
    let cur: IHeapNode | null = null;
    for (const edge of queue?.references ?? []) {
      if (String(edge.name_or_index) === 'pending') {
        cur = edge.toNode;
        break;
      }
    }
    const ids = out.get(r.component) ?? [];
    const seen = new Set<number>();
    // The walk `pendingChain` counts, with the same cap.
    while (cur != null && !seen.has(cur.id) && seen.size < CENSUS_MAX_CHAIN) {
      seen.add(cur.id);
      ids.push(cur.id);
      let next: IHeapNode | null = null;
      for (const edge of cur.references) {
        if (String(edge.name_or_index) !== 'next') continue;
        next = edge.toNode.id > 3 ? edge.toNode : null;
        break;
      }
      cur = next;
    }
    out.set(r.component, ids);
  }
  return out;
}

/**
 * Classify a per-rung series as flat / shrink / step / linear / uneven.
 *
 * Endpoints alone cannot tell a leak from a first-mount cost: 0 → 900 reads the
 * same whether the 900 arrived on rung 1 and then held, or accrued evenly. Only
 * the second survives a per-cycle rate, and filing the first as a leak is how
 * this family already produced one retraction.
 */
function seriesShape(series: readonly number[]): string {
  if (series.length < 3) return '—';
  const total = series[series.length - 1] - series[0];
  const steps: number[] = [];
  for (let i = 1; i < series.length; i++) steps.push(series[i] - series[i - 1]);
  // Matching endpoints are not enough to call a series flat: [0, 500, 0] is a
  // spike and a return, and labelling it `flat` is the same misreading the
  // `shrink` branch below guards against — a reader scanning this column takes
  // `flat` to mean "nothing happened here".
  if (total === 0) return steps.every(d => d === 0) ? 'flat' : 'uneven';
  // A net DECREASE is not "flat" — a population being cleaned up is the one
  // thing a reader most wants to see next to a growing row — but it only
  // earns the name if it actually decreases throughout. [100, 0, 200, 50]
  // nets -50 while being pure noise, and calling that `shrink` reads as
  // orderly cleanup.
  if (total < 0) {
    return steps.every(d => d <= 0) ? 'shrink' : 'uneven';
  }
  // Checked BEFORE the step-magnitude test. An interior decrease disqualifies
  // every named shape here: `step` promises "jumps once and then holds" and
  // `linear` is the one shape the table says survives a per-cycle rate, so a
  // series that dips and recovers must not be given either label. Ordering
  // this after the magnitude test let [0, 200, 100, 250] read as `step`.
  if (steps.some(d => d < 0)) return 'uneven';
  // One rung carrying nearly all of the growth is a step, however clean the
  // endpoint-to-endpoint rate looks.
  if (Math.max(...steps) >= total * 0.8) return 'step';
  const flatSteps = steps.filter(d => d === 0).length;
  return flatSteps <= 1 ? 'linear' : 'uneven';
}

/**
 * Breadth and length across a whole ladder, in one call.
 *
 * The two numbers have to be read SEPARATELY and against the same cycle axis:
 * flat breadth with rising records is accumulation inside existing queues (the
 * leak), while rising breadth at ~1 record each is just more hooks mounted.
 * Reporting them together, per component, is what turns this from a census into
 * a verdict.
 */
async function ladderReport(args: {
  paths?: string[];
  run_dir?: string;
  segment?: number | 'all';
  max_chain: number;
  max_hops: number;
  limit: number;
}): Promise<
  ReturnType<typeof toolResult> | ReturnType<typeof structuredResult>
> {
  const inputs = resolveLadderInputs({
    run_dir: args.run_dir,
    paths: args.paths,
    segment: args.segment,
  });
  if (inputs.paths.length < 2) {
    return errorResult(
      new Error(
        'A ladder needs at least 2 rungs; with one, "grew at every step" and "grew overall" are the same statement.',
      ),
    );
  }
  const {rungs, largestMB} = resolveRungs(inputs.paths);
  const key = ladderKey(rungs, inputs, args);
  const prior = key != null ? recentLadders.get(key) : undefined;
  if (key != null && prior != null) {
    // Re-inserted so a report that keeps being reused is evicted last.
    recentLadders.delete(key);
    recentLadders.set(key, prior);
    return structuredResult(
      [
        `_Same rungs and arguments as a call at ${new Date(prior.at).toLocaleTimeString('en-US', {hour12: false})} in this session (yours, or the analysis battery's step); reused instead of rescanned._`,
        '',
        prior.text,
        ...ladderTrailer(),
      ].join('\n'),
      {probe_findings: prior.findings},
      {snapshot: null},
    );
  }
  armScanBudgetFor(scaledTimeoutMs(largestMB));

  const perRung: ScanResult[] = [];
  let sites = new Map<string, SiteDetail>();
  for (const [i, rung] of rungs.entries()) {
    armScanBudgetFor(scaledTimeoutMs(largestMB));
    const isLast = i === rungs.length - 1;
    const res = await withSnapshotAt(rung.localPath, snap => {
      const scan = scanUpdateQueues(snap, args.max_chain, args.max_hops);
      // The last rung holds the longest chains, so its example queue per
      // component is the one whose setter and pending values decide the fix.
      // Ranked by growth since the first rung, as the table below is: ranked
      // by size, a component the table lists could fall past the cap and
      // lose its setter and its place among the no-op sites.
      if (isLast) {
        const before = new Map(
          (perRung[0]?.ranked ?? []).map(b => [b.component, b.records]),
        );
        sites = siteDetails(
          snap,
          [...scan.ranked].sort(
            (x, y) =>
              y.records -
              (before.get(y.component) ?? 0) -
              (x.records - (before.get(x.component) ?? 0)),
          ),
          args.max_hops,
          Math.max(args.limit, 20),
        );
      }
      return scan;
    });
    perRung.push(res);
  }

  const axis = inputs.cyclesPerRung;
  const cycleSpan =
    axis != null && axis.length === perRung.length
      ? axis[axis.length - 1] - axis[0]
      : null;
  const rate = (first: number, last: number): string =>
    cycleSpan != null && cycleSpan > 0
      ? ((last - first) / cycleSpan).toFixed(3)
      : '—';

  /**
   * Records per QUEUE per cycle — the number that transfers between surfaces.
   *
   * `Δ/cycle` is a property of this round: it scales with how many instances
   * happened to be mounted, so it predicts nothing about another surface or
   * about production. Divided by the queue count it becomes the per-instance
   * cost, and a sweep's best result was exactly this quantity turned into a
   * product law — `records/cycle = mounted queues × events per cycle`,
   * verified to 0.04–0.2% on three surfaces. The tool already printed both
   * factors side by side; it was one division away from printing the law.
   *
   * Measured: `ChatRowChatItem` read 13 queues and +13.000 records/cycle.
   * That the quotient is an INTEGER is the mechanism — one record per
   * instance per event — so it is flagged rather than left to be noticed.
   */
  const INTEGER_TOLERANCE = 0.01;
  const perQueuePerCycle = (
    first: number,
    last: number,
    queues: number,
  ): string => {
    if (cycleSpan == null || cycleSpan <= 0) return '—';
    if (queues <= 0) return '—';
    const v = (last - first) / cycleSpan / queues;
    const nearest = Math.round(v);
    // ABSOLUTE, not relative to `nearest`. A relative window widens with
    // the quotient — at nearest = 99 it is ±0.99 — so 99.400 printed as
    // "exactly 99/instance/event", asserting the exact per-instance
    // mechanism this flag exists to reveal about a value that visibly is
    // not an integer. The claim is "this is a whole number", so the
    // tolerance has to be a fixed distance from one.
    const exact = nearest !== 0 && Math.abs(v - nearest) <= INTEGER_TOLERANCE;
    return exact
      ? `**${v.toFixed(3)}** ← exactly ${nearest}/instance/event`
      : v.toFixed(3);
  };

  const lines: string[] = [
    '## React update queues across the ladder',
    '',
    `_${rungs.length} rungs${axis != null ? `, cycle axis [${axis.join(', ')}]${inputs.source === 'assumed-even' ? ' (ASSUMED even — pass `run_dir` for the measured axis)' : ' (measured)'}` : ', no cycle axis — pass `run_dir` for per-cycle rates'}._`,
    '',
  ];

  const breadth = perRung.map(r => r.reports.length);
  const records = perRung.map(r => r.pendingRecords);
  lines.push(
    markdownTable(
      ['Rung', ...rungs.map(r => r.label.replace(/^.*\//, ''))],
      [
        ['Breadth (queues)', ...breadth.map(v => formatNumber(v))],
        ['Length (pending records)', ...records.map(v => formatNumber(v))],
      ],
      new Set(rungs.map((_, i) => i + 1)),
    ),
    '',
    `**Breadth ${breadth[0]} → ${breadth[breadth.length - 1]}** (${rate(breadth[0], breadth[breadth.length - 1])}/cycle) · ` +
      `**Records ${formatNumber(records[0])} → ${formatNumber(records[records.length - 1])}** (${rate(records[0], records[records.length - 1])}/cycle)`,
    '',
  );

  // The discriminator is whether breadth ROSE, not whether it was constant.
  // A ladder that ends with FEWER queues than it started (components unmounted)
  // while records climb is the accumulation shape just as much as a flat one is
  // — arguably more so. Testing `every(v => v === breadth[0])` called
  // 64/64/64/63 "both rising" and pointed the reader at the wrong conclusion.
  const first = records[0];
  const last = records[records.length - 1];
  const breadthDelta = breadth[breadth.length - 1] - breadth[0];
  const breadthRose = breadthDelta > 0;
  const recordsRising = last > first;
  const perQueueFirst = breadth[0] > 0 ? first / breadth[0] : 0;
  const perQueueLast =
    breadth[breadth.length - 1] > 0 ? last / breadth[breadth.length - 1] : 0;
  const measuredAxis =
    axis != null && axis.length === perRung.length ? axis : null;
  const fitAxis = measuredAxis ?? perRung.map((_, i) => i);
  const slopeUnit = measuredAxis != null ? 'cycle' : 'rung';
  // Records a few percent up end to end and not on a line are noise around
  // a level, not a climb.
  const recordsFit = fitSlope(fitAxis, records);
  const recordsNoise =
    recordsRising &&
    records.length >= 3 &&
    recordsFit.r2 < PROBE_R2_MIN &&
    last - first < RECORDS_NOISE_SHARE * first;
  lines.push(
    recordsNoise
      ? `**Verdict: records only wandered ${formatNumber(first)} → ${formatNumber(last)} (${recordsFit.slope.toFixed(3)}/${slopeUnit}, r² ${recordsFit.r2.toFixed(2)}): under ${RECORDS_NOISE_SHARE * 100}% up and not on a line (r² < ${PROBE_R2_MIN}), so not the leak shape.**`
      : !breadthRose && recordsRising
        ? `**Verdict: breadth did NOT rise (${breadth[0]} → ${breadth[breadth.length - 1]}) while records climbed — accumulation inside existing queues. This is the leak shape, and it is what to file.**`
        : breadthRose && recordsRising
          ? `**Verdict: BOTH rose** (queues +${formatNumber(breadthDelta)}, records +${formatNumber(last - first)}). Separate them before concluding, or the write-up will attribute mounting to leaking: records per queue went ${perQueueFirst.toFixed(1)} → ${perQueueLast.toFixed(1)}${perQueueLast > perQueueFirst * 1.5 ? ', which is still accumulation on top of the mounting' : ', consistent with mounting alone'}.`
          : '**Verdict: records did not rise across the ladder.**',
    '',
  );

  // Per component, first vs last rung — the row that names the owner.
  const names = new Set<string>();
  for (const r of perRung) for (const b of r.ranked) names.add(b.component);
  const firstOf = (rungIdx: number, name: string): Bucket | undefined =>
    perRung[rungIdx].ranked.find(b => b.component === name);
  const rows = [...names]
    .map(name => {
      const a = firstOf(0, name);
      const z = firstOf(perRung.length - 1, name);
      const series = perRung.map((_, i) => firstOf(i, name)?.records ?? 0);
      const fit = fitSlope(fitAxis, series);
      return {
        name,
        q0: a?.queues ?? 0,
        q1: z?.queues ?? 0,
        r0: a?.records ?? 0,
        r1: z?.records ?? 0,
        series,
        longest: z?.longest ?? 0,
        bytes: z?.bytes ?? 0,
        slope: fit.slope,
        r2: fit.r2,
      };
    })
    // By least-squares slope: endpoints alone rank a component that spiked
    // on the last rung above one that grew on every rung.
    .sort((x, y) => y.slope - x.slope || y.r1 - y.r0 - (x.r1 - x.r0));

  lines.push(
    markdownTable(
      [
        'Component',
        'Queues (first → last)',
        'Records per rung',
        'Δ records',
        'Δ/cycle',
        `LSQ slope/${slopeUnit} (r²)`,
        'Δ/cycle/queue',
        'Shape',
        'Longest chain',
        'Pending bytes (last rung)',
        'Setter (last rung)',
      ],
      rows
        .slice(0, args.limit)
        .map(r => [
          r.name,
          `${formatNumber(r.q0)} → ${formatNumber(r.q1)}`,
          r.series.map(v => formatNumber(v)).join(' · '),
          formatNumber(r.r1 - r.r0),
          rate(r.r0, r.r1),
          `${r.slope.toFixed(3)} (${r.r2.toFixed(2)})`,
          perQueuePerCycle(r.r0, r.r1, r.q1),
          seriesShape(r.series),
          formatNumber(r.longest),
          pendingBytesCell(r.bytes, r.r1),
          siteCell(sites.get(r.name)),
        ]),
      new Set([3, 4, 5, 6, 8, 9]),
    ),
    '',
  );
  const growingPaths = rows
    .slice(0, args.limit)
    .filter(r => r.r1 > r.r0 && sites.get(r.name)?.fiberPath != null)
    .slice(0, 10);
  if (growingPaths.length > 0) {
    lines.push(
      '### Owning fiber retainer path (longest queue, last rung)',
      '',
      ...growingPaths.map(r => {
        const site = sites.get(r.name);
        return `- **${r.name}** fiber @${site?.fiberId}: \`${site?.fiberPath}\``;
      }),
      '',
    );
  }
  // The rows to fix first: they grow linearly and every pending record is
  // the value already rendered, so a guard at the named call removes them.
  const allNoOps = rows.filter(
    r =>
      r.r1 > r.r0 &&
      seriesShape(r.series) === 'linear' &&
      sites.get(r.name)?.bailout === true,
  );
  const noOps = allNoOps.slice(0, args.limit);
  if (noOps.length > 0) {
    lines.push(
      `### No-op \`setState\` sites that grow linearly (${noOps.length})`,
      '',
      ...noOps.map(r => {
        const site = sites.get(r.name);
        return `- \`${site?.call}\` in **${r.name}**${site?.module != null ? ` (setter in \`${site.module}\`)` : ''}: ${rate(r.r0, r.r1)} records/cycle, every pending record the value already rendered. Skip the call when the value is unchanged.`;
      }),
      '',
      fixPatternPointer('noop-setstate'),
      '',
    );
  }
  const shared = sharedTriggerGroups(
    allNoOps.map(r => ({name: r.name, rate: rate(r.r0, r.r1)})),
  );
  if (shared.length > 0) {
    lines.push(
      `### Probably one trigger (${shared.length} group(s))`,
      '',
      ...shared.map(
        g =>
          `- **${g.names.length} components at exactly ${g.rate} records/cycle, every update a no-op:** ${g.names
            .map(n => `**${n}** (\`${sites.get(n)?.call ?? 'setState'}\`)`)
            .join(', ')}.`,
      ),
      '',
      '_Equal per-cycle rates where every pending update is a no-op usually mean one event (a document-level class or attribute change, a shared store or listener) calls each of these setters once per cycle. Find that event: guarding it once may clear every row of the group._',
      '',
    );
  }
  const findings = probeFindings(
    rows.map(r => {
      const site = sites.get(r.name);
      // The counts sum every queue the component owns, so the finding is
      // keyed by the component; its longest queue's hook is only an example.
      const hook = [
        site?.statefulOrdinal != null ? `state #${site.statefulOrdinal}` : null,
        site?.setter ?? null,
      ]
        .filter(Boolean)
        .join(', ');
      return {
        probe: 'react_update_queues',
        component: r.name,
        counts: r.series,
        bytes: r.bytes,
        example: hook !== '' ? `longest queue: ${hook}` : null,
      };
    }),
    undefined,
    measuredAxis,
  );
  rememberProbeFindings(
    rungs.map(r => r.localPath),
    findings,
    args.run_dir,
  );
  lines.push(...probeFindingLines(findings, measuredAxis != null));
  lines.push(
    '_`Δ/cycle/queue` is the number that TRANSFERS. `Δ/cycle` scales with how many instances this round happened to mount, so it predicts nothing about another surface or about production; per instance per cycle is the unit cost, and multiplying it by the mounted count on any surface predicts that surface. A quotient that lands on a whole number is the mechanism itself — "one record per instance per event" — and is flagged inline._',
    '',
    '_A component whose QUEUES stay flat while its RECORDS climb is lengthening one chain — the eager-bailout shape. One whose queues climb in step with its records is just mounting more hooks._',
    '',
    '_Read the per-rung series, not just the endpoints. A `step` jumps once and then holds — that is first-mount cost, and filing it as a leak is a retraction waiting to happen. Only `linear` survives a per-cycle rate._',
  );

  const text = lines.join('\n');
  if (key != null) {
    recentLadders.set(key, {at: Date.now(), text, findings});
    for (const k of recentLadders.keys()) {
      if (recentLadders.size <= RECENT_LADDERS) break;
      recentLadders.delete(k);
    }
  }
  return structuredResult(
    [text, ...ladderTrailer()].join('\n'),
    {probe_findings: findings},
    {snapshot: null},
  );
}

/**
 * Components whose no-op chains grow at the very same per-cycle rate, in
 * groups of two or more: rows that one trigger probably feeds. Rates are
 * compared as printed (three decimals); rows without a cycle axis (`—`) or
 * with a zero rate are never grouped.
 */
export function sharedTriggerGroups(
  rows: ReadonlyArray<{name: string; rate: string}>,
): Array<{rate: string; names: string[]}> {
  const byRate = new Map<string, string[]>();
  for (const r of rows) {
    if (r.rate === '—' || Number(r.rate) <= 0) continue;
    const names = byRate.get(r.rate) ?? [];
    names.push(r.name);
    byRate.set(r.rate, names);
  }
  return [...byRate.entries()]
    .filter(([, names]) => names.length >= 2)
    .map(([rate, names]) => ({rate, names}))
    .sort((a, b) => Number(b.rate) - Number(a.rate));
}

function ladderTrailer(): string[] {
  if (suggestionsSuppressed('memlab_react_update_queues')) return [];
  return [
    '',
    '**Suggested next steps**',
    '- `memlab_replicate` before filing: this family has produced a retraction when a single run was trusted.',
    '- `memlab_verify_fix({metric_kind: "pending_chain", locator: "<Owner>.<property>"})` once both arms are driven.',
  ];
}

/**
 * Ladder reports by input, so a call repeating one the battery just made
 * returns in milliseconds instead of re-walking every rung. A rung rewritten
 * in place changes its size or mtime, and so its key.
 */
const RECENT_LADDERS = 8;
const recentLadders = new Map<
  string,
  {at: number; text: string; findings: ProbeFinding[]}
>();

function ladderKey(
  rungs: readonly {localPath: string}[],
  inputs: ReturnType<typeof resolveLadderInputs>,
  args: {max_chain: number; max_hops: number; limit: number},
): string | null {
  try {
    return JSON.stringify([
      rungs.map(r => {
        const st = fs.statSync(r.localPath);
        return [r.localPath, st.size, st.mtimeMs];
      }),
      inputs.cyclesPerRung,
      inputs.source,
      args.max_chain,
      args.max_hops,
      args.limit,
    ]);
  } catch {
    return null;
  }
}

/** One statement around `at`, on one line, at most `max` characters. */
function statementAt(text: string, at: number, len: number, max = 140): string {
  let from = at;
  while (from > 0 && from > at - 80 && !';{}\n'.includes(text[from - 1])) {
    from--;
  }
  let to = at + len;
  while (to < text.length && to < at + len + 100 && !';\n'.includes(text[to])) {
    to++;
  }
  const flat = text.slice(from, to).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

interface HookSource {
  declaration: string | null;
  /** The declaration is the Nth `useState`/`useReducer` in the module, not a match on the setter. */
  approximate: boolean;
  calls: number;
  shown: string[];
}

/**
 * The served source behind one hook: its `[x, setX] = useState(…)` line and
 * the setter's call sites, read from `module`'s `__d` span. Without a setter
 * match, the `ordinal`-th stateful hook call in the module stands in, marked
 * approximate: a module can hold several components.
 */
export function hookSource(
  snapshot: IHeapSnapshot,
  module: string,
  setter: string | null,
  ordinal: number | null,
): HookSource | null {
  // Module scopes name `Foo.react` as `Foo_react`; the bundle registers the
  // former.
  let spans = findModuleSpans(snapshot, module);
  if (spans.length === 0 && /_[a-z]+$/.test(module)) {
    spans = findModuleSpans(snapshot, module.replace(/_([a-z]+)$/, '.$1'));
  }
  if (spans.length === 0) return null;
  const text = spans.map(sp => sp.text).join('\n');
  let declaration: string | null = null;
  let approximate = false;
  if (setter != null) {
    const m = new RegExp(
      `\\[\\s*[\\w$]+\\s*,\\s*${escapeRegExp(setter)}\\s*\\]\\s*=\\s*(?:[\\w$.]+\\.)?use(?:State|Reducer)\\s*\\(`,
    ).exec(text);
    if (m != null) declaration = statementAt(text, m.index, m[0].length);
    // Transpiled: `_useState = useState(x), …, setX = _useState[1]`.
    const tuple = new RegExp(
      `(?<![\\w$.])${escapeRegExp(setter)}\\s*=\\s*([\\w$]+)\\[1\\]`,
    ).exec(text);
    if (declaration == null && tuple != null) {
      const call = new RegExp(
        `(?<![\\w$.])${escapeRegExp(tuple[1])}\\s*=\\s*(?:[\\w$.]+\\.)?use(?:State|Reducer)\\s*\\(`,
      ).exec(text);
      if (call != null) {
        declaration = statementAt(text, call.index, call[0].length);
      }
    }
  }
  if (declaration == null && ordinal != null) {
    const re = /\buse(?:State|Reducer)\s*\(/g;
    let n = 0;
    for (let m = re.exec(text); m != null; m = re.exec(text)) {
      if (++n === ordinal) {
        declaration = statementAt(text, m.index, m[0].length);
        approximate = true;
        break;
      }
    }
  }
  const shown: string[] = [];
  let calls = 0;
  if (setter != null) {
    const re = new RegExp(`(?<![\\w$.])${escapeRegExp(setter)}\\s*\\(`, 'g');
    for (let m = re.exec(text); m != null; m = re.exec(text)) {
      calls++;
      if (shown.length < 3)
        shown.push(statementAt(text, m.index, m[0].length, 90));
    }
  }
  return {declaration, approximate, calls, shown};
}

/** One snapshot's queues: the active one, or the one `withSnapshotRef` lent. */
function singleSnapshotReport(
  max_chain: number,
  max_hops: number,
  limit: number,
): ReturnType<typeof toolResult> {
  const snapshot = getSnapshot();
  const {reports, totalRecords, ranked, pendingRecords} = scanUpdateQueues(
    snapshot,
    max_chain,
    max_hops,
  );

  if (reports.length === 0) {
    return toolResult(
      'No React update queue in this snapshot holds a pending chain.\n\n' +
        `${formatNumber(totalRecords)} update record(s) exist in total. If that number is large while no queue holds one, the records are retained by something OTHER than a live queue — which is a different (and usually more interesting) finding: trace one with \`memlab_retainer_trace\`.`,
    );
  }

  const shown = ranked.slice(0, limit);
  const anyCapped = reports.some(r => r.terminated === 'cap');

  const lines: string[] = [
    '## React update queues holding a pending chain',
    '',
    `**Breadth: ${formatNumber(reports.length)} queue(s)** · **Length: ${formatNumber(pendingRecords)} pending record(s)** · ` +
      `${formatNumber(totalRecords)} update record(s) exist in the heap in total.`,
    '',
    markdownTable(
      [
        'Component',
        'Queues',
        'Pending records',
        'Pending bytes',
        'Longest chain',
        'Example',
      ],
      shown.map(b => [
        b.component + (b.capped > 0 ? ' ⚠' : ''),
        formatNumber(b.queues),
        formatNumber(b.records),
        pendingBytesCell(b.bytes, b.records),
        formatNumber(b.longest),
        `@${b.example}`,
      ]),
      new Set([1, 2, 3, 4]),
    ),
    '',
  ];
  if (ranked.length > shown.length) {
    lines.push(
      `_${formatNumber(ranked.length - shown.length)} further component(s) not shown; raise \`limit\`._`,
      '',
    );
  }
  // The questions every eager-bailout finding asked by hand: WHICH hook
  // (the stateful ordinal maps it to the Nth useState in source), what
  // is being dispatched, and whether each pending action equals the
  // last rendered state — the bailout signature.
  const details = shown.slice(0, 10).flatMap(b => {
    const queue = snapshot.getNodeById(b.example);
    if (queue == null) return [];
    const fiber = queueFiber(queue, max_hops);
    return [{b, d: describeQueue(queue, fiber), fiber}];
  });
  const bailouts = details.filter(({d}) => d.bailout === true);
  if (bailouts.length > 0) {
    lines.push(
      `### Eager-state bailout sites (${bailouts.length})`,
      '',
      ...bailouts.map(({b, d}) => {
        const queue = snapshot.getNodeById(b.example);
        const setter = queue != null ? dispatchSetter(queue) : null;
        const module =
          setter?.context != null
            ? sourceOfNode(snapshot, setter.context).module
            : null;
        const call = `${setter?.variable ?? 'setState'}(${d.lastRenderedState})`;
        return (
          `- \`eager-bailout: ${call} @ ${b.component}\`${module != null ? ` (setter in \`${module}\`)` : ''}: ` +
          `${formatNumber(b.records)} pending record(s) on ${formatNumber(b.queues)} queue(s), every one the value already rendered.`
        );
      }),
      '',
      '_Each no-op `setState(sameValue)` that misses the eager-state fast path leaves its record on the queue until the component next renders. Guard the call site, or keep the value in a ref._',
      '',
    );
  }
  if (details.length > 0) {
    lines.push(
      '### Hook detail (longest chain per component)',
      '',
      markdownTable(
        [
          'Component',
          'Hook #',
          'Stateful #',
          'Kind',
          'Pending actions (top 3)',
          'lastRenderedState',
          'Bailout?',
          'Setter (scope module)',
          'dispatch held by',
        ],
        details.map(({b, d}) => [
          b.component,
          d.hook != null ? String(d.hook.index) : '?',
          d.hook?.statefulOrdinal != null
            ? String(d.hook.statefulOrdinal)
            : '?',
          d.hook?.kind ?? '?',
          d.actions
            .map(a => `${a.value} ×${formatNumber(a.count)}`)
            .join(', ') || '—',
          d.lastRenderedState,
          d.bailout == null ? '?' : d.bailout ? '**yes**' : 'no',
          (() => {
            const queue = snapshot.getNodeById(b.example);
            const setter = queue != null ? dispatchSetter(queue) : null;
            if (setter == null) return '—';
            const module =
              setter.context != null
                ? sourceOfNode(snapshot, setter.context).module
                : null;
            return `\`${setter.variable}\`${module != null ? ` (${module})` : ''}`;
          })(),
          d.dispatchHolders.join('; ') || '—',
        ]),
      ),
      '',
      "_**Setter** is the variable the setter was destructured into, and the module whose scope holds it — for a custom hook, the hook's own file. **Stateful #** counts only hooks with a queue (useState/useReducer), so `Stateful # 3` is the third such call in the component source. **Bailout? yes** means every pending action is the very value last rendered — the eager-bailout shape, where a no-op `setState(sameValue)` leaves its record on the queue forever. `smi` = an inline small integer, which the snapshot does not record._",
      '',
    );
    const sourceLines: string[] = [];
    const seenSetters = new Set<string>();
    for (const {b, d} of details) {
      const queue = snapshot.getNodeById(b.example);
      const setter = queue != null ? dispatchSetter(queue) : null;
      const module =
        setter?.context != null
          ? sourceOfNode(snapshot, setter.context).module
          : null;
      if (module == null) continue;
      // One entry per setter: several rows can share a custom hook's.
      const key = `${module}\u0000${setter?.variable ?? b.component}`;
      if (seenSetters.has(key)) continue;
      seenSetters.add(key);
      const src = hookSource(
        snapshot,
        module,
        setter?.variable ?? null,
        d.hook?.statefulOrdinal ?? null,
      );
      if (src == null || (src.declaration == null && src.calls === 0)) {
        continue;
      }
      sourceLines.push(
        `- **${b.component}** (\`${module}\`): ` +
          (src.declaration != null
            ? `\`${src.declaration.replace(/`/g, "'")}\`${src.approximate ? ` _(stateful hook call #${d.hook?.statefulOrdinal} in the module; no line names the setter)_` : ''}`
            : 'declaration not found'),
      );
      if (src.calls > 0) {
        sourceLines.push(
          `  - ${formatNumber(src.calls)} call site(s) of \`${setter?.variable}\`: ${src.shown.map(c => `\`${c.replace(/`/g, "'")}\``).join(', ')}${src.calls > src.shown.length ? ', …' : ''}`,
        );
      }
      if (d.bailout === true) {
        sourceLines.push(
          `  - **eager-bailout: the setter is called with an unchanged value.** Each such call still queues a record. Guard the call (\`if (next !== current) ${setter?.variable ?? 'setX'}(next)\`) or keep the value in a ref.`,
        );
      }
    }
    if (sourceLines.length > 0) {
      lines.push('### Hook → source (served code)', '', ...sourceLines, '');
    }
    const pathLines = details.flatMap(({b, fiber}) => {
      const p = fiberRetainerPath(fiber);
      return p != null && fiber != null
        ? [`- **${b.component}** fiber @${fiber.id}: \`${p}\``]
        : [];
    });
    if (pathLines.length > 0) {
      lines.push(
        '### Owning fiber retainer path (longest queue per component)',
        '',
        ...pathLines,
        '',
      );
    }
  }
  if (anyCapped) {
    lines.push(
      `⚠ ${formatNumber(reports.filter(r => r.terminated === 'cap').length)} chain(s) hit the ${formatNumber(max_chain)}-link cap — those lengths are FLOORS, not measurements. Raise \`max_chain\`.`,
      '',
    );
  }

  lines.push(
    '### How to read this across a ladder',
    '',
    '- **Queue count (breadth) FLAT, pending records rising** → existing queues are accumulating. This is the leak shape, and it is what to file.',
    '- **Queue count rising, records-per-queue ~1** → more components are mounted. Not a leak; the population scales with the UI.',
    '- **Both rising** → separate them before concluding, or the write-up will attribute mounting to leaking.',
    '',
    'One measured round found `REPRODUCED` on record count and `REPRODUCED_FLAT` on breadth across independent runs, which is exactly what proved the chains were lengthening rather than multiplying. (`REPRODUCED_FLAT` is the verdict for a breadth that agreed across runs AND sat at zero; `NOT_REPRODUCED` now means the runs disagreed, or moved consistently in one direction, so it is not the paired-control result.)',
  );

  if (
    !suggestionsSuppressed('memlab_react_update_queues') &&
    shown.length > 0
  ) {
    lines.push(
      '',
      '**Suggested next steps**',
      `- \`memlab_ladder_probe\` on this tool's two numbers across the rungs — breadth and total pending records, separately.`,
      `- \`memlab_replicate\` before filing: this family has produced a retraction when a single run was trusted.`,
      `- \`memlab_verify_fix({metric_kind: "pending_chain", locator: "<Owner>.<property>"})\` once both arms are driven — no runtime gate needed, it takes two sets of snapshot files.`,
    );
  }

  return toolResult(lines.join('\n'));
}

export function registerReactUpdateQueues(server: McpServer): void {
  server.tool(
    'memlab_react_update_queues',
    "The React eager-bailout leak family as one report. A `useState` update whose eager comparison bails out still leaves its record on `queue.pending`, which then never drains — four separate findings in this workstream have been that same shape, and each round re-derived the same three things by hand. This returns: how many queues hold a pending chain (BREADTH), how long each chain is (LENGTH), and which component owns it, with the self bytes of each component's pending records (and per record) and the compact retainer path of the fiber owning its longest queue. The breadth-vs-length split is the part that decides the finding — a flat queue count with growing records is accumulation in existing queues, which is the leak; a rising queue count with one record each is just more hooks mounted, which is not. Getting that backwards is the difference between a filing and a retraction. Pass `run_dir` (or `paths`) to read a WHOLE LADDER in one call: breadth and length per rung, the per-cycle rate for each component, and the breadth-vs-length verdict — otherwise that comparison has to be assembled by hand from N single-snapshot calls. The ladder table also reports `Δ/cycle/queue`, the PER-INSTANCE rate: that is the number that transfers between surfaces and predicts production cost, since `Δ/cycle` alone scales with however many instances this round happened to mount. A quotient landing on a whole number is the mechanism (\"one record per instance per event\") and is flagged inline. Ladder mode ranks components by the least-squares slope of their records per rung (a `LSQ slope` column with r²), so a one-rung spike does not outrank steady growth, and names, per component, the setter of its longest queue on the last rung and whether every pending update is a no-op (its action is the value already rendered, or its precomputed eager state is the hook's current state), and lists the linearly growing no-op `setState` sites to guard (grouping those at exactly the same per-cycle rate as probably one trigger), and lists each component growing linearly as a probe finding with the fingerprint `memlab_finding_index` computes for it (`structuredContent.probe_findings`), which the leak report on the same rungs repeats. A ladder call repeating an earlier one on unchanged rungs (as after `memlab_analysis_battery`) returns that report instead of rescanning. Single-snapshot mode maps each hook to its served source when the snapshot keeps script source: the `useState` declaration (also in transpiled `_useState[1]` form) and the setter's call sites, with a guard hint when every pending action equals the rendered state.",
    {
      max_chain: z
        .number()
        .optional()
        .default(100000)
        .describe(
          'Safety bound on links walked per chain (default 100000). A chain longer than this is itself the finding; the result says it was capped rather than reporting the cap as a length.',
        ),
      limit: z
        .number()
        .optional()
        .default(20)
        .describe('Maximum components to report (default 20).'),
      max_hops: z
        .number()
        .optional()
        .default(12)
        .describe('Referrer hops allowed when looking for the owning fiber.'),
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's output directory (the one holding run.json and snapshots/). Reads the whole ladder and reports BREADTH and LENGTH per rung, plus each component's per-cycle rate — which is the comparison this tool's own guidance asks for and which otherwise has to be done by hand across N single-snapshot calls.",
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Ordered snapshot paths (oldest first), as an alternative to `run_dir`. Ignored when `run_dir` is given.',
        ),
      segment: segmentEachArg(),
      snapshot: snapshotParam(),
      format: jsonFormatParam,
    },
    async ({
      max_chain,
      limit,
      max_hops,
      paths,
      run_dir,
      segment,
      snapshot: snapshotRef,
    }) => {
      try {
        // Ladder mode: the breadth-vs-length split this tool exists to report
        // is only decidable across rungs, so it can now read a whole run.
        if (
          (paths != null && paths.length > 0) ||
          (run_dir != null && run_dir !== '')
        ) {
          return await ladderReport({
            paths,
            run_dir,
            segment: segment === 'each' ? undefined : segment,
            max_chain,
            max_hops,
            limit,
          });
        }

        if (snapshotRef != null && snapshotRef !== '') {
          return await withSnapshotRef(snapshotRef, () =>
            singleSnapshotReport(max_chain, max_hops, limit),
          );
        }
        return singleSnapshotReport(max_chain, max_hops, limit);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

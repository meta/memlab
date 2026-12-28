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
import type {
  IHeapEdge,
  IHeapEdges,
  IHeapNode,
  IHeapNodes,
  IHeapSnapshot,
} from '@memlab/core';
import {z} from 'zod';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'node:vm';
import v8 from 'node:v8';
import memlabCore from '@memlab/core';
const {utils, NumericSet} = memlabCore;
import {
  devRouteOf,
  isDevCutSink,
  shortestPathAvoidingDevEdges,
  shortestPathDevHop,
} from '../dev-edges.js';
import {cachedDevReach} from './dev-artifacts.js';
import {sizeInput, withSizeHint} from '../byte-size.js';
import {spillResult} from '../result-spill.js';
import {compactMarkdownTable} from '../terse-output.js';
import {structuredResult} from '../structured.js';
import {symbolicate} from '../source-map.js';
import {withSnapshotRef} from '../snapshot-ref.js';
import {rankMatches} from './match-object.js';
import {minifiedSignal} from '../minified.js';
import {numbersCaptured, numberValue} from '../numeric-values.js';
import {promiseReactions, reactionHandlers} from '../promise-chains.js';
import {whereOf} from './error-callsites.js';
import {readProbeSets, saveMetric} from '../probe-sets.js';
import {isDetachedElementName} from '../dom-names.js';
import {
  buildPathTree,
  cachedFamilyResolver,
  cachedPathLabeler,
  shapeFamilyOf,
} from '../heap-families.js';
import {pathLabelWithSource} from '../path-source-label.js';
import {artifactFamilyOf} from '../heap-budget.js';
import {isSettleRungFilename} from '../run-manifest.js';
import {
  moduleExportProp,
  moduleRecords,
  moduleScopeVars,
} from '../module-registry.js';
import {
  resolveStableKey,
  sourceOfNode,
  stableKeyOf,
} from './module-attribution.js';
import {
  describeQueue,
  describeValue,
  domFiber,
  edgeTo,
  fiberComponentName,
  hooksOfFiber,
  isFiberNode,
  nearestFiber,
  pendingChain,
} from '../react-shapes.js';
import {shapeKeyOf, shapeText} from './shape-clusters.js';
import {arrayElements} from './framework-buffers.js';
import {fiberSubtreeText} from './rendered-text-audit.js';
import {edgeNameIndex, isIndexedEdgeName} from '../edge-name-index.js';
import {
  describeArrayLength,
  readElements as readElementsInfo,
} from '../heap-shapes.js';
import {
  SNAPSHOT_STRING_LIMIT,
  estimatedFullLength,
  isSnapshotCut,
} from '../string-identity.js';
import {
  getCurrentHandle,
  getSavedResult,
  getSnapshot,
  isLightSnapshot,
  listSavedResults,
  setSavedResult,
  getEvalScratch,
  getSnapshotByHandle,
  runWithBorrowedHandle,
  getSnapshotMetadata,
  getSessionConfig,
  noteAlreadyEmitted,
  shouldEmitNote,
} from '../heap-state.js';
import {dropPopulationAcross, idsOfValue} from '../result-handles.js';
import {withFileLockSync} from '../judge-ledger.js';
import {beginAnalysisBudget, scriptTimeoutOption} from '../analysis-budget.js';
import {
  edgeLoopCostHints,
  FULL_HEAP_WALK,
  type EdgeLoopCall,
  type EdgeLoopMeasure,
} from '../eval-cost.js';
import {currentProgress} from '../progress.js';
import {startJob} from './jobs.js';
import {
  evalErrorHint,
  formatEvalHints,
  hintsForEval,
  notIterableHint,
} from '../eval-hints.js';
import {
  formatEvalLocation,
  joinPrelude,
  locateEvalError,
  type EvalErrorLocation,
} from '../eval-location.js';
import {findModuleSpans, scriptSources} from './module-source.js';
import {
  abbreviateBlinkTypeName,
  clampLabelTo,
  errorResult,
  toolResult,
  serializeNodeSummary,
  serializeNodeDetail,
  type NodeDetail,
  type NodeSummary,
  formatBytes,
  formatNumber,
  markdownTable,
  isNodeWorthInspecting,
  makeNamePatternTest,
  filterLargestObjects,
  queryNodes,
  enumerateMapEntries,
  flattenString,
  enumerateSetElements,
  objectContentSignature,
  boundedDominatorRetainedSize,
  suggestionsSuppressed,
  truncateOutput,
} from '../utils.js';
import {
  INLINE_JOB_BUDGET_MS,
  MAX_STATUS_WAIT_MS,
  predictEvalMs,
  prependNote,
  ranInlineNote,
} from './jobs.js';

/**
 * Cap for a class name returned by a HELPER (not a rendered table).
 *
 * The table renderers already truncate their cells; the helpers hand back raw
 * rows, so a string class whose name IS its content could single-handedly
 * exceed the whole result budget.
 */
const MAX_CLASS_NAME_CHARS = 120;

const MAX_OUTPUT_SIZE = 50 * 1024; // 50KB
/** `max_result_bytes` default of the `memlab_eval` tool, which summarizes and spills. */
export const EVAL_RESULT_BYTES = 8 * 1024;

/**
 * Wall-clock budget for one eval, scaled from the loaded graph.
 *
 * A fixed 60 s default is right for an indexed lookup and wrong for everything
 * else: a full-heap walk on a 6M-node graph takes two to four minutes, so every
 * large-snapshot eval aborted on its first attempt and had to be re-issued with
 * an explicit `timeout_ms`. That is a guaranteed wasted call per question, and
 * the node count needed to avoid it is already known.
 *
 * The floor stays at 60 s so small heaps behave exactly as before.
 */
export function scaledEvalTimeoutMs(): number {
  const nodes = getSnapshotMetadata()?.nodeCount ?? 0;
  return Math.max(60000, Math.ceil((nodes / 40000) * 1000));
}

/**
 * Default `max_nodes`, scaled to the loaded graph.
 *
 * A probe that makes several passes over the heap is the normal shape — one
 * pass to census classes, one to match shapes, one to size things — so the
 * budget has to be a MULTIPLE of the node count, not a constant. At the old
 * flat 20,000,000 a routine two-pass probe on an 8.24M-node capture aborted
 * mid-walk and returned a partial value; because the result was assigned after
 * the loops, what came back was `undefined` with a note, which reads as a
 * legitimate empty answer.
 *
 * Six passes is generous on purpose: the wall-clock timeout above is the real
 * guard against a runaway eval, and this budget exists to stop pathological
 * traversals, not ordinary multi-pass analysis.
 */
export function scaledWalkBudget(): number {
  const nodes = getSnapshotMetadata()?.nodeCount ?? 0;
  return Math.max(20000000, nodes * 6);
}

/**
 * Shorten a heap result STRUCTURALLY rather than mid-string.
 *
 * A census result is an array of rows or a `{key: count}` map, and cutting the
 * JSON at a byte offset yields unparseable output plus a re-run with a
 * hand-written limit — which is what actually happened to a detached-class
 * census whose `blink::HeapVectorBacking<…>` keys blew the cap. Dropping whole
 * entries keeps the value valid JSON and keeps the largest rows, which are the
 * ones the question was about.
 *
 * Blink's C++ template names are elided first: they are frequently most of the
 * payload and none of the information, and `abbreviateBlinkTypeName` is the same
 * elision the table renderers already use.
 */
export function shrinkResult(
  value: unknown,
  maxBytes: number,
  opts: {summarize?: boolean} = {},
): {
  value: unknown;
  truncated: boolean;
  droppedEntries: number;
  keptEntries: number;
  /** Set when the value was replaced by `summarizeEntries`. */
  summary?: {count: number; sampled: number; topBy: string | null};
} {
  // BYTES, matching the parameter's name and the `max_result_bytes` the
  // caller sets. `.length` is UTF-16 code units, so a result of non-ASCII
  // class names measured as comfortably under a cap it was actually over —
  // and every clip derived from it was short by the same factor.
  const size = (v: unknown): number => {
    try {
      return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
    } catch {
      return Buffer.byteLength(String(v), 'utf8');
    }
  };
  /** Clip a string to a byte budget, on a character boundary. */
  const clipToBytes = (text: string, budget: number): string => {
    if (Buffer.byteLength(text, 'utf8') <= budget) return text;
    const head = Buffer.from(text, 'utf8').subarray(
      0,
      Math.max(0, budget - Buffer.byteLength('…', 'utf8')),
    );
    return (
      new TextDecoder('utf-8', {fatal: false})
        .decode(head)
        .replace(/\uFFFD$/, '') + '…'
    );
  };
  // A summarized result is printed indented, so every check is made on
  // that size.
  const printed = (v: unknown): number => {
    try {
      return Buffer.byteLength(JSON.stringify(v, null, 2) ?? '', 'utf8');
    } catch {
      return size(v);
    }
  };
  const measure = opts.summarize === true ? printed : size;
  if (measure(value) <= maxBytes) {
    return {value, truncated: false, droppedEntries: 0, keptEntries: -1};
  }

  // Abbreviate VALUES freely, but keys only where it cannot lose data.
  //
  // `abbreviateBlinkTypeName` collapses everything between the first `<` and
  // the last `>`, so `blink::HeapVectorBacking<Foo>` and
  // `blink::HeapVectorBacking<Bar>` abbreviate to the SAME string. On a census
  // map — `{className: count}`, the exact shape this exists to shrink — the
  // second entry would overwrite the first and the count would silently
  // disappear before any trimming happened. So a key is only shortened when the
  // shortened form is still unique within its object; otherwise the full key is
  // kept, because a longer result is recoverable and a wrong one is not.
  const abbreviate = (v: unknown): unknown => {
    if (typeof v === 'string') return abbreviateBlinkTypeName(v);
    if (Array.isArray(v)) return v.map(abbreviate);
    if (v != null && typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>);
      const shortened = entries.map(([k]) => abbreviateBlinkTypeName(k));
      const collides = new Set(shortened).size !== shortened.length;
      const out: Record<string, unknown> = {};
      entries.forEach(([k, val], i) => {
        out[collides ? k : shortened[i]] = abbreviate(val);
      });
      return out;
    }
    return v;
  };
  let shrunk = abbreviate(value);
  if (measure(shrunk) <= maxBytes) {
    return {
      value: shrunk,
      truncated: false,
      droppedEntries: 0,
      keptEntries: -1,
    };
  }

  // Binary-search the entry count that fits, so a 40k-row result does not cost
  // 40k serializations to trim.
  const entriesOf = (
    v: unknown,
  ): {take: (n: number) => unknown; length: number} | null => {
    if (Array.isArray(v)) {
      return {length: v.length, take: n => v.slice(0, n)};
    }
    if (v != null && typeof v === 'object') {
      const pairs = Object.entries(v as Record<string, unknown>);
      return {
        length: pairs.length,
        take: n => Object.fromEntries(pairs.slice(0, n)),
      };
    }
    return null;
  };
  const entries = entriesOf(shrunk);
  if (entries == null || entries.length === 0) {
    return {value: shrunk, truncated: true, droppedEntries: 0, keptEntries: -1};
  }
  if (opts.summarize === true) {
    const s = summarizeEntries(shrunk as object, maxBytes, printed);
    if (s != null) {
      return {
        value: s.value,
        truncated: true,
        droppedEntries: entries.length - s.sampled,
        keptEntries: s.sampled,
        summary: {count: entries.length, sampled: s.sampled, topBy: s.topBy},
      };
    }
  }
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(entries.take(mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    shrunk = entries.take(lo);
    return {
      value: shrunk,
      truncated: true,
      droppedEntries: entries.length - lo,
      keptEntries: lo,
    };
  }

  // Not even ONE entry fits. Returning the empty container here is the worst
  // available answer: `{}` or `[]` is byte-identical to a genuine empty
  // census, which is the same shape as a probe that could not reach its
  // population — the failure this whole file has been hardening against.
  //
  // So return the first entry with its VALUE clipped, and the total count
  // beside it. A clipped sample shows what the entries look like (which is
  // usually enough to see that they are far too big) and cannot be mistaken
  // for a result.
  const note = `no entry fit in ${maxBytes} bytes; showing the FIRST one, clipped`;
  // The KEY is clipped too, and the wrapper is paid for out of the same
  // budget. Clipping only the value left this unbounded in the one case it
  // exists for: a string node's class name IS its content, so an entry keyed
  // on a multi-megabyte string returned a multi-megabyte "clipped" sample.
  const overhead = size({__truncated: note, __entries: entries.length}) + 16;
  const clipTo = Math.max(64, Math.floor((maxBytes - overhead) / 2));
  const first = entries.take(1);
  // Serialised ONCE, and defensively. This called `size(v)` — a full
  // `JSON.stringify` — and then stringified the same value again, which on
  // the multi-megabyte value this path exists for is two of the most
  // expensive operations in the function back to back. `size` also
  // tolerates a value `JSON.stringify` refuses (a circular structure, a
  // BigInt) by falling back to `String(v)`; the second call did not, so a
  // value `size` had happily measured could throw here.
  const clip = (v: unknown): unknown => {
    let text: string;
    try {
      text = JSON.stringify(v) ?? String(v);
    } catch {
      text = String(v);
    }
    return Buffer.byteLength(text, 'utf8') > clipTo
      ? clipToBytes(text, clipTo)
      : v;
  };
  const clipKey = (k: string): string => clipToBytes(k, clipTo);
  let sample: unknown;
  if (Array.isArray(first)) {
    sample = [clip(first[0])];
  } else if (first != null && typeof first === 'object') {
    const [k, v] = Object.entries(first as Record<string, unknown>)[0] ?? [
      '(none)',
      null,
    ];
    sample = {[clipKey(k)]: clip(v)};
  } else {
    sample = clip(first);
  }
  const wrapped = {
    __truncated: note,
    __entries: entries.length,
    __sample: sample,
  };
  // Last resort, and the last resort is itself checked. Both halves are
  // clipped, but multi-byte escaping in `JSON.stringify` can still carry
  // the encoded form past the ceiling — and a cap that the truncation
  // notice itself breaches is not a cap. If even the placeholder does not
  // fit, the note goes on its own: an entry count and a reason will always
  // be smaller than anything they describe.
  const placeholder = {
    __truncated: note,
    __entries: entries.length,
    __sample: '(the first entry does not fit even clipped)',
  };
  const bounded =
    size(wrapped) <= maxBytes
      ? wrapped
      : size(placeholder) <= maxBytes
        ? placeholder
        : {__entries: entries.length, __truncated: 'over the size cap'};
  return {
    value: bounded,
    truncated: true,
    droppedEntries: entries.length,
    keptEntries: 0,
  };
}

const TABLE_KEYS = new Set(['table', 'total', 'columns']);
const TABLE_CELL_CHARS = 120;

/** A cell's text, clipped; `clipped.n` counts the cells cut. */
function tableCell(v: unknown, clipped?: {n: number}): string {
  let text: string;
  if (v == null) return '';
  if (typeof v === 'string') text = v;
  else if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  else {
    try {
      text = JSON.stringify(v) ?? String(v);
    } catch {
      text = String(v);
    }
  }
  text = text.replace(/\s*\n\s*/g, ' ');
  if (text.length <= TABLE_CELL_CHARS) return text;
  if (clipped != null) clipped.n++;
  return `${text.slice(0, TABLE_CELL_CHARS - 1)}…`;
}

/**
 * A `{table: rows, total?, columns?}` result as one compact markdown table:
 * the leading rows that fit in `maxBytes`, under a "showing N of total" line.
 * `total` is the size of the population the rows were taken from (default:
 * the row count); `columns` fixes the column order (default: keys in the
 * order first seen). Null for any other value.
 */
export function renderTableResult(
  value: unknown,
  maxBytes: number,
): {
  text: string;
  shown: number;
  rows: number;
  total: number;
  /** Cells of the shown rows cut at the cell width. */
  clippedCells: number;
} | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const o = value as Record<string, unknown>;
  if (!Array.isArray(o.table) || Object.keys(o).some(k => !TABLE_KEYS.has(k))) {
    return null;
  }
  const rows = o.table as unknown[];
  if (!rows.every(r => r != null && typeof r === 'object')) return null;
  const total =
    typeof o.total === 'number' && Number.isFinite(o.total)
      ? o.total
      : rows.length;
  let headers: string[];
  if (
    Array.isArray(o.columns) &&
    o.columns.length > 0 &&
    o.columns.every(c => typeof c === 'string')
  ) {
    headers = o.columns as string[];
  } else {
    // Every row prints at least `|` and a newline, so no more than this many
    // rows can ever be shown: their keys are every column that can print.
    const seen = new Set<string>();
    for (const r of rows.slice(0, Math.floor(maxBytes / 2) + 1)) {
      const keys = Array.isArray(r)
        ? r.map((_, i) => String(i))
        : Object.keys(r as object);
      for (const k of keys) seen.add(k);
    }
    headers = [...seen];
  }
  // A row takes at least one byte per column plus its two edges; bounding
  // the search by it keeps a heap-sized row list from rendering in full.
  const maxRows = Math.min(
    rows.length,
    Math.floor(maxBytes / (headers.length + 2)) + 1,
  );
  const clipped = {n: 0};
  const cellsOf = (r: unknown, count?: {n: number}): string[] =>
    headers.map((h, i) =>
      tableCell(
        Array.isArray(r) ? r[i] : (r as Record<string, unknown>)[h],
        count,
      ),
    );
  const numeric = new Set(
    headers
      .map((h, i) => [h, i] as const)
      .filter(([h, i]) =>
        rows.slice(0, maxRows).some(r => {
          const v = Array.isArray(r) ? r[i] : (r as Record<string, unknown>)[h];
          return typeof v === 'number';
        }),
      )
      .map(([, i]) => i),
  );
  const render = (n: number, count?: {n: number}): string => {
    const head = `**showing ${n.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} row(s)**`;
    if (headers.length === 0) return head;
    return `${head}\n\n${compactMarkdownTable(
      headers,
      rows.slice(0, n).map(r => cellsOf(r, count)),
      numeric,
    )}`;
  };
  const fits = (n: number) => Buffer.byteLength(render(n), 'utf8') <= maxBytes;
  let lo = 0;
  let hi = maxRows;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  const text = render(lo, clipped);
  return {
    text,
    shown: lo,
    rows: rows.length,
    total,
    clippedCells: clipped.n,
  };
}

/** Numeric fields a "largest first" list is ranked by, in preference order. */
const TOP_FIELDS = [
  'retainedSize',
  'retained_size',
  'retained',
  'bytes',
  'size',
  'selfSize',
  'self_size',
  'count',
];

/**
 * Nested values below `depth` as a short description, and long strings
 * clipped, so one deep entry cannot take a summary's whole budget.
 */
function cutDepth(v: unknown, depth: number): unknown {
  if (typeof v === 'string') {
    return v.length > 200 ? `${v.slice(0, 199)}…` : v;
  }
  // A clipped list or object says how much it left out.
  if (Array.isArray(v)) {
    if (depth <= 0) return `[array of ${v.length}]`;
    const kept = v.slice(0, 20).map(x => cutDepth(x, depth - 1));
    return v.length > 20 ? [...kept, `… ${v.length - 20} more`] : kept;
  }
  if (v != null && typeof v === 'object') {
    const pairs = Object.entries(v as Record<string, unknown>);
    if (depth <= 0) return `[object with ${pairs.length} keys]`;
    const kept = pairs
      .slice(0, 20)
      .map(([k, x]): [string, unknown] => [k, cutDepth(x, depth - 1)]);
    if (pairs.length > 20) kept.push(['…', `${pairs.length - 20} more keys`]);
    return Object.fromEntries(kept);
  }
  return v;
}

/**
 * An over-budget array or object as `{__count, __top_by?, __top?, __sample}`:
 * the entry count, the 10 largest entries by a numeric field (an object's
 * numeric values, or a row field such as `retainedSize` / `count`) when the
 * leading entries are not already those, and as many leading entries as fit.
 * An object's top with an integer-like key is a list of [key, value] pairs, so
 * it stays largest-first. Entries are cut to depth 2. Null when not even the count and one entry fit.
 * `size` measures a candidate as it will be printed.
 */
function summarizeEntries(
  v: object,
  maxBytes: number,
  size: (x: unknown) => number,
): {value: unknown; sampled: number; topBy: string | null} | null {
  const isArray = Array.isArray(v);
  const pairs: Array<[string, unknown]> = isArray
    ? (v as unknown[]).map((x, i) => [String(i), x])
    : Object.entries(v as Record<string, unknown>);
  const count = pairs.length;
  let topBy: string | null = null;
  let rank: ((x: unknown) => number | null) | null = null;
  const head = pairs.slice(0, 200).map(([, x]) => x);
  if (!isArray && head.every(x => typeof x === 'number')) {
    topBy = 'value';
    rank = x => (typeof x === 'number' ? x : null);
  } else if (head.every(x => x != null && typeof x === 'object')) {
    const numericIn = (f: string) =>
      head.filter(x => typeof (x as Record<string, unknown>)[f] === 'number')
        .length >=
      head.length * 0.8;
    const first = head[0] as Record<string, unknown> | undefined;
    const field =
      TOP_FIELDS.find(numericIn) ??
      Object.keys(first ?? {}).find(
        k => typeof first?.[k] === 'number' && numericIn(k),
      );
    if (field != null) {
      topBy = field;
      rank = x => {
        const n = (x as Record<string, unknown> | null)?.[field];
        return typeof n === 'number' ? n : null;
      };
    }
  }
  let top: Array<[string, unknown]> = [];
  if (rank != null) {
    const ranked = rank;
    // NaN would make the sort inconsistent: it is left out of the top.
    const r = (x: unknown): number | null => {
      const n = ranked(x);
      return n == null || Number.isNaN(n) ? null : n;
    };
    top = pairs
      .filter(([, x]) => r(x) != null)
      .sort((a, b) => {
        const x = r(a[1]) as number;
        const y = r(b[1]) as number;
        return y > x ? 1 : y < x ? -1 : 0;
      })
      .slice(0, 10);
    // Already the leading entries: the sample shows them.
    if (top.every(([k], i) => pairs[i]?.[0] === k)) top = [];
  }
  // An object enumerates integer keys in ascending order, which would undo
  // the largest-first order: such a top prints as [key, value] pairs.
  const topPairs = !isArray && top.some(([k]) => /^(?:0|[1-9]\d*)$/.test(k));
  const build = (sampleN: number, topN: number): unknown => {
    const pick = (list: Array<[string, unknown]>) =>
      isArray
        ? list.map(([, x]) => cutDepth(x, 2))
        : Object.fromEntries(list.map(([k, x]) => [k, cutDepth(x, 2)]));
    const topList = top.slice(0, topN);
    return {
      __count: count,
      ...(topN > 0
        ? {
            __top_by: topBy,
            __top: topPairs
              ? topList.map(([k, x]) => [k, cutDepth(x, 2)])
              : pick(topList),
          }
        : {}),
      __sample: pick(pairs.slice(0, sampleN)),
    };
  };
  for (let topN = top.length; topN >= 0; topN = topN > 3 ? 3 : topN - 1) {
    let lo = 0;
    // Every sampled entry prints at least one byte, so at most `maxBytes`
    // of them fit.
    let hi = Math.min(count, Math.max(0, Math.floor(maxBytes)));
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(build(mid, topN)) <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0 || (topN > 0 && size(build(0, topN)) <= maxBytes)) {
      return {
        value: build(lo, topN),
        sampled: lo,
        topBy: topN > 0 ? topBy : null,
      };
    }
  }
  return null;
}

/**
 * Node-visit budget for a single eval call. `snapshot.nodes.forEach` increments
 * it; exceeding `max` aborts the walk by throwing `BudgetExceeded`, which the
 * handler catches so a partial `result` is still returned with a truncation
 * note. Without this a broad exploratory scan either completes or dies at the
 * wall-clock timeout with nothing to show, which pushes callers to pre-narrow.
 */
interface VisitBudget {
  /** 1 = visit every node. N = visit every Nth (see the `sample` parameter). */
  sampleEvery?: number;
  /** Nodes CONSIDERED, including those skipped by sampling. */
  seen?: number;
  /** When set, `nodes.forEach` visits only these ids (see `restrict_to_ids`). */
  restrictTo?: Set<number>;
  visited: number;
  max: number;
  exceeded: boolean;
}

class BudgetExceeded extends Error {
  constructor(max: number) {
    super(`max_nodes budget of ${max} exhausted`);
    this.name = 'BudgetExceeded';
  }
}

/** Which limit stopped an eval. */
export type EvalStop = 'timeout' | 'max_nodes' | 'memory';

/**
 * An eval runs in the server's own V8 heap, beside every resident snapshot,
 * so a walk that accumulates without bound takes the whole session down when
 * it runs out. The walks stop once the heap passes this share of its limit.
 */
export const EVAL_HEAP_FRACTION = 0.9;
let evalHeapFraction = EVAL_HEAP_FRACTION;
export function setEvalHeapFractionForTest(fraction: number): void {
  evalHeapFraction = fraction;
}
/** Node and edge visits between two heap readings. */
const HEAP_CHECK_MASK = (1 << 16) - 1;
let heapTicks = 0;
let memoryStop: {usedBytes: number; limitBytes: number} | null = null;

function mbText(bytes: number): string {
  return `${formatNumber(Math.round(bytes / (1024 * 1024)))} MB`;
}

class MemoryExceeded extends Error {
  constructor(stop: {usedBytes: number; limitBytes: number}) {
    super(
      `the server heap reached ${mbText(stop.usedBytes)} of its ${mbText(stop.limitBytes)} limit`,
    );
    this.name = 'MemoryExceeded';
  }
}

/** Throws `MemoryExceeded` once the heap is past `evalHeapFraction`. */
function heapTick(): void {
  if (memoryStop != null) throw new MemoryExceeded(memoryStop);
  if ((++heapTicks & HEAP_CHECK_MASK) !== 0) return;
  const s = v8.getHeapStatistics();
  if (
    s.heap_size_limit > 0 &&
    s.used_heap_size > evalHeapFraction * s.heap_size_limit
  ) {
    memoryStop = {usedBytes: s.used_heap_size, limitBytes: s.heap_size_limit};
    throw new MemoryExceeded(memoryStop);
  }
}

const NODE_PROPERTY_ALIASES: Record<string, string> = {
  referrer_count: 'numOfReferrers',
};

/**
 * Lets helpers recover the real node behind a sandbox proxy. Sandbox code holds
 * proxies; the helpers it passes them to need the underlying object, both to
 * avoid proxy overhead per property read and because the proxy deliberately
 * refuses `retainedSize` (below) while the helpers legitimately read it.
 */
const RAW_NODE: unique symbol = Symbol('memlabRawNode');

export function unwrapNode<T>(node: T): T {
  if (node != null && typeof node === 'object') {
    const raw = (node as Record<symbol, unknown>)[RAW_NODE];
    if (raw != null) return raw as T;
  }
  return node;
}

// A heap node or edge as plain JSON: what `result` prints, and what the
// code's own `JSON.stringify` of one gives.
function nodeJson(n: Record<string, unknown>): Record<string, unknown> {
  return {
    id: n.id,
    name: typeof n.name === 'string' ? n.name.slice(0, 200) : n.name,
    type: n.type,
    self_size: n.self_size,
  };
}

/**
 * A heap location (`node.location`) as `{script_id, line, column}`. The raw
 * object holds the whole parsed snapshot, so serializing it walked every
 * typed array in the heap, and `JSON.stringify` of it threw "Do not know how
 * to serialize a BigInt".
 */
function isHeapLocation(o: Record<string, unknown>): boolean {
  return 'heapSnapshot' in o && 'idx' in o && 'line' in o && 'column' in o;
}

function locationJson(l: Record<string, unknown>): Record<string, unknown> {
  const read = (k: string): unknown => {
    try {
      const v = l[k];
      return typeof v === 'bigint' ? Number(v) : v;
    } catch {
      return null;
    }
  };
  return {
    script_id: read('script_id'),
    line: read('line'),
    column: read('column'),
  };
}

/**
 * `JSON.stringify` for the eval sandbox: a BigInt becomes its decimal
 * string instead of throwing, and a raw heap location its three fields,
 * under any replacer the code passes.
 */
function bigintSafeStringify(
  value: unknown,
  replacer?: unknown,
  space?: string | number,
): string {
  let user: ((this: unknown, k: string, v: unknown) => unknown) | null = null;
  if (typeof replacer === 'function') {
    user = replacer as (this: unknown, k: string, v: unknown) => unknown;
  } else if (Array.isArray(replacer)) {
    // An allow-list applies to object keys only, as in `JSON.stringify`.
    const allowed = new Set(replacer.map(String));
    user = function (this: unknown, k, v) {
      return k === '' || Array.isArray(this) || allowed.has(k) ? v : undefined;
    };
  }
  return JSON.stringify(
    value,
    function (this: unknown, k: string, v: unknown) {
      const out = user != null ? user.call(this, k, v) : v;
      if (typeof out === 'bigint') return out.toString();
      return out != null &&
        typeof out === 'object' &&
        isHeapLocation(out as Record<string, unknown>)
        ? locationJson(out as Record<string, unknown>)
        : out;
    },
    space,
  );
}

export const SANDBOX_JSON = Object.freeze({
  parse: JSON.parse,
  stringify: bigintSafeStringify,
  [Symbol.toStringTag]: 'JSON',
});

function edgeJson(e: Record<string, unknown>): Record<string, unknown> {
  return {
    edge: String(e.name_or_index),
    type: e.type,
    from: nodeJson(e.fromNode as Record<string, unknown>),
    to: nodeJson(e.toNode as Record<string, unknown>),
  };
}

/**
 * The eval `result` as plain JSON.
 *
 * Several helpers return heap nodes (`entries`, `iterByClass`, `edgeTarget`),
 * and a node does not survive `JSON.stringify`: it threw, and the caller fell
 * back to `String(result)`, so a result object holding ONE node anywhere came
 * back as the bare text `[object Object]` and every other field in it was lost.
 * A Map or Set serialized to `{}`, indistinguishable from an empty result.
 *
 * Nodes become `{id, name, type, self_size}` briefs and edges
 * `{edge, type, from, to}`; Maps and Sets become an object and an array;
 * a BigInt becomes its decimal string; a cycle is marked rather than thrown on.
 */
const isNode = (o: Record<string, unknown>): boolean =>
  typeof o.id === 'number' &&
  typeof o.type === 'string' &&
  'self_size' in o &&
  'references' in o;
const isEdge = (o: Record<string, unknown>): boolean =>
  'toNode' in o && 'fromNode' in o && 'name_or_index' in o;

/** A heap node, edge or location (wrapped or not): a view into the snapshot. */
function isHeapObject(v: object): boolean {
  const raw = unwrapNode(v) as Record<string, unknown>;
  try {
    return isNode(raw) || isEdge(raw) || isHeapLocation(raw);
  } catch {
    return false;
  }
}

type Container = 'array' | 'map' | 'set' | 'object';

function containerKind(v: object): Container | null {
  try {
    if (Array.isArray(v)) return 'array';
    const tag = Object.prototype.toString.call(v);
    if (tag === '[object Map]') return 'map';
    if (tag === '[object Set]') return 'set';
    if (tag === '[object Object]' || tag === '[object Error]') return 'object';
  } catch {
    // A revoked proxy: nothing readable is held.
  }
  return null;
}

/**
 * The `[key, value]` pairs a container holds, as far as they can be read
 * (every own field of an object or Error, symbol and non-enumerable keys
 * included): a field whose getter throws is left out, and an iteration a
 * proxy trap stops keeps what it had read.
 */
function heldEntries(v: object, kind: Container): Array<[unknown, unknown]> {
  const out: Array<[unknown, unknown]> = [];
  try {
    if (kind === 'object') {
      for (const k of Reflect.ownKeys(v)) {
        try {
          out.push([k, (v as Record<PropertyKey, unknown>)[k]]);
        } catch {
          // A getter that throws holds nothing readable.
        }
      }
    } else if (kind === 'map') {
      for (const e of v as Map<unknown, unknown>) out.push(e);
    } else {
      for (const x of v as Iterable<unknown>) out.push([null, x]);
    }
  } catch {
    // A proxy trap that throws: what was read so far is what is held.
  }
  return out;
}

/** The values a container holds: elements, Map keys and values, own fields. */
function heldValues(v: object): unknown[] {
  const kind = containerKind(v);
  if (kind == null) return [];
  return heldEntries(v, kind).flatMap(([k, x]) =>
    kind === 'map' ? [k, x] : [x],
  );
}

/**
 * A value fit to keep past this eval (`save_as`, `helpers.save`): each heap
 * node, edge or location in it becomes the brief `result` prints, in a copy
 * of the containers. One of those objects reaches the whole parsed snapshot,
 * so keeping it would pin the snapshot after it is unloaded. A value that
 * holds none is kept as it is.
 */
export function detachHeapObjects(value: unknown): unknown {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  let holds = false;
  while (stack.length > 0 && !holds) {
    const v = stack.pop();
    if (v == null || typeof v !== 'object' || seen.has(v)) continue;
    seen.add(v);
    if (isHeapObject(v)) holds = true;
    else for (const x of heldValues(v)) stack.push(x);
  }
  if (!holds) return value;
  const copies = new Map<object, unknown>();
  const fill: Array<() => void> = [];
  const copy = (v: unknown): unknown => {
    if (v == null || typeof v !== 'object') return v;
    if (copies.has(v)) return copies.get(v);
    let out: unknown = v;
    const heap = isHeapObject(v);
    const kind = heap ? null : containerKind(v);
    if (heap) {
      const raw = unwrapNode(v) as Record<string, unknown>;
      out = isEdge(raw)
        ? edgeJson(raw)
        : isNode(raw)
          ? nodeJson(raw)
          : locationJson(raw);
    } else if (kind === 'array') {
      const arr: unknown[] = [];
      out = arr;
      fill.push(() => {
        for (const [, x] of heldEntries(v, kind)) arr.push(copy(x));
      });
    } else if (kind === 'map') {
      const map = new Map<unknown, unknown>();
      out = map;
      fill.push(() => {
        for (const [k, x] of heldEntries(v, kind)) map.set(copy(k), copy(x));
      });
    } else if (kind === 'set') {
      const set = new Set<unknown>();
      out = set;
      fill.push(() => {
        for (const [, x] of heldEntries(v, kind)) set.add(copy(x));
      });
    } else if (kind === 'object') {
      const obj = Object.create(Object.getPrototypeOf(v)) as object;
      out = obj;
      // Defined, not assigned: an own `__proto__` key or a field shadowing a
      // getter-only accessor on the prototype stays a field of the copy.
      fill.push(() => {
        for (const [k, x] of heldEntries(v, kind)) {
          let enumerable = true;
          try {
            enumerable = Object.prototype.propertyIsEnumerable.call(
              v,
              k as PropertyKey,
            );
          } catch {
            // A proxy trap that throws: the field is listed.
          }
          Object.defineProperty(obj, k as PropertyKey, {
            value: copy(x),
            writable: true,
            enumerable,
            configurable: true,
          });
        }
      });
    }
    copies.set(v, out);
    return out;
  };
  const root = copy(value);
  while (fill.length > 0) fill.pop()?.();
  return root;
}

/** Deeper than this, a value prints as `[Too deep]` instead of overflowing the stack. */
const JSON_SAFE_MAX_DEPTH = 512;
/**
 * `toJSON` calls that may return an object, per result. One that builds a
 * fresh instance of its own class each call never repeats an object, so
 * neither the cycle check nor `fromToJSON` stops it; past this, objects are
 * walked by their own properties.
 */
const JSON_SAFE_MAX_TOJSON_OBJECTS = 100_000;
/**
 * Objects walked per result. Getters and Proxy traps run outside the vm
 * timeout, and two that each return a fresh object branch below the depth
 * cap; past this, a value prints as `[Too many objects]`.
 */
const JSON_SAFE_MAX_OBJECTS = 1_000_000;

/** A thrown value as text, even one with no usable string conversion. */
export function describeThrown(err: unknown): string {
  try {
    return err instanceof Error ? err.message : String(err);
  } catch {
    try {
      return Object.prototype.toString.call(err);
    } catch {
      return `[unprintable thrown ${typeof err}]`;
    }
  }
}

export function jsonSafeResult(value: unknown): unknown {
  const onPath = new Set<object>();
  // What a `toJSON` returned is not passed to its own `toJSON` again (as in
  // JSON.stringify), so one that returns a fresh object cannot recurse.
  const fromToJSON = new Set<object>();
  let toJSONObjects = 0;
  let objects = 0;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'bigint') return v.toString();
    if (v == null || typeof v !== 'object') return v;
    const raw = unwrapNode(v) as Record<string, unknown>;
    try {
      if (isEdge(raw)) return edgeJson(raw);
      if (isNode(raw)) return nodeJson(raw);
      if (isHeapLocation(raw)) return locationJson(raw);
    } catch {
      // Not a heap node after all; fall through to the generic walk.
    }
    if (onPath.has(v)) return '[Circular]';
    if (depth >= JSON_SAFE_MAX_DEPTH) return '[Too deep]';
    if (++objects > JSON_SAFE_MAX_OBJECTS) return '[Too many objects]';
    const next = (x: unknown) => walk(x, depth + 1);
    onPath.add(v);
    try {
      // `instanceof` does not work across the vm realm the code ran in.
      const tag = Object.prototype.toString.call(v);
      if (Array.isArray(v)) return v.map(next);
      if (tag === '[object Map]') {
        const out: Record<string, unknown> = {};
        for (const [k, x] of v as Map<unknown, unknown>) {
          out[
            typeof k === 'object' && k != null
              ? JSON.stringify(next(k))
              : String(k)
          ] = next(x);
        }
        return out;
      }
      if (tag === '[object Set]') return [...(v as Set<unknown>)].map(next);
      const toJSON =
        fromToJSON.has(v) || toJSONObjects >= JSON_SAFE_MAX_TOJSON_OBJECTS
          ? undefined
          : (v as {toJSON?: unknown}).toJSON;
      if (typeof toJSON === 'function') {
        // Walked too: what `toJSON` returns can itself hold a BigInt.
        let j: unknown = v;
        try {
          j = toJSON.call(v);
        } catch {
          return v;
        }
        if (j !== v) {
          if (j == null || typeof j !== 'object') return next(j);
          toJSONObjects++;
          fromToJSON.add(j);
          try {
            return next(j);
          } finally {
            fromToJSON.delete(j);
          }
        }
      }
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = next(x);
      return out;
    } finally {
      onPath.delete(v);
    }
  };
  return walk(value, 0);
}

/**
 * `node.retainedSize` read off a node inside eval has been observed to come
 * back ~0 for every node on some loads, while the same id read through
 * `snapshot.getNodeById(id).retainedSize` returns the true value. A field that
 * silently yields a wrong NUMBER is worse than one that fails: every ranking
 * built on it looks plausible and is wrong, and nothing in the output says so.
 *
 * So the sandbox refuses the read and names the working call. The docs already
 * carried this as a caveat; a caveat is only as good as the reader's memory of
 * it, and this class of silent-zero bug has produced published errors before.
 */
const RETAINED_SIZE_PROPS = new Set(['retainedSize', 'retained_size']);

/**
 * The running eval's `helpers.retainedSize`, so `node.retainedSize` answers
 * with the id-resolved value instead of throwing: ranking scripts read the
 * field, and refusing it forced every one to be rewritten.
 */
let retainedSizeOf: ((id: number, raw: IHeapNode) => number) | null = null;

interface FiberHookRow {
  index: number;
  statefulOrdinal: number | null;
  kind: string;
  memoizedState: string;
  pending: Array<{value: string; count: number}> | null;
  lastRenderedState: string | null;
  bailout: boolean | null;
}

const baselineCountsCache = new WeakMap<IHeapSnapshot, Map<string, number>>();

interface OwnerHit {
  id: number;
  name: string;
  type: string;
  hops: number;
  selfSize: number;
  named: boolean;
}

// `helpers.owner` results at the default `maxHops`, by node index, per
// snapshot: an attribution loop asks the same nodes again on every call. A
// re-parsed rung is a new snapshot object, so its memo starts empty. Bounded,
// so a whole-heap walk does not hold a second copy of the heap's labels.
const OWNER_MEMO_MAX = 500_000;
const ownerMemo = new WeakMap<IHeapSnapshot, Map<number, OwnerHit | null>>();

/** `type::name` -> count for a baseline snapshot, names truncated like classCounts. */
function baselineClassCounts(
  snap: IHeapSnapshot,
  truncate: (name: string) => string,
): Map<string, number> {
  const cached = baselineCountsCache.get(snap);
  if (cached != null) return cached;
  const counts = new Map<string, number>();
  snap.nodes.forEach((node: IHeapNode) => {
    if (node.id <= 3) return;
    const key = `${node.type}::${truncate(node.name)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  baselineCountsCache.set(snap, counts);
  return counts;
}

/**
 * Helper names that ARE another helper (the same function), listed by
 * `helpers.help()`. A guessed name used to be refused before the scan with a
 * "did you mean", which cost a turn for a call whose meaning was clear.
 */
export const HELPER_ALIASES: Readonly<Record<string, string>> = {
  entryNodes: 'mapEntryNodes',
  groupCount: 'histogram',
  retained: 'retainedSize',
  closureVars: 'ctxVars',
  str: 'stringValue',
};

const EVAL_CTX = '\u0000ctx';

/**
 * The `ctx` object of the active snapshot: kept LIVE across eval calls (unlike
 * `helpers.save`, which detaches heap objects), in the snapshot's eval scratch,
 * so it is dropped when the snapshot is unloaded.
 */
function evalCtx(): Record<string, unknown> {
  const scratch = getEvalScratch();
  let ctx = scratch[EVAL_CTX] as Record<string, unknown> | undefined;
  if (ctx == null) {
    ctx = {};
    scratch[EVAL_CTX] = ctx;
  }
  return ctx;
}

/** `helpers.<name>` or `h.<name>` in eval code. */
const HELPER_REF = /(?:\bhelpers|(?<![\w$.])h)\.([A-Za-z_][A-Za-z0-9_]*)/g;
const HELPERS_ONLY_REF = /\bhelpers\.([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * A binding of its own named `h` (a parameter or a variable, as in
 * `hits.map(h => h.id)`) shadows the shorthand, so its properties are not
 * helper names.
 */
const OWN_H_BINDING =
  /(?:\b(?:const|let|var)\s+h\b|(?<![\w$.])h\s*=>|\(\s*(?:[\w$]+\s*,\s*)*h\s*(?:,[^()]*)?\)\s*=>|\bfunction\b[^(]*\((?:[^()]*,)?\s*h\s*(?:[,=)]))/;

/** Helper names the code references, ignoring `h.` when `h` is its own. */
function helperRefs(code: string): string[] {
  const re = OWN_H_BINDING.test(code) ? HELPERS_ONLY_REF : HELPER_REF;
  return [...new Set([...code.matchAll(re)].map(m => m[1]))];
}

/** Names people reach for, mapped to the helper that already does it. */
const HELPER_SYNONYMS: Record<string, string> = {
  groupBy: 'histogram',
  countBy: 'histogram',
  newestOf: 'newest',
  closureInfo: 'sourceOf',
  moduleOf: 'sourceOf',
  scopeOf: 'contextOf',
  scopeInfoOf: 'contextOf',
  contextVars: 'ctxVars',
  scopeVars: 'ctxVars',
  findContextsWithVar: 'byContextVar',
  contextsWithVar: 'byContextVar',
  path: 'pathAll',
  derefAll: 'pathAll',
  holders: 'byEdgeName',
  sessionSet: 'save',
  sessionGet: 'load',
  nodesByIds: 'byIds',
  fromIds: 'byIds',
  edgeTargets: 'targets',
  mapSize: 'arrayLen',
  sizeOf: 'arrayLen',
  retainer: 'firstRetainer',
  holderOf: 'firstRetainer',
  // Not a helper: the per-node accessor.
  keysOf: '`node.props`',
};

function wrapNode(node: unknown): unknown {
  if (node == null) return node;
  return new Proxy(node as object, {
    get(target, prop, receiver) {
      if (prop === RAW_NODE) return target;
      // The code's own `JSON.stringify` of a node threw on its BigInt field.
      if (prop === 'toJSON') {
        return () => nodeJson(target as Record<string, unknown>);
      }
      if (typeof prop === 'string' && RETAINED_SIZE_PROPS.has(prop)) {
        const id = (target as {id?: unknown}).id;
        if (retainedSizeOf != null && typeof id === 'number') {
          return retainedSizeOf(id, target as IHeapNode);
        }
        throw new Error(
          `node.${prop} is not readable inside eval — it can come back ~0 for every node on some loads, which silently corrupts any ranking built on it. ` +
            `Use helpers.retainedSize(${typeof id === 'number' ? id : 'id'}) for one node, helpers.retainedSizes([ids]) for many, or helpers.aggregateRetained([ids]) for a dominator-deduped total. ` +
            'Self size (`node.self_size`) is read directly from the snapshot and IS reliable here.',
        );
      }
      if (typeof prop === 'string' && prop in NODE_PROPERTY_ALIASES) {
        return (target as Record<string, unknown>)[NODE_PROPERTY_ALIASES[prop]];
      }
      if (prop === 'references' || prop === 'referrers') {
        return wrapEdgeIterable(
          lazyEdges(target, prop) ?? Reflect.get(target, prop, receiver),
        );
      }
      const val = Reflect.get(target, prop, receiver);
      if (prop === 'props' && val === undefined) return propsOf(target);
      if (prop === 'location') {
        return val != null && typeof val === 'object'
          ? locationJson(val as Record<string, unknown>)
          : val;
      }
      if (prop === 'dominatorNode' || prop === 'pathEdge') {
        if (val != null && typeof val === 'object' && 'fromNode' in val) {
          return wrapEdge(val);
        }
        if (val != null && typeof val === 'object' && 'id' in val) {
          return wrapNode(val);
        }
      }
      return val;
    },
  });
}

/**
 * Edges that could not be read, for the eval currently running.
 *
 * Iterating `node.references` and reading `e.type` throws
 * `TypeError: Cannot read properties of undefined (reading 'property')` on some
 * nodes of a large heap. The throw escapes the user's `forEach` and kills the
 * whole eval, so every full-graph probe had to be written as
 *
 *     let refs; try { refs = nd.references; } catch (e) { return; }
 *     for (const e of refs) { let k, t; try { k = e.name_or_index; ... } ... }
 *
 * — boilerplate on the most creative tool in the server, and itself a source of
 * bugs (a bare `catch { return }` inside a `forEach` looks like a `continue`
 * and is not). The iterator absorbs it instead, and the count is reported so a
 * skipped population is never silent.
 *
 * Module-level because `wrapNode` has no eval context; evals do not interleave
 * (each `runEval` awaits to completion), and `resetEdgeSkips` runs at the top
 * of every one.
 */
interface EdgeSkipTally {
  iteration: number;
  malformed: number;
  target: number;
  firstError: string | null;
}
let edgeSkips: EdgeSkipTally = {
  iteration: 0,
  malformed: 0,
  target: 0,
  firstError: null,
};

/**
 * The vm context of the eval currently running.
 *
 * `helpers.fn` compiles a stored source string, and it must be compiled in
 * THIS context — a function compiled elsewhere cannot see `helpers`,
 * `snapshot` or anything else the sandbox provides. The helpers object is
 * built before the context exists, so the binding is late.
 */
let evalContext: vm.Context | null = null;

function resetEdgeSkips(): void {
  heapTicks = 0;
  memoryStop = null;
  edgeSkips = {iteration: 0, malformed: 0, target: 0, firstError: null};
  idMisses = new Map();
  walkStats = {edges: 0, startedAt: Date.now()};
}

/**
 * Edges the eval's own code iterated (`node.references` / `referrers`,
 * `snapshot.edges`), and when its script started: what a timed-out run did
 * before it was stopped.
 */
let walkStats = {edges: 0, startedAt: 0};

/**
 * Class-index nodes whose id the snapshot's id index does not map back to
 * them, per class, for the eval currently running. `unresolved` ids are
 * answered from the class index instead; `shared` ids belong to another node
 * too, so `snapshot.getNodeById` returns that one.
 */
let idMisses = new Map<string, {unresolved: number; shared: number}>();

/** Ids the snapshot's own index misses, mapped to their node positions. */
const STRAY_IDS = '__strayIdIndex';
interface StrayIds {
  of: IHeapSnapshot;
  at: Map<number, number>;
}

function recordEdgeSkip(
  kind: 'iteration' | 'malformed' | 'target',
  err: unknown,
): void {
  edgeSkips[kind]++;
  if (edgeSkips.firstError == null && err != null) {
    edgeSkips.firstError = err instanceof Error ? err.message : String(err);
  }
}

export function edgeSkipTotal(): number {
  return edgeSkips.iteration + edgeSkips.malformed + edgeSkips.target;
}

/**
 * The shape user code sees as `snapshot.__skippedEdges`.
 *
 * These count edge READS, not distinct edges. Several indexed helpers can
 * walk the same node in one eval, and each of them re-validates — so one
 * genuinely malformed edge contributes once per helper that met it. The
 * number answers "how much of this walk was unreadable", which is the
 * question a caller deciding whether to trust a census is asking;
 * de-duplicating would mean keying every skipped edge and is not worth the
 * memory on a multi-million-node graph.
 */
function edgeSkipReport(): Record<string, number | string | null> {
  return {
    total_reads: edgeSkipTotal(),
    iteration: edgeSkips.iteration,
    malformed: edgeSkips.malformed,
    unreadable_target: edgeSkips.target,
    first_error: edgeSkips.firstError,
    note: 'counts edge READS skipped, not distinct edges — one bad edge is counted once per helper that walked it',
  };
}

/**
 * Run `body` over a node's raw references, surviving a malformed edge.
 *
 * Used by the INDEXED helpers, which walk raw nodes rather than sandbox
 * proxies. One try/catch per node, not per edge: a throw costs that node's
 * remaining edges and nothing else, where before it cost the whole index.
 *
 * The guard covers the ITERATION only. A throw out of `body` is a bug in a
 * helper, not a malformed snapshot, and catching it here would file that bug
 * under "N edges skipped" — a count the caller reads as damaged input and
 * ignores. It propagates.
 */
/**
 * `forEachRef`, restricted to edges whose TARGET is usable, and handing that
 * target to the body.
 *
 * Most indexed helpers open with `e.toNode.id`. A target that throws, or one
 * that is merely null, then kills the whole index build from inside a helper
 * the caller never wrote — and the two failures look identical from outside.
 *
 * Kept separate from `forEachRef` because the split is real: `withProp`,
 * `byEdgeName`, `shapeKeys` and `ownProps` read only the edge NAME, and
 * dropping their null-target edges would shrink a census that has nothing to
 * do with targets — trading a crash for a silent undercount.
 */
/** An edge's target, or null when it cannot be read. Counted either way. */
function targetOf(edge: IHeapEdge): IHeapNode | null {
  try {
    const t = edge.toNode;
    if (t == null) recordEdgeSkip('target', null);
    return t ?? null;
  } catch (err) {
    recordEdgeSkip('target', err);
    return null;
  }
}

function forEachTargetRef(
  node: IHeapNode,
  body: (edge: IHeapEdge, target: IHeapNode) => boolean | void,
): void {
  forEachRef(node, e => {
    let target: IHeapNode | null;
    try {
      target = e.toNode;
    } catch (err) {
      recordEdgeSkip('target', err);
      return;
    }
    if (target == null) {
      recordEdgeSkip('target', null);
      return;
    }
    return body(e, target);
  });
}

function forEachRef(
  node: IHeapNode,
  body: (edge: IHeapEdge) => boolean | void,
): void {
  let iter: Iterator<IHeapEdge>;
  try {
    iter = node.references[Symbol.iterator]();
  } catch (err) {
    recordEdgeSkip('malformed', err);
    return;
  }
  for (;;) {
    let step: IteratorResult<IHeapEdge>;
    try {
      step = iter.next();
    } catch (err) {
      recordEdgeSkip('malformed', err);
      return;
    }
    if (step.done === true) return;
    const e = step.value;
    // The SAME validation the sandbox iterator applies. Without it a raw walk
    // compares a non-string `.type` directly (`e.type !== 'property'`) and
    // silently excludes the edge WITHOUT counting it — the silent-zero failure
    // this change exists to remove, reintroduced on the indexed path.
    if (!isReadableEdge(e)) {
      recordEdgeSkip('malformed', null);
      continue;
    }
    if (body(e) === false) return;
  }
}

/**
 * A class index entry is not necessarily an INSTANCE of that class. V8 names
 * the constructor closure, the prototype object and the `SharedFunctionInfo`
 * after the class too, so `iterByClass('Resolvable')` hands back nodes whose
 * only "properties" are `length`/`map` — and a per-instance loop over them
 * produces confident garbage. (Measured: `Resolvable` and `JobInfoEvent`
 * both came back looking like empty objects for exactly this reason.)
 *
 * `instancesOnly` (default true) drops those three shapes. Pass false to get
 * the raw index back.
 */
function isClassScaffolding(n: IHeapNode, className: string): boolean {
  if (isCertainScaffolding(n, className)) return true;
  // A closure named like the class with a `prototype` property: the
  // constructor of a function-style class. An ordinary function has one
  // too, so this is the part of the heuristic that can be wrong.
  if (n.type === 'closure') {
    let isCtor = false;
    forEachRef(n, e => {
      if (e.type === 'property' && String(e.name_or_index) === 'prototype') {
        isCtor = true;
        return false;
      }
    });
    return isCtor;
  }
  return false;
}
/**
 * Nodes named after a class that are never one of its instances:
 * `Foo (prototype) / https://…` and `system / SharedFunctionInfo / Foo`,
 * code, the `class Foo` constructor (V8 gives it a `ClassPositions`
 * property), and the string `"Foo"` — a string node is named by its value,
 * so every named class has one.
 */
function isCertainScaffolding(n: IHeapNode, className: string): boolean {
  if (n.name !== className) return true;
  if (n.type === 'code' || n.type === 'synthetic' || n.isString) {
    return true;
  }
  if (n.type !== 'closure') return false;
  let isClassCtor = false;
  forEachRef(n, e => {
    if (e.toNode.name === 'system / ClassPositions') {
      isClassCtor = true;
      return false;
    }
  });
  return isClassCtor;
}
/**
 * The instances among nodes named `className`: `helpers.iterByClass`'s
 * default, and what a tool selecting by `class_name` means by "every
 * instance".
 */
export function classInstances(
  nodes: IHeapNode[],
  className: string,
): IHeapNode[] {
  const filtered = nodes.filter(n => !isClassScaffolding(n, className));
  // The filter can empty the class. That is right when only certain
  // scaffolding was dropped (a class with no live instances counts 0); if
  // anything else was dropped, the heuristic is wrong for this shape, so
  // that is handed back rather than "not present".
  const found =
    filtered.length > 0
      ? filtered
      : nodes.filter(n => !isCertainScaffolding(n, className));
  // A lone closure under a constructor-cased name is the class's definition,
  // not an instance: V8 makes `prototype` lazily, so a function-style class
  // that was never instantiated has none for the filter to see, and counted
  // 1 where it has 0. A lowercase name (`onTick`) is a handler, kept even
  // alone, and two or more closures named alike are a population.
  return found.length === 1 &&
    found[0].type === 'closure' &&
    /^[A-Z]/.test(className)
    ? []
    : found;
}

/**
 * Is this edge readable at all? Checked once, at iteration time, so anything
 * handed to user code is safe to destructure.
 */
function isReadableEdge(edge: unknown): boolean {
  if (edge == null) return false;
  try {
    const e = edge as {type?: unknown; name_or_index?: unknown};
    // A type that is not a string fails every `e.type === '…'` filter
    // silently, which is the same silent-zero failure as a throw with none of
    // the noise. Treat it as malformed too.
    if (typeof e.type !== 'string') return false;
    void e.name_or_index;
    return true;
  } catch {
    return false;
  }
}

function wrapEdge(edge: unknown): unknown {
  if (edge == null) return edge;
  return new Proxy(edge as object, {
    get(target, prop, receiver) {
      if (prop === 'toJSON') {
        return () => edgeJson(target as Record<string, unknown>);
      }
      let val;
      try {
        val = Reflect.get(target, prop, receiver);
      } catch (err) {
        // `toNode` / `fromNode` build a node object and can fail on their own.
        // Null is a value every caller already handles (`getNodeById` returns
        // it), and it is counted, so a dropped target is visible in the
        // footer rather than being a silent hole.
        if (prop === 'toNode' || prop === 'fromNode') {
          recordEdgeSkip('target', err);
          return null;
        }
        throw err;
      }
      if (prop === 'toNode' || prop === 'fromNode') {
        return wrapNode(val);
      }
      return val;
    },
  });
}

const LAZY_EDGES: unique symbol = Symbol('memlabLazyEdges');

/**
 * A node's `references` / `referrers` as a lazy range over the snapshot's
 * edge arrays. The core getters build one edge object per edge up front, so a
 * loop over a 23k-entry dictionary that stops at the first match, or only reads
 * `.length`, paid for all of them. Null for a node the core layout does not
 * describe (the eager getter is used then).
 */
function lazyEdges(
  node: object,
  prop: 'references' | 'referrers',
): Iterable<IHeapEdge> | null {
  let snap: unknown;
  let idx: unknown;
  try {
    snap = (node as {snapshot?: unknown}).snapshot;
    idx = (node as {nodeIndex?: unknown}).nodeIndex;
  } catch {
    return null;
  }
  if (snap == null || typeof idx !== 'number') return null;
  const s = snap as {
    _firstEdgePointers?: unknown;
    _edgeFieldsCount?: unknown;
    _firstRetainerIndex?: unknown;
    _retainingEdgeIndex2EdgeIndex?: unknown;
    edges?: {get?: (i: number) => IHeapEdge | null};
  };
  const edges = s.edges;
  if (edges == null || typeof edges.get !== 'function') return null;
  const at = (i: number): IHeapEdge | null =>
    (edges.get as (i: number) => IHeapEdge | null)(i);
  let begin: number;
  let end: number;
  let edgeAt: (i: number) => IHeapEdge | null;
  if (prop === 'references') {
    const first = s._firstEdgePointers;
    const fields = s._edgeFieldsCount;
    if (
      !(first instanceof Uint32Array) ||
      typeof fields !== 'number' ||
      fields <= 0 ||
      idx + 1 >= first.length
    ) {
      return null;
    }
    begin = first[idx] / fields;
    end = first[idx + 1] / fields;
    edgeAt = at;
  } else {
    const first = s._firstRetainerIndex;
    const toEdge = s._retainingEdgeIndex2EdgeIndex;
    if (
      !(first instanceof Uint32Array) ||
      !(toEdge instanceof Uint32Array) ||
      idx + 1 >= first.length
    ) {
      return null;
    }
    begin = first[idx];
    end = first[idx + 1];
    edgeAt = i => at(toEdge[i]);
  }
  let count: number | null = null;
  return {
    [LAZY_EDGES]: true,
    // The edges an iteration through `wrapEdgeIterable` yields: a null or
    // malformed slot in the range is skipped there, so it is not counted.
    get length(): number {
      if (count == null) {
        count = 0;
        for (let i = begin; i < end; i++) {
          if (isReadableEdge(edgeAt(i))) count++;
        }
      }
      return count;
    },
    *[Symbol.iterator]() {
      for (let i = begin; i < end; i++) {
        const e = edgeAt(i);
        if (e != null) yield e;
      }
    },
  } as Iterable<IHeapEdge>;
}

export const lazyEdgesForTest = lazyEdges;

/**
 * A `{key, value}` Map row that also answers `keyNode` / `valueNode`, the
 * `mapEntryNodes` field names, so code written for one Map helper runs on the
 * others. Not enumerable: the printed row is unchanged.
 */
function withEntryNodes<T extends object>(
  row: T,
  key: unknown,
  value: unknown,
): T {
  // Writable and configurable like a `mapEntryNodes` row's own fields.
  const field = (v: unknown): PropertyDescriptor => ({
    value: v == null ? null : wrapNode(v),
    enumerable: false,
    writable: true,
    configurable: true,
  });
  Object.defineProperties(row, {keyNode: field(key), valueNode: field(value)});
  return row;
}

/** Array methods an edge list answers, from one copy made on first use. */
const EDGE_LIST_METHODS = [
  'filter',
  'map',
  'find',
  'findIndex',
  'some',
  'every',
  'forEach',
  'reduce',
  'slice',
  'flatMap',
  'at',
] as const;

function wrapEdgeIterable(iterable: unknown): unknown {
  if (iterable == null) return iterable;
  const original = iterable as Iterable<unknown>;
  let copy: unknown[] | null = null;
  // `for…of` stays a lazy walk; `.filter` and friends were a TypeError, which
  // cost a round trip per eval that wrote them.
  const toArray = (): unknown[] =>
    (copy ??= [...(list as unknown as Iterable<unknown>)]);
  const list: Record<string | symbol, unknown> = {
    // A lazy list counts its edges without building the wrapped copy.
    get length() {
      return copy == null && LAZY_EDGES in (original as object)
        ? (original as unknown as {length: number}).length
        : toArray().length;
    },
    toArray,
    [Symbol.iterator]() {
      let iter: Iterator<unknown>;
      try {
        iter = original[Symbol.iterator]();
      } catch (err) {
        recordEdgeSkip('iteration', err);
        return {next: () => ({done: true, value: undefined})};
      }
      return {
        next() {
          for (;;) {
            let result;
            try {
              result = iter.next();
            } catch (err) {
              // The iterator cannot be advanced past a throw, so the rest of
              // this node's edges are lost. That is still strictly better than
              // losing the eval.
              recordEdgeSkip('iteration', err);
              return {done: true, value: undefined};
            }
            if (result.done) return result;
            if (!isReadableEdge(result.value)) {
              recordEdgeSkip('malformed', null);
              continue;
            }
            walkStats.edges++;
            heapTick();
            return {done: false, value: wrapEdge(result.value)};
          }
        },
      };
    },
  };
  for (const m of EDGE_LIST_METHODS) {
    list[m] = (...args: unknown[]) =>
      (toArray() as unknown as Record<string, (...a: unknown[]) => unknown>)[m](
        ...args,
      );
  }
  return list;
}

/**
 * `{name: node}` for a node's property edges, and a context's variables, the
 * first edge of each name.
 */
function propsOf(target: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const refs =
    lazyEdges(target, 'references') ??
    (target as {references?: Iterable<unknown>}).references;
  for (const e of (wrapEdgeIterable(refs) as Iterable<{
    type: string;
    name_or_index: unknown;
    toNode: unknown;
  }>) ?? []) {
    if (e.type !== 'property' && e.type !== 'context') continue;
    const k = String(e.name_or_index);
    if (!(k in out)) out[k] = e.toNode;
  }
  return out;
}

// An id, a node, or a `{ref}` entry from `helpers.props()`. `histogram` hands
// its key function the node while the examples name that argument `id`, and a
// `props()` value is the natural thing to pass on, so an entry point that read
// only numbers was handed the other two often.
type NodeRef = number | {id: number} | {ref: number | null};
function toNodeId(x: NodeRef): number {
  if (typeof x === 'number' || x == null) return x;
  return (x as {id?: number}).id ?? ((x as {ref?: number}).ref as number);
}

/**
 * `snapshot.getNodeById`, falling back to the ids the class index found the
 * snapshot's id index missing. A helper that returns an id must return one
 * this resolves.
 */
function nodeByIdOrStray(
  snapshot: IHeapSnapshot,
  id: number,
): IHeapNode | null {
  const hit = snapshot.getNodeById(id);
  if (hit != null) return hit;
  const strays = getEvalScratch()[STRAY_IDS] as StrayIds | undefined;
  const at = strays?.of === snapshot ? strays.at.get(id) : undefined;
  return at == null ? null : (snapshot.nodes.get(at) ?? null);
}

/**
 * Whether a node walk visits `node`, counting it against the budget. Throws
 * `BudgetExceeded` past `max_nodes`.
 */
function admitNode(budget: VisitBudget, node: unknown): boolean {
  // `restrict_to_ids` promotes a cheap triage pass to an exact one without
  // re-walking the graph blind: the same code runs, but only over the
  // candidates the triage pass surfaced. Filtering here rather than in user
  // code means the budget and the reported `nodes_visited` describe the real
  // work.
  const only = budget.restrictTo;
  if (only != null && !only.has((node as {id?: number}).id ?? -1)) {
    return false;
  }
  // Sampling is a STRIDE, not a random draw: two calls over the same snapshot
  // visit the same nodes, so a follow-up question lands on the objects the
  // first answer described.
  const stride = budget.sampleEvery ?? 1;
  const idx = budget.seen ?? 0;
  budget.seen = idx + 1;
  if (stride > 1 && idx % stride !== 0) return false;
  if (++budget.visited > budget.max) {
    budget.exceeded = true;
    throw new BudgetExceeded(budget.max);
  }
  heapTick();
  return true;
}

/** The nodes a walk visits, wrapped, as an iterator (see `admitNode`). */
function* iterateNodes(
  nodes: IHeapNodes,
  budget: VisitBudget,
): Generator<unknown> {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes.get(i);
    if (admitNode(budget, node)) yield wrapNode(node);
  }
}

/**
 * Every edge, wrapped, counted against the same `max_nodes` budget as the
 * node walks (a graph has several times more edges than nodes).
 */
function* iterateEdges(
  edges: IHeapEdges,
  budget: VisitBudget,
): Generator<unknown> {
  for (let i = 0; i < edges.length; i++) {
    if (++budget.visited > budget.max) {
      budget.exceeded = true;
      throw new BudgetExceeded(budget.max);
    }
    walkStats.edges++;
    heapTick();
    yield wrapEdge(edges.get(i));
  }
}

function wrapSnapshot(snapshot: unknown, budget: VisitBudget): unknown {
  return new Proxy(snapshot as object, {
    get(target, prop, receiver) {
      // Same escape hatch the node proxy carries, for the same reason: helpers
      // that take a whole snapshot walk it with the real `forEach` and read
      // `retainedSize` off the nodes it yields, which this proxy refuses.
      if (prop === RAW_NODE) return target;
      // Readable from inside the eval so a probe can branch on it — e.g.
      // refuse to report a census whose walk skipped edges.
      if (prop === '__skippedEdges') return edgeSkipReport();
      if (prop === 'getNodeById') {
        return (x: NodeRef) =>
          wrapNode(nodeByIdOrStray(target as IHeapSnapshot, toNodeId(x)));
      }
      if (prop === 'nodes') {
        const nodes = Reflect.get(target, prop, receiver);
        return new Proxy(nodes as object, {
          get(nodesTarget, nodesProp, nodesReceiver) {
            if (nodesProp === 'forEach') {
              const origForEach = (
                nodesTarget as Record<string, (...args: unknown[]) => unknown>
              ).forEach.bind(nodesTarget);
              return (cb: (node: unknown) => unknown) => {
                origForEach((node: unknown) =>
                  // Returning `false` from the callback breaks the walk, so
                  // the callback's return value has to be passed through.
                  admitNode(budget, node) ? cb(wrapNode(node)) : undefined,
                );
              };
            }
            // `for (const n of snapshot.nodes)`: the same walk as `forEach`,
            // under the same budget, sampling and `restrict_to_ids`.
            if (nodesProp === Symbol.iterator) {
              return () => iterateNodes(nodesTarget as IHeapNodes, budget);
            }
            return Reflect.get(nodesTarget, nodesProp, nodesReceiver);
          },
        });
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

/**
 * Identifiers whose value comes from the dominator / retained-size / shortest-
 * path pass that a LIGHT load skips. On such a snapshot each of these reads
 * back 0 or undefined WITHOUT failing, so eval code using them returns
 * confident zeros — worse than an error. Matched textually before the code
 * runs, so the refusal costs nothing.
 */
const RETENTION_IDENTIFIERS = [
  'retainedSize',
  'retainedSizes',
  'retained_size',
  'aggregateRetained',
  'dominatorNode',
  'hasPathEdge',
  'pathEdge',
  'filterLargestObjects',
];

/**
 * Words that make a bare `size` mean BYTES rather than a count of things.
 *
 * `size` on its own is ambiguous and mostly is not bytes: `sample_size`,
 * `arraySize`, `queueSize`, `mapSize` and `chainSize` all count items, and any
 * of them can legitimately exceed the heap's byte total on a small snapshot —
 * which would publish a confident "exceeds the whole snapshot" warning about a
 * field that was never measured in bytes. The warning below is only ever a
 * warning, so missing one is cheap and crying wolf is not; `size` therefore
 * needs corroboration from elsewhere in the key.
 */
const BYTE_CONTEXT_WORDS = new Set([
  'alloc',
  'allocated',
  'byte',
  'bytes',
  'footprint',
  'heap',
  'mem',
  'memory',
  'retained',
  'self',
  'store',
]);

/**
 * Scale factor for a key that names a byte quantity, or null if it names
 * something else.
 *
 * The unit is read from the key's last WORD rather than from a suffix match.
 * `mb`, `kb` and `gb` are two letters that also end ordinary English words, so
 * a suffix test rescales `numb`, `dumb`, `thumb` and `climb` by 1024^n — enough
 * to trip the implausibility warning below on a field holding no bytes at all.
 * Splitting on `_` and camelCase boundaries makes `heap_mb` and `heapMB` units
 * while leaving `dumb` a word.
 */
function byteUnitScale(key: string): number | null {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(w => w.toLowerCase());
  switch (words[words.length - 1]) {
    case 'gb':
      return 1024 ** 3;
    case 'mb':
      return 1024 ** 2;
    case 'kb':
      return 1024;
    case 'byte':
    case 'bytes':
      return 1;
    case 'size':
      // `retainedSize` and `self_size` are the fields this guard was written
      // for; `arraySize` is not. See BYTE_CONTEXT_WORDS.
      return words.some(w => BYTE_CONTEXT_WORDS.has(w)) ? 1 : null;
    default:
      return null;
  }
}

/**
 * Flag a numeric field that claims more bytes than the whole heap contains.
 *
 * A total larger than the snapshot is not a rounding error, it is a
 * double-count, and it is the easiest way for an eval to publish a confident
 * wrong number. Measured case: a verification walk over 820 Map backing tables
 * reported 7,005 MB of backing stores in a 425 MB heap — a Map's `table` yields
 * KEYS as well as values, and the key objects were members of every one of the
 * 820 tables, so each store was counted a few hundred times. It was caught only
 * because 7 GB in a 425 MB heap is absurd; a 1.4x error would have shipped.
 *
 * A warning, never an error: summing `retainedSize` over an arbitrary set
 * legitimately exceeds the heap (subtrees overlap), which is a real thing to
 * measure — `helpers.aggregateRetained` exists for the deduplicated version.
 */
export function implausibleByteFields(
  value: unknown,
  heapBytes: number,
): Array<{path: string; bytes: number}> {
  if (heapBytes <= 0) return [];
  const hits: Array<{path: string; bytes: number}> = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, path: string, depth: number): void => {
    if (hits.length >= 4 || depth > 6 || node == null) return;
    if (typeof node === 'object') {
      if (seen.has(node)) return;
      seen.add(node);
      // A heap node's own fields lead into the snapshot's internals (its
      // multi-million-entry typed arrays): walking them hung the server.
      if (ArrayBuffer.isView(node) || isHeapObject(node)) return;
      if (Array.isArray(node)) {
        // Only a bounded prefix: a 10k-row census would otherwise be walked in
        // full to warn about at most four fields.
        for (let i = 0; i < Math.min(node.length, 200); i++) {
          visit(node[i], `${path}[${i}]`, depth + 1);
        }
        return;
      }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (typeof v === 'number') {
          const scale = byteUnitScale(k);
          if (scale != null && v * scale > heapBytes) {
            hits.push({path: path ? `${path}.${k}` : k, bytes: v * scale});
          }
        } else {
          visit(v, path ? `${path}.${k}` : k, depth + 1);
        }
      }
    }
  };
  visit(value, '', 0);
  return hits;
}

/**
 * Deepest nesting of a `.references` / `.referrers` traversal inside another
 * loop, by brace depth.
 *
 * Textual, like the full-walk check next to it — the honest limit of a
 * pre-flight, and the alternative is parsing the code. It exists because
 * `max_nodes` bounds the OUTER loop and nothing warns that the inner one turns
 * a 7M-node pass into a 41M-edge one. A measured probe with two nested
 * traversals ran for ten minutes and returned nothing.
 */
function maxTraversalNesting(code: string): number {
  const TRAVERSAL = /\.\s*(?:references|referrers)\b/g;
  const LOOP =
    /\b(?:for\s*\(|while\s*\(|\.forEach\s*\(|\.map\s*\(|\.filter\s*\(|\.flatMap\s*\()/g;

  // Character-based, not line-based. The first version tested one line at a
  // time and scored `nodes.forEach(n => { for (const e of n.references) ... })`
  // as depth 0, because the loop it is nested in opens on the same line — which
  // is how this gets written most of the time.
  /**
   * Whether the construct whose opening paren ends at `from` will actually open
   * a brace body.
   *
   * A brace-less callback — `nodes.map(n => n.name)` — never does, and counting
   * it as pending made the NEXT unrelated `{` in the source (an `if` block, an
   * object literal) read as that loop's body, so every traversal after it was
   * reported one level deeper than it is. Scan from the paren: a `{` before the
   * parens balance is a callback body, a `{` immediately after they balance is
   * a `for`/`while` body, and anything else means there is no body to wait for.
   */
  const opensBraceBody = (from: number): boolean => {
    let parens = 1;
    for (let i = from; i < code.length; i++) {
      const c = code[i];
      if (c === '{') return true;
      if (c === '(') {
        parens++;
      } else if (c === ')') {
        parens--;
        if (parens === 0) {
          let j = i + 1;
          while (j < code.length && /\s/.test(code[j])) j++;
          return code[j] === '{';
        }
      }
    }
    return false;
  };

  type Event = {pos: number; kind: 'loop' | 'traversal'};
  const events: Event[] = [];
  for (const m of code.matchAll(LOOP)) {
    const pos = m.index ?? 0;
    // Every LOOP alternative ends with its opening paren.
    if (opensBraceBody(pos + m[0].length)) {
      events.push({pos, kind: 'loop'});
    }
  }
  for (const m of code.matchAll(TRAVERSAL)) {
    events.push({pos: m.index ?? 0, kind: 'traversal'});
  }
  events.sort((a, b) => a.pos - b.pos);

  const loopDepths: number[] = [];
  let depth = 0;
  let pendingLoops = 0;
  let deepest = 0;
  let next = 0;
  for (let i = 0; i < code.length; i++) {
    while (next < events.length && events[next].pos === i) {
      const ev = events[next++];
      if (ev.kind === 'loop') {
        pendingLoops++;
      } else {
        deepest = Math.max(deepest, loopDepths.length);
      }
    }
    const ch = code[i];
    if (ch === '{') {
      // The first `{` after a loop header opens that loop's body.
      if (pendingLoops > 0) {
        loopDepths.push(depth);
        pendingLoops--;
      }
      depth++;
    } else if (ch === '}') {
      depth--;
      while (
        loopDepths.length > 0 &&
        loopDepths[loopDepths.length - 1] >= depth
      ) {
        loopDepths.pop();
      }
    }
  }
  return deepest;
}

/**
 * Where the snapshot an eval runs against sits in a round: `helpers.rung`.
 * `index` / `of` are its position among the snapshots of one
 * `memlab_eval_across` call (null in `memlab_eval`); `cycles` is the cycle
 * count driven at that rung when known.
 */
export interface EvalRung {
  label: string;
  index: number | null;
  of: number | null;
  cycles: number | null;
  isSettle: boolean;
}

/** `helpers.rung` for a snapshot file, from its name (`rung_03_c150`, `rung_99_settle`). */
export function rungContextFor(
  filePath: string | null | undefined,
  at: Partial<Pick<EvalRung, 'index' | 'of' | 'cycles'>> = {},
): EvalRung | null {
  if (filePath == null || filePath === '') return null;
  const label = path.basename(filePath).replace(/\.heapsnapshot(\.gz)?$/, '');
  const cycles = /_c(\d+)(?:\D|$)/.exec(label);
  return Object.freeze({
    label,
    index: at.index ?? null,
    of: at.of ?? null,
    cycles:
      at.cycles !== undefined
        ? at.cycles
        : cycles != null
          ? Number(cycles[1])
          : null,
    isSettle: isSettleRungFilename(filePath),
  });
}

/** `helpers.walk(nodeOrId, path)`: where the path led, or where it stopped. */
export interface WalkPathResult {
  found: boolean;
  /** The node at the end of the path; null when a hop is missing. */
  id: number | null;
  node: unknown;
  /** The last node reached (the end, or the one missing the next hop). */
  at: number | null;
  /** The part of the path that was walked (`(start)` for none). */
  stoppedAt: string;
  /** The hop that was not there. */
  missingEdge: string | null;
  /** The edge names on the node where the walk stopped (`[0..n]` for elements). */
  available: string[];
}

interface WalkHop {
  name: string;
  element: boolean;
  /** As printed: `name` or `[n]`. */
  text: string;
}

/** True for the path argument of `helpers.walk(nodeOrId, path)`. */
export function isWalkRoute(
  x: unknown,
): x is string | ReadonlyArray<string | number> {
  if (typeof x === 'string') return true;
  return (
    Array.isArray(x) &&
    x.length > 0 &&
    x.every(p => typeof p === 'string' || typeof p === 'number')
  );
}

/**
 * The hops of a path: `"a.b[0].c"` or `["a", "b", 0, "c"]` (a number, or a
 * `"[0]"` string, is an element edge; a dotted string in an array is split).
 */
export function walkHops(
  route: string | ReadonlyArray<string | number>,
): WalkHop[] {
  const parts = typeof route === 'string' ? [route] : route;
  const hops: WalkHop[] = [];
  for (const part of parts) {
    if (typeof part === 'number') {
      hops.push({name: String(part), element: true, text: `[${part}]`});
      continue;
    }
    for (const m of part.matchAll(/\[(\d+)\]|([^.[\]]+)/g)) {
      if (m[1] != null) {
        hops.push({name: m[1], element: true, text: `[${m[1]}]`});
      } else if (m[2] != null && m[2] !== '') {
        hops.push({name: m[2], element: false, text: m[2]});
      }
    }
  }
  return hops;
}

/** The node one hop on, or null. Hidden edges are skipped, as in derefPath. */
function followHop(node: IHeapNode, hop: WalkHop): IHeapNode | null {
  for (const e of node.references) {
    if (e.type === 'hidden') continue;
    if (hop.element && e.type !== 'element') continue;
    if (String(e.name_or_index) === hop.name) return e.toNode;
  }
  return null;
}

const MAX_AVAILABLE_EDGES = 40;

/**
 * A node's edge names, in order, without duplicates: element edges as one
 * `[0..n]` entry, at most 40 names (then `…+N more`).
 */
export function edgeNamesOf(node: IHeapNode): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  let elements = 0;
  let more = 0;
  for (const e of node.references) {
    if (e.type === 'hidden') continue;
    if (e.type === 'element') {
      elements++;
      continue;
    }
    const name = String(e.name_or_index);
    if (seen.has(name)) continue;
    seen.add(name);
    if (names.length < MAX_AVAILABLE_EDGES) names.push(name);
    else more++;
  }
  if (elements > 0) names.push(`[0..${elements - 1}]`);
  if (more > 0) names.push(`…+${more} more`);
  return names;
}

/**
 * Every `helpers` name. `mode: "lint"` runs WITHOUT a snapshot, so it cannot
 * construct the helpers object to read its keys; `helpersImpl` is checked
 * against this list at compile time, so the two cannot drift.
 */
const HELPER_NAMES = [
  'match',
  'ctx',
  'retained',
  'closureVars',
  'str',
  'moduleName',
  'strongPath',
  'edgeWalk',
  'edges',
  'forEachNode',
  'nodes',
  'groupByShape',
  'referrerChains',
  'topRetainers',
  'ageRank',
  'aggregateRetained',
  'allByEdgeName',
  'arrayInfo',
  'arrayLen',
  'byClass',
  'byContextSlot',
  'byContextVar',
  'byEdgeName',
  'byIds',
  'byReferrerEdge',
  'byShape',
  'byStableKey',
  'byTypename',
  'classCounts',
  'closureCensus',
  'componentName',
  'contextOf',
  'contextSlotCensus',
  'countShapes',
  'countStrings',
  'moduleState',
  'fiberText',
  'countUniqueTargets',
  'ctxVars',
  'defineFn',
  'derefPath',
  'detachedElements',
  'detachedNamed',
  'dominates',
  'edgeTarget',
  'elements',
  'entries',
  'familyOf',
  'fiberHooks',
  'fibersOf',
  'hookQueueChain',
  'parallelArrays',
  'fiberOf',
  'filterLargestObjects',
  'findWithin',
  'firstRetainer',
  'fn',
  'forgetFn',
  'formatBytes',
  'formatNumber',
  'getProp',
  'groupArrayElementsByProperty',
  'groupCount',
  'groupReferrersByEdge',
  'hasShape',
  'histogram',
  'hooks',
  'isArtifact',
  'prodReachable',
  'isNodeWorthInspecting',
  'isOrphaned',
  'isRealDetached',
  'iterByClass',
  'iterByType',
  'len',
  'listFns',
  'listSaved',
  'listenerRecords',
  'load',
  'mapEntries',
  'mapEntryNodes',
  'entryNodes',
  'markdownTable',
  'maxObjectId',
  'memoCacheSlots',
  'minified',
  'module',
  'moduleExportProp',
  'moduleSource',
  'newest',
  'node',
  'nodeBrief',
  'nodesByClass',
  'numbersCaptured',
  'ownProps',
  'ownPropNodes',
  'owner',
  'pathAll',
  'pathBetween',
  'pathLabel',
  'pathTree',
  'promiseReactions',
  'props',
  'queryNodes',
  'recall',
  'remember',
  'retainedSize',
  'retainedSizes',
  'rootPath',
  'rootPathAvoidingDev',
  'sample',
  'sampleNatives',
  'save',
  'scripts',
  'serializeNodeDetail',
  'serializeNodeSummary',
  'setElementNodes',
  'setElements',
  'shapeFamily',
  'shapeKeys',
  'shapeSignature',
  'sourceOf',
  'stableKey',
  'stringValue',
  'stringsBySize',
  'stringsWithPrefix',
  'targets',
  'value',
  'walk',
  'walkChain',
  'withProp',
  'rung',
  'isSettle',
  'global',
  'help',
] as const;

/** Per helper: its signature and purpose, read off `describe_env`. */
let helpIndex: Map<string, {signature: string; purpose: string}> | null = null;

function firstSentence(text: string, max = 160): string {
  const end = text.search(/\.(\s|$)| — /);
  const one = (end >= 0 ? text.slice(0, end + 1) : text).trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function helperHelpIndex(): Map<
  string,
  {signature: string; purpose: string}
> {
  if (helpIndex != null) return helpIndex;
  const out = new Map<string, {signature: string; purpose: string}>();
  for (const line of describeEnvLines()) {
    if (!line.startsWith('- ')) continue;
    const dash = line.indexOf(' — ');
    const head = dash >= 0 ? line.slice(0, dash) : line;
    const purpose = dash >= 0 ? line.slice(dash + 3).trim() : '';
    // `helpers.name(args) -> shape`, or a bare `name(args)` in the
    // `helpers` list of the in-scope globals.
    const inList = head === '- `helpers`';
    const re = inList
      ? /`([A-Za-z]+)(\([^`]*\))?([^`]*)`/g
      : /`helpers\.([A-Za-z]+)(\([^`]*\))?([^`]*)`/g;
    const scope = inList && dash >= 0 ? line.slice(dash + 3) : head;
    for (const m of scope.matchAll(re)) {
      const name = m[1];
      if (
        out.has(name) ||
        !(HELPER_NAMES as readonly string[]).includes(name)
      ) {
        continue;
      }
      out.set(name, {
        signature: `${name}${m[2] ?? ''}${m[3] ?? ''}`.trim(),
        purpose: inList ? '' : purpose,
      });
    }
  }
  // A helper named only inside another's text still has its call shape there.
  for (const line of describeEnvLines()) {
    for (const m of line.matchAll(
      /`helpers\.([A-Za-z]+)(\([^`]*\))([^`]*)`/g,
    )) {
      const name = m[1];
      if (
        out.has(name) ||
        !(HELPER_NAMES as readonly string[]).includes(name)
      ) {
        continue;
      }
      out.set(name, {signature: `${name}${m[2]}${m[3]}`.trim(), purpose: ''});
    }
  }
  for (const name of HELPER_NAMES) {
    const shape = HELPER_RETURNS[name];
    const known = out.get(name);
    if (known == null) {
      out.set(name, {
        signature: shape != null ? `${name}(…) -> ${shape}` : `${name}(…)`,
        purpose: '',
      });
    } else if (shape != null && !known.signature.includes('->')) {
      known.signature += ` -> ${shape}`;
    }
  }
  helpIndex = out;
  return out;
}

/**
 * `helpers.help(name?)`: one helper's signature and purpose, or every
 * helper's signature with a short purpose. A script driving the server
 * never sees the once-per-session hint, and `describe_env` is ~10 KB.
 */
export function helperHelp(name?: string): string {
  const index = helperHelpIndex();
  if (name != null) {
    const target = HELPER_ALIASES[name];
    const aliased = target != null ? index.get(target) : null;
    if (aliased != null) {
      return `helpers.${name} is an alias of helpers.${target}: helpers.${aliased.signature}${aliased.purpose !== '' ? ` — ${aliased.purpose}` : ''}`;
    }
    const hit = index.get(name);
    if (hit != null) {
      return `helpers.${hit.signature}${hit.purpose !== '' ? ` — ${hit.purpose}` : ''}`;
    }
    const lower = name.toLowerCase();
    const near = [...index.keys()].filter(
      n =>
        n.toLowerCase().includes(lower) ||
        lower.includes(n.toLowerCase()) ||
        editDistanceWithin(n.toLowerCase(), lower, 2),
    );
    return (
      `helpers.${name} does not exist.` +
      (near.length > 0
        ? ` Did you mean: ${near.slice(0, 5).join(', ')}?`
        : '') +
      ' `helpers.help()` lists every helper.'
    );
  }
  const rows = [...index.entries()]
    .filter(([n]) => HELPER_ALIASES[n] == null)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, h]) => {
      const sig =
        h.signature.length > 50 ? `${h.signature.slice(0, 49)}…` : h.signature;
      // Clipped to fit every helper under the result budget; `help(name)`
      // prints one in full.
      const what = firstSentence(h.purpose, 32);
      return what !== '' ? `${sig} — ${what}` : sig;
    });
  const aliases = Object.entries(HELPER_ALIASES)
    .map(([a, t]) => `${a} → ${t}`)
    .join(', ');
  return [
    `${rows.length} helpers. \`helpers.help("name")\` for one in full; \`mode: "describe_env"\` for the calling conventions and every detail.`,
    ...rows,
    `Aliases: ${aliases}.`,
  ].join('\n');
}

/** True when `a` and `b` are within `max` single-character edits. Cheap bail-out. */
function editDistanceWithin(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  const prev = new Array<number>(b.length + 1);
  const cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let best = cur[0];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return false;
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
  }
  return prev[b.length] <= max;
}

/**
 * Worked idioms, kept next to the tool that runs them.
 *
 * `describe_env` documents the SURFACE — what exists and what it returns. That is
 * not the thing that stops a novel query getting written. What stops it is not
 * knowing the shape of a working answer: how to count a population when the
 * class name is `Object`, how to reach something that has no property edge at
 * all, how to group without printing every id to the transcript.
 *
 * Every recipe here is one that a real hunt either wrote by hand or, in the
 * first case, got WRONG and shipped as a false negative before the mistake was
 * found. Recipe 2 exists because a shape-based probe returned 0 at every rung
 * against a closure-captured array and read as a clean negative.
 */
const EVAL_RECIPES = `## memlab_eval recipes

Ten general idioms, then nine hunt recipes. Copy, adjust, run.
\`h\` is the same object as \`helpers\` (recipe 19 uses it).
Use \`mode: "describe_env"\` for the full helper surface and its gotchas, and
\`mode: "lint"\` on anything you edit — it names any helper that does not exist
before a snapshot load is spent on it.

### 1. Count a population whose class name is useless (\`Object\`)

Match on SHAPE, not name. This is the normal case in a modern heap.
\`withProp\` narrows by index to the objects carrying one of the keys, then
\`hasShape\` is the actual test — do NOT test with \`Object.keys(helpers.props(id))\`,
which adds synthetic keys and matches nothing.

    result = helpers
      .withProp('callback')
      .filter(id => helpers.hasShape(id, ['callback', 'context'])).length;

### 2. Count something held in a CLOSURE, not in a property

A closure-captured variable is not a property of anything, so shape and property
matching cannot see it and quietly return 0. It is reached by a \`context\`-TYPED
edge — and those edges leave the SCOPE object, never the function itself, so
filtering a closure's own \`.references\` for \`type === 'context'\` matches zero
edges on every heap. Walk all nodes and match the edge:

    let n = 0;
    snapshot.nodes.forEach(node => {
      for (const e of node.references) {
        if (e.type === 'context' && String(e.name_or_index) === 'myQueue') n++;
      }
    });
    result = n;

A zero from a probe that cannot observe its population is NOT a negative result.
Pair any zero with a control — see \`visibility_probe\` on
\`memlab_ladder_probe\` — or let \`memlab_count_population\` run this method and a
shape method side by side.

### 3. The biggest instance of a class, and what it holds

\`node.retainedSize\` inside eval is read by id, through \`helpers.retainedSize\`
(read straight off a node it was observed coming back 0 on some loads). For
many nodes, \`helpers.retainedSizes\` returns an OBJECT keyed by id.

    const nodes = helpers.nodesByClass('MyCache');
    const sizes = helpers.retainedSizes(nodes.map(n => n.id));
    const ranked = nodes
      .map(n => ({id: n.id, retained: sizes[n.id] || 0}))
      .sort((a, b) => b.retained - a.retained);
    result = ranked[0] || null;

### 4. Every array longer than N, ranked

Finds unbounded queues without knowing their name. Size only the survivors: one
\`retainedSizes\` call on 20 ids, not one per node inside the walk.

    const big = [];
    snapshot.nodes.forEach(node => {
      if (node.name !== 'Array') return;
      let n = 0;
      for (const e of node.references) if (e.type === 'element') n++;
      if (n >= 1000) big.push({id: node.id, entries: n});
    });
    big.sort((a, b) => b.entries - a.entries);
    const top = big.slice(0, 20);
    const sizes = helpers.retainedSizes(top.map(b => b.id));
    result = top.map(b => ({id: b.id, entries: b.entries, retained: sizes[b.id] || 0}));

### 5. Group a population by its owner's class

Answers "who owns these?" without one trace per instance. \`helpers.owner\` is the
nearest dominator carrying a class identity — \`node.dominatorNode\` is usually a
\`system /\` container, and it is refused on a light load.

    result = helpers.histogram(helpers.byClass('Thing'), node => {
      const o = helpers.owner(node);
      return o ? o.name : '(none)';
    });

### 6. Distinct property shapes inside one class

Splits a class that is really several record types. \`shapeKeys\` returns a Set of
own JS properties only.

    const shapes = Object.create(null);
    for (const id of helpers.byClass('Object', {type: 'object'})) {
      const keys = Array.from(helpers.shapeKeys(id));
      if (keys.length === 0 || keys.length > 12) continue;
      const k = keys.sort().join(',');
      shapes[k] = (shapes[k] || 0) + 1;
    }
    result = Object.entries(shapes).sort((a, b) => b[1] - a[1]).slice(0, 15);

### 7. Hand a population to another tool without printing it

    const ids = helpers.withProp('expiresAt');
    helpers.save('ttl_records', ids);
    result = ids.length;

Then \`memlab_retainer_summary({from_result: "ttl_records"})\`.

### 8. Total self size of a population

Cheap; needs no dominator pass, so it works on a LIGHT snapshot. \`byClass\`
returns IDS, so take nodes when you need a field off them.

    result = helpers
      .nodesByClass('MyRecord')
      .reduce((sum, n) => sum + n.self_size, 0);

### 9. Strings that appear many times (interning candidates)

    const counts = Object.create(null);
    snapshot.nodes.forEach(node => {
      if (!node.isString) return;
      const v = node.toStringNode && node.toStringNode();
      const s = v && v.stringValue;
      if (!s || s.length < 16) return;
      counts[s] = (counts[s] || 0) + 1;
    });
    result = Object.entries(counts).filter(e => e[1] > 50).sort((a, b) => b[1] - a[1]).slice(0, 20);

### 10. Probe for a ladder — one number, nothing else

\`memlab_ladder_probe\` requires the value to be a NUMBER assigned to
\`result\`. Anything else is refused rather than guessed at.

    result = helpers.withProp('unsubscribe').length;

## Hunt recipes

Questions a leak hunt asks every round, each rewritten from scratch at least
once before it was kept here. They use only the helpers above, so
\`mode: "lint"\` can check them.

### 11. Unsettled promises, longest reaction chain first

One promise that never settles keeps every \`.then\` attached to it — a long
chain on ONE promise, which a count of unsettled promises cannot show.

    const rows = [];
    for (const id of helpers.byClass('Promise', {type: 'object'})) {
      const r = helpers.promiseReactions(id);
      if (r != null && r.count >= 10) rows.push({id, reactions: r.count});
    }
    rows.sort((a, b) => b.reactions - a.reactions);
    result = rows.slice(0, 10).map(r => ({
      ...r,
      owner: helpers.rootPath(r.id, {skipDev: true}).slice(-5, -1)
        .map(s => s.name + '.' + s.edge).join(' → '),
    }));

### 12. Pending update records per React setter

A queue's \`dispatch\` is held as a closure variable named after the setter, so
the setter names the state even where no fiber is in reach.

    const bySetter = Object.create(null);
    for (const qid of helpers.withProp('pending', {edgeTypes: ['property']})) {
      const dispatch = helpers.edgeTarget(qid, 'dispatch');
      const head = helpers.edgeTarget(qid, 'pending');
      if (dispatch == null || head == null) continue;
      let setter = '(no named setter)';
      for (const e of dispatch.referrers) {
        if (e.type === 'context') { setter = String(e.name_or_index); break; }
      }
      const chain = helpers.walkChain(head, 'next');
      bySetter[setter] = (bySetter[setter] || 0) + chain.length;
    }
    result = Object.entries(bySetter).sort((a, b) => b[1] - a[1]).slice(0, 15);

### 13. Live blob: URLs and who holds them

Each live object URL pins its Blob OFF the heap. (\`memlab_object_urls\` does
this per rung; this is the one-snapshot form.)

    const holders = Object.create(null);
    let urls = 0;
    snapshot.nodes.forEach(node => {
      if (!node.isString || !node.name.startsWith('blob:')) return;
      urls++;
      for (const e of node.referrers) {
        const k = (e.fromNode.name || '(anonymous)') + '.' + e.name_or_index;
        holders[k] = (holders[k] || 0) + 1;
      }
    });
    result = {urls, holders: Object.entries(holders).sort((a, b) => b[1] - a[1]).slice(0, 10)};

### 14. A module's state on a MINIFIED build

Class and variable names are mangled there, so \`byClass\`/\`byContextVar\` read
0. The module registry's records keep their \`id\` strings.

    const m = helpers.module('SomeModuleName');
    result = m == null ? 'module not loaded' : m.scope
      .filter(v => v.name === 'Map')
      .map(v => ({variable: v.variable, entries: helpers.mapEntries(v.id, 100000).length}));

For one named collection, \`helpers.moduleExportProp('SomeModuleName', 'cache', {class: 'Map'})\`.

### 15. Timestamped records, grouped by owner

Telemetry and log buffers are \`{event|type, timestamp…}\` records; grouping by
owner names the buffer that never drains.

    const ids = helpers.withProp('timestamp', {edgeTypes: ['property']})
      .concat(helpers.withProp('timestampMs', {edgeTypes: ['property']}));
    result = helpers.histogram(ids, node => {
      const o = helpers.owner(node);
      return o ? o.name : '(none)';
    });

### 16. Status histogram of a population (e.g. traces stuck in one state)

A buffer that only grows is usually stuck in one status. Read the status field
as a string.

    const byStatus = Object.create(null);
    for (const id of helpers.withProp('status', {edgeTypes: ['property']})) {
      const st = helpers.edgeTarget(id, 'status');
      const k = st != null && st.isString ? helpers.stringValue(st) : '(non-string)';
      byStatus[k] = (byStatus[k] || 0) + 1;
    }
    result = Object.entries(byStatus).sort((a, b) => b[1] - a[1]).slice(0, 15);

### 17. Read a module's served source next to a heap query

The code that actually ran is in the snapshot: every script keeps its source
text, and a Haste bundle defines each module in a \`__d("<name>", …)\` span.
\`moduleSource\` returns those spans (\`memlab_module_source\` is the same read
as a tool, with \`grep\` and a prod/dev comparison). Use it to print the line
behind a finding, e.g. the Nth \`useState\` of a component whose queue grows.

    const spans = helpers.moduleSource('MyComponent.react');
    const src = spans.length > 0 ? spans[0].source : '';
    const hits = [];
    for (let i = src.indexOf('useState('); i >= 0 && hits.length < 5; i = src.indexOf('useState(', i + 1)) {
      hits.push(src.slice(Math.max(0, i - 80), i + 60));
    }
    result = spans.length === 0 ? 'module source not in this snapshot' : hits;

### 18. Compare named collections across two snapshots

Node ids mean nothing in another capture, but a stable key
(\`<Module>.<edge>…\` from the module scope) names the same collection in
both. Save a \`{stableKey → entries}\` map on the first snapshot:

    const counts = Object.create(null);
    for (const cls of ['Map', 'Set']) {
      for (const node of helpers.nodesByClass(cls, {type: 'object'})) {
        const n = helpers.entries(node).length;
        if (n < 20) continue;
        const key = helpers.stableKey(node);
        if (key != null) counts[key] = n;
      }
    }
    helpers.save('keyed_counts', counts);
    result = Object.keys(counts).length;

Load the next snapshot, build the same map as \`after\`, and diff. The saved
value holds counts, not ids, so the cross-snapshot read is safe:

    const before = helpers.load('keyed_counts', {allowCrossSnapshot: true});
    // ... the same loop as above, filling \`after\` instead of \`counts\` ...
    result = Object.keys({...before, ...after})
      .map(key => ({key, before: before[key] || 0, after: after[key] || 0}))
      .map(r => ({...r, delta: r.after - r.before}))
      .filter(r => r.delta !== 0)
      .sort((a, b) => b.delta - a.delta)
      .slice(0, 20);

For one collection across a whole ladder, \`memlab_ladder_probe\` with
\`helpers.entries(helpers.byStableKey(key)).length\` gives the series and the
rate in one call.

### 19. Collectable or held, and by which module (the \`h\` shorthand)

\`h.strongPath\` is null when only weak references reach a node, so it is
collectable; \`h.moduleName\` names the module whose code holds the rest.
\`{table, total}\` prints the rows as one compact table.

    const rows = h.sample(h.byClass('MyRecord'), 200).map(id => {
      const path = h.strongPath(id);
      const holder = path == null ? null : path[path.length - 2];
      return {
        id,
        held: path != null,
        holder: holder == null ? '' : holder.name,
        module: holder == null ? null : h.moduleName(holder.id),
        retained: h.retained(id),
      };
    });
    result = {table: rows.slice(0, 20), total: rows.length};

## Cost, before you run something exploratory

A full-graph walk on a multi-million-node heap is the expensive case, and it is
the one worth doing. Bound it rather than avoiding it:

- \`max_nodes\` caps nodes visited; the result says how many were seen.
- \`timeout_ms\` caps wall clock; a hit returns the partial \`result\` (or, before \`result\` is assigned, the top-level variables) with \`partial: {edges_visited, nodes_visited, elapsed_ms}\` (an error only when there is nothing to return).
- \`mode: "lint"\` checks the code WITHOUT a snapshot, so a typo costs no walk.

Run \`lint\` first on anything longer than a line or two.
`;

export function registerEval(server: McpServer): void {
  server.tool(
    'memlab_eval',
    'Execute arbitrary JavaScript code against the loaded heap snapshot. ' +
      'The code runs in a sandboxed VM with access to `snapshot` (IHeapSnapshot), ' +
      '`utils` (@memlab/core utils), and `helpers` (plugin utility functions), also bound as `h`: `h.byClass`, `h.retained` (retainedSize), `h.closureVars` (ctxVars), `h.str` (stringValue), `h.moduleName(id)`, `h.strongPath(id)` (root path with no weak edge). ' +
      '`ctx` is one object per loaded snapshot whose values stay live across calls: build an index once (`ctx.idx ??= new Map(...)`) and reuse it. ' +
      'Assign your result to the `result` variable (or `return` it). ' +
      'Rows print as one compact markdown table when the result is `{table: rows, total}` ("showing N of total", only the rows that fit `max_result_bytes`). ' +
      '`result = helpers.help()` lists every helper with its signature, `helpers.help("name")` gives one in full, and `helpers.global("name")` reads a page global. ' +
      'No require/process/fs/network access. Read-only heap analysis only. ' +
      'A whole-heap eval that would outlast the client tool timeout: pass `async: true` and poll memlab_job_status (memlab_start_job runs any other tool the same way). ' +
      'The same question at every rung of a round: `memlab_eval_across({run_dir, include_settle: true, code, format: "json"})` runs this code once per rung and returns `{rung: result}`; `helpers.rung` / `helpers.isSettle` say which rung the code is on.\n\n' +
      '**IHeapNode API:** Each node has: `.id`, `.name`, `.type`, `.self_size`, ' +
      '`.retained_size` (alias: `.retainedSize`), `.edge_count`, `.is_detached`, ' +
      '`.referrer_count` (alias: `.numOfReferrers`), `.isString`, `.hasPathEdge`, ' +
      '`.pathEdge`, `.dominatorNode`, `.location` (script_id/line/column).\n' +
      '**Traversal:** Use `node.references` (outgoing edges, iterable with for-of) and ' +
      '`node.referrers` (incoming edges, iterable with for-of). ' +
      'Each edge has: `.name_or_index`, `.type` (property/element/context/internal/hidden/shortcut), ' +
      '`.toNode`, `.fromNode`.\n' +
      '**Iterating all nodes:** `snapshot.nodes.forEach(node => { ... })`, `for (const node of snapshot.nodes)` or `helpers.forEachNode(fn)`, all under the same `max_nodes` budget; `helpers.edges()` iterates every edge. ' +
      'It stops early ONLY on `return false`; a bare `return` is "skip this node" and keeps walking all 3-7M of them while reading like an early exit.\n' +
      '**Helper cheat-sheet — prefer these over hand-rolled scans.** They are indexed and memoized per snapshot, so a second call is index-speed rather than another full pass: ' +
      '`helpers.byClass(name)` / `helpers.byTypename(name)` / `helpers.withProp(name)` return id arrays; ' +
      '`helpers.hasShape(id, ["a","b"], {exact})` is the CORRECT shape test and `helpers.shapeKeys(id)` / `helpers.ownProps(id)` its building blocks; ' +
      '`helpers.rootPath(id)` is the GC-root path without hand-writing the `pathEdge` loop; ' +
      '`helpers.mapEntries(id)` / `helpers.setElements(id)` enumerate Maps/Sets correctly; ' +
      '`helpers.groupByShape(ids)`, `helpers.topRetainers(ids)` (holders outside the set, as `Class.edge`), `helpers.referrerChains(id, {depth, limit})` and `helpers.edgeWalk(id, ["a", "b"])` replace the hand-written referrer/reference walks. ' +
      '**Several questions: one call** with `queries: [{name, code}, ...]` instead of one eval each. ' +
      '**`helpers.props()` is for INSPECTION, not shape matching** — on a node with no property edges it falls back to internal/hidden edges and adds synthetic keys, so a shape test written against `Object.keys(props(id))` returns zero matches on objects that plainly have the shape. Call `mode: "describe_env"` for the full surface and its gotchas.\n' +
      '**Get node by ID:** `snapshot.getNodeById(id)` returns IHeapNode or null. Passing a node, or a `{ref}` value from `helpers.props()`, returns that node; helpers that take an id take either too.\n' +
      '**String values:** `node.toStringNode()?.stringValue` for string nodes.\n' +
      '**Caveat — retained_size is unreliable here:** inside eval, `node.retained_size`/`.retainedSize` can read back ~0 for every node on some loads. Node counts, property/edge walks, and string values ARE trustworthy. For authoritative retained sizes call `helpers.retainedSize(id)` (number) / `helpers.retainedSizes([ids])` (a `Record<id, bytes>` object, NOT an array) — they re-resolve the node on the real snapshot — or use the dedicated tools (`memlab_largest_objects`, `memlab_class_histogram`, `memlab_pinch_points`, `memlab_object_shape`).\n\n' +
      '**Example — inspect Map entries (use the helper; do NOT hand-roll the ' +
      'backing-store walk — browser slots are `internal`-typed and SMI values ' +
      'leave index gaps):**\n' +
      '```\nresult = helpers.mapEntries(12345, 10);  // [{key, value}] briefs\n' +
      '// Set: helpers.setElements(setId, 10)\n```\n' +
      '**Example — dedup / composition of a Relay record type:**\n' +
      '```\nconst ids = helpers.byTypename("AdCreativeFeatureSpecAttachment");\n' +
      'const sigs = Object.create(null);\n' +
      'for (const id of ids) { const s = helpers.shapeSignature(id); sigs[s] = (sigs[s]||0)+1; }\n' +
      'result = {count: ids.length, distinct: Object.keys(sigs).length};\n```\n' +
      '**Multi-step exploration:** pass `save_as` to keep a result set server-side and `helpers.load(name)` to read it back in a later call, so intermediate id lists never have to be printed to the transcript. `mode:"list_saved"` lists them. ' +
      'Runs on a LIGHT snapshot too (counts, names, types, self sizes, string values, edge walks). Code referencing retained sizes, dominators or path edges is refused up front there rather than returning zeros. ' +
      'Pass `max_nodes` to bound a full-heap walk — on overrun the partial `result` is returned with a warning instead of failing, so a broad scan is safe to attempt. Every call reports `nodes_visited`. ' +
      '**Limits and their defaults:** `timeout_ms` scales with the graph (60 s floor, ~1 s per 40k nodes); `max_nodes` is 6 full passes (at least 20,000,000 visits); a walk stops when the server heap passes 90% of its limit; `max_result_bytes` is 8 KB. A run a limit stopped returns its partial `result` with `structuredContent.error = {kind: "timeout" | "max_nodes" | "memory", limit, elapsed_ms, nodes_visited, edges_visited, partial}`, or that error alone (an error result) when there was nothing to return.',
    {
      mode: z
        .enum(['eval', 'describe_env', 'recipes', 'list_saved', 'lint'])
        .optional()
        .default('eval')
        .describe(
          '"eval" (default) runs `code`. "describe_env" ignores `code` and returns the in-scope globals, the IHeapNode/IHeapEdge API, and the required calling conventions (`result =`, `.forEach`) so you can self-correct before running — narrow it with `section` to avoid paying for all ~10 KB. "lint" syntax-checks `code`, lists the helpers it references and flags unknown ones, and estimates traversal nesting — all WITHOUT a snapshot, so a typo in a 40-line eval costs seconds instead of a 2-4 minute load. "recipes" ignores `code` and returns sixteen worked idioms — counting a population whose class name is `Object`, reaching a CLOSURE-captured variable that shape matching cannot see, finding unbounded arrays, grouping by retainer, handing ids to another tool without printing them, and hunt recipes: unsettled promises by reaction chain, update records per React setter, live blob: URLs, module state on a minified build, timestamped records by owner, a status histogram — plus how to bound an exploratory full-graph walk. Read it before writing a query you have not written before; `describe_env` says what EXISTS, `recipes` shows what a working answer looks like. "list_saved" ignores `code` and lists the named result sets saved so far for this snapshot.',
        ),
      code: z
        .string()
        .optional()
        .describe(
          'JavaScript code to execute. Assign the output to a `result` variable, or `return` it at the top level. ' +
            'Available globals: snapshot (IHeapSnapshot — use .nodes.forEach(), .getNodeById(), .edges.forEach()), ' +
            'utils (@memlab/core utils with aggregateDominatorMetrics, isFiberNode, isDetachedDOMNode), ' +
            'helpers ({ serializeNodeSummary, serializeNodeDetail, formatBytes, formatNumber, ' +
            'markdownTable, isNodeWorthInspecting, filterLargestObjects, queryNodes, ' +
            'groupReferrersByEdge(nodeId), groupArrayElementsByProperty(arrayNodeId, propName), ' +
            'groupByShape(ids, {limit})->[{shape, count, self_size, example}] (constructor + property set), topRetainers(ids, {limit})->[{holder: "Class.edge", edges, holders, example}] (who outside the set holds it), referrerChains(id, {depth=4, limit=5})->[[{id, name, type, edge}]] (several upward paths, nearest holder first), edgeWalk(id, ["a", "b"])->{found, node} | {found: false, stopped_at, missing, at}, ' +
            'isOrphaned(nodeId, ownershipEdgeNames[]), countUniqueTargets(arrayNodeId, propName), ' +
            'retainedSize(id)->number, retainedSizes(ids[])->Record<id,bytes> (an OBJECT keyed by id, NOT an array — index it as sizes[id] or Object.values(sizes)), ' +
            'mapEntries(mapId, limit=1000)->[{key: brief|null, value: brief|null}] & setElements(setId, limit=1000)->[brief] (correct Map/Set/WeakMap enumeration — handles browser internal-typed slots, SMI keys and values (null), and skips deleted slots, so you never re-derive it wrong; a brief is a plain {id,name,type,self_size,retained_size,string} summary, NOT a node, and a capped call warns), ' +
            'mapEntryNodes(mapId, limit?)->[{keyNode|null, valueNode|null}] (null for an SMI key or value) & setElementNodes(setId, limit?)->[node] (the same enumeration returning NODES you can walk with .references, no default cap — use these to count or traverse), ' +
            'stableKey(nodeOrId)->string|null & byStableKey(key)->id|null (`<Module>.<edge>…` from the module scope down to the node — the same key at every rung, so `eval_across`/`ladder_probe` can track one named collection: `result = helpers.entries(helpers.byStableKey("InteractionTracingMetricsCore.tracedInteractions")).length`), ' +
            'sourceOf(nodeOrId)->{module, via, hops, script, location} (the Haste module whose code the node belongs to, read through its closure scope chain), ' +
            "module(name)->{id, exports, defaultExport, scope:[{variable,id,name,type}]}|null (a module's record, exports and top-level variables, found through the module registry's records by their `id` string — works on a MINIFIED build, where class and variable names are mangled; scope variable names are mangled there too), " +
            'moduleSource(name, {maxLen?})->[{script, offset, kind, length, source}] (the module\'s served source: the `__d("<name>"` span of every script that defines it, or a script whose URL names it; `source` is capped at maxLen, default 20000 — the in-eval form of memlab_module_source, for reading a declaration or a call site next to a heap query), ' +
            "moduleExportProp(moduleName, prop, {class?})->id|null (an export property, else a top-level variable named prop, else — with class, e.g. {class:'Map'} — the module's ONLY top-level variable of that class: the minification-safe way to reach a module-level cache), " +
            'minified()->{minified, shortNameShare, namedClosures} (is this a minified bundle? name-based lookups read 0 there), ' +
            "newest(ids | nodes | predicate, n=10)->ids[] & ageRank(nodeOrId)->0..1|null & maxObjectId()->id (by heap-object id, the odd ids V8 hands out in increasing order: larger = first seen later by the heap profiler; SAME ISOLATE ONLY — ids from another tab or a reload mean nothing; between two rungs, ids above the earlier rung's maxObjectId() were allocated since it; native/synthetic nodes have even ids with no age and are skipped), " +
            'stringsBySize({minLen=1000, limit=1000})->[{id, length}] (flat string nodes longest first, from an index built once per snapshot; Node.js snapshots truncate string contents at 1024 characters), ' +
            'scripts({match?})->[{id, url, sourceId, length}] (every script and its source string, longest first; read one with stringValue(sourceId, {maxLen}) — a source search over these does not scan every string node), ' +
            'stringsWithPrefix(prefix, {limit?})->ids[] (string nodes whose value starts with prefix, e.g. "blob:"; bucketed once per snapshot, so repeated prefix questions do not re-walk the heap — for a per-rung COUNT across a ladder, `memlab_string_prefix_census` answers from the sidecar index without loading at all), ' +
            'value(nodeOrId, prop?)->number|null (the captured value of a number node, or of `node[prop]`; null when the capture has no numeric values: check numbersCaptured()), numbersCaptured()->boolean (whether this capture recorded numbers: caps, limits, counters, timer delays), ' +
            'promiseReactions(promiseOrId, {cap?})->{count, ids, truncated, state, handlers: [{id, fn, where}]}|null (the `.then` reactions attached to an UNSETTLED promise, walked by node type — count 0 / state "settled" means it settled; state "not a promise" means the id is not a Promise; handlers are the first 20 distinct `.then` callbacks with module and position), ' +
            'pathTree()->{subtreeBytes(id), parent(id), children(id, {minBytes?, limit?})->[{id,name,edge,bytes}], roots()} (the shortest-path tree with app bytes per subtree — it partitions the heap, so shared caches keep their size; built ONCE per snapshot and kept across calls), ' +
            "familyOf(nodeOrId)->family|null (nearest framework family on the dominator chain, as memlab_memory_partition counts it), pathLabel(nodeOrId)->`module:<Name>.<export>`|`global:<name>`|`script:<file>:<line>:<col>`|… (first owner on the shortest path; minification-safe; `script:` names the nearest closure's code when the path has no module or global owner), shapeFamily(nodeOrId)->family|null (the node's own record family by property names) — all memoized per snapshot, " +
            'isArtifact(nodeOrId)->family|null (the dev/automation or known-artifact family memlab_artifact_budget files the node under: "harness", "reactFastRefresh", "devEdge", "console", "ax", …; null = app memory), ' +
            'rootPathAvoidingDev(nodeOrId)->[{id,name,type,edge}]|null (shortest path on the dev-cut graph: no React DEV/Fast Refresh/devtools edge, starting at a GC root or a module top-level scope; null = dev-only, the same verdict as isArtifact), ' +
            'prodReachable(nodeOrId, {path?})->boolean (true = the node survives the dev cut, i.e. it exists in a production build; `{path: true}` -> {reachable, route, devHop, path}), ' +
            "fiberHooks(componentName, {limit?, onlyPending?, aggregate?})->[{fiber, hooks:[{index, statefulOrdinal, kind, memoizedState, pending, lastRenderedState, bailout}]}] (a component's hook list in order; statefulOrdinal counts only useState/useReducer, so it maps to the Nth such call in source; `pending` is null when nothing is queued, else [{value, count}]; `onlyPending` keeps only hooks (and fibers) with something queued; `aggregate` instead returns [{hookIndex, statefulOrdinal, kind, value, count, fibers}] summed over every fiber), " +
            'parallelArrays({minLength=100, limit=10})->[{length, shape, arrays: [{id, holder, retained}], sharedElements, retained}] (arrays holding the same number of records of one shape, grouped, largest first: sharedElements 0 = independent parses of the same records kept at once, each array its own copy), ' +
            "fibersOf(componentName, {limit=1000})->ids[] (fibers rendering the component, found by fiber shape, not class name: a development build's fibers can be plain `Object`), hookQueueChain(fiberOrId, hookIndex, {maxChain?})->{fiber, hookIndex, statefulOrdinal, kind, queue, length, bytes, terminated}|null (one hook's pending update chain: record count, self bytes of the records, and whether the walk ended on the cycle, the end or the cap; hookIndex is the hook list position, `Hook #` in memlab_react_update_queues), " +
            "fiberOf(nodeOrId)->fiberId|null (a DOM node's `__reactFiber$…` fiber, or the node itself if it is a fiber), componentName(nodeOrId)->string|null, hooks(nodeOrId)->[same rows as fiberHooks]|null (one fiber's hooks), memoCacheSlots(nodeOrId, {limit?})->[{block, slot, id, value}]|null (React Compiler cache: `updateQueue.memoCache.data[block][slot]`, the slots that keep a compiled component's stale closures and elements alive; [] when the fiber has no cache; small integers emit no edge and are not listed), " +
            'stringValue(nodeOrId, {maxLen?, slices?: "parent"|"marker"})->string (text of a flat, `(concatenated string)` or `(sliced string)` node; a slice is returned as its whole parent because the snapshot records no offset, or as `‹slice›` with slices:"marker"; a flat string longer than 1,024 chars comes back cut at 1,024, so compare self_size too), ' +
            'props(nodeOrId)->{prop: scalar | {ref,name,type}} & getProp(nodeOrId, name) & shapeSignature(nodeOrId, {maxStringLen?}) (content signature for dedup checks), ' +
            'shapeKeys(nodeOrId)->Set<string> & ownProps(nodeOrId)->{name: value} (also for-of iterable as [name, value]) & ownPropNodes(nodeOrId)->[[name, node]] & hasShape(nodeOrId, [names], {exact?,exclude?}) (own JS properties ONLY — USE THESE FOR SHAPE MATCHING; props() falls back to an internal-edge walk and injects length/map/__via/__note, which makes a props()-based shape test silently return zero matches), ' +
            'rootPath(nodeOrId, {maxHops?, skipDev?})->[{id,name,type,edge}] (GC-root path, root first — the retainer_trace walk, callable inside an eval; skipDev:true walks the production path instead when the shortest one crosses a React DEV/Fast Refresh/devtools edge — same shape, same hop cap and collapsing, never throws: with no production path it returns the dev path), ' +
            'byClass(name, {type?})->ids[] & byTypename(name)->ids[] & withProp(name, {edgeTypes?})->ids[] & byEdgeName(name)->ids[] (INDEXED lookups — built once per snapshot then memoized in a session scratch, so repeated questions are index-speed not full-scan; byClass covers EVERY node type, matching memlab_find_nodes_by_class, so closures/strings/arrays/natives are found — pass {type:"object"} to narrow. NOTE byClass also returns the CONSTRUCTOR closure and the `Foo (prototype)` object alongside the instances, and tracing one of those yields a meaningless modulesMap path; use iterByClass, whose instancesOnly defaults true, when you mean instances. withProp matches `property` AND `context` edges by default, so a CLOSURE-CAPTURED variable is found — pass {edgeTypes:["property"]} for own properties only, and byEdgeName to ignore edge type entirely), ' +
            'aggregateRetained(ids[])->{retained,exact} (dominator-deduped retained for a SET of ids, no double-counting), ' +
            'iterByClass(name, {type?, instancesOnly?})->nodes[] & iterByType(type)->nodes[] (INDEXED iteration — no full scan; instancesOnly defaults TRUE and drops the constructor closure, the `Foo (prototype)` object, `system/SharedFunctionInfo/Foo` and the string `"Foo"`, which otherwise come back as class members whose only "properties" are length/map and make a per-instance loop produce garbage; a class with no live instances gives []), ' +
            'classCounts({pattern?, type?, minCount?, baseline?, minDelta?})->[{name,type,count,selfSize, baselineCount?, delta?}] (one-pass histogram, cached; with `baseline` (a resident handle) only classes that grew by ≥minDelta, largest delta first), ' +
            "entries(nodeOrId, {limit?, keyPattern?})->[{key,value}] (generic Map/Set/WeakMap/Array/object walk, holes filtered; keyPattern is a case-insensitive regex on the key or the key node's name), " +
            'edgeTarget(nodeOrId, edgeName, {strict?})->node|null (strict: throws listing the edges that are there), walk(nodeOrId, "a.b[0].c")->{found, id, at, stoppedAt, missingEdge, available} (a path that never throws on a missing hop), walkChain(startOrNode, edgeName, {maxHops?, collectIds?})->{length, terminated:"cycle"|"end"|"cap", truncated} (USE THIS instead of a hand-written `while` over `.next` — a hand-rolled loop cannot tell a circular list from its own hop cap, and reports the cap as if it were the length), isRealDetached(node)->boolean (same filtering the tools apply internally), detachedElements()->ids[] (detached DOM elements only, not the Blink records attached to them), countShapes({name: [props]})->{name: count} (plain objects having every listed property, through the property index), countStrings(regex, {prefix?, maxLen?})->number (string nodes matching, from the type index and memoized per question; `prefix` narrows through the prefix buckets, `maxLen` skips longer strings), moduleState(moduleName, {limit?})->rows[]|null (the module\'s scope variables and export properties, each {kind, name, id, type, class, self_size, retained_size}, largest retained first), fiberText(componentName, {limit?, maxLen?})->[{fiber, text}] (what each mounted instance renders, below the fold included), ' +
            'dominates(id, {population?, limit?})->{count,selfSize,ids,truncated}, ' +
            'remember(name, value)/recall(name?) (persist ACROSS sessions), ' +
            'sample(items, n) (deterministic, evenly spaced), ' +
            'owner(idOrNode, {maxHops?})->{id,name,type,hops,selfSize,named}|null, ' +
            'histogram(ids, keyFn(node, id), {limit?})->[{key,count}], ' +
            'pathBetween(fromId, toId, {maxNodes?})->{found,exhausted,path[]}, ' +
            'save(name, value) / load(name, {allowCrossSnapshot?}) / listSaved() (SESSION-scoped, survives loading another snapshot), byIds(idsOrSavedName)->nodes[] (`.missing` counts ids that resolve to nothing) }), ' +
            'and standard JS built-ins. ' +
            'NOTE: `helpers.byClass()` returns IDS, and every one resolves through `snapshot.getNodeById()`, natives included (an id the snapshot index misses is resolved from the class index, and the footer counts them). `helpers.nodesByClass(name)` / `helpers.iterByClass(name)` return the node objects directly. `helpers.props()` on an unresolvable node returns `{__unavailable: true}` rather than `{}`, so "no properties" and "could not read properties" are distinguishable. ' +
            'NOTE: `node.retainedSize` / `node.retained_size` inside eval are read by id through helpers.retainedSize (read straight off a node they could come back ~0); for a total over many nodes use helpers.aggregateRetained, since per-node sizes overlap. `node.self_size` is reliable. ' +
            'Node traversal: use node.references (outgoing) and node.referrers (incoming) with for-of or array methods (.filter/.map/.find/.length); node.props is {name: node}. A top-level `return` sets result. ' +
            'Edge properties: .name_or_index, .type, .toNode, .fromNode.',
        ),
      queries: z
        .array(z.object({name: z.string(), code: z.string()}))
        .max(25)
        .optional()
        .describe(
          'Several independent questions in ONE call: `[{name, code}, ...]`, each written like `code` (assign `result` or `return`). They run in order in one sandbox and share the helper indexes, and the call returns `{name: result}`. A query that throws or does not parse gets `{error}` and the others still run. Names must be unique. Use it instead of one eval per question.',
        ),
      timeout_ms: z
        .number()
        .optional()
        .describe(
          'Execution timeout in milliseconds. Defaults to a value SCALED from the loaded snapshot (60s floor, ~1s per 40k nodes), because a full-heap walk on a 6M-node graph takes minutes and a fixed 60s default made the first attempt abort on every large capture. `0` runs with no time limit.',
        ),
      max_result_bytes: sizeInput(z.number().int().min(1024))
        .optional()
        .describe(
          withSizeHint(
            `Byte budget for the printed \`result\` (default ${EVAL_RESULT_BYTES}; also accepted as \`max_output_chars\`). Over budget, an array or object is printed as \`{__count, __top_by, __top, __sample}\`: its entry count, the 10 largest entries by a numeric field (a census map's values, or a row field such as \`retainedSize\` / \`count\`) unless the leading entries are those already, and as many leading entries as fit, cut at depth 2. The whole result is written to a JSON file under \`$MEMLAB_STATE_DIR/results\` (default \`~/.memlab/results\`, kept 7 days) whose path is printed, so read the rest from there instead of re-running.`,
          ),
        ),
      save_metric: z
        .string()
        .regex(/^[A-Za-z_][\w-]*$/)
        .optional()
        .describe(
          'Save this call\'s `code` (with its `prelude` and `use` preludes inlined) as a named metric, once it runs without error. Reference it as `"@<name>"` wherever probe code is accepted (`memlab_ladder_probe` `code`/`metrics`, `memlab_ab_compare` `metrics`, `memlab_eval_across` `code`), in this and later sessions: an A/B verify metric is written once. Stored in the probe-set file as set `metrics`; `@set.probe` names a probe of any saved set.',
        ),
      save_as: z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
        .optional()
        .describe(
          'Save this call\'s `result` under a name, reusable in later calls via `helpers.load("<name>")`. Lets a multi-step investigation keep intermediate sets (candidate ids, per-id measurements) SERVER-SIDE instead of round-tripping them through the transcript. Save plain data (ids, counts, strings) — not node objects. Kept for the session, with the snapshot it was saved against: `helpers.load` refuses it on another snapshot unless `{allowCrossSnapshot: true}`, and `restrict_to_ids` / `helpers.byIds` take the name on the same snapshot. A result that is a list of node ids (an array or Set of ids or nodes, or `{ids: [...]}`) is also a named POPULATION: pass `population: "<name>"` to memlab_retainer_summary, memlab_trace_all, memlab_what_if, memlab_island_doors or memlab_validate_finding instead of copying the ids.',
        ),
      dry_run: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Report what the code WOULD scan and stop, without running it (default false). Returns the snapshot size, whether the code contains a full-heap walk, and the effective max_nodes budget. Use it before an exploratory scan on a multi-million-node heap, where the difference between an indexed lookup and a full walk is the difference between milliseconds and minutes.',
        ),
      skip_lint: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Run the code even when the pre-scan lint refuses it (default false). The lint refuses, before anything runs, a `helpers.x` name that does not exist, code with no output (no `result`, `return`, `console` or `helpers.save`), and an `e.type === "context"` filter in code that never touches a scope object.',
        ),
      sample: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(1)
        .describe(
          'TRIAGE MODE: visit only every Nth node in a `snapshot.nodes.forEach` walk (1 = every node, the default). A full-heap walk on a multi-million-node graph takes 1-2 minutes, which is enough friction that most exploratory ideas never get run at all; `sample: 200` answers "is there anything here?" in about a second, and you pay for the exact walk only once an idea looks worth it. The stride is deterministic, not random, so a follow-up question lands on the same objects. COUNTS COME BACK ~N TIMES LOW and the result is labelled an ESTIMATE — never record a sampled number as a measurement, and never conclude ABSENCE from one (a population of 50 is easily missed at stride 200).',
        ),
      prelude: z
        .string()
        .optional()
        .describe(
          'Source run in the SAME context immediately before `code` — shared setup, without pasting it into every probe. Define functions and constants here and call them from `code`. For code that should outlive the call, `helpers.defineFn(name, src)` stores a function on disk and `helpers.fn(name)` reads it back in a later session.',
        ),
      use: z
        .array(z.string())
        .optional()
        .describe(
          'Saved libraries to run before `prelude` and `code`: the `prelude` of each named probe set (`memlab_probes({mode: "save", set, prelude})`). Shared setup is saved once and reused across sessions instead of pasted into every eval.',
        ),
      code_file: z
        .string()
        .optional()
        .describe(
          'Path to a .js file to run instead of `code`, so a long probe does not have to be inlined as a JSON string.',
        ),
      section: z
        .string()
        .optional()
        .describe(
          'For mode:"describe_env" only — return just the section(s) whose heading matches this text (case-insensitive substring), e.g. "collection", "populations", "traversal", "IHeapNode". The calling conventions and the section list are always included. The full document is ~10 KB of tokens and is usually read to write one eval.',
        ),
      restrict_to_ids: z
        .union([z.array(z.number()), z.string()])
        .optional()
        .describe(
          'Restrict `snapshot.nodes.forEach` to these node ids, or to the ids of a saved result named by a string, so the SAME code runs over a candidate set instead of the whole graph. This is how a `sample`-based triage pass is promoted to an exact answer without paying for a second blind full walk: run `sample: 200` with `save_as: "candidates"` collecting ids, then re-run with `restrict_to_ids: "candidates"` and `sample: 1`. A saved name must hold ids (or objects with an `id`) saved against the active snapshot. Filtering happens inside the walk, so `nodes_visited` reports the real work.',
        ),
      async: z
        .boolean()
        .optional()
        .describe(
          'Run as a background job and return a job id at once; collect the result with memlab_job_status. For a whole-heap eval that would outlast the client tool timeout (~120 s) and be backgrounded with no handle. The code is syntax-checked first. Helper indexes the code uses (`pathTree`, and `pathLabel` / `familyOf` in a full walk) are built first in yielding chunks, so a status poll shows nodes done / total; while the code itself runs, a poll is answered when it finishes. On a heap small enough that a full walk is predicted under 60 s (about 20M nodes), and with no `timeout_ms` over 90 s, the eval runs inline instead and says so: a job would only add a call to collect it.',
        ),
      compare_to: z
        .string()
        .optional()
        .describe(
          "A second snapshot to read beside the active one: a resident handle or alias, or a .heapsnapshot path (parsed once and kept in the session rung cache). The code then sees `a` (the active snapshot, also `snapshot`) and `b` (this one), and `h.match(nodeOfA, {minScore = 0.5})` returns the node of `b` that corresponds to it — the best class + shape + retainer-path match (memlab_match_object's scoring) when one candidate stands out, else the node at the same `stableKey` — or null. Ids are not shared between captures, so match rather than `b.getNodeById(id)`. Helpers read `a`; walk `b` through its nodes. Not with `async` or `restrict_to_ids`.",
        ),
      max_nodes: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Abort a `snapshot.nodes.forEach` walk after this many node visits. Defaults to a budget SCALED from the loaded graph (6 full passes, floored at 20,000,000) — a probe that makes several passes is the normal shape, so a flat cap silently truncated ordinary multi-pass analysis on large heaps. On abort the partial `result` is returned with a note; an abort that produced NO result is refused outright, because an empty value is indistinguishable from a genuine empty census. Reported back as `nodes_visited` on every call.',
        ),
    },
    async ({
      async: background,
      use,
      code_file,
      queries,
      save_metric,
      compare_to,
      ...rest
    }) => {
      let args: typeof rest & {spill?: string};
      try {
        if (queries != null && queries.length > 0) {
          if ((rest.code ?? '').trim() !== '' || (code_file ?? '') !== '') {
            throw new Error(
              'Pass `queries` or `code` / `code_file`, not both.',
            );
          }
          rest.code = composeQueries(queries);
        }
        args = resolveEvalSource({...rest, use, code_file});
      } catch (err) {
        return errorResult(err);
      }
      args = {
        ...args,
        max_result_bytes: args.max_result_bytes ?? EVAL_RESULT_BYTES,
        spill: 'eval',
      };
      if (compare_to != null && compare_to !== '') {
        if (background === true || args.restrict_to_ids != null) {
          return errorResult(
            '`compare_to` runs inline and over whole snapshots: drop `async` and `restrict_to_ids`.',
          );
        }
        try {
          return saved(
            await withCompareTo(compare_to, other =>
              runEval({...args, ownsScanBudget: true, compareTo: other}),
            ),
          );
        } catch (err) {
          return errorResult(err);
        }
      }
      if (background === true) {
        const predicted = predictEvalMs(getSnapshot().nodes.length);
        const longTimeout =
          args.timeout_ms != null && args.timeout_ms > MAX_STATUS_WAIT_MS;
        if (predicted >= INLINE_JOB_BUDGET_MS || longTimeout) {
          return startEvalJob(args, saved);
        }
        return saved(
          prependNote(
            await runEval({...args, ownsScanBudget: true}),
            ranInlineNote(predicted),
          ),
        );
      }
      return saved(await runEval({...args, ownsScanBudget: true}));

      function saved<
        R extends {
          content: Array<{type: string; text?: string}>;
          isError?: boolean;
        },
      >(res: R): R {
        if (save_metric == null || res.isError === true) return res;
        try {
          saveMetric(save_metric, args.code ?? '', args.prelude);
        } catch (err) {
          return prependNote(
            res,
            `Not saved as a metric: ${err instanceof Error ? err.message : String(err)}`,
          ) as R;
        }
        return prependNote(
          res,
          `Saved as metric \`@${save_metric}\`: pass \`"@${save_metric}"\` as a metric's code in \`memlab_ladder_probe\`, \`memlab_ab_compare\` or \`memlab_eval_across\`.`,
        ) as R;
      }
    },
  );
}

/**
 * `code_file` read into `code`, and the preludes of the `use`d probe sets put
 * ahead of `prelude`. Shared by `memlab_eval` and `memlab_eval_across`.
 */
export function resolveEvalSource<T extends {code?: string; prelude?: string}>(
  args: T & {use?: string[]; code_file?: string},
): T {
  const {use, code_file, ...rest} = args;
  const out = {...rest} as unknown as T;
  if (code_file != null && code_file !== '') {
    if (rest.code != null && rest.code.trim() !== '') {
      throw new Error('Pass `code` or `code_file`, not both.');
    }
    out.code = fs.readFileSync(code_file, 'utf8');
  }
  if (use != null && use.length > 0) {
    const sets = readProbeSets();
    const libs = use.map(name => {
      const set = sets[name];
      if (set == null) {
        const known = Object.keys(sets);
        throw new Error(
          `No saved library (probe set) named "${name}". ${known.length > 0 ? `Saved: ${known.join(', ')}.` : 'Save one with `memlab_probes({mode: "save", set, prelude})`.'}`,
        );
      }
      if (set.prelude == null || set.prelude.trim() === '') {
        throw new Error(
          `Probe set "${name}" has no prelude to use. Save one with \`memlab_probes({mode: "save", set: "${name}", prelude})\`.`,
        );
      }
      return set.prelude;
    });
    out.prelude = [...libs, rest.prelude ?? '']
      .filter(src => src.trim() !== '')
      .join('\n;\n');
  }
  return out;
}

const PREWARM_CHUNK = 250_000;

function yieldTurn(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

/**
 * Build the helper indexes `code` will use, in chunks that yield to the event
 * loop, so a `memlab_job_status` poll during the build is answered with
 * progress. The eval itself is one synchronous block and cannot be polled.
 */
async function prewarmEvalIndexes(code: string): Promise<void> {
  const snapshot = getSnapshot();
  const progress = currentProgress();
  if (/helpers\s*\.\s*pathTree\s*\(/.test(code)) {
    progress.note?.('building the shortest-path tree');
    const t0 = Date.now();
    buildPathTree(snapshot);
    progress.note?.(
      `shortest-path tree built in ${Math.round((Date.now() - t0) / 1000)}s`,
    );
    await yieldTurn();
  }
  const walks = /nodes\s*\.\s*forEach|helpers\s*\.\s*forEach/.test(code);
  const label = /helpers\s*\.\s*pathLabel\s*\(/.test(code);
  const family = /helpers\s*\.\s*familyOf\s*\(/.test(code);
  if (!walks || (!label && !family)) return;
  const labeler = label ? cachedPathLabeler(snapshot) : null;
  const resolver = family ? cachedFamilyResolver(snapshot) : null;
  const total = snapshot.nodes.length;
  const what = [label ? 'pathLabel' : '', family ? 'familyOf' : '']
    .filter(Boolean)
    .join(' + ');
  for (let start = 0; start < total; start += PREWARM_CHUNK) {
    const end = Math.min(total, start + PREWARM_CHUNK);
    for (let i = start; i < end; i++) {
      const node = snapshot.nodes.get(i);
      if (node == null) continue;
      labeler?.labelOf(node);
      resolver?.familyOf(node);
    }
    progress.note?.(
      `${what} index: ${formatNumber(end)} / ${formatNumber(total)} nodes`,
    );
    await yieldTurn();
  }
}

function hasTopLevelReturn(code: string): boolean {
  try {
    new vm.Script(code);
    return false;
  } catch (err) {
    return err instanceof Error && /Illegal return/.test(err.message);
  }
}

function querySyntaxError(code: string): string | null {
  try {
    new vm.Script(`(() => {\n${code}\n})`);
    return null;
  } catch (err) {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
}

/**
 * One script running each query in its own scope: `result` or a top-level
 * `return` is its answer, an exception or a syntax error is `{error}`.
 * `result` is updated after every answer, so a timeout keeps the answers
 * already made, and a `max_nodes` abort stops the batch with the partial
 * value of the query it hit.
 */
export function composeQueries(
  queries: ReadonlyArray<{name: string; code: string}>,
): string {
  const seen = new Set<string>();
  for (const {name} of queries) {
    if (name === '__proto__' || seen.has(name)) {
      throw new Error(
        `Query names must be unique and not \`__proto__\`: ${JSON.stringify(name)} is not.`,
      );
    }
    seen.add(name);
  }
  // A query's error names its line: `__memlabBase` is the line of the
  // marker below as the stack reports it (the prelude and any wrapper
  // included), and each query knows how far below the marker its code starts.
  const head = [
    'const __memlabQueries = {};',
    'const __memlabAnswer = (name, value) => {',
    '  __memlabQueries[name] = value;',
    '  result = __memlabQueries;',
    '};',
    'const __memlabLineOf = e => {',
    '  const m = /(?:^|[\\s(])memlab_eval:(\\d+):(\\d+)\\)?$/m.exec(String(e && e.stack));',
    '  return m ? [Number(m[1]), Number(m[2])] : null;',
    '};',
    'const __memlabBase = (__memlabLineOf(new Error()) || [null])[0];',
    'const __memlabWhere = (e, off, n) => {',
    '  const at = __memlabLineOf(e);',
    "  if (at == null || __memlabBase == null) return '';",
    '  const line = at[0] - __memlabBase - off + 1;',
    "  return line >= 1 && line <= n ? ` (at query line ${line}:${at[1]})` : '';",
    '};',
  ];
  const baseLine = head.length - 7;
  let line = head.length;
  const parts = queries.map(q => {
    const name = JSON.stringify(q.name);
    const syntax = querySyntaxError(q.code);
    let part: string;
    if (syntax != null) {
      part = `__memlabAnswer(${name}, {error: ${JSON.stringify(syntax)}});`;
    } else {
      // The code starts 4 lines into the block.
      const off = line + 4 - baseLine;
      const n = q.code.split('\n').length;
      part = `{\n  let result;\n  try {\n    const __r = (() => {\n${q.code}\n    })();\n    if (__r !== undefined) result = __r;\n  } catch (__e) {\n    if (__e && __e.name === 'BudgetExceeded') {\n      if (result !== undefined) __memlabAnswer(${name}, result);\n      throw __e;\n    }\n    result = {error: String((__e && __e.message) || __e) + __memlabWhere(__e, ${off}, ${n})};\n  }\n  __memlabAnswer(${name}, result);\n}`;
    }
    line += part.split('\n').length;
    return part;
  });
  return [...head, ...parts].join('\n');
}

/**
 * Compile eval source. Code with a top-level `return` runs as a function body,
 * and a value it returns becomes `result`.
 */
export function compileEvalSource(source: string, filename: string): vm.Script {
  return compileEvalScript(source, filename).script;
}

/**
 * `compileEvalSource`, with the lines its wrapper put before `source` (1 for
 * the top-level-return wrapper), so a stack line maps back to `source`. A
 * syntax error from the wrapped compile carries the same count as
 * `memlabWrapperLines`.
 */
export function compileEvalScript(
  source: string,
  filename: string,
): {script: vm.Script; wrapperLines: number} {
  try {
    return {script: new vm.Script(source, {filename}), wrapperLines: 0};
  } catch (err) {
    if (
      !(err instanceof Error) ||
      err.name !== 'SyntaxError' ||
      !/Illegal return/.test(err.message)
    ) {
      throw err;
    }
    try {
      return {
        script: new vm.Script(
          `{ const __memlabReturned = (() => {\n${source}\n})();\n` +
            'if (__memlabReturned !== undefined) result = __memlabReturned; }',
          {filename},
        ),
        wrapperLines: 1,
      };
    } catch (wrapped) {
      if (wrapped != null && typeof wrapped === 'object') {
        Object.defineProperty(wrapped, 'memlabWrapperLines', {value: 1});
      }
      throw wrapped;
    }
  }
}

/** `onResult` sees the finished job's result, as an inline eval's would. */
function startEvalJob(
  args: Parameters<typeof runEval>[0],
  onResult: (
    res: Awaited<ReturnType<typeof runEval>>,
  ) => Awaited<ReturnType<typeof runEval>> = res => res,
) {
  if ((args.mode ?? 'eval') === 'eval') {
    try {
      compileEvalSource(
        `${args.prelude ?? ''}\n;\n${args.code ?? ''}`,
        'memlab_eval',
      );
    } catch (err) {
      return errorResult(err);
    }
  }
  const job = startJob('memlab_eval', async () => {
    // A walk restricted to candidate ids or sampled touches a fraction of the
    // heap; building the indexes for every node would cost more than it saves.
    const partialWalk =
      (args.restrict_to_ids?.length ?? 0) > 0 || (args.sample ?? 1) > 1;
    if ((args.mode ?? 'eval') === 'eval' && args.code != null && !partialWalk) {
      // The prelude runs in the same script, so its helper calls count too.
      await prewarmEvalIndexes(`${args.prelude ?? ''}\n;\n${args.code}`);
    }
    currentProgress().note?.('running the eval code');
    return onResult(await runEval({...args, ownsScanBudget: true}));
  });
  if (typeof job === 'string') return errorResult(new Error(job));
  return toolResult(
    `Started \`memlab_eval\` as job \`${job.id}\`. Poll with ` +
      `\`memlab_job_status({job_id: "${job.id}"})\`.`,
  );
}

/**
 * The `memlab_eval` handler, callable directly so a caller can run the same
 * code against several snapshots (see memlab_eval_across) with identical
 * sandbox semantics — one definition of the helper surface, not two.
 */
/**
 * Cross-session scratch for `helpers.remember` / `helpers.recall`. Kept beside
 * the metric store (same MEMLAB_STATE_DIR) because it answers the same problem
 * from the other end: `memlab_metric` persists a NUMBER worth quoting, this
 * persists whatever an exploration derived on the way to it.
 */
function evalStorePath(): string {
  const dir =
    process.env.MEMLAB_STATE_DIR ?? path.join(os.homedir(), '.memlab');
  return path.join(dir, 'eval-store.json');
}

/**
 * Source text of the `helpers.defineFn` functions a probe names.
 *
 * Exported for `memlab_ladder_probe`'s visibility classifier: a probe whose
 * whole body is `helpers.fn('countX')()` mentions no recognised helper, so
 * without the stored source it classifies as unclassified and can never
 * match its control — even though the stored function uses `byContextVar`
 * and the control uses the same thing.
 */
export function storedFnSources(code: string): string {
  const store = readEvalStore();
  const out: string[] = [];
  // The literal must be the WHOLE argument — closing quote, optional
  // whitespace, then `)`. Without the tail anchor `helpers.fn('a' + b)`
  // matched `'a'` and pulled in a function that is not the one being
  // called. A computed name now matches nothing, which leaves the probe
  // unclassified rather than classified from the wrong source: the
  // conservative direction for something that certifies a zero.
  const re = /helpers\s*\.\s*fn\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((m = re.exec(code)) != null) {
    const name = m[1];
    if (seen.has(name)) continue;
    seen.add(name);
    const src = store['__fn:' + name];
    if (typeof src === 'string') out.push(src);
  }
  return out.join('\n');
}

function parseEvalStore(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      parsed != null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON: the caller decides what an unreadable store means.
  }
  return null;
}

function readEvalStore(): Record<string, unknown> {
  try {
    return parseEvalStore(fs.readFileSync(evalStorePath(), 'utf8')) ?? {};
  } catch {
    // A missing store must not fail the eval reading it.
    return {};
  }
}

/**
 * The store for an eval helper: `{}` when there is none yet, and an error,
 * never `{}`, when it does not parse, so a torn store is neither read as
 * empty nor overwritten.
 */
function loadEvalStore(
  file: string = evalStorePath(),
): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  const store = parseEvalStore(text);
  if (store == null) {
    throw new Error(
      `${file} is not a JSON object, so it was neither read nor changed. Fix or remove it, then re-run.`,
    );
  }
  return store;
}

/**
 * Change the store under its cross-process lock, writing through a temp file
 * and a rename, so neither a concurrent writer nor a reader mid-write loses
 * keys. A store that does not parse is refused, never overwritten. `change`
 * returning false leaves the file as it is.
 */
function updateEvalStore(
  change: (store: Record<string, unknown>) => boolean | void,
): void {
  const file = evalStorePath();
  const locked = withFileLockSync(file, () => {
    const store = loadEvalStore(file);
    if (change(store) === false) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, {force: true});
      throw err;
    }
  });
  if (!locked) {
    throw new Error(
      `${file} is locked by another process, so nothing was stored. Re-run in a moment.`,
    );
  }
}

interface CompareTo {
  snapshot: IHeapSnapshot;
  handle: string | null;
  /** Loaded light: no retained sizes. */
  light: boolean;
}

/**
 * Run `fn` with `ref` resident beside the active snapshot, which stays the
 * active one.
 */
async function withCompareTo<T>(
  ref: string,
  fn: (other: CompareTo) => Promise<T>,
): Promise<T> {
  const active = getCurrentHandle();
  if (active == null) {
    throw new Error(
      'No snapshot is loaded: `compare_to` is read beside the active snapshot, so load that one first.',
    );
  }
  return withSnapshotRef(ref, async () => {
    const handle = getCurrentHandle();
    if (handle === active) {
      throw new Error(
        `\`compare_to: "${ref}"\` is the active snapshot itself; name the other one.`,
      );
    }
    const other = {
      snapshot: getSnapshot({allowLight: true}),
      handle,
      light: isLightSnapshot(),
    };
    return runWithBorrowedHandle(active, () => fn(other));
  });
}

/** Per snapshot, the node indexes of each `type\0name` class asked for. */
const sameClassIndex = new WeakMap<IHeapSnapshot, Map<string, number[]>>();

function sameClassIn(
  snapshot: IHeapSnapshot,
  name: string,
  type: string,
): number[] {
  let byClass = sameClassIndex.get(snapshot);
  if (byClass == null) {
    byClass = new Map();
    sameClassIndex.set(snapshot, byClass);
  }
  const key = `${type}\u0000${name}`;
  let at = byClass.get(key);
  if (at == null) {
    const found: number[] = [];
    snapshot.nodes.forEach(n => {
      if (n.id > 3 && n.name === name && n.type === type) {
        found.push(n.nodeIndex);
      }
    });
    at = found;
    byClass.set(key, at);
  }
  return at;
}

export async function runEval({
  mode,
  code,
  prelude,
  section,
  timeout_ms,
  save_as,
  max_nodes,
  sample,
  restrict_to_ids,
  dry_run,
  skip_lint,
  max_result_bytes,
  spill,
  ownsScanBudget,
  onResult,
  rung,
  compareTo,
}: {
  mode?: 'eval' | 'describe_env' | 'recipes' | 'list_saved' | 'lint';
  code?: string;
  /** Source prepended to `code`, in the same context. */
  prelude?: string;
  section?: string;
  timeout_ms?: number;
  save_as?: string;
  max_nodes?: number;
  /** Visit every Nth node in a full-heap walk. 1/undefined = every node. */
  sample?: number;
  /** Restrict `snapshot.nodes.forEach` to these node ids, or a saved result's. */
  restrict_to_ids?: number[] | string;
  dry_run?: boolean;
  /** Run even when `lintRefusals` objects. */
  skip_lint?: boolean;
  max_result_bytes?: number;
  /**
   * Over `max_result_bytes`, summarize the result (`summarizeEntries`) and
   * write the whole value to a file labelled with this name (`spillResult`).
   * Unset for callers that parse the printed value, such as the probes.
   */
  spill?: string;
  /**
   * True only for a direct `memlab_eval` MCP call, which owns the scan budget
   * the guardrail armed for it and may therefore re-arm it to a scaled value.
   * Left false by every in-process caller — `memlab_eval_across`,
   * `memlab_ladder_probe`, `memlab_batch` — because those run MANY evals inside
   * ONE MCP call and each re-arm would reset the shared wall clock.
   */
  ownsScanBudget?: boolean;
  /**
   * Receives the run's `result` value, for an in-process caller that
   * tabulates it. `stopped`: the run was cut short at its wall clock or its
   * `max_nodes`, so the value is a floor, not a reading.
   */
  onResult?: (value: unknown, stopped: EvalStop | null) => void;
  /**
   * `helpers.rung` for this run (`memlab_eval_across` passes each rung's).
   * Unset: read from the active snapshot's file name.
   */
  rung?: EvalRung | null;
  /** `memlab_eval({compare_to})`: the second snapshot, bound as `b`. */
  compareTo?: CompareTo | null;
}): Promise<ReturnType<typeof toolResult>> {
  // Schema defaults are applied by the MCP layer for tool calls; a direct
  // caller (memlab_eval_across) gets them here so both paths behave alike.
  //
  // Anything that needs to scale with the LOADED SNAPSHOT therefore must NOT
  // carry a `.default()` in the zod schema — the MCP layer fills that in before
  // this function runs, so the `?? scaled...()` below never fires and the
  // scaling is silently dead for every tool call. `max_nodes` shipped with
  // exactly that bug: the schema default of 20,000,000 shadowed the scaled
  // budget, and a three-pass probe on an 8.06M-node capture still aborted at
  // 20,000,000 while the error text correctly reported the graph as 8,055,593
  // nodes. Both schemas now leave it optional-with-no-default.
  mode = mode ?? 'eval';
  resetEdgeSkips();
  const scaledTimeout = timeout_ms ?? scaledEvalTimeoutMs();
  if (ownsScanBudget === true && timeout_ms == null && scaledTimeout > 0) {
    // Raising only the VM script timeout is not enough, and the half-fix is
    // worse than none because it looks like it worked. `guardrail.ts` arms the
    // whole-heap scan budget from the tool's INCOMING `timeout_ms` before this
    // handler runs; with no explicit value it arms the 90s default, so a scaled
    // 150s eval on a 6M-node graph is still killed at 90s — the exact failure
    // the scaling exists to remove. Re-arm the scan budget to match.
    //
    // Gated on `ownsScanBudget` because `beginAnalysisBudget` RESETS the clock
    // rather than extending it, and the registry's invariant is exactly one
    // budget per MCP call. `memlab_eval_across` runs one eval per rung inside a
    // single call, so an ungated re-arm would hand every rung a fresh budget
    // and leave the batch's total wall clock effectively unbounded — the guard
    // the budget exists to be.
    beginAnalysisBudget(scaledTimeout);
  }
  timeout_ms = scaledTimeout;
  // Scale the walk budget to the graph, the way the timeout already scales.
  // A flat 20M was under one snapshot's worth of visits for any probe that
  // makes more than two passes over a large heap: on an 8.06M-node capture a
  // routine three-pass probe hit the cap and returned a PARTIAL result, which —
  // because the accumulator was assigned at the end — printed as a bare
  // `undefined`. A budget that silently converts "too big" into "no answer"
  // is worse than one that is simply large.
  max_nodes = max_nodes ?? scaledWalkBudget();
  dry_run = dry_run ?? false;
  const budget: VisitBudget = {
    visited: 0,
    max: max_nodes,
    exceeded: false,
    sampleEvery: sample != null && sample > 1 ? Math.floor(sample) : 1,
    seen: 0,
    restrictTo:
      Array.isArray(restrict_to_ids) && restrict_to_ids.length > 0
        ? new Set(restrict_to_ids)
        : undefined,
  };
  // Set once the script compiles; read by the error path below.
  let wrapperLines = 0;
  try {
    if (mode === 'lint') {
      // `prelude` too. It is compiled and run as one script with `code`, so
      // a typo'd helper name or a missing `result =` living in the shared
      // definitions is a real defect in the run — and linting `code` alone
      // reported it clean, which is the one thing lint mode exists not to
      // do. Joined the same way execution joins them, so reported line
      // numbers line up with what actually runs.
      const lintSource =
        prelude != null && prelude.trim() !== ''
          ? `${prelude}\n;\n${code ?? ''}`
          : (code ?? '');
      return toolResult(
        lintEval(lintSource, edgeLoopMeasurer(), scaledTimeout),
      );
    }
    if (mode === 'describe_env') {
      return toolResult(describeEnv(section));
    }
    if (mode === 'recipes') {
      return toolResult(EVAL_RECIPES);
    }
    if (mode === 'list_saved') {
      return toolResult(describeSaved());
    }
    if (code == null || code.trim() === '') {
      return errorResult(
        new Error(
          'No code provided. Pass `code`, or use mode:"describe_env" to see the available globals and conventions.',
        ),
      );
    }
    // Light snapshots are allowed here. Most eval code touches only
    // `name`, `type`, `self_size`, `references` and `referrers`, none of
    // which the dominator pass produces — refusing the whole tool forced a
    // full (2x slower) load for counts-only work on a baseline rung. What
    // IS unavailable is refused precisely instead: by a pre-flight text
    // check below, and by the helpers themselves as a backstop.
    const light = isLightSnapshot();
    const snapshot = getSnapshot({allowLight: true});
    const currentHandle = getCurrentHandle() ?? '(none)';
    if (typeof restrict_to_ids === 'string') {
      const saved = savedIds(restrict_to_ids, currentHandle);
      if ('error' in saved) {
        return errorResult(new Error(`restrict_to_ids: ${saved.error}`));
      }
      budget.restrictTo = new Set(saved.ids);
    }

    if (light) {
      // The PRELUDE is executable source too. Checking only `code` let a
      // `dominatorNode` / `pathEdge` read be moved into a prelude function
      // and run on a light snapshot, where those reads have no backstop and
      // come back as a misleading zero — the exact thing this check exists
      // to refuse.
      const executable =
        prelude != null && prelude.trim() !== ''
          ? `${prelude}\n${code}`
          : (code as string);
      const needsRetention = RETENTION_IDENTIFIERS.filter(id =>
        new RegExp(`\\b${id}\\b`).test(executable),
      );
      if (needsRetention.length > 0) {
        return errorResult(
          new Error(
            `This snapshot was loaded in LIGHT mode (no dominator tree, no retained sizes, no shortest-path edges), and the code references ${needsRetention.map(i => `\`${i}\``).join(', ')}. ` +
              'Those would read 0 / undefined rather than fail, so the run is refused instead of returning confident zeros. ' +
              'Reload without `light` for retention work, or drop the reference — counts, names, types, self sizes, string values and edge walks all work fine on a light snapshot. ' +
              '(If the identifier only appears inside a string literal, this is a false match; the same call succeeds on a non-light load.)',
          ),
        );
      }
    }

    if (dry_run) {
      // Estimate, do not execute. A full-heap walk is detected textually —
      // the honest limit of a pre-flight check, and stated as such rather
      // than implying the code was analysed.
      const meta = getSnapshotMetadata();
      // `code` AND `prelude`. Execution runs them as one script, so a walk
      // that lives in a prelude helper is a walk this run will do — and
      // analysing only `code` reported "no full-heap walk detected" for a
      // probe whose entire cost was in the shared definitions, which is
      // the case the prelude exists to create.
      const analysed =
        prelude != null && prelude.trim() !== ''
          ? `${prelude}\n${code}`
          : (code as string);
      const fullWalk = FULL_HEAP_WALK.test(analysed);
      const indexed =
        /helpers\.(byClass|byTypename|withProp|byEdgeName|byContextVar|byReferrerEdge|getNode)/.test(
          analysed,
        );
      const nestingDepth = maxTraversalNesting(analysed);
      const meanOutDegree =
        (meta?.edgeCount ?? 0) / Math.max(1, meta?.nodeCount ?? 1);
      // A nested `.references` walk inside a full-heap walk costs EDGE visits,
      // not node visits, and the difference is the difference between seconds
      // and "the probe died at 600s having produced nothing". `max_nodes`
      // bounds the outer loop only, so nothing else warns about this.
      const estimatedVisits =
        fullWalk && nestingDepth > 0
          ? (meta?.nodeCount ?? 0) * Math.pow(meanOutDegree, nestingDepth)
          : null;
      return toolResult(
        [
          '## Dry run — nothing was executed',
          '',
          prelude != null && prelude.trim() !== ''
            ? '_The estimate covers `prelude` and `code` together, which is what a run executes._'
            : '',
          `Snapshot: ${formatNumber(meta?.nodeCount ?? 0)} nodes, ${formatNumber(meta?.edgeCount ?? 0)} edges.`,
          `Walk budget (\`max_nodes\`): ${formatNumber(budget.max)}.`,
          '',
          fullWalk
            ? `⚠ The code contains a full-heap walk, so it will visit up to ${formatNumber(Math.min(budget.max, meta?.nodeCount ?? 0))} nodes. On a heap this size that is seconds to minutes.${indexed ? '' : ' `helpers.byClass` / `byTypename` / `withProp` / `byReferrerEdge` are indexed and avoid the walk when you know what you are looking for.'}`
            : indexed
              ? 'No full-heap walk detected; the code uses the indexed helpers, which do not scan the heap.'
              : 'No full-heap walk detected by text match. This is a textual check, not an analysis — a walk reached indirectly will not be seen here.',
          ...edgeLoopCostHints(
            analysed,
            edgeLoopMeasurer(),
            timeout_ms ?? null,
          ).map(h => `⚠ ${h}`),
          estimatedVisits != null && nestingDepth >= 1
            ? `⚠ NESTED TRAVERSAL, depth ${nestingDepth}: the walk iterates \`.references\`/\`.referrers\` inside the outer loop, so the real cost is EDGE visits — roughly ${formatNumber(Math.round(estimatedVisits))} (${formatNumber(meta?.nodeCount ?? 0)} nodes x mean out-degree ${meanOutDegree.toFixed(1)}^${nestingDepth}). \`max_nodes\` bounds the OUTER loop only and will not stop this.${nestingDepth >= 2 ? ' At depth 2 or more, expect minutes: hoist the inner lookup, or collect candidate ids in a cheap pass and re-run with `restrict_to_ids`.' : ''}`
            : '',
          '',
          '_Re-run without `dry_run` to execute._',
        ].join('\n'),
      );
    }

    const consoleOutput: string[] = [];
    const capturedConsole = {
      log: (...args: unknown[]) =>
        consoleOutput.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) =>
        consoleOutput.push('[warn] ' + args.map(String).join(' ')),
      error: (...args: unknown[]) =>
        consoleOutput.push('[error] ' + args.map(String).join(' ')),
      info: (...args: unknown[]) =>
        consoleOutput.push('[info] ' + args.map(String).join(' ')),
    };

    const groupReferrersByEdge = (nodeId: number) => {
      const target = snapshot.getNodeById(nodeId);
      if (!target) return {};
      const groups: Record<
        string,
        Array<{fromName: string; fromType: string; fromId: number}>
      > = {};
      for (const edge of target.referrers) {
        const eName = String(edge.name_or_index);
        const from = edge.fromNode;
        if (!groups[eName]) groups[eName] = [];
        if (groups[eName].length < 10) {
          groups[eName].push({
            fromName: from.name,
            fromType: from.type,
            fromId: from.id,
          });
        }
      }
      return groups;
    };

    const groupArrayElementsByProperty = (
      arrayNodeId: number,
      propertyName: string,
    ) => {
      const arrNode = snapshot.getNodeById(arrayNodeId);
      if (!arrNode) return {error: 'Node not found'};
      const groups: Record<string, {count: number; exampleId: number}> = {};
      let missing = 0;
      let total = 0;
      for (const edge of arrNode.references) {
        if (edge.type !== 'element') continue;
        const elem = edge.toNode;
        if (elem.id <= 3) continue;
        total++;
        let found = false;
        for (const propEdge of elem.references) {
          if (String(propEdge.name_or_index) === propertyName) {
            const target = propEdge.toNode;
            const key = target.name;
            if (!groups[key]) groups[key] = {count: 0, exampleId: target.id};
            groups[key].count++;
            found = true;
            break;
          }
        }
        if (!found) missing++;
      }
      return {groups, total, missing};
    };

    const isOrphaned = (nodeId: number, ownershipEdgeNames: string[]) => {
      const target = snapshot.getNodeById(nodeId);
      if (!target) return false;
      const ownerSet = new Set(ownershipEdgeNames);
      for (const edge of target.referrers) {
        if (ownerSet.has(String(edge.name_or_index))) return false;
      }
      return true;
    };

    // Authoritative retained sizes (Feedback round 3 §3b). Reading
    // `.retainedSize` off proxied/iterated nodes inside eval can come back
    // ~0; these helpers look the node up fresh on the real snapshot (the
    // same path the dedicated tools use) so custom analyses can rank by
    // retained size.
    // On a light snapshot these would return 0 for every id, which is
    // indistinguishable from a genuinely tiny object. Throw instead: the
    // pre-flight check above catches the common case, and this covers code
    // that reaches them indirectly.
    // A node object of another snapshot (`b`, or one kept in `ctx` from a
    // `compare_to` call) has an id that names an unrelated node here.
    const foreignNodeCheck = (raw: unknown, id?: number): void => {
      const owner = (raw as {snapshot?: unknown} | null)?.snapshot;
      if (owner == null || owner === snapshot) return;
      const at = id ?? (raw as {id?: unknown}).id;
      throw new Error(
        compareTo != null && owner === compareTo.snapshot
          ? `Node @${String(at)} belongs to \`b\`, and helpers read \`a\`: walk \`b\`'s nodes directly (\`.references\`, \`.retainedSize\`), or pass a node of \`a\`.`
          : `Node @${String(at)} belongs to another snapshot (kept from an earlier call, e.g. a \`compare_to\` eval's \`b\`), and helpers read this one: re-find it here by \`h.stableKey\` / \`h.match\`, or pass a node of this snapshot.`,
      );
    };
    const requireRetention = (what: string): void => {
      if (!light) return;
      throw new Error(
        `helpers.${what} needs retained sizes, which a LIGHT snapshot does not have (it would return 0 for every id). Reload with memlab_load_snapshot({file_path, light: false}).`,
      );
    };
    const retainedSize = (nodeOrId: NodeRef): number => {
      requireRetention('retainedSize');
      const n = resolveNode(nodeOrId);
      return n ? n.retainedSize : 0;
    };
    // A node of `b` (compare_to) is read off itself: its id names a node of `a`.
    retainedSizeOf = (id, raw) => {
      if (compareTo != null && raw.snapshot === compareTo.snapshot) {
        if (compareTo.light) {
          throw new Error(
            `\`b\` was loaded LIGHT, so its retained sizes read 0. Reload it with memlab_load_snapshot({file_path, light: false}) before comparing retained sizes.`,
          );
        }
        return raw.retainedSize;
      }
      foreignNodeCheck(raw);
      return retainedSize(id);
    };
    const retainedSizes = (ids: NodeRef[]): Record<number, number> => {
      requireRetention('retainedSizes');
      const out: Record<number, number> = {};
      for (const x of ids) {
        const id = toNodeId(x);
        const n = snapshot.getNodeById(id);
        out[id] = n ? n.retainedSize : 0;
      }
      return out;
    };

    const countUniqueTargets = (arrayNodeId: number, propertyName: string) => {
      const arrNode = snapshot.getNodeById(arrayNodeId);
      if (!arrNode) return {error: 'Node not found'};
      const uniqueIds = new Set<number>();
      let total = 0;
      for (const edge of arrNode.references) {
        if (edge.type !== 'element') continue;
        const elem = edge.toNode;
        if (elem.id <= 3) continue;
        total++;
        for (const propEdge of elem.references) {
          if (String(propEdge.name_or_index) === propertyName) {
            uniqueIds.add(propEdge.toNode.id);
            break;
          }
        }
      }
      return {uniqueCount: uniqueIds.size, totalElements: total};
    };

    // Compact, ready-to-use view of a node (no proxy, values inlined) so
    // custom scripts get data they can JSON-return directly instead of
    // re-deriving `.toStringNode()?.stringValue` etc. `retained_size` is
    // resolved via the trusted `retainedSize(id)` re-lookup (NOT the raw
    // `.retainedSize`, which can read back ~0 inside eval on some loads — the
    // foot-gun this whole tool's description warns about).
    //
    // On a LIGHT snapshot it is reported as `null` rather than thrown:
    // `mapEntries` / `setElements` are built on this and are legitimate
    // there (keys, values, names and self sizes all survive a light load),
    // so propagating `retainedSize`'s refusal would refuse them too. A null
    // reads as "not measured"; a 0 would read as "measured and tiny".
    // Full names unless the session asked for a width: an eval may key on
    // them.
    const briefWidth = getSessionConfig().maxNameLength;
    let cutNoted = false;
    const cutOf = (n: IHeapNode) => {
      if (!cutNoted) {
        cutNoted = true;
        consoleOutput.push(
          `[warn] A string in this result is cut: the snapshot records only its first ${formatNumber(SNAPSHOT_STRING_LIMIT)} characters (\`string_cut\` gives the full length). Its identity is unverifiable beyond that prefix: do not call two such strings the same text, or add up copies, from the prefix.`,
        );
      }
      return {
        recorded: n.name.length,
        full_length: estimatedFullLength(n.name, n.self_size),
      };
    };
    const nodeBrief = (n: IHeapNode | null | undefined) =>
      n == null
        ? null
        : {
            id: n.id,
            name:
              briefWidth != null && n.name.length > briefWidth
                ? clampLabelTo(n.name, briefWidth)
                : n.name,
            type: n.type,
            self_size: n.self_size,
            retained_size: light ? null : retainedSize(n.id),
            string: n.isString ? (n.toStringNode()?.stringValue ?? null) : null,
            ...(isSnapshotCut(n) ? {string_cut: cutOf(n)} : {}),
          };

    const resolveNode = (
      nodeOrId: NodeRef | null | undefined,
    ): IHeapNode | null => {
      if (nodeOrId == null) return null;
      if (typeof nodeOrId === 'object') {
        foreignNodeCheck(
          (nodeOrId as {[RAW_NODE]?: unknown})[RAW_NODE] ?? nodeOrId,
          toNodeId(nodeOrId),
        );
      }
      return nodeByIdOrStray(snapshot, toNodeId(nodeOrId));
    };

    // The node of `b` that corresponds to a node of `a`.
    const match = (nodeOrId: NodeRef, opts?: {minScore?: number}) => {
      if (compareTo == null) {
        throw new Error(
          'helpers.match needs a second snapshot: pass `compare_to` (a resident handle or a .heapsnapshot path) to memlab_eval, and `b` is that snapshot.',
        );
      }
      const src = resolveNode(nodeOrId);
      if (src == null) return null;
      const other = compareTo.snapshot;
      const minScore = opts?.minScore ?? 0.5;
      const pool = sameClassIn(other, src.name, src.type);
      const ranked = rankMatches(src, visit => {
        for (const i of pool) {
          const n = other.nodes.get(i);
          if (n != null) visit(n);
        }
      });
      // A truncated ranking scored only a prefix of the class: its best is
      // not THE counterpart, so only the stable key can answer.
      const top = ranked.truncated
        ? []
        : ranked.candidates.filter(c => c.score >= minScore);
      if (top.length === 1 || (top.length > 1 && top[0].score > top[1].score)) {
        return wrapNode(top[0].node);
      }
      const key = stableKeyOf(snapshot, src);
      const same = key == null ? null : resolveStableKey(other, key);
      return same != null && same.name === src.name && same.type === src.type
        ? wrapNode(same)
        : null;
    };

    // `<Module>.<edge>.<edge>` — the same name at every rung, unlike an id.
    const stableKey = (nodeOrId: number | {id: number}) => {
      const node = resolveNode(nodeOrId);
      return node == null ? null : stableKeyOf(snapshot, node);
    };
    const byStableKey = (key: string) => {
      const node = resolveStableKey(snapshot, key);
      return node == null ? null : node.id;
    };

    // The module whose code a node belongs to (see memlab_source_for_node).
    const sourceOf = (nodeOrId: number | {id: number}) => {
      const node = resolveNode(nodeOrId);
      if (node == null) return null;
      const src = sourceOfNode(snapshot, node);
      const original =
        src.location != null
          ? symbolicate(
              src.script,
              src.location.line + 1,
              src.location.column + 1,
            )
          : null;
      return original == null ? src : {...src, original};
    };
    // The module only: no symbolication, which a grouping key never reads.
    const moduleName = (nodeOrId: number | {id: number}) => {
      const node = resolveNode(nodeOrId);
      return node == null ? null : sourceOfNode(snapshot, node).module;
    };

    // Shortest root path that uses no dev edge (React `_owner`/`_debug*`, Fast
    // Refresh, devtools modules or globals); null when none exists, i.e. the
    // node does not exist in a production build. Throws when the analysis
    // budget runs out first, which is not the same answer as null.
    const rootPathAvoidingDev = (nodeOrId: number | {id: number}) => {
      const node = resolveNode(nodeOrId);
      if (node == null) return null;
      const prod = shortestPathAvoidingDevEdges(snapshot, node);
      if (prod.kind === 'none') return null;
      if (prod.kind === 'undecided') {
        throw new Error(
          'rootPathAvoidingDev: the analysis budget ran out before the search finished',
        );
      }
      return prod.steps.map((st, i) => ({
        id: st.node.id,
        name: st.node.name,
        type: st.node.type,
        edge: i > 0 ? prod.steps[i - 1].edgeName : null,
      }));
    };

    // Module state through the module registry's records, which keep their
    // property names on a minified build where class and variable names are
    // mangled (see module-registry.ts).
    const moduleHelper = (name: string) => {
      const rec = moduleRecords(snapshot).get(name);
      if (rec == null) return null;
      return {
        id: rec.record.id,
        name,
        exports: rec.exports?.id ?? null,
        defaultExport: rec.defaultExport?.id ?? null,
        scope: moduleScopeVars(rec)
          .slice(0, 200)
          .map(v => ({
            variable: v.variable,
            id: v.node.id,
            name: v.node.name,
            type: v.node.type,
          })),
      };
    };
    const moduleSourceHelper = (name: string, opts?: {maxLen?: number}) => {
      const maxLen = opts?.maxLen ?? 20000;
      return findModuleSpans(snapshot, name).map(span => ({
        script: span.script,
        offset: span.offset,
        kind: span.kind,
        length: span.text.length,
        source: span.text.slice(0, maxLen),
      }));
    };
    const moduleExportPropHelper = (
      name: string,
      prop: string,
      opts?: {class?: string},
    ) => moduleExportProp(snapshot, name, prop, opts?.class)?.node.id ?? null;
    const minified = () => minifiedSignal(snapshot);
    // Scripts and flat strings by length, each built once per snapshot, so a
    // source search or a "largest strings" question does not walk every node.
    const scriptsHelper = (opts?: {match?: string}) => {
      const scratch = getEvalScratch();
      let rows = scratch.__memlabScripts as
        | Array<{id: number; url: string; sourceId: number; length: number}>
        | undefined;
      if (rows == null) {
        rows = scriptSources(snapshot)
          .map(({id, url, sourceId, text}) => ({
            id,
            url,
            sourceId,
            length: text.length,
          }))
          .sort((a, b) => b.length - a.length);
        scratch.__memlabScripts = rows;
      }
      const match = opts?.match;
      return match == null || match === ''
        ? rows.slice()
        : rows.filter(r => r.url.includes(match));
    };
    const SIZE_INDEX_MIN_LEN = 32;
    const stringsBySize = (opts?: {minLen?: number; limit?: number}) => {
      const minLen = opts?.minLen ?? 1000;
      const limit = opts?.limit ?? 1000;
      const lengthOf = (node: IHeapNode) =>
        node.type === 'string' ? node.name.length : -1;
      if (minLen < SIZE_INDEX_MIN_LEN) {
        const rows: Array<{id: number; length: number}> = [];
        snapshot.nodes.forEach(node => {
          const length = lengthOf(node);
          if (length >= minLen) rows.push({id: node.id, length});
        });
        return rows.sort((a, b) => b.length - a.length).slice(0, limit);
      }
      const scratch = getEvalScratch();
      let ranked = scratch.__memlabStringsBySize as
        Array<{id: number; length: number}> | undefined;
      if (ranked == null) {
        const rows: Array<{id: number; length: number}> = [];
        snapshot.nodes.forEach(node => {
          const length = lengthOf(node);
          if (length >= SIZE_INDEX_MIN_LEN) rows.push({id: node.id, length});
        });
        ranked = rows.sort((a, b) => b.length - a.length);
        scratch.__memlabStringsBySize = ranked;
      }
      const out: Array<{id: number; length: number}> = [];
      for (const row of ranked) {
        if (row.length < minLen || out.length >= limit) break;
        out.push(row);
      }
      return out;
    };
    // V8 numbers heap objects with odd ids handed out in increasing order the
    // first time the heap profiler sees them. Native and synthetic nodes get
    // even ids derived from an address or hash, which say nothing about age.
    const isObjectId = (id: number) => id % 2 === 1;
    const sortedObjectIds = (): Float64Array => {
      const scratch = getEvalScratch();
      let sorted = scratch.__memlabSortedObjectIds as Float64Array | undefined;
      if (sorted == null) {
        const ids: number[] = [];
        snapshot.nodes.forEach(node => {
          if (isObjectId(node.id)) ids.push(node.id);
        });
        sorted = Float64Array.from(ids).sort();
        scratch.__memlabSortedObjectIds = sorted;
      }
      return sorted;
    };
    // Ids, nodes, any iterable of them, or a node predicate (every node
    // matching it). Always an id array: a non-array return made the next
    // `.map` throw after a full load.
    const newest = (
      ids: Iterable<number | {id: number}> | ((node: IHeapNode) => boolean),
      n = 10,
    ): number[] => {
      const all: number[] = [];
      if (typeof ids === 'function') {
        snapshot.nodes.forEach((node: IHeapNode) => {
          if (isObjectId(node.id) && ids(wrapNode(node) as IHeapNode)) {
            all.push(node.id);
          }
        });
      } else {
        for (const x of ids) {
          const id = typeof x === 'number' ? x : x?.id;
          if (typeof id === 'number' && isObjectId(id)) all.push(id);
        }
      }
      return all.sort((a, b) => b - a).slice(0, n);
    };
    const ageRank = (nodeOrId: number | {id: number}): number | null => {
      const id = typeof nodeOrId === 'number' ? nodeOrId : nodeOrId.id;
      if (!isObjectId(id) || snapshot.getNodeById(id) == null) return null;
      const sorted = sortedObjectIds();
      let lo = 0;
      let hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sorted[mid] < id) lo = mid + 1;
        else hi = mid;
      }
      return sorted.length <= 1 ? 1 : lo / (sorted.length - 1);
    };
    const maxObjectId = (): number => {
      const sorted = sortedObjectIds();
      return sorted.length > 0 ? sorted[sorted.length - 1] : 0;
    };
    // String nodes bucketed by their first characters, built once per
    // snapshot: a prefix question is then a bucket scan, not another walk of
    // every node.
    const PREFIX_BUCKET = 6;
    const stringsWithPrefix = (
      prefix: string,
      opts?: {limit?: number},
    ): number[] => {
      const scratch = getEvalScratch();
      let buckets = scratch.__memlabStringPrefixBuckets as
        Map<string, number[]> | undefined;
      if (buckets == null) {
        buckets = new Map();
        snapshot.nodes.forEach(node => {
          if (!node.isString) return;
          const key = node.name.slice(0, PREFIX_BUCKET);
          let ids = buckets?.get(key);
          if (ids == null) {
            ids = [];
            buckets?.set(key, ids);
          }
          ids.push(node.id);
        });
        scratch.__memlabStringPrefixBuckets = buckets;
      }
      const limit = opts?.limit ?? Infinity;
      const out: number[] = [];
      // A prefix as long as the bucket key names one bucket; a shorter one
      // spans every bucket that starts with it.
      const candidates: number[][] =
        prefix.length >= PREFIX_BUCKET
          ? [buckets.get(prefix.slice(0, PREFIX_BUCKET)) ?? []]
          : [...buckets]
              .filter(([key]) => key.startsWith(prefix))
              .map(([, ids]) => ids);
      for (const ids of candidates) {
        for (const id of ids) {
          if (out.length >= limit) return out;
          const node = snapshot.getNodeById(id);
          if (node != null && node.name.startsWith(prefix)) out.push(id);
        }
      }
      return out;
    };
    // The reactions attached to an unsettled promise, followed by node type:
    // V8 links them through a slot-indexed edge, and walking the wrong slot
    // reads a chain of 1.
    // The captured value of a number node, or of `node[prop]`.
    const valueHelper = (
      nodeOrId: number | {id: number},
      prop?: string,
    ): number | null => {
      const node = resolveNode(nodeOrId);
      if (node == null) return null;
      if (prop == null) return numberValue(node);
      for (const e of node.references) {
        if (
          (e.type === 'property' || e.type === 'context') &&
          String(e.name_or_index) === prop
        ) {
          return numberValue(e.toNode);
        }
      }
      return null;
    };
    const promiseReactionsHelper = (
      nodeOrId: number | {id: number},
      opts?: {cap?: number},
    ) => {
      const node = resolveNode(nodeOrId);
      if (node == null) return null;
      const r = promiseReactions(node, opts?.cap);
      const isPromise = node.type === 'object' && node.name === 'Promise';
      return {
        ...r,
        state: !isPromise
          ? 'not a promise'
          : r.count > 0
            ? 'pending'
            : 'settled',
        handlers: reactionHandlers(node, 20).map(fn => ({
          id: fn.id,
          fn: fn.name || '(anonymous)',
          where: whereOf(snapshot, fn),
        })),
      };
    };

    // Derived whole-heap structures, built once per snapshot and kept by the
    // server across eval calls: an investigation that rebuilt the shortest-path
    // tree or a dominator-owner memo in every eval paid 1-3 minutes each time.
    const pathTreeHelper = () => {
      // buildPathTree memoizes per snapshot (WeakMap), so this is a lookup
      // after the first call.
      const tree = buildPathTree(snapshot);
      const indexOf = (x: number | {id: number}): number =>
        resolveNode(x)?.nodeIndex ?? -1;
      const idAt = (i: number): number | null =>
        snapshot.nodes.get(i)?.id ?? null;
      return {
        subtreeBytes: (x: number | {id: number}): number => {
          const i = indexOf(x);
          return i < 0 ? 0 : tree.subtreeBytes[i];
        },
        parent: (x: number | {id: number}): number | null => {
          const i = indexOf(x);
          return i < 0 || tree.parent[i] < 0 ? null : idAt(tree.parent[i]);
        },
        children: (
          x: number | {id: number},
          opts?: {minBytes?: number; limit?: number},
        ) => {
          const i = indexOf(x);
          if (i < 0) return [];
          const min = opts?.minBytes ?? 0;
          const out: Array<{
            id: number;
            name: string;
            edge: string;
            bytes: number;
          }> = [];
          for (let k = tree.childStart[i]; k < tree.childStart[i + 1]; k++) {
            const c = tree.children[k];
            if (tree.subtreeBytes[c] < min) continue;
            const n = snapshot.nodes.get(c);
            if (n == null) continue;
            out.push({
              id: n.id,
              name: n.name.slice(0, 80),
              edge: String(n.pathEdge?.name_or_index ?? ''),
              bytes: tree.subtreeBytes[c],
            });
          }
          out.sort((a, b) => b.bytes - a.bytes);
          return out.slice(0, opts?.limit ?? 50);
        },
        // Largest first, so roots()[0] is the root that holds the app.
        roots: (): number[] =>
          [...tree.roots]
            .sort((a, b) => tree.subtreeBytes[b] - tree.subtreeBytes[a])
            .map(idAt)
            .filter((v): v is number => v != null),
      };
    };
    const familyOfHelper = (x: number | {id: number}): string | null => {
      const node = resolveNode(x);
      return node == null
        ? null
        : cachedFamilyResolver(snapshot).familyOf(node);
    };
    const isArtifactHelper = (x: number | {id: number}): string | null => {
      const node = resolveNode(x);
      return node == null ? null : artifactFamilyOf(snapshot, node);
    };
    // The dev-cut verdict isArtifact and the dev-only labels use: reachable
    // from a GC root or a production module scope with every React DEV / Fast
    // Refresh / devtools edge cut. A dev root itself is not production.
    const prodReachable = (
      x: number | {id: number},
      opts: {path?: boolean} = {},
    ) => {
      const node = resolveNode(x);
      if (node == null) {
        throw new Error(`prodReachable: node ${JSON.stringify(x)} not found`);
      }
      const {devRoots, reached} = cachedDevReach(snapshot);
      const reachable =
        !isDevCutSink(devRoots, node.id) &&
        (reached == null || reached[node.nodeIndex] === 1);
      if (opts.path !== true) return reachable;
      const route = devRouteOf(snapshot, node);
      return {
        reachable,
        route: reachable ? route.kind : 'dev-only',
        devHop:
          route.kind !== 'production' && route.devHop != null
            ? {
                holder: route.devHop.holder.id,
                edge: route.devHop.edgeName,
                reason: route.devHop.reason,
              }
            : null,
        path: reachable ? rootPathAvoidingDev(node) : null,
      };
    };
    const pathLabelHelper = (x: number | {id: number}): string | null => {
      const node = resolveNode(x);
      return node == null ? null : pathLabelWithSource(snapshot, node);
    };
    const shapeFamilyHelper = (x: number | {id: number}): string | null => {
      const node = resolveNode(x);
      return node == null ? null : shapeFamilyOf(node);
    };

    const hookRows = (fiber: IHeapNode): FiberHookRow[] =>
      hooksOfFiber(fiber).map(h => {
        const d =
          h.queue != null ? describeQueue(h.queue, fiber, undefined, h) : null;
        return {
          index: h.index,
          statefulOrdinal: h.statefulOrdinal,
          kind: h.kind,
          memoizedState: describeValue(edgeTo(h.hook, 'memoizedState')),
          // null, not [], when nothing is queued: an empty array is truthy,
          // so `if (h.pending)` selected every hook.
          pending: d != null && d.actions.length > 0 ? d.actions : null,
          lastRenderedState: d?.lastRenderedState ?? null,
          bailout: d?.bailout ?? null,
        };
      });

    // The fiber behind a DOM node (its `__reactFiber$…` property), or the node
    // itself when it is a fiber. Hand-walking that key was the first step of
    // every React question asked of a detached element.
    const fiberOf = (x: number | {id: number}): number | null => {
      const node = resolveNode(x);
      if (node == null) return null;
      return domFiber(node)?.id ?? null;
    };
    const fiberNode = (x: number | {id: number}): IHeapNode | null => {
      const id = fiberOf(x);
      return id == null ? null : resolveNode(id);
    };
    const componentNameHelper = (x: number | {id: number}): string | null => {
      const fiber = fiberNode(x);
      return fiber == null ? null : fiberComponentName(fiber);
    };
    const hooksHelper = (x: number | {id: number}): FiberHookRow[] | null => {
      const fiber = fiberNode(x);
      return fiber == null ? null : hookRows(fiber);
    };
    // React Compiler cache slots: `updateQueue.memoCache.data[block][slot]`.
    // A slot holding a stale closure or element is how a compiled component
    // keeps a detached subtree alive (`memoCache.data[2][1]`, `[0][39]`).
    const memoCacheSlots = (
      x: number | {id: number},
      opts: {limit?: number} = {},
    ): Array<{
      block: number;
      slot: number;
      id: number;
      value: string;
    }> | null => {
      const fiber = fiberNode(x);
      if (fiber == null) return null;
      const queue = edgeTo(fiber, 'updateQueue');
      const cache = queue != null ? edgeTo(queue, 'memoCache') : null;
      const data = cache != null ? edgeTo(cache, 'data') : null;
      if (data == null) return [];
      const limit = opts.limit ?? 200;
      const out: Array<{
        block: number;
        slot: number;
        id: number;
        value: string;
      }> = [];
      for (const b of data.references) {
        if (b.type !== 'element' || typeof b.name_or_index !== 'number')
          continue;
        for (const s of b.toNode.references) {
          if (s.type !== 'element' || typeof s.name_or_index !== 'number') {
            continue;
          }
          if (out.length >= limit) return out;
          out.push({
            block: b.name_or_index,
            slot: s.name_or_index,
            id: s.toNode.id,
            value: describeValue(s.toNode),
          });
        }
      }
      return out;
    };

    // Hooks of every fiber rendering `componentName`, in list order, each with
    // its stateful ordinal and, for a stateful hook, its pending chain.
    const fiberHooks = (
      componentName: string,
      opts: {limit?: number; onlyPending?: boolean; aggregate?: boolean} = {},
    ) => {
      const out: Array<{fiber: number; hooks: FiberHookRow[]}> = [];
      // One row per (hook position, pending value), summed over every fiber:
      // the question is usually "which hook queues the same value on every
      // instance", and 72 KB of per-fiber rows was answered in Python. Folded
      // during the scan, so a component with thousands of instances never
      // holds its per-fiber rows.
      const groups = new Map<
        string,
        {
          hookIndex: number;
          statefulOrdinal: number | null;
          kind: string;
          value: string | null;
          count: number;
          fibers: number;
        }
      >();
      const fold = (hooks: FiberHookRow[]) => {
        for (const h of hooks) {
          const values = h.pending ?? [{value: null, count: 0}];
          // `fibers` counts instances, once per fiber and group.
          const counted = new Set<string>();
          for (const a of values) {
            const key = `${h.index}\u0000${a.value}`;
            const g = groups.get(key) ?? {
              hookIndex: h.index,
              statefulOrdinal: h.statefulOrdinal,
              kind: h.kind,
              value: a.value,
              count: 0,
              fibers: 0,
            };
            g.count += a.count;
            if (!counted.has(key)) {
              counted.add(key);
              g.fibers++;
            }
            groups.set(key, g);
          }
        }
      };
      // Aggregation sums over every fiber, so only an explicit limit caps it.
      const cap = opts.limit ?? (opts.aggregate ? Infinity : 20);
      let taken = 0;
      snapshot.nodes.forEach(node => {
        // memlab's IHeapNodes.forEach stops when the callback returns false.
        if (taken >= cap) return false;
        if (!isFiberNode(node) || fiberComponentName(node) !== componentName) {
          return undefined;
        }
        const hooks = hookRows(node);
        const kept = opts.onlyPending
          ? hooks.filter(h => h.pending != null)
          : hooks;
        if (opts.onlyPending && kept.length === 0) return undefined;
        taken++;
        if (opts.aggregate) {
          fold(kept);
        } else {
          out.push({fiber: node.id, hooks: kept});
        }
        return undefined;
      });
      if (!opts.aggregate) return out;
      return [...groups.values()].sort(
        (a, b) => b.count - a.count || a.hookIndex - b.hookIndex,
      );
    };

    // Fibers rendering `componentName`, by shape (`elementType`,
    // `memoizedProps`, `return`, ...), never by class name: a development
    // build's fibers can be plain `Object`, where a `FiberNode` name filter
    // returns nothing without a word.
    const fibersOf = (
      componentName: string,
      opts: {limit?: number} = {},
    ): number[] => {
      const out: number[] = [];
      const cap = opts.limit ?? 1000;
      snapshot.nodes.forEach(node => {
        if (out.length >= cap) return false;
        if (isFiberNode(node) && fiberComponentName(node) === componentName) {
          out.push(node.id);
        }
        return undefined;
      });
      return out;
    };

    // The pending update chain of one hook (`hooks(fiber)[hookIndex]`, the
    // `Hook #` of memlab_react_update_queues): its length, the self bytes of
    // its records, and how the walk ended, so a finding can quote bytes.
    const hookQueueChain = (
      x: number | {id: number},
      hookIndex: number,
      opts: {maxChain?: number} = {},
    ): {
      fiber: number;
      hookIndex: number;
      statefulOrdinal: number | null;
      kind: string;
      queue: number | null;
      length: number;
      bytes: number;
      terminated: 'cycle' | 'end' | 'cap';
    } | null => {
      const fiber = fiberNode(x);
      if (fiber == null) return null;
      const hook = hooksOfFiber(fiber)[hookIndex];
      if (hook == null) return null;
      const head = hook.queue != null ? edgeTo(hook.queue, 'pending') : null;
      const chain =
        head != null
          ? pendingChain(head, opts.maxChain ?? 100_000)
          : {length: 0, bytes: 0, terminated: 'end' as const};
      return {
        fiber: fiber.id,
        hookIndex,
        statefulOrdinal: hook.statefulOrdinal,
        kind: hook.kind,
        queue: hook.queue?.id ?? null,
        ...chain,
      };
    };

    // Arrays holding the same number of records of one shape, grouped: N
    // parses of one response kept at once read as N such arrays that share
    // no element, each retaining its own copy. No single dominator is large
    // there, so the largest-object list does not show it.
    const parallelArrays = (
      opts: {minLength?: number; limit?: number} = {},
    ): Array<{
      length: number;
      shape: string;
      arrays: Array<{id: number; holder: string; retained: number}>;
      sharedElements: number;
      retained: number;
    }> => {
      const minLength = opts.minLength ?? 100;
      const groups = new Map<
        string,
        {length: number; shape: string; nodes: IHeapNode[]}
      >();
      snapshot.nodes.forEach(node => {
        if (node.type !== 'object' || node.name !== 'Array') return;
        const elems = arrayElements(node);
        if (elems.length < minLength) return;
        const first = shapeKeyOf(elems[0]);
        if (first == null) return;
        const key = `${elems.length}\u0000${first.key}`;
        let g = groups.get(key);
        if (g == null) {
          g = {
            length: elems.length,
            shape: shapeText(elems[0].name, first.props, 80),
            nodes: [],
          };
          groups.set(key, g);
        }
        g.nodes.push(node);
      });
      const rows = [];
      for (const g of groups.values()) {
        if (g.nodes.length < 2) continue;
        const seen = new Set<number>();
        const shared = new Set<number>();
        for (const n of g.nodes) {
          for (const el of new Set(arrayElements(n).map(e => e.id))) {
            if (seen.has(el)) shared.add(el);
            else seen.add(el);
          }
        }
        const arrays = g.nodes
          .map(n => ({
            id: n.id,
            holder: pathLabelWithSource(snapshot, n),
            retained: n.retainedSize,
          }))
          .sort((a, b) => b.retained - a.retained);
        rows.push({
          length: g.length,
          shape: g.shape,
          arrays,
          sharedElements: shared.size,
          retained: arrays.reduce((sum, a) => sum + a.retained, 0),
        });
      }
      return rows
        .sort((a, b) => b.retained - a.retained)
        .slice(0, opts.limit ?? 10);
    };

    // The text of a flat, concatenated or sliced string; '' for a non-string.
    // A slice comes back as its whole parent (the snapshot records no offset).
    // The first text the snapshot cut at 1,024 chars earns one warning: its
    // `.length` is not the string's length, and equal texts are not equal
    // strings (keying base64 thumbnails on `s.length` once found "28
    // byte-identical copies" that were different images).
    let cutWarned = false;
    const stringValue = (
      nodeOrId: number | {id: number},
      opts: {maxLen?: number; slices?: 'parent' | 'marker'} = {},
    ): string => {
      const node = resolveNode(nodeOrId);
      if (node == null || !node.isString) return '';
      const flat = flattenString(
        node,
        opts.maxLen ?? 10_000,
        undefined,
        opts.slices ?? 'parent',
      );
      if (flat.cutParts > 0 && !cutWarned) {
        cutWarned = true;
        consoleOutput.push(
          `[warn] helpers.stringValue(${node.id}) returned ${formatNumber(flat.value.length)} chars of a ~${formatNumber(node.type === 'string' ? estimatedFullLength(node.name, node.self_size) : flat.value.length + flat.missingChars)}${node.type !== 'string' && flat.truncated ? '+' : ''}-char string: the snapshot keeps only the first ${formatNumber(SNAPSHOT_STRING_LIMIT)} chars of each flat string (self_size ${formatNumber(node.self_size)} B). ` +
            'The returned `.length` is not the string length, and two equal returns are not equal strings: group by text AND self_size, and say that only the first 1,024 chars are known to match.',
        );
      }
      return flat.value;
    };

    // Correctly enumerate Map/WeakMap entries and Set elements via the shared
    // index-aware backing-store walk (handles browser `internal`-typed slots
    // AND SMI-value gaps). Removes the #1 eval foot-gun: hand-rolling this
    // and silently getting 0 results by filtering on `type === 'element'`.
    // `mapEntries(id).length` used to stop at the default limit without a
    // word, so a 1,325-entry map counted as 1,000 and a size filter matched
    // nothing.
    // Per call shape, so a later, tighter cap on the same collection still warns.
    const cappedNoted = new Set<string>();
    const noteCapped = (
      helper: string,
      id: number,
      total: number,
      limit: number,
    ): void => {
      const key = `${helper}:${id}:${limit}`;
      if (total <= limit || cappedNoted.has(key)) return;
      cappedNoted.add(key);
      consoleOutput.push(
        `[warn] helpers.${helper}(${id}) returned ${formatNumber(limit)} of ${formatNumber(total)} entries (limit). ` +
          `Pass a larger limit, or use helpers.${helper === 'mapEntries' ? 'mapEntryNodes' : 'setElementNodes'}(${id}), which has none.`,
      );
    };
    const MAP_KINDS = ['Map', 'WeakMap'];
    const SET_KINDS = ['Set', 'WeakSet'];
    const resolvedNoted = new Set<string>();
    /**
     * The Map/Set a helper reads: the node itself, or the collection that owns
     * it when it is the backing store (`table`) or the hidden class
     * (`system / Map`, the shape V8 gives an object) of exactly one. A store or
     * shape used to be refused, and a hidden class named `system / Map` is
     * easily read as "a Map's internals".
     */
    const collectionOwner = (
      helper: string,
      nodeOrId: NodeRef,
      kinds: readonly string[],
      other: string,
    ): IHeapNode => {
      const id = toNodeId(nodeOrId);
      const node = snapshot.getNodeById(id);
      if (!node) throw new Error(`${helper}: node @${id} not found`);
      if (kinds.includes(node.name)) return node;
      const note = (owner: IHeapNode, via: string): IHeapNode => {
        const key = `${helper}:${id}`;
        if (!resolvedNoted.has(key)) {
          resolvedNoted.add(key);
          consoleOutput.push(
            `[note] helpers.${helper}(${id}): @${id} is the ${via} of ${owner.name} @${owner.id}; read that ${owner.name}.`,
          );
        }
        return owner;
      };
      const viaEdge = (edgeName: string): IHeapNode[] => {
        const owners: IHeapNode[] = [];
        for (const e of node.referrers) {
          if (
            String(e.name_or_index) === edgeName &&
            kinds.includes(e.fromNode.name)
          ) {
            owners.push(e.fromNode);
          }
        }
        return owners;
      };
      const tableOwner = viaEdge('table')[0];
      if (tableOwner != null)
        return note(tableOwner, 'backing store (`table`)');
      if (
        node.type === 'object shape' ||
        node.name.startsWith('system / Map')
      ) {
        const owners = viaEdge('map');
        if (owners.length === 1) return note(owners[0], 'hidden class');
        throw new Error(
          `${helper}: @${id} is a hidden class (${node.name}, ${node.type}): the shape V8 gives objects, not a ${kinds[0]}'s backing store` +
            (owners.length > 1
              ? `, shared by ${formatNumber(owners.length)} ${kinds.join('/')} objects. Pass one of them`
              : `. Pass the ${kinds[0]} itself`) +
            ` (helpers.iterByClass("${kinds[0]}")), or its \`table\`.`,
        );
      }
      throw new Error(
        `${helper}: @${id} is a ${node.name} (${node.type}), not a ${kinds.join('/')} or its backing store. ${other}`,
      );
    };
    const mapEntries = (nodeOrId: NodeRef, limit = 1000) => {
      // Guard the node type — enumerateMapEntries assumes key/value slots, so
      // running it on a Set (element/chain layout) would emit each element as
      // a lone key with value:null, which is silently misleading.
      const node = collectionOwner(
        'mapEntries',
        nodeOrId,
        MAP_KINDS,
        `For a Set use helpers.setElements(${toNodeId(nodeOrId)}); otherwise inspect with helpers.props()/get_references.`,
      );
      const all = enumerateMapEntries(node);
      noteCapped('mapEntries', node.id, all.length, limit);
      return all
        .slice(0, limit)
        .map(e =>
          withEntryNodes(
            {key: nodeBrief(e.key), value: nodeBrief(e.value)},
            e.key,
            e.value,
          ),
        );
    };
    // The node-returning twins: `.references` / `.self_size` work on what
    // they return (the brief helpers above return plain summaries), and
    // there is no default cap.
    const mapEntryNodes = (nodeOrId: NodeRef, limit = Infinity) => {
      const node = collectionOwner(
        'mapEntryNodes',
        nodeOrId,
        MAP_KINDS,
        `For a Set use helpers.setElementNodes(${toNodeId(nodeOrId)}).`,
      );
      return enumerateMapEntries(node)
        .slice(0, limit)
        .map(e => ({
          keyNode: wrapNode(e.key),
          valueNode: e.value == null ? null : wrapNode(e.value),
        }));
    };
    const refsToNodes = (refs: Iterable<NodeRef> | NodeRef): IHeapNode[] => {
      const list =
        typeof refs === 'object' &&
        refs != null &&
        Symbol.iterator in (refs as object)
          ? [...(refs as Iterable<NodeRef>)]
          : [refs as NodeRef];
      const out: IHeapNode[] = [];
      for (const r of list) {
        const n = resolveNode(r);
        if (n != null) out.push(n);
      }
      return out;
    };
    const groupByShape = (
      refs: Iterable<NodeRef> | NodeRef,
      opts: {limit?: number} = {},
    ) => {
      const groups = new Map<
        string,
        {shape: string; count: number; self_size: number; example: number}
      >();
      for (const n of refsToNodes(refs)) {
        const k = shapeKeyOf(n);
        const key = k?.key ?? `${n.type}\u0000${n.name}`;
        const g = groups.get(key);
        if (g != null) {
          g.count++;
          g.self_size += n.self_size;
        } else {
          groups.set(key, {
            shape:
              k != null
                ? shapeText(n.name, k.props, 90)
                : `${n.name} (${n.type})`,
            count: 1,
            self_size: n.self_size,
            example: n.id,
          });
        }
      }
      return [...groups.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, opts.limit ?? 20);
    };
    const holderEdgeLabel = (e: IHeapEdge): string => {
      const from = e.fromNode;
      const raw = String(e.name_or_index);
      const edge = e.type === 'element' || /^\d+$/.test(raw) ? '[]' : `.${raw}`;
      const cls =
        e.type === 'context' ? 'closure var' : from.name || `(${from.type})`;
      return `${cls}${edge}`;
    };
    const topRetainers = (
      refs: Iterable<NodeRef> | NodeRef,
      opts: {limit?: number} = {},
    ) => {
      const nodes = refsToNodes(refs);
      const pop = new Set(nodes.map(n => n.id));
      const groups = new Map<
        string,
        {holder: string; edges: number; holders: Set<number>; example: number}
      >();
      for (const n of nodes) {
        for (const e of n.referrers) {
          if (e.type === 'weak' || e.type === 'shortcut') continue;
          const from = e.fromNode;
          if (pop.has(from.id)) continue;
          if (
            from.type === 'hidden' ||
            from.type === 'synthetic' ||
            from.name.startsWith('(')
          ) {
            continue;
          }
          const label = holderEdgeLabel(e);
          const g = groups.get(label);
          if (g != null) {
            g.edges++;
            g.holders.add(e.fromNode.id);
          } else {
            groups.set(label, {
              holder: label,
              edges: 1,
              holders: new Set([e.fromNode.id]),
              example: e.fromNode.id,
            });
          }
        }
      }
      return [...groups.values()]
        .sort((a, b) => b.edges - a.edges)
        .slice(0, opts.limit ?? 15)
        .map(g => ({
          holder: g.holder,
          edges: g.edges,
          holders: g.holders.size,
          example: g.example,
        }));
    };
    const referrerChains = (
      nodeOrId: NodeRef,
      opts: {depth?: number; limit?: number} = {},
    ) => {
      const start = resolveNode(nodeOrId);
      if (start == null) return [];
      const depth = opts.depth ?? 4;
      const limit = opts.limit ?? 5;
      const chains: Array<
        Array<{id: number; name: string; type: string; edge: string}>
      > = [];
      const walk = (
        n: IHeapNode,
        chain: Array<{id: number; name: string; type: string; edge: string}>,
        seen: Set<number>,
      ): void => {
        if (chains.length >= limit) return;
        const ups = [...n.referrers].filter(
          e =>
            e.type !== 'weak' &&
            e.type !== 'shortcut' &&
            !seen.has(e.fromNode.id),
        );
        if (chain.length >= depth || ups.length === 0 || n.id <= 3) {
          chains.push(chain);
          return;
        }
        for (const e of ups) {
          if (chains.length >= limit) return;
          const from = e.fromNode;
          seen.add(from.id);
          walk(
            from,
            [
              ...chain,
              {
                id: from.id,
                name: from.name,
                type: from.type,
                edge: String(e.name_or_index),
              },
            ],
            seen,
          );
          seen.delete(from.id);
        }
      };
      walk(start, [], new Set([start.id]));
      return chains;
    };
    const edgeWalk = (nodeOrId: NodeRef, path: readonly string[]) => {
      let n: IHeapNode | null = resolveNode(nodeOrId);
      if (n == null)
        return {found: false, stopped_at: 0, missing: null, at: null};
      for (let i = 0; i < path.length; i++) {
        const name = String(path[i]);
        let next: IHeapNode | null = null;
        const here: IHeapNode = n;
        for (const e of here.references as Iterable<IHeapEdge>) {
          if (String(e.name_or_index) === name) {
            next = e.toNode;
            break;
          }
        }
        if (next == null) {
          return {found: false, stopped_at: i, missing: name, at: nodeBrief(n)};
        }
        n = next;
      }
      return {found: true, node: nodeBrief(n)};
    };
    const setElementNodes = (nodeOrId: NodeRef, limit = Infinity) => {
      const node = collectionOwner(
        'setElementNodes',
        nodeOrId,
        SET_KINDS,
        `For a Map use helpers.mapEntryNodes(${toNodeId(nodeOrId)}).`,
      );
      return enumerateSetElements(node).slice(0, limit).map(wrapNode);
    };
    const setElements = (nodeOrId: NodeRef, limit = 1000) => {
      const node = collectionOwner(
        'setElements',
        nodeOrId,
        SET_KINDS,
        `For a Map use helpers.mapEntries(${toNodeId(nodeOrId)}).`,
      );
      const all = enumerateSetElements(node);
      noteCapped('setElements', node.id, all.length, limit);
      return all.slice(0, limit).map(nodeBrief);
    };

    // Read an object's own properties as a plain object: scalars inlined,
    // object-valued props as `{ref, name, type}`. Saves the repetitive
    // `for (const e of n.references) if (e.name_or_index === X)` boilerplate.
    const describeTarget = (t: IHeapNode | null): unknown => {
      // A property whose VALUE cannot be read is still a property. Dropping
      // the key would shrink a shape — the one thing a name-reading helper
      // must never do — so the name survives with an unreadable value.
      if (t == null) return {ref: null, name: '(unreadable target)'};
      try {
        if (t.isString) return t.toStringNode()?.stringValue ?? '';
      } catch {
        return {ref: t.id, name: '(unreadable string target)'};
      }
      if (t.name === 'true') return true;
      if (t.name === 'false') return false;
      if (t.name === 'null') return null;
      if (t.name === 'undefined') return undefined;
      return {ref: t.id, name: t.name, type: t.type};
    };

    const props = (
      nodeOrId: number | {id: number},
    ): Record<string, unknown> => {
      const node = resolveNode(nodeOrId);
      // An empty object used to mean three different things — unresolvable
      // node, no property edges, and properties held under a non-`property`
      // edge type — and the caller could not tell which. Reading `{}` as "this
      // object has no fields" when it plainly does is what makes shape
      // inspection unreliable and sends people back to manual edge walks.
      if (!node) {
        return {
          __unavailable: true,
          __reason:
            'node not resolvable in the active snapshot — an id from ' +
            'another snapshot, or not a node id at all',
        };
      }
      const out: Record<string, unknown> = {};
      forEachRef(node, e => {
        if (e.type !== 'property') return;
        const name = String(e.name_or_index);
        if (name === '__proto__') return;
        out[name] = describeTarget(targetOf(e));
      });
      if (Object.keys(out).length > 0) return out;

      // Fall back to a named-edge walk. Natives, closures and some internal
      // objects carry their fields under `internal`/`shortcut`/`hidden` edges
      // rather than `property`, so the fast path legitimately finds nothing on
      // objects that visibly have state. Provenance is marked so a caller
      // cannot mistake these for real own-properties.
      let found = 0;
      forEachRef(node, e => {
        if (e.type === 'element') return;
        const name = String(e.name_or_index);
        if (name === '' || name === '__proto__' || /^\d+$/.test(name)) return;
        out[name] = describeTarget(targetOf(e));
        found++;
      });
      if (found === 0) return out;
      out.__via = 'edge-walk';
      out.__note =
        'no `property` edges on this node; these are named non-property edges ' +
        '(internal/shortcut/hidden) and are NOT own JS properties';
      return out;
    };
    // A global proxy (`Window / <url>`, `[JSGlobalProxy]`) holds no page
    // globals: they are on the object behind its `global_object` edge.
    const throughGlobalProxy = (node: IHeapNode): IHeapNode => {
      const proxy =
        (node.type === 'native' && node.name.startsWith('Window / ')) ||
        node.name.includes('[JSGlobalProxy]');
      if (!proxy) return node;
      let target: IHeapNode | null = null;
      forEachTargetRef(node, (e, t) => {
        if (String(e.name_or_index) !== 'global_object') return;
        target = t;
        return false;
      });
      return target ?? node;
    };
    const getProp = (nodeOrId: number | {id: number}, name: string) => {
      const value = props(nodeOrId)[name];
      const node = value === undefined ? resolveNode(nodeOrId) : null;
      if (node == null) return value;
      const global = throughGlobalProxy(node);
      return global === node ? value : props(global)[name];
    };
    // The main realm's global object: the `[JSGlobalObject]` with the most
    // edges (an iframe's or a worker's has fewer), else the object behind a
    // `Window / <url>` proxy, else (Node.js) the `global` object with the
    // most edges. Found once per snapshot.
    const mainGlobal = (): IHeapNode | null => {
      const scratch = getEvalScratch();
      if (scratch.__memlabMainGlobal !== undefined) {
        const id = scratch.__memlabMainGlobal as number | null;
        return id == null ? null : resolveNode(id);
      }
      let best: IHeapNode | null = null;
      let proxy: IHeapNode | null = null;
      let nodeGlobal: IHeapNode | null = null;
      snapshot.nodes.forEach((n: IHeapNode) => {
        // `object` only: a string can carry the name too (this help text).
        if (n.type === 'object' && n.name.includes('[JSGlobalObject]')) {
          if (best == null || n.edge_count > best.edge_count) best = n;
        } else if (n.type === 'object' && n.name === 'global') {
          if (nodeGlobal == null || n.edge_count > nodeGlobal.edge_count) {
            nodeGlobal = n;
          }
        } else if (
          proxy == null &&
          n.type === 'native' &&
          n.name.startsWith('Window / ')
        ) {
          proxy = n;
        }
      });
      const found: IHeapNode | null =
        best ?? (proxy != null ? throughGlobalProxy(proxy) : nodeGlobal);
      scratch.__memlabMainGlobal = found?.id ?? null;
      return found;
    };
    const globalHelper = (name?: string): IHeapNode | null => {
      const g = mainGlobal();
      if (g == null || name == null) return g;
      let hit: IHeapNode | null = null;
      let named: IHeapNode | null = null;
      forEachTargetRef(g, (e, t) => {
        if (String(e.name_or_index) !== name) return;
        if (e.type === 'property') {
          hit = t;
          return false;
        }
        // V8's own slots (`map`, …) are not page globals.
        if (e.type !== 'internal' && e.type !== 'hidden' && e.type !== 'weak') {
          named ??= t;
        }
      });
      return hit ?? named;
    };

    /**
     * Own JS properties ONLY — no `internal`/`shortcut`/`hidden` edges, no
     * `__via`/`__note` provenance keys, no fallback.
     *
     * `props()` deliberately falls back to a named-edge walk so that natives and
     * closures show their state, and marks the result. That is right for
     * INSPECTION and wrong for SHAPE MATCHING, and the failure is silent in the
     * worst direction: a shape test written as
     *   `new Set(Object.keys(helpers.props(id)))` … `s.size === 2 && s.has('element')`
     * returns ZERO matches on objects that plainly have that shape, because the
     * fallback injected `length`/`map`/`__via`/`__note`. An empty result reads as
     * "this pattern is not in the heap" and gets written up as a negative.
     *
     * Use `ownProps`/`shapeKeys` whenever the question is "what shape is this",
     * and `props` when the question is "what is in this".
     */
    // `{name: value}`, and also iterable as `[name, value]` pairs, so both
    // `Object.keys(ownProps(id))` and `for (const [k, v] of ownProps(id))`
    // work. The iterator is not enumerable: keys, JSON and saved results
    // are what they were.
    const ownProps = (
      nodeOrId: number | {id: number},
    ): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      Object.defineProperty(out, Symbol.iterator, {
        enumerable: false,
        value: function* () {
          yield* Object.entries(out);
        },
      });
      const node = resolveNode(nodeOrId);
      if (!node) return out;
      forEachRef(node, e => {
        if (e.type !== 'property') return;
        const name = String(e.name_or_index);
        if (name === '__proto__') return;
        out[name] = describeTarget(targetOf(e));
      });
      return out;
    };
    // The same own properties as `[name, node]` pairs, the first edge of
    // each name, for walking on from a property.
    const ownPropNodes = (
      nodeOrId: number | {id: number},
    ): Array<[string, unknown]> => {
      const node = resolveNode(nodeOrId);
      if (!node) return [];
      const seen = new Set<string>();
      const out: Array<[string, unknown]> = [];
      forEachRef(node, e => {
        if (e.type !== 'property') return;
        const name = String(e.name_or_index);
        if (name === '__proto__' || seen.has(name)) return;
        seen.add(name);
        const t = targetOf(e);
        out.push([name, t == null ? null : wrapNode(t)]);
      });
      return out;
    };
    const shapeKeys = (nodeOrId: number | {id: number}): Set<string> => {
      const node = resolveNode(nodeOrId);
      const out = new Set<string>();
      if (!node) return out;
      forEachRef(node, e => {
        if (e.type !== 'property') return;
        const name = String(e.name_or_index);
        if (name === '__proto__') return;
        out.add(name);
      });
      return out;
    };
    const hasShape = (
      nodeOrId: number | {id: number},
      required: readonly string[],
      opts?: {exact?: boolean; exclude?: readonly string[]},
    ): boolean => {
      const keys = shapeKeys(nodeOrId);
      for (const r of required) if (!keys.has(r)) return false;
      for (const x of opts?.exclude ?? []) if (keys.has(x)) return false;
      if (opts?.exact === true && keys.size !== required.length) return false;
      return true;
    };

    const shapeSignature = (
      nodeOrId: number | {id: number},
      opts?: {maxStringLen?: number; ignoreProps?: ReadonlySet<string>},
    ): string => {
      const node = resolveNode(nodeOrId);
      return node ? objectContentSignature(node, opts ?? {}) : '';
    };

    // Index helpers — build once per snapshot, memoized in the eval scratch
    // so a follow-up call is index-speed, not a fresh 12M-node scan. Ids are
    // only valid for the active snapshot (the scratch is keyed to it).
    const scratch = getEvalScratch();
    interface ClassTypeIndex {
      /** Class name -> node POSITIONS (nodeIndex), not ids. */
      byClass: Map<string, number[]>;
      byTypename: Map<string, number[]>;
      /** Classes checked against the id index, and what each check missed. */
      checked: Map<string, {unresolved: number; shared: number}>;
      of: IHeapSnapshot;
    }
    const buildClassTypeIndex = (): ClassTypeIndex => {
      const cached = scratch.__classTypeIndex as ClassTypeIndex | undefined;
      if (cached != null && cached.of === snapshot) return cached;
      const byClass = new Map<string, number[]>();
      const byTypename = new Map<string, number[]>();
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (node.id <= 3) return; // skip oddball/root nodes, matching the histogram/duplicate-objects tools for count parity
        // Index EVERY node type. Restricting this to `object` made the
        // helper silently return [] for closures, strings, arrays and
        // native (`blink::*`) nodes — which is most of what other tools
        // report. Measured: byClass('setComposerLinks_$0') returned [] on a
        // snapshot where a manual walk found 1,011 of them, because the
        // class is a closure; the empty result reads as "does not exist".
        // memlab_find_nodes_by_class matches any type by default and this
        // helper is documented as its indexed equivalent, so the two must
        // agree.
        let a = byClass.get(node.name);
        if (!a) {
          a = [];
          byClass.set(node.name, a);
        }
        a.push(node.nodeIndex);
        // `__typename` is a JS object property, so only object nodes can
        // carry one; skipping the edge walk for other types keeps the
        // widened index roughly as cheap as the object-only one.
        if (node.type !== 'object') return;
        forEachRef(node, e => {
          if (
            e.type !== 'property' ||
            String(e.name_or_index) !== '__typename'
          ) {
            return;
          }
          // `isString` and `toStringNode` build on the target and can throw
          // on their own — guarding only the `toNode` read leaves the two
          // accessors right after it able to abort the whole index build.
          let tn: string | null = null;
          try {
            const t = targetOf(e);
            tn =
              t != null && t.isString
                ? (t.toStringNode()?.stringValue ?? null)
                : null;
          } catch (err) {
            recordEdgeSkip('target', err);
            return;
          }
          if (tn) {
            let b = byTypename.get(tn);
            if (!b) {
              b = [];
              byTypename.set(tn, b);
            }
            b.push(node.id);
          }
          return false;
        });
      });
      const idx: ClassTypeIndex = {
        byClass,
        byTypename,
        checked: new Map(),
        of: snapshot,
      };
      scratch.__classTypeIndex = idx;
      return idx;
    };
    /**
     * The nodes of class `name`, straight from the index's positions, after
     * checking once that each one's id resolves back to it. An id the
     * snapshot's own index misses is added to the stray map, so
     * `snapshot.getNodeById` resolves it too; an id another node also
     * carries cannot be, and is counted.
     */
    const classNodes = (name: string): IHeapNode[] => {
      const index = buildClassTypeIndex();
      const nodes: IHeapNode[] = [];
      for (const at of index.byClass.get(name) ?? []) {
        const n = snapshot.nodes.get(at);
        if (n != null) nodes.push(n);
      }
      let miss = index.checked.get(name);
      if (miss == null) {
        let unresolved = 0;
        let shared = 0;
        for (const n of nodes) {
          const back = snapshot.getNodeById(n.id);
          if (back == null) {
            let strays = scratch[STRAY_IDS] as StrayIds | undefined;
            if (strays?.of !== snapshot) {
              strays = {of: snapshot, at: new Map()};
              scratch[STRAY_IDS] = strays;
            }
            if (!strays.at.has(n.id)) strays.at.set(n.id, n.nodeIndex);
            unresolved++;
          } else if (back.nodeIndex !== n.nodeIndex) {
            shared++;
          }
        }
        miss = {unresolved, shared};
        index.checked.set(name, miss);
      }
      if (miss.unresolved + miss.shared > 0) idMisses.set(name, miss);
      return nodes;
    };
    const byClass = (
      name: string,
      opts?: {type?: string; instancesOnly?: boolean},
    ): number[] => {
      return classMembers(name, opts).map(n => n.id);
    };
    const classMembers = (
      name: string,
      opts?: {type?: string; instancesOnly?: boolean},
    ): IHeapNode[] => {
      const want = opts?.type;
      const all = classNodes(name);
      const typed = want == null ? all : all.filter(n => n.type === want);
      if (opts?.instancesOnly === false) return typed;
      const instances = classInstances(typed, name);
      // Asked for closures, a lone one named like the class is the answer.
      return want === 'closure' && instances.length === 0
        ? typed.filter(n => !isCertainScaffolding(n, name))
        : instances;
    };
    const byTypename = (name: string): number[] =>
      buildClassTypeIndex().byTypename.get(name) ?? [];
    /**
     * Objects carrying ALL of `keys` as own properties — indexed.
     *
     * Shape is the only handle on a minified bundle: the interesting
     * populations have names like `St` and `_t`, so "which objects look like
     * this" is the question that actually gets asked, and it was the one query
     * with no index behind it. Every shape hypothesis therefore cost a full
     * `snapshot.nodes.forEach` with a per-node edge walk — measured at
     * `nodes_visited: 7,564,404` and 1-2 minutes on a 435 MB heap, run ~15
     * times across one sweep. Expensive enough that you stop forming
     * hypotheses, which is exactly where the novel findings are.
     *
     * The index is built once per snapshot from a single pass and memoized
     * next to the class index, so the first call pays what the hand-rolled
     * walk paid and every later one is a set intersection.
     */
    interface ShapeIndex {
      byKey: Map<string, number[]>;
    }
    const buildShapeIndex = (): ShapeIndex => {
      const cached = scratch.__shapeIndex as ShapeIndex | undefined;
      if (cached) return cached;
      const byKey = new Map<string, number[]>();
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (node.id <= 3) return;
        if (node.type !== 'object') return;
        forEachRef(node, e => {
          if (e.type !== 'property') return;
          const name = String(e.name_or_index);
          if (name === '__proto__') return;
          let a = byKey.get(name);
          if (!a) {
            a = [];
            byKey.set(name, a);
          }
          // `references` can repeat a property name (an accessor pair emits
          // getter and setter edges), and a duplicated id would make the
          // intersection below over-count.
          if (a[a.length - 1] !== node.id) a.push(node.id);
        });
      });
      const idx: ShapeIndex = {byKey};
      scratch.__shapeIndex = idx;
      return idx;
    };
    const byShape = (
      keys: readonly string[],
      opts?: {exact?: boolean; exclude?: readonly string[]},
    ): number[] => {
      if (keys.length === 0) return [];
      const idx = buildShapeIndex();
      // Intersect starting from the RAREST key, so the working set is as small
      // as possible from the first step.
      const lists = keys.map(k => idx.byKey.get(k) ?? []);
      if (lists.some(l => l.length === 0)) return [];
      lists.sort((a, b) => a.length - b.length);
      let acc = lists[0];
      for (let i = 1; i < lists.length && acc.length > 0; i++) {
        const other = new Set(lists[i]);
        acc = acc.filter(id => other.has(id));
      }
      const exclude = opts?.exclude ?? [];
      if (exclude.length === 0 && opts?.exact !== true) return acc;
      return acc.filter(id => hasShape(id, keys, opts));
    };
    /**
     * Nodes carrying an outgoing edge NAMED `name`, restricted to `edgeTypes`
     * (null means any type).
     */
    const byNamedEdge = (
      name: string,
      edgeTypes: ReadonlySet<string> | null,
    ): number[] => {
      const key = `__byNamedEdge:${
        edgeTypes == null ? '*' : [...edgeTypes].sort().join('+')
      }:${name}`;
      const cached = scratch[key] as number[] | undefined;
      if (cached) return cached;
      const index = isIndexedEdgeName(name) ? edgeNameIndex(snapshot) : null;
      if (index != null) {
        const hit = index.holders(name, edgeTypes);
        scratch[key] = hit;
        return hit;
      }
      const ids: number[] = [];
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (node.id <= 3) return; // skip oddball/root nodes for parity with other tools
        // Every node type is scanned: the edge check below is what constrains
        // the match, and closures do carry named property edges. Restricting
        // the walk to `object` hid them, the same way it hid non-object
        // classes from byClass.
        forEachRef(node, e => {
          if (edgeTypes != null && !edgeTypes.has(e.type)) return;
          if (String(e.name_or_index) !== name) return;
          ids.push(node.id);
          return false;
        });
      });
      scratch[key] = ids;
      return ids;
    };
    const WITH_PROP_DEFAULT_EDGE_TYPES: ReadonlySet<string> = new Set([
      'property',
      'context',
    ]);
    /**
     * `context` is in the default set, and that is the whole point.
     *
     * A variable captured by a closure lives on a `system / Context / scope`
     * node and is reached by a `context`-TYPED edge, not a `property` one. With
     * the old `property`-only filter, `withProp('tracedInteractions')` returned
     * `[]` for a population whose true series was 0 / 253 / 492 / 718 / 751 —
     * and `ladder_probe` then fitted that all-zero series and certified it as a
     * verified negative. A helper that answers "absent" for "present but
     * captured" is worse than one that refuses the question.
     *
     * Widening is safe for the documented `withProp(...).filter(hasShape)`
     * recipe: a scope node has no property edges, so `hasShape` drops it again.
     * Pass `{edgeTypes: ['property']}` for the strict old behaviour.
     */
    const withProp = (
      name: string,
      opts?: {edgeTypes?: readonly string[]},
    ): number[] =>
      byNamedEdge(
        name,
        opts?.edgeTypes == null
          ? WITH_PROP_DEFAULT_EDGE_TYPES
          : new Set(opts.edgeTypes),
      );
    /** Every holder of an edge named `name`, whatever the edge type. */
    const byEdgeName = (name: string): number[] => byNamedEdge(name, null);

    /**
     * EVERY holder of `name`, with its target and that target's size.
     *
     * The plural case, made the default. A name in an app is rarely held
     * once: `tracedInteractions` had three holders, and a probe that resolved
     * the name and then `break`s on the first — which is how anyone writes it
     * — measured ONE of the three and reported 1 where the population was
     * 1,206. Summing across holders is correct and is the thing nobody
     * remembers to do, so the helper returns the list and the caller has to
     * choose explicitly.
     */
    const allByEdgeName = (
      name: string,
      opts?: {edgeTypes?: readonly string[]; countEntries?: boolean},
    ): Array<{
      holder: number;
      holderName: string;
      holderType: string;
      edgeType: string;
      target: number | null;
      targetName: string | null;
      entries: number | null;
    }> => {
      const want = opts?.edgeTypes == null ? null : new Set(opts.edgeTypes);
      const countEntries = opts?.countEntries !== false;
      const out: Array<{
        holder: number;
        holderName: string;
        holderType: string;
        edgeType: string;
        target: number | null;
        targetName: string | null;
        entries: number | null;
      }> = [];
      for (const id of byNamedEdge(name, want)) {
        const holder = snapshot.getNodeById(id);
        if (holder == null) continue;
        // One row per (holder, TARGET). A holder can carry the same name on
        // more than one edge — a `property` and an `element` spelled alike —
        // and each match pushed its own row, so the `entries` the docs tell
        // callers to sum counted that container twice. Two edges of one
        // name to two DIFFERENT targets are genuinely two things and both
        // still appear; this only collapses the repeat.
        const seenTargets = new Set<number>();
        forEachRef(holder, e => {
          if (want != null && !want.has(e.type)) return;
          if (String(e.name_or_index) !== name) return;
          const target = e.toNode;
          if (target != null) {
            if (seenTargets.has(target.id)) return;
            seenTargets.add(target.id);
          }
          out.push({
            holder: id,
            holderName: holder.name,
            holderType: holder.type,
            edgeType: e.type,
            target: target?.id ?? null,
            targetName: target?.name ?? null,
            // The size of what is BEHIND the name, which is the number the
            // probe was after. Skippable, because it walks each container.
            //
            // Guarded: `entries` walks a container and can throw on one
            // malformed target, which aborted the whole helper — losing
            // every row already collected because one holder out of
            // thousands was unreadable. `null` is the value this field
            // already carries for "not counted".
            entries:
              countEntries && target != null ? safeEntryCount(target) : null,
          });
        });
      }
      return out;
    };

    const safeEntryCount = (target: IHeapNode): number | null => {
      try {
        return entries(target).length;
      } catch {
        return null;
      }
    };

    // Entries of an Array, Map, Set or object — not backing-store slots,
    // which count a Map's keys and values separately and include holes. An
    // array of numbers has no element edges, so its count was a silent 0; it
    // is now its store's capacity (see `arrayInfo`), with a note.
    let arrayLenEstimated = false;
    let arrayLenSparse = false;
    let arrayLenUnknown = false;
    const arrayLen = (nodeOrId: number | {id: number}): number | null => {
      const n = resolveNode(nodeOrId);
      if (n == null) return null;
      const count = safeEntryCount(n);
      if (count == null || n.type !== 'object' || n.name !== 'Array') {
        return count;
      }
      if (count !== 0) {
        // A dictionary (sparse) array's entries are not its length: the
        // same answer as arrayInfo, its lower bound.
        const info = describeArrayLength(snapshot, n);
        if (info?.method !== 'dictionary' || info.length == null) return count;
        if (!arrayLenSparse) {
          arrayLenSparse = true;
          consoleOutput.push(
            `[note] helpers.arrayLen(${n.id}): a dictionary (sparse) array, so the length is at least its highest visible index + 1, ${formatNumber(info.length)} (${formatNumber(count)} visible entries). helpers.arrayInfo(id) gives the bounds.`,
          );
        }
        return info.length;
      }
      const info = describeArrayLength(snapshot, n);
      if (info?.method === 'dictionary' && info.length == null) {
        // A dictionary array of numbers records no entry: its length is
        // unknown, not 0.
        if (!arrayLenUnknown) {
          arrayLenUnknown = true;
          consoleOutput.push(
            `[note] helpers.arrayLen(${n.id}): a dictionary (sparse) array with no entry holding an object (numbers are not recorded in a snapshot), so its length is unknown; returned null. helpers.arrayInfo(id) gives the bounds.`,
          );
        }
        return null;
      }
      if (info == null || info.method !== 'store-capacity') return count;
      if (!arrayLenEstimated) {
        arrayLenEstimated = true;
        consoleOutput.push(
          `[note] helpers.arrayLen(${n.id}): no element holds an object (numbers are not recorded in a snapshot), so the length is the store's capacity, ${formatNumber(info.capacity)}. helpers.arrayInfo(id) gives the bounds and how it was estimated.`,
        );
      }
      return info.length;
    };
    // How long an array is, and how that was worked out (`method`, bounds,
    // `exact`); for a Map, Set or object, its entry count.
    const arrayInfo = (nodeOrId: number | {id: number}): unknown => {
      const n = resolveNode(nodeOrId);
      if (n == null) return null;
      const info =
        n.type === 'object' && n.name === 'Array'
          ? describeArrayLength(snapshot, n)
          : null;
      if (info != null) return info;
      const count = safeEntryCount(n);
      if (n.type === 'object' && n.name === 'Array' && count === 0) {
        return {
          length: 0,
          exact: true,
          lower: 0,
          upper: 0,
          method: 'empty',
          elementsKind: null,
          note: 'No backing store: an empty array (the shared empty store is not recorded).',
        };
      }
      return {
        length: count,
        exact: count != null,
        lower: count ?? 0,
        upper: count,
        method: 'entries',
        elementsKind: null,
        note: 'Not an Array with a backing store: the count of its entries, as helpers.entries reads them.',
      };
    };

    /**
     * The GC-root path for one node, as `retainer_trace` walks it — but callable
     * from inside an eval.
     *
     * This exact `pathEdge` loop was hand-written five separate times in one
     * session, once per probe that needed to name an owner, each time with
     * slightly different truncation. Shipping it makes the traversal consistent
     * with the dedicated tool and removes the boilerplate that discourages
     * asking "who holds this?" in the middle of a larger eval.
     *
     * Root first, target last. `maxHops` bounds pathological chains.
     */
    const rootPath = (
      nodeOrId: number | {id: number},
      opts?: {
        maxHops?: number;
        collapseRepeatedEdges?: boolean;
        skipDev?: boolean;
      },
    ): Array<{
      id: number;
      name: string;
      type: string;
      edge: string | null;
      repeated?: number;
    }> => {
      // Each hop's parent: the shortest-path edge, or — with skipDev, when the
      // shortest path crosses a dev edge — the shortest PRODUCTION path's. Both
      // go through the same walk below, so the result has one shape. With no
      // production path (or the budget out) the dev path stays the answer,
      // rather than an exception that would cost the caller the whole eval.
      type Hop = {from: IHeapNode; name: string; type: string};
      let prodParent: Map<number, Hop> | null = null;
      if (opts?.skipDev) {
        const start = resolveNode(nodeOrId);
        if (start != null && shortestPathDevHop(snapshot, start) != null) {
          const prod = shortestPathAvoidingDevEdges(snapshot, start);
          if (prod.kind === 'found') {
            prodParent = new Map();
            for (let i = 1; i < prod.steps.length; i++) {
              const from = prod.steps[i - 1].node;
              const to = prod.steps[i].node;
              const name = prod.steps[i - 1].edgeName;
              // `?` rather than a guessed type when the edge cannot be
              // matched back; never mislabel a hop.
              let type = '?';
              for (const e of from.references) {
                if (
                  e.toNode.id === to.id &&
                  String(e.name_or_index) === name &&
                  e.type !== 'weak'
                ) {
                  type = e.type;
                  break;
                }
              }
              prodParent.set(to.id, {from, name, type});
            }
          }
        }
      }
      const parentOf = (node: IHeapNode): Hop | null => {
        if (prodParent != null) return prodParent.get(node.id) ?? null;
        const e = node.hasPathEdge && node.pathEdge ? node.pathEdge : null;
        return e == null
          ? null
          : {from: e.fromNode, name: String(e.name_or_index), type: e.type};
      };
      const maxHops = opts?.maxHops ?? 24;
      // Collapsing is ON by default. Inside a linked-list leak — React update
      // queues, LRU chains, intrusive `.prev` lists — every hop is the SAME
      // edge, so the whole budget is spent walking the leak instead of escaping
      // it. Measured: 114 of 120 sampled update records returned
      // `Object.next -> Object.next -> ... (18 hops, no root)`, which
      // attributes nothing and then dominates the "top root paths" histogram
      // with an artifact of the walk.
      const collapse = opts?.collapseRepeatedEdges ?? true;
      let cur = resolveNode(nodeOrId);
      const out: Array<{
        id: number;
        name: string;
        type: string;
        edge: string | null;
        repeated?: number;
      }> = [];
      const seen = new Set<number>();
      let distinctHops = 0;
      let lastEdgeKey: string | null = null;
      let runLength = 0;
      while (cur != null && distinctHops < maxHops && !seen.has(cur.id)) {
        seen.add(cur.id);
        const edge = parentOf(cur);
        const edgeStr = edge ? `${edge.name} [${edge.type}]` : null;
        // A run is the same edge name arriving at the same class — that is the
        // shape a chain makes, and it keeps two unrelated `.value` hops apart.
        const edgeKey = edgeStr == null ? null : `${cur.name}\u0000${edgeStr}`;
        if (collapse && edgeKey != null && edgeKey === lastEdgeKey) {
          runLength++;
          const prev = out[out.length - 1];
          prev.repeated = runLength + 1;
        } else {
          out.push({
            id: cur.id,
            name: cur.name,
            type: cur.type,
            edge: edgeStr,
          });
          lastEdgeKey = edgeKey;
          runLength = 0;
          // Only a DISTINCT hop spends budget; a 2,000-link chain should cost
          // one, so the remaining hops can reach the actual owner.
          distinctHops++;
        }
        if (!edge) break;
        cur = edge.from;
      }
      return out.reverse();
    };

    // The shortest root path that crosses no weak or shortcut edge, root
    // first; null when only weak references reach the node.
    const strongPath = (
      nodeOrId: number | {id: number},
      opts?: {maxNodes?: number},
    ): Array<{
      id: number;
      name: string;
      type: string;
      edge: string | null;
    }> | null => {
      const target = resolveNode(nodeOrId);
      if (target == null) return null;
      const root = snapshot.nodes.get(0);
      if (root == null) return null;
      const weak = (e: IHeapEdge) => e.type === 'weak' || e.type === 'shortcut';
      const hop = (n: IHeapNode, via: IHeapEdge | null) => ({
        id: n.id,
        name: n.name,
        type: n.type,
        edge: via == null ? null : `${String(via.name_or_index)} [${via.type}]`,
      });
      // The shortest path, when it is already strong.
      const chain: Array<{n: IHeapNode; via: IHeapEdge | null}> = [];
      const onChain = new Set<number>();
      let cur: IHeapNode | null = target;
      while (cur != null && !onChain.has(cur.id)) {
        onChain.add(cur.id);
        const e: IHeapEdge | null =
          cur.hasPathEdge && cur.pathEdge ? cur.pathEdge : null;
        chain.push({n: cur, via: e});
        if (e == null || weak(e)) break;
        cur = e.fromNode;
      }
      const last = chain[chain.length - 1];
      if (last.via == null && last.n.id === root.id) {
        return chain.reverse().map(c => hop(c.n, c.via));
      }
      // Otherwise breadth-first over strong referrers, back to the root.
      const maxNodes = opts?.maxNodes ?? 2000000;
      const toward = new Map<number, IHeapEdge>();
      const seen = new Set<number>([target.id]);
      const queue: IHeapNode[] = [target];
      for (let qi = 0; qi < queue.length; qi++) {
        const n = queue[qi];
        if (n.id === root.id) {
          const out = [hop(n, null)];
          for (
            let e = toward.get(n.id);
            e != null;
            e = toward.get(e.toNode.id)
          ) {
            out.push(hop(e.toNode, e));
          }
          return out;
        }
        if (seen.size > maxNodes) {
          throw new Error(
            `strongPath: no strong path found within ${maxNodes} nodes; pass {maxNodes} to search further`,
          );
        }
        for (const e of n.referrers) {
          if (weak(e) || seen.has(e.fromNode.id)) continue;
          seen.add(e.fromNode.id);
          toward.set(e.fromNode.id, e);
          queue.push(e.fromNode);
        }
      }
      return null;
    };

    // Dominator-deduped retained size for a SET of ids (bounded walk). Unlike
    // summing helpers.retainedSize over the ids, this does not double-count
    // bytes when one id dominates another in the set.
    const aggregateRetained = (
      ids: NodeRef[],
    ): {retained: number; exact: boolean; unresolved?: number} => {
      requireRetention('aggregateRetained');
      const out = boundedDominatorRetainedSize(
        new NumericSet(Array.from(ids, toNodeId)),
        snapshot,
      );
      // A set where NOTHING resolved is not a 0-byte population, it is a
      // mistake in the call — almost always node objects passed where ids were
      // expected, or `.map(n => n.id)` over an array that already held ids
      // (`byClass`/`byTypename`/`withProp` all return ids, not nodes). Returning
      // `{retained: 0, exact: true}` for that is a wrong answer wearing a
      // correctness flag, so refuse instead.
      if (out.resolved === 0 && out.unresolved > 0) {
        const raw = Array.from(ids as unknown as Iterable<unknown>);
        const sample = raw.slice(0, 3);
        // Report the INPUT length, not the deduped set size: a hundred
        // `undefined`s collapse to one entry, and "none of the 1 value(s)"
        // against a visibly longer array reads as a second bug.
        throw new Error(
          `aggregateRetained: none of the ${formatNumber(raw.length)} value(s) passed resolve to a heap node ` +
            `(first few: ${JSON.stringify(sample)}). It takes an array of ids or nodes. ` +
            'Note that `helpers.byClass` / `byTypename` / `withProp` already return ids, so ' +
            '`byTypename("X").map(n => n.id)` yields `[undefined, …]` — pass the array straight through.',
        );
      }
      return out.unresolved > 0
        ? {retained: out.retained, exact: out.exact, unresolved: out.unresolved}
        : {retained: out.retained, exact: out.exact};
    };

    // ---- additional traversal helpers -------------------------------
    // Each of these was hand-written inside `code` during a leak hunt,
    // several of them more than once and with small differences that made
    // results incomparable. Shipping them makes the common traversals both
    // cheaper to write and consistent with what the dedicated tools do.

    // The oddball/root filtering the tools apply internally. Hand-written
    // eval that omits it counts nodes the tools do not, so the two disagree
    // for reasons that have nothing to do with the question being asked.
    const isRealDetached = (node: unknown): boolean => {
      const n = unwrapNode(node) as IHeapNode | null;
      if (n == null || n.id <= 3) return false;
      return n.is_detached || n.name.startsWith('Detached ');
    };

    /**
     * Detached DOM elements (`Detached <div …>`, `Detached Text`), not the
     * Blink records attached to them. A per-rung count of these is the number
     * of nodes a leak strands; counting every detached node mostly counts
     * `blink::NodeRareData` and the like.
     */
    const detachedElements = (): number[] => {
      const out: number[] = [];
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (isRealDetached(node) && isDetachedElementName(node.name)) {
          out.push(node.id);
        }
      });
      return out;
    };

    /**
     * Plain objects per named shape: `{name: [props]}` -> `{name: count}`. An
     * object counts for a name when it has every listed property. Each name is
     * narrowed through the property index on its least common property, so a
     * census of several shapes is not one heap walk per name.
     */
    const countShapes = (
      shapes: Record<string, readonly string[]>,
    ): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const [name, props] of Object.entries(shapes)) {
        let narrowest: number[] | null = null;
        for (const p of props) {
          const ids = withProp(p, {edgeTypes: ['property']});
          if (narrowest == null || ids.length < narrowest.length)
            narrowest = ids;
        }
        out[name] = (narrowest ?? []).filter(id => hasShape(id, props)).length;
      }
      return out;
    };

    /**
     * String nodes whose value matches `pattern`. `prefix` narrows the scan to
     * the strings starting with it, through the same buckets as
     * `stringsWithPrefix`; without it every string is tested.
     */
    // Strings only, from the type index, and memoized per question: a
    // regex over every node was among the slowest evals of a sweep.
    const countStrings = (
      pattern: RegExp | string,
      opts?: {prefix?: string; maxLen?: number},
    ): number => {
      const source = typeof pattern === 'string' ? pattern : pattern.source;
      const flags =
        typeof pattern === 'string' ? '' : pattern.flags.replace(/[gy]/g, '');
      const scratch = getEvalScratch();
      const memo = (scratch.__memlabCountStrings ??= new Map()) as Map<
        string,
        number
      >;
      const key = `${source}\u0000${flags}\u0000${opts?.prefix ?? ''}\u0000${opts?.maxLen ?? ''}`;
      const hit = memo.get(key);
      if (hit != null) return hit;
      const re = new RegExp(source, flags);
      const maxLen = opts?.maxLen ?? Infinity;
      const ok = (node: IHeapNode | null | undefined): boolean =>
        node != null && node.name.length <= maxLen && re.test(node.name);
      let n = 0;
      if (opts?.prefix != null) {
        for (const id of stringsWithPrefix(opts.prefix)) {
          if (ok(snapshot.getNodeById(id))) n++;
        }
      } else {
        const types = buildTypeIndex();
        for (const type of ['string', 'concatenated string', 'sliced string']) {
          for (const id of types.get(type) ?? []) {
            if (ok(nodeByIdOrStray(snapshot, id))) n++;
          }
        }
      }
      memo.set(key, n);
      return n;
    };

    // A module's state in one call: its scope variables and export
    // properties, each with its size, largest retained first.
    const moduleState = (name: string, opts?: {limit?: number}) => {
      const rec = moduleRecords(snapshot).get(name);
      if (rec == null) return null;
      const row = (kind: 'scope' | 'export', key: string, node: IHeapNode) => ({
        kind,
        name: key,
        id: node.id,
        type: node.type,
        class: node.name.length > 80 ? `${node.name.slice(0, 79)}…` : node.name,
        self_size: node.self_size,
        retained_size: light ? null : retainedSize(node.id),
      });
      const rows = moduleScopeVars(rec).map(v =>
        row('scope', v.variable, v.node),
      );
      for (const holder of [rec.exports, rec.defaultExport]) {
        if (holder == null) continue;
        holder.forEachReference((e: IHeapEdge) => {
          if (e.type !== 'property') return;
          const key = String(e.name_or_index);
          if (key === '__proto__') return;
          rows.push(row('export', key, e.toNode));
        });
      }
      rows.sort((a, b) => (b.retained_size ?? 0) - (a.retained_size ?? 0));
      return rows.slice(0, opts?.limit ?? 50);
    };

    // What mounted instances of a component render, a fiber and its
    // alternate once.
    const fiberText = (
      componentName: string,
      opts: {limit?: number; maxLen?: number} = {},
    ): Array<{fiber: number; text: string}> => {
      const limit = opts.limit ?? 20;
      const maxLen = opts.maxLen ?? 300;
      const out: Array<{fiber: number; text: string}> = [];
      const seen = new Set<number>();
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (out.length >= limit) return false;
        if (!isFiberNode(node) || fiberComponentName(node) !== componentName) {
          return undefined;
        }
        const alt = edgeTo(node, 'alternate');
        const pair = alt != null ? Math.min(alt.id, node.id) : node.id;
        if (seen.has(pair)) return undefined;
        seen.add(pair);
        out.push({
          fiber: node.id,
          text: fiberSubtreeText(node).slice(0, maxLen),
        });
        return undefined;
      });
      return out;
    };

    /**
     * The scope object a closure captured, or null if it captured nothing.
     *
     * Exists because the hand-written version is wrong in a way that returns a
     * clean zero: the hop is an `internal` edge NAMED `context`, not a
     * `context`-TYPED edge (that type only appears on the edges INSIDE the
     * scope). Filtering on `e.type === 'context'` matches nothing on any heap.
     */
    const contextOf = (nodeOrId: number | {id: number}): unknown => {
      const n = resolveNode(nodeOrId);
      if (n == null) return null;
      for (const e of n.references) {
        if (String(e.name_or_index) === 'context' && e.type === 'internal') {
          return wrapNode(e.toNode);
        }
      }
      return null;
    };

    // A scope's variables, read from a context or through a closure over it.
    const ctxVars = (nodeOrId: number | {id: number}) => {
      let n = resolveNode(nodeOrId);
      if (n != null && n.type === 'closure') {
        const c = contextOf(n) as {id: number} | null;
        n = c == null ? null : resolveNode(c.id);
      }
      if (n == null) return null;
      const out: Record<string, ReturnType<typeof nodeBrief>> = {};
      for (const e of n.references) {
        if (e.type !== 'context') continue;
        const k = String(e.name_or_index);
        if (!(k in out)) out[k] = nodeBrief(e.toNode);
      }
      return out;
    };

    // The holder one hop up on the node's shortest path to the roots, else
    // its first other referrer; weak edges skipped unless `skipWeak: false`.
    const firstRetainer = (
      nodeOrId: number | {id: number},
      opts: {skipWeak?: boolean; skipInternal?: boolean} = {},
    ) => {
      const n = resolveNode(nodeOrId);
      if (n == null) return null;
      const skipWeak = opts.skipWeak ?? true;
      const ok = (e: IHeapEdge) =>
        !(skipWeak && (e.type === 'weak' || e.type === 'shortcut')) &&
        !(opts.skipInternal === true && e.type === 'internal');
      let pick: IHeapEdge | null =
        n.pathEdge != null && ok(n.pathEdge) ? n.pathEdge : null;
      if (pick == null) {
        for (const e of n.referrers) {
          if (ok(e)) {
            pick = e;
            break;
          }
        }
      }
      return pick == null
        ? null
        : {
            edge: String(pick.name_or_index),
            edgeType: pick.type,
            holder: nodeBrief(pick.fromNode),
          };
    };

    /**
     * Closures that captured a variable of a given NAME, indexed.
     *
     * The reverse of `contextOf`, and the question a retention hunt actually
     * asks: not "what did this closure capture" but "who is still holding
     * `cache`". Answering it by hand needs two hops with two different edge
     * rules — an `internal` edge named `context` from the closure, then
     * `context`-TYPED edges inside the scope — and getting either wrong returns
     * a clean, convincing zero.
     *
     * One pass builds both directions; later calls are map lookups.
     */
    interface ContextSlotIndex {
      /** slot name -> ids of the Context objects holding that slot. */
      bySlot: Map<string, number[]>;
      /** Context id -> ids of the closures whose scope it is. */
      closuresOf: Map<number, number[]>;
      /** Context id -> id of its enclosing Context, for scope-chain walks. */
      previousOf: Map<number, number>;
      /**
       * `previousOf` inverted, built on first `chain: true` use and kept.
       *
       * Rebuilding it per call made the chain path O(contexts) every time
       * while the helper advertised map lookups — on a heap with hundreds of
       * thousands of scopes that is the whole cost of the question.
       */
      childrenOf?: Map<number, number[]>;
    }
    const buildContextSlotIndex = (): ContextSlotIndex => {
      const cached = scratch.__contextSlotIndex as ContextSlotIndex | undefined;
      if (cached) return cached;
      const bySlot = new Map<string, number[]>();
      const closuresOf = new Map<number, number[]>();
      const previousOf = new Map<number, number>();
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (node.id <= 3) return;
        // The two halves of this pass are disjoint BY CONSTRUCTION, which is
        // why the closure branch returns early: V8 puts captured variables on
        // the `system / Context` object, never on the closure itself, so a
        // closure node carries no `context`-TYPED edge to index. Walking its
        // references a second time would cost a full extra pass over the most
        // numerous node type in the heap to find nothing.
        if (node.type === 'closure') {
          forEachTargetRef(node, (e, target) => {
            if (e.type !== 'internal') return;
            if (String(e.name_or_index) !== 'context') return;
            const ctx = target.id;
            let a = closuresOf.get(ctx);
            if (!a) {
              a = [];
              closuresOf.set(ctx, a);
            }
            a.push(node.id);
            return false;
          });
          return;
        }
        // Per-NODE, not per-adjacent-pair. A `previous` edge between two
        // edges of the same slot name breaks adjacency, so the last-element
        // check pushed one Context twice — inflating `scopes` in the census
        // and returning duplicate ids from `byContextSlot`.
        const slotsHere = new Set<string>();
        forEachTargetRef(node, (e, target) => {
          if (e.type !== 'context') return;
          const name = String(e.name_or_index);
          // `previous` is the scope-chain link, not a captured variable; it
          // would otherwise be the most common "captured name" on every heap.
          if (name === 'previous') {
            previousOf.set(node.id, target.id);
            return;
          }
          if (slotsHere.has(name)) return;
          slotsHere.add(name);
          let a = bySlot.get(name);
          if (!a) {
            a = [];
            bySlot.set(name, a);
          }
          a.push(node.id);
        });
      });
      const idx: ContextSlotIndex = {bySlot, closuresOf, previousOf};
      scratch.__contextSlotIndex = idx;
      return idx;
    };
    const byContextSlot = (
      name: string,
      opts?: {returns?: 'closures' | 'scopes'; chain?: boolean},
    ): number[] => {
      const idx = buildContextSlotIndex();
      const direct = idx.bySlot.get(name) ?? [];
      if (direct.length === 0) return [];
      const scopes = new Set(direct);
      if (opts?.chain === true) {
        // A variable declared in an outer function is captured THROUGH the
        // scope chain, so a closure that holds it has an inner Context whose
        // `previous` reaches the declaring one. Without this the obvious
        // question — "which callbacks still hold `cache`" — under-reports.
        let childrenOf = idx.childrenOf;
        if (childrenOf == null) {
          childrenOf = new Map<number, number[]>();
          for (const [child, parent] of idx.previousOf) {
            let a = childrenOf.get(parent);
            if (!a) {
              a = [];
              childrenOf.set(parent, a);
            }
            a.push(child);
          }
          idx.childrenOf = childrenOf;
        }
        const queue = [...direct];
        while (queue.length > 0) {
          const cur = queue.pop() as number;
          for (const child of childrenOf.get(cur) ?? []) {
            if (scopes.has(child)) continue;
            scopes.add(child);
            queue.push(child);
          }
        }
      }
      if (opts?.returns === 'scopes') return [...scopes];
      const out: number[] = [];
      for (const scope of scopes) {
        for (const id of idx.closuresOf.get(scope) ?? []) out.push(id);
      }
      return out;
    };
    /**
     * The scopes holding a closure variable called `name`.
     *
     * Same index as `byContextSlot`, under the name an app author reaches for:
     * "closure variable", not "context slot". `byContextSlot` defaults to
     * returning the CLOSURES, which is the retention question; when the
     * question is "how many of these are there", the scopes are the
     * population, so that is the default here.
     */
    const byContextVar = (
      name: string,
      opts?: {returns?: 'closures' | 'scopes'; chain?: boolean},
    ): number[] =>
      byContextSlot(name, {
        returns: opts?.returns ?? 'scopes',
        chain: opts?.chain,
      });
    /** Every variable name captured in this heap, by how many scopes hold it. */
    const contextSlotCensus = (opts?: {
      minCount?: number;
      limit?: number;
    }): Array<{slot: string; scopes: number; closures: number}> => {
      const idx = buildContextSlotIndex();
      const rows: Array<{slot: string; scopes: number; closures: number}> = [];
      for (const [slot, scopeIds] of idx.bySlot) {
        if (scopeIds.length < (opts?.minCount ?? 2)) continue;
        let closures = 0;
        for (const s of scopeIds)
          closures += (idx.closuresOf.get(s) ?? []).length;
        rows.push({slot, scopes: scopeIds.length, closures});
      }
      rows.sort((a, b) => b.scopes - a.scopes);
      return rows.slice(0, opts?.limit ?? 50);
    };

    /**
     * Every closure class, with how many of them captured a scope.
     *
     * A per-name count alone does not separate "1,000 copies of a function" from
     * "1,000 copies each pinning a distinct scope", and only the second is a
     * retention story. Cached, since it is a full pass.
     */
    const closureCensus = (opts?: {
      minCount?: number;
      pattern?: string;
    }): Array<{name: string; count: number; withScope: number}> => {
      const key = '__closureCensus';
      let all = scratch[key] as
        Array<{name: string; count: number; withScope: number}> | undefined;
      if (!all) {
        const acc = new Map<string, {count: number; withScope: number}>();
        snapshot.nodes.forEach((node: IHeapNode) => {
          if (node.id <= 3 || node.type !== 'closure') return;
          let rec = acc.get(node.name);
          if (!rec) {
            rec = {count: 0, withScope: 0};
            acc.set(node.name, rec);
          }
          rec.count++;
          const r = rec;
          forEachRef(node, e => {
            if (
              String(e.name_or_index) === 'context' &&
              e.type === 'internal'
            ) {
              r.withScope++;
              return false;
            }
          });
        });
        all = [...acc.entries()]
          .map(([name, r]) => ({name, ...r}))
          .sort((a, b) => b.count - a.count);
        scratch[key] = all;
      }
      const minCount = opts?.minCount ?? 1;
      const re =
        opts?.pattern != null ? makeNamePatternTest(opts.pattern) : null;
      return all.filter(r => r.count >= minCount && (re == null || re(r.name)));
    };

    /**
     * Objects shaped like an event-listener record — carrying BOTH a
     * callback-ish and a context-ish property.
     *
     * This walk gets rewritten by hand almost every round, slightly differently
     * each time, which makes two rounds' numbers incomparable for reasons that
     * have nothing to do with the app. `callbackNamed` narrows to records whose
     * callback is a specific closure class, which is the form the question is
     * actually asked in ("how many `subscribe_$0` records are held?").
     */
    const listenerRecords = (
      filter?:
        string | {callbackName?: string; emitterClass?: string; event?: string},
    ): Array<{
      id: number;
      callback: string;
      context: string;
      event?: string;
      emitter?: string;
    }> => {
      const f = typeof filter === 'string' ? {callbackName: filter} : filter;
      const callbackNamed = f?.callbackName;
      const key = '__listenerRecords';
      let all = scratch[key] as
        Array<{id: number; callback: string; context: string}> | undefined;
      if (!all) {
        const found: Array<{id: number; callback: string; context: string}> =
          [];
        snapshot.nodes.forEach((node: IHeapNode) => {
          if (node.id <= 3 || node.type !== 'object') return;
          // A holder rather than two `let`s: the assignments happen inside a
          // callback, so TypeScript narrows the outer bindings back to `null`
          // afterwards and the reads below become `never`.
          const pair: {cb: IHeapNode | null; ctx: IHeapNode | null} = {
            cb: null,
            ctx: null,
          };
          forEachTargetRef(node, (e, target) => {
            if (e.type !== 'property') return;
            const p = String(e.name_or_index);
            if (pair.cb == null && LISTENER_CALLBACK_PROPS.has(p)) {
              pair.cb = target;
            } else if (pair.ctx == null && LISTENER_CONTEXT_PROPS.has(p)) {
              pair.ctx = target;
            }
            if (pair.cb != null && pair.ctx != null) return false;
          });
          if (pair.cb != null && pair.ctx != null) {
            found.push({
              id: node.id,
              callback: pair.cb.name,
              context: pair.ctx.name,
            });
          }
        });
        all = found;
        scratch[key] = all;
      }
      const byCallback =
        callbackNamed == null
          ? all
          : all.filter(r => r.callback === callbackNamed);
      if (f?.emitterClass == null && f?.event == null) return byCallback;
      // Event and emitter are read per record, only when asked for: the
      // record sits in an Array under an event-name property of a registry,
      // which hangs off the emitter.
      return byCallback.flatMap(r => {
        const rec = snapshot.getNodeById(r.id);
        // Every record -> array -> registry chain, not the first referrer at
        // each step: a record held by two registries must match a filter on
        // either. The event is the array's property edge (an element edge is
        // an index, not an event name); the emitter is whatever holds the registry by property,
        // other than an Array, and stays unknown when nothing does.
        const chains: Array<{event: string; emitter: string | undefined}> = [];
        for (const ae of rec?.referrers ?? []) {
          if (ae.type !== 'element') continue;
          for (const ee of ae.fromNode.referrers) {
            if (ee.type !== 'property') continue;
            const name = String(ee.name_or_index);
            const registry = ee.fromNode;
            let held = false;
            for (const he of registry.referrers) {
              if (
                he.type !== 'property' ||
                he.fromNode.id === registry.id ||
                he.fromNode.name === 'Array'
              ) {
                continue;
              }
              held = true;
              chains.push({event: name, emitter: he.fromNode.name});
            }
            if (!held) chains.push({event: name, emitter: undefined});
          }
        }
        // One entry per record, carrying the first chain (in referrer order)
        // that matches the filter.
        const hit = chains.find(
          c =>
            (f.event == null || c.event === f.event) &&
            (f.emitterClass == null || c.emitter === f.emitterClass),
        );
        if (hit == null) return [];
        return [
          hit.emitter != null
            ? {...r, event: hit.event, emitter: hit.emitter}
            : {...r, event: hit.event},
        ];
      });
    };

    /**
     * Detached nodes whose CLASS NAME contains `needle`.
     *
     * Note what this cannot do, because the reflexive attempt returns a clean
     * zero: a detached node's `name` is its element or Blink class — `Detached
     * EventListener`, `Detached blink::RegisteredEventListener`, `Detached
     * HTMLDivElement` — and never a `data-testid`. Measured on a real capture:
     * 908 detached nodes, whose top names were `Detached EventListener` (148),
     * `Detached blink::RegisteredEventListener` (148) and `Detached
     * V8EventListener` (146). Filtering these for an app-level testid matches
     * nothing on any heap. For "which UI element leaked", go through the
     * retainer path (`memlab_detached_dom` groups by nearest non-detached
     * dominator) rather than the node name.
     */
    // `needle` is optional: with no argument this returns EVERY detached node,
    // which is the obvious first call and used to throw
    // `Cannot read properties of undefined (reading 'toLowerCase')` — a crash
    // that, inside `memlab_replicate`, surfaced only after six snapshot loads
    // as "a rung produced no number".
    const detachedNamed = (needle = ''): Array<{id: number; name: string}> => {
      const lowered = String(needle ?? '').toLowerCase();
      const out: Array<{id: number; name: string}> = [];
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (node.id <= 3) return;
        if (!node.is_detached && !node.name.startsWith('Detached ')) return;
        if (!node.name.toLowerCase().includes(lowered)) return;
        out.push({id: node.id, name: node.name});
      });
      return out;
    };

    // Cached type -> ids index, mirroring the class index above, so a
    // second pass over "every closure" does not re-walk the heap.
    const buildTypeIndex = (): Map<string, number[]> => {
      const cached = scratch.__typeIndex as Map<string, number[]> | undefined;
      if (cached) return cached;
      const byType = new Map<string, number[]>();
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (node.id <= 3) return;
        let a = byType.get(node.type);
        if (!a) {
          a = [];
          byType.set(node.type, a);
        }
        a.push(node.id);
      });
      scratch.__typeIndex = byType;
      return byType;
    };

    const nodesFromIds = (ids: number[]): IHeapNode[] => {
      const out: IHeapNode[] = [];
      for (const id of ids) {
        const n = nodeByIdOrStray(snapshot, id);
        if (n) out.push(n);
      }
      return out;
    };
    // Node objects from the index's positions, so a node whose id another
    // node shares is still returned as itself.
    const iterByClass = (
      name: string,
      opts?: {type?: string; instancesOnly?: boolean},
    ) => classMembers(name, opts).map(wrapNode);
    const nodesByClass = iterByClass;
    const iterByType = (type: string) =>
      nodesFromIds(buildTypeIndex().get(type) ?? []).map(wrapNode);

    // One-pass class histogram, cached, optionally filtered. `byClass`
    // answers "where are the X"; this answers "what is in here at all",
    // which otherwise means a full manual walk every time.
    /** Cap a class name so one row cannot consume a whole result budget. */
    const truncateClassName = (name: string): string => {
      const max = getSessionConfig().maxNameLength ?? MAX_CLASS_NAME_CHARS;
      return name.length <= max
        ? name
        : `${name.slice(0, max)}… (+${formatNumber(name.length - max)} more chars)`;
    };
    const classCounts = (opts?: {
      pattern?: string;
      type?: string;
      minCount?: number;
      baseline?: string;
      minDelta?: number;
    }): Array<{
      name: string;
      type: string;
      count: number;
      selfSize: number;
      baselineCount?: number;
      delta?: number;
    }> => {
      const cacheKey = '__classCounts';
      let all = scratch[cacheKey] as
        | Array<{
            name: string;
            type: string;
            count: number;
            selfSize: number;
          }>
        | undefined;
      if (!all) {
        const acc = new Map<
          string,
          {name: string; type: string; count: number; selfSize: number}
        >();
        snapshot.nodes.forEach((node: IHeapNode) => {
          if (node.id <= 3) return;
          const key = `${node.type}::${node.name}`;
          const e = acc.get(key);
          if (e) {
            e.count++;
            e.selfSize += node.self_size;
          } else {
            acc.set(key, {
              // A growing STRING class carries its whole content as its class
              // name, and this helper returns rows rather than rendering a
              // table, so nothing downstream trims it. One measured
              // `classCounts({pattern})` call returned entries so large that
              // not a single one fit in the 51,200-byte result budget and the
              // value came back EMPTY — the same unbounded-name defect the
              // table renderers already guard against, surfacing on the helper
              // path instead. The full string stays reachable through
              // memlab_get_string on any instance.
              name: truncateClassName(node.name),
              type: node.type,
              count: 1,
              selfSize: node.self_size,
            });
          }
        });
        all = [...acc.values()].sort((a, b) => b.count - a.count);
        scratch[cacheKey] = all;
      }
      const matches = makeNamePatternTest(opts?.pattern);
      const minCount = opts?.minCount ?? 1;
      const kept = all.filter(
        r =>
          r.count >= minCount &&
          (opts?.type == null || r.type === opts.type) &&
          matches(r.name),
      );
      if (opts?.baseline == null) return kept;
      // Growth against another resident snapshot, filtered here rather than
      // by shipping two whole histograms back to diff client-side.
      const base = getSnapshotByHandle(opts.baseline);
      if (base == null) {
        throw new Error(
          `classCounts: baseline "${opts.baseline}" is not a resident snapshot handle (memlab_snapshots lists them).`,
        );
      }
      const baseCounts = baselineClassCounts(base, truncateClassName);
      const minDelta = opts.minDelta ?? 1;
      return kept
        .map(r => {
          const baselineCount = baseCounts.get(`${r.type}::${r.name}`) ?? 0;
          return {...r, baselineCount, delta: r.count - baselineCount};
        })
        .filter(r => r.delta >= minDelta)
        .sort((a, b) => b.delta - a.delta);
    };

    // Walk a dotted path of edges, reporting WHERE it stopped.
    //
    // The one-level-off mistake is the most common way an eval produces a
    // clean-looking wrong answer: a probe tested `_PSD` on an LRU wrapper when
    // the field lived on `wrapper.value`, got 0 across 300 samples, and the
    // zero was reported before the level was rechecked. `edgeTarget` chained by
    // hand hides that, because a null halfway looks the same as a null at the
    // end.
    const derefPath = (nodeOrId: unknown, path: string): unknown => {
      let cur =
        typeof nodeOrId === 'number'
          ? snapshot.getNodeById(nodeOrId)
          : (unwrapNode(nodeOrId) as IHeapNode | null);
      if (cur == null) return {found: false, stoppedAt: '(start)', node: null};
      const parts = path.split('.').filter(Boolean);
      const walked: string[] = [];
      for (const part of parts) {
        let next: IHeapNode | null = null;
        const node: IHeapNode = cur;
        for (const e of node.references) {
          if (e.type === 'hidden') continue;
          if (String(e.name_or_index) === part) {
            next = e.toNode;
            break;
          }
        }
        if (next == null) {
          return {
            found: false,
            stoppedAt: walked.length > 0 ? walked.join('.') : '(start)',
            missingEdge: part,
            node: null,
            available: [...node.references]
              .filter(e => e.type === 'property')
              .slice(0, 20)
              .map(e => String(e.name_or_index)),
          };
        }
        walked.push(part);
        cur = next;
      }
      return {found: true, stoppedAt: walked.join('.'), node: wrapNode(cur)};
    };

    // `helpers.walk(id, 'a.b[0].c')`: derefPath for a path given as text or
    // as an array of edge names, with `[n]` for an element edge. It never
    // throws on a missing hop: a chained `edgeTarget(...)` that met a null
    // halfway failed the whole eval with "Cannot read properties of null".
    const walkPath = (
      nodeOrId: unknown,
      route: string | ReadonlyArray<string | number>,
    ): WalkPathResult => {
      const start =
        typeof nodeOrId === 'number'
          ? snapshot.getNodeById(nodeOrId)
          : (unwrapNode(nodeOrId) as IHeapNode | null);
      if (start == null) {
        return {
          found: false,
          id: null,
          node: null,
          at: null,
          stoppedAt: '(start)',
          missingEdge: null,
          available: [],
        };
      }
      const hops = walkHops(route);
      const walked: string[] = [];
      let cur: IHeapNode = start;
      for (const hop of hops) {
        const next = followHop(cur, hop);
        if (next == null) {
          return {
            found: false,
            id: null,
            node: null,
            at: cur.id,
            stoppedAt: walked.length > 0 ? walked.join('') : '(start)',
            missingEdge: hop.text,
            available: edgeNamesOf(cur),
          };
        }
        walked.push(
          walked.length > 0 && !hop.element ? `.${hop.text}` : hop.text,
        );
        cur = next;
      }
      return {
        found: true,
        id: cur.id,
        node: wrapNode(cur),
        at: cur.id,
        stoppedAt: walked.join(''),
        missingEdge: null,
        available: [],
      };
    };

    // "Is there anything matching this within N hops?" — answers the question
    // derefPath needs you to already know the answer to.
    const findWithin = (
      nodeOrId: unknown,
      edgeName: string,
      opts?: {maxDepth?: number},
    ): unknown => {
      const start =
        typeof nodeOrId === 'number'
          ? snapshot.getNodeById(nodeOrId)
          : (unwrapNode(nodeOrId) as IHeapNode | null);
      if (start == null) return [];
      const maxDepth = Math.max(1, Math.min(opts?.maxDepth ?? 3, 6));
      const seen = new Set<number>([start.id]);
      const hits: Array<{path: string; id: number; name: string}> = [];
      const queue: Array<{node: IHeapNode; path: string; depth: number}> = [
        {node: start, path: '', depth: 0},
      ];
      while (queue.length > 0 && hits.length < 25) {
        const item = queue.shift();
        if (!item) break;
        for (const e of item.node.references) {
          if (e.type === 'hidden') continue;
          const name = String(e.name_or_index);
          const path = item.path ? `${item.path}.${name}` : name;
          if (name === edgeName) {
            hits.push({path, id: e.toNode.id, name: e.toNode.name});
            if (hits.length >= 25) break;
          }
          if (item.depth + 1 < maxDepth && !seen.has(e.toNode.id)) {
            seen.add(e.toNode.id);
            queue.push({node: e.toNode, path, depth: item.depth + 1});
          }
        }
      }
      return hits;
    };

    // The node behind a named edge. Written from scratch in four separate
    // evals because `props()` returns {ref,name,type} wrappers, which are
    // awkward exactly when the node itself is what you need.
    // `{strict: true}` throws instead of returning null, naming the edges
    // that ARE there, so a wrong guess fails at the hop that was wrong.
    const edgeTarget = (
      nodeOrId: unknown,
      edgeName: string,
      opts?: {strict?: boolean},
    ): unknown => {
      const n =
        typeof nodeOrId === 'number'
          ? snapshot.getNodeById(nodeOrId)
          : (unwrapNode(nodeOrId) as IHeapNode | null);
      if (n == null) {
        if (opts?.strict === true) {
          throw new Error(
            `helpers.edgeTarget: no node ${typeof nodeOrId === 'number' ? `@${nodeOrId}` : String(nodeOrId)} in this snapshot.`,
          );
        }
        return null;
      }
      for (const e of n.references) {
        if (e.type === 'hidden') continue;
        if (String(e.name_or_index) !== edgeName) continue;
        // Strict never answers null: an edge to a synthetic root returns
        // that root, as `walk` does.
        if (e.toNode.id > 3 || opts?.strict === true) {
          return wrapNode(e.toNode);
        }
        return null;
      }
      if (opts?.strict === true) {
        const names = edgeNamesOf(n);
        throw new Error(
          `helpers.edgeTarget: @${n.id} (${n.name || n.type}) has no edge "${edgeName}". ` +
            (names.length > 0
              ? `Its edges: ${names.join(', ')}.`
              : 'It has no named edges.') +
            ' `helpers.walk(id, "a.b.c")` follows a path without throwing and says where it stopped.',
        );
      }
      return null;
    };

    // Walk a repeated linked structure and say HOW it ended.
    //
    // Hand-written versions of this loop are the single most reliable way to
    // publish a wrong number from an eval. React's `queue.pending` is CIRCULAR,
    // so `while (next && next.id !== start)` with a `hops < 800` guard reported
    // `longestNextChain: 800` — the cap, presented as a measurement. The true
    // length was 2,066, and nothing in the output distinguished "the list ended"
    // from "I stopped counting". The discriminator is the point of this helper:
    // `terminated: 'cap'` means the number is a floor, not a length.
    const walkChain = (
      startOrNode: unknown,
      edgeName: string,
      opts?: {maxHops?: number; collectIds?: boolean},
    ): {
      length: number;
      terminated: 'cycle' | 'end' | 'cap';
      truncated: boolean;
      ids?: number[];
    } => {
      const maxHops = Math.max(1, opts?.maxHops ?? 100000);
      const start =
        typeof startOrNode === 'number'
          ? snapshot.getNodeById(startOrNode)
          : (unwrapNode(startOrNode) as IHeapNode | null);
      if (start == null) {
        throw new Error(`walkChain: start node not found`);
      }
      const seen = new Set<number>();
      const ids: number[] = [];
      let cur: IHeapNode | null = start;
      let terminated: 'cycle' | 'end' | 'cap' = 'end';
      while (cur != null) {
        if (seen.has(cur.id)) {
          terminated = 'cycle';
          break;
        }
        if (seen.size >= maxHops) {
          terminated = 'cap';
          break;
        }
        seen.add(cur.id);
        if (opts?.collectIds) ids.push(cur.id);
        let nextNode: IHeapNode | null = null;
        for (const e of cur.references) {
          if (String(e.name_or_index) !== edgeName) continue;
          nextNode = e.toNode.id > 3 ? e.toNode : null;
          break;
        }
        cur = nextNode;
      }
      return {
        length: seen.size,
        terminated,
        truncated: terminated === 'cap',
        ...(opts?.collectIds ? {ids} : {}),
      };
    };

    // Generic container walk. `mapEntries` / `setElements` cover Map and
    // Set; WeakMap tables and plain arrays needed a manual `references`
    // walk with hole filtering every time.
    const entries = (
      nodeOrId: unknown,
      opts: {limit?: number; keyPattern?: string} = {},
    ): Array<{key: unknown; value: unknown}> => {
      const all = allEntries(nodeOrId);
      const test =
        opts.keyPattern != null ? makeNamePatternTest(opts.keyPattern) : null;
      const kept =
        test == null
          ? all
          : all.filter(e => {
              const k = e.key as {name?: unknown} | string | number | null;
              const text =
                k != null && typeof k === 'object'
                  ? k.name == null
                    ? ''
                    : String(k.name)
                  : String(k);
              return test(text);
            });
      return opts.limit != null ? kept.slice(0, opts.limit) : kept;
    };
    const allEntries = (
      nodeOrId: unknown,
    ): Array<{key: unknown; value: unknown}> => {
      const n =
        typeof nodeOrId === 'number'
          ? snapshot.getNodeById(nodeOrId)
          : (unwrapNode(nodeOrId) as IHeapNode | null);
      if (n == null) return [];
      if (n.name === 'Map' || n.name === 'WeakMap') {
        return enumerateMapEntries(n).map(e =>
          withEntryNodes(
            {
              key: wrapNode(e.key),
              value: e.value == null ? null : wrapNode(e.value),
            },
            e.key,
            e.value,
          ),
        );
      }
      if (n.name === 'Set' || n.name === 'WeakSet') {
        return enumerateSetElements(n).map(el => ({
          key: null,
          value: wrapNode(el),
        }));
      }
      const out: Array<{key: unknown; value: unknown}> = [];
      for (const e of n.references) {
        if (e.type === 'hidden') continue;
        const name = String(e.name_or_index);
        if (name === '__proto__') continue;
        // V8 hangs the hidden class off an internal edge literally named
        // `map`; dropping it unconditionally also dropped a real property
        // named `map` (a config object with a `.map` field), which then
        // read as "the object does not have one".
        if (name === 'map' && e.type !== 'property') continue;
        if (e.type === 'element') {
          out.push({
            key: Number(e.name_or_index),
            value: wrapNode(e.toNode),
          });
        } else if (name === 'elements' && e.type === 'internal') {
          for (const el of e.toNode.references) {
            if (el.type !== 'element') continue;
            out.push({
              key: Number(el.name_or_index),
              value: wrapNode(el.toNode),
            });
          }
        } else if (e.type === 'property') {
          out.push({key: name, value: wrapNode(e.toNode)});
        }
      }
      return out;
    };

    // What does this node actually own? The question behind
    // memlab_dominator_attribution, exposed for ad-hoc populations.
    const dominates = (
      id: number,
      opts?: {population?: (node: unknown) => boolean; limit?: number},
    ): {
      count: number;
      selfSize: number;
      ids: number[];
      truncated: boolean;
    } => {
      requireRetention('dominates');
      const limit = opts?.limit ?? 1000;
      const pop = opts?.population;
      let count = 0;
      let selfSize = 0;
      const ids: number[] = [];
      let truncated = false;
      snapshot.nodes.forEach((node: IHeapNode) => {
        if (node.id <= 3 || node.id === id) return;
        if (pop != null && !pop(wrapNode(node))) return;
        let cur: IHeapNode | null = node.dominatorNode ?? null;
        let hops = 0;
        while (cur && hops++ < 500) {
          if (cur.id === id) {
            count++;
            selfSize += node.self_size;
            if (ids.length < limit) ids.push(node.id);
            else truncated = true;
            break;
          }
          const next: IHeapNode | null = cur.dominatorNode ?? null;
          if (!next || next.id === cur.id) break;
          cur = next;
        }
      });
      return {count, selfSize, ids, truncated};
    };

    // Walk up the dominator chain to the nearest node that carries a class
    // identity, skipping V8's containers and system objects. "Who owns this?"
    // is a loop every investigation rewrites by hand — and writes slightly
    // differently each time, which is why the same population gets attributed
    // to different owners on different days.
    //
    // A single-letter name is NOT skipped. In a minified bundle `t` and `e`
    // are the only class identity that exists; treating them as meaningless
    // walks straight past the owner and reports the system container above it.
    // Pair the name with `memlab_identify` to find out what it is.
    const CONTAINER_OWNER = /^(Object|Array|system(\s*\/.*)?|\(.*\))$/;
    const owner = (
      nodeOrId: number | {id: number},
      opts?: {maxHops?: number},
    ): OwnerHit | null => {
      requireRetention('owner');
      const start =
        typeof nodeOrId === 'number'
          ? snapshot.getNodeById(nodeOrId)
          : (unwrapNode(nodeOrId) as IHeapNode | null);
      if (start == null) return null;
      if (opts?.maxHops != null && opts.maxHops !== 50) {
        return ownerUncached(start, opts.maxHops);
      }
      let memo = ownerMemo.get(snapshot);
      if (memo == null) {
        memo = new Map();
        ownerMemo.set(snapshot, memo);
      }
      let hit = memo.get(start.nodeIndex);
      if (hit === undefined) {
        hit = ownerUncached(start, 50);
        if (memo.size < OWNER_MEMO_MAX) memo.set(start.nodeIndex, hit);
      }
      // A copy: the caller's code may annotate what it gets back.
      return hit == null ? null : {...hit};
    };
    const ownerUncached = (
      start: IHeapNode,
      maxHops: number,
    ): OwnerHit | null => {
      let cur: IHeapNode | null = start.dominatorNode ?? null;
      let last: IHeapNode | null = null;
      let hops = 1;
      let lastHops = 0;
      while (cur != null && cur.id > 3 && hops <= maxHops) {
        last = cur;
        lastHops = hops;
        if (!CONTAINER_OWNER.test(cur.name)) {
          return {
            id: cur.id,
            name: cur.name,
            type: cur.type,
            hops,
            selfSize: cur.self_size,
            named: true,
          };
        }
        const next: IHeapNode | null = cur.dominatorNode ?? null;
        if (next == null || next.id === cur.id) break;
        cur = next;
        hops++;
      }
      // React fallback. Hooks, update queues and fibers are all plain `Object`,
      // so the container filter above walks straight past every one of them and
      // reports nothing: on one population `recordsByOwner` came back
      // `[["(none)", 1645]]` for 100% of the records. A fiber is recognisable
      // by its own fields rather than by its class name, and its component name
      // is the answer the caller actually wanted.
      const fiber = nearestFiber(start, maxHops);
      if (fiber != null) {
        const componentName = fiberComponentName(fiber);
        return {
          id: fiber.id,
          name: componentName ?? fiber.name,
          type: fiber.type,
          hops: 0,
          selfSize: fiber.self_size,
          named: componentName != null,
        };
      }
      // Nothing but containers all the way up is itself the answer — report
      // the furthest node reached with named:false rather than null, which
      // would be indistinguishable from "no such node".
      if (last == null) return null;
      return {
        id: last.id,
        name: last.name,
        type: last.type,
        hops: lastHops,
        selfSize: last.self_size,
        named: false,
      };
    };

    // Elements backing store, read correctly. Five separate facts are needed
    // (owner-vs-store edge split, SMI invisibility, unmeasurability, slot-width
    // calibration, dictionary detection) and every one of them was got wrong
    // once before it was got right — see src/heap-shapes.ts. Hand-deriving this
    // in an eval is how an all-SMI array reads as 100% wasted.
    const elements = (nodeOrId: number | {id: number}): unknown => {
      const n =
        typeof nodeOrId === 'number'
          ? snapshot.getNodeById(nodeOrId)
          : (unwrapNode(nodeOrId) as IHeapNode | null);
      if (n == null) return null;
      return readElementsInfo(snapshot, n);
    };

    // DISTINCT nodes pointed at by an edge with this name — the mirror of
    // `withProp`, which finds nodes that HAVE the property. Asking "what is
    // stored under `.logs` anywhere in the heap" previously needed a full scan.
    //
    // Deduplicated because a shared target reached from N referrers is one
    // storage site, not N: the obvious use ("how many distinct places hold a
    // `.logs`") would otherwise multiply-count every shared array, and nothing
    // in the returned ids says which of them were duplicates.
    const byReferrerEdge = (edgeName: string): number[] => {
      const index = isIndexedEdgeName(edgeName)
        ? edgeNameIndex(snapshot)
        : null;
      if (index != null) return index.targets(edgeName);
      const hits = new Set<number>();
      snapshot.nodes.forEach(node => {
        forEachTargetRef(node as IHeapNode, (e, target) => {
          if (String(e.name_or_index) !== edgeName) return;
          if (target.id > 3) hits.add(target.id);
          return false;
        });
      });
      return [...hits];
    };

    // The nodes an edge points at. `byEdgeName` returns the HOLDERS, so a probe
    // that wanted what is stored under `.mirror` re-walked every holder by hand.
    const targets = (
      edgeName: string,
      opts?: {from?: Iterable<number | {id: number}>},
    ): number[] => {
      if (opts?.from == null) return byReferrerEdge(edgeName);
      const hits = new Set<number>();
      for (const x of opts.from) {
        const n = resolveNode(x);
        if (n == null) continue;
        forEachTargetRef(n, (e, target) => {
          if (e.type === 'hidden') return;
          if (String(e.name_or_index) !== edgeName) return;
          if (target.id > 3) hits.add(target.id);
        });
      }
      return [...hits];
    };

    // Every node a dotted path reaches, fanning out at `[*]` (the entries of
    // an Array, Map or Set, as `entries` reads them) and at `*` (every
    // property). Where the walk thins out to nothing is reported per hop, so
    // an empty answer says which level was wrong.
    const pathAll = (
      start: number | {id: number} | Iterable<number | {id: number}>,
      pattern: string,
    ): {ids: number[]; hops: Array<{hop: string; nodes: number}>} => {
      const seeds: Array<number | {id: number}> =
        typeof start === 'number' ||
        (start != null && typeof (start as {id?: unknown}).id === 'number')
          ? [start as number | {id: number}]
          : [...(start as Iterable<number | {id: number}>)];
      let cur = seeds.map(resolveNode).filter((n): n is IHeapNode => n != null);
      const hops: Array<{hop: string; nodes: number}> = [];
      const parts = pattern
        .replace(/\[\*\]/g, '.[*]')
        .split('.')
        .filter(Boolean);
      for (const part of parts) {
        const next = new Map<number, IHeapNode>();
        for (const node of cur) {
          if (part === '[*]') {
            for (const e of allEntries(node)) {
              const v = unwrapNode(e.value) as IHeapNode | null;
              if (v != null && v.id > 3) next.set(v.id, v);
            }
            continue;
          }
          forEachTargetRef(node, (e, target) => {
            if (e.type === 'hidden' || target.id <= 3) return;
            if (part === '*') {
              if (e.type === 'property') next.set(target.id, target);
              return;
            }
            if (String(e.name_or_index) === part) next.set(target.id, target);
          });
        }
        cur = [...next.values()];
        hops.push({hop: part, nodes: cur.length});
        if (cur.length === 0) break;
      }
      return {ids: cur.map(n => n.id), hops};
    };

    // A native whose id is even (address- or hash-derived) carries no age,
    // and `newest` drops it. Its JS wrapper, when it has one, has an odd id
    // that does, so each member is aged by its own id when that is odd, else
    // by its wrapper's.
    const sampleNatives = (
      cls: string,
      n = 10,
    ): Array<{
      id: number;
      name: string;
      selfSize: number;
      wrapper: number | null;
      ageRank: number | null;
    }> => {
      const all = byClass(cls, {type: 'native'})
        .map(id => snapshot.getNodeById(id))
        .filter((x): x is IHeapNode => x != null);
      return sample(all, n).map(node => {
        let wrapper: number | null = null;
        for (const e of node.referrers) {
          if (e.type === 'weak' || e.type === 'shortcut') continue;
          if (isObjectId(e.fromNode.id)) {
            wrapper = e.fromNode.id;
            break;
          }
        }
        return {
          id: node.id,
          name: node.name,
          selfSize: node.self_size,
          wrapper,
          ageRank: isObjectId(node.id)
            ? ageRank(node.id)
            : wrapper == null
              ? null
              : ageRank(wrapper),
        };
      });
    };

    // Group-and-count over ids. The single most-rewritten block in ad-hoc eval
    // code, and the one whose hand-written versions most often silently drop
    // the undefined bucket.
    const histogram = (
      ids: Iterable<NodeRef>,
      keyFn: (node: unknown, id: number) => string | null | undefined,
      opts?: {limit?: number},
    ): Array<{key: string; count: number}> => {
      const counts = new Map<string, number>();
      for (const x of ids) {
        const id = toNodeId(x);
        const node = snapshot.getNodeById(id);
        if (node == null) continue;
        const raw = keyFn(wrapNode(node), id);
        const key = raw == null ? '(none)' : String(raw);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const rows = [...counts.entries()]
        .map(([key, count]) => ({key, count}))
        .sort((a, b) => b.count - a.count);
      return opts?.limit != null ? rows.slice(0, opts.limit) : rows;
    };

    // Shortest reference path a -> b, by BFS over outgoing edges. Bounded,
    // and reports that it gave up rather than returning null as if no path
    // existed.
    const pathBetween = (
      fromId: number,
      toId: number,
      opts?: {maxNodes?: number},
    ): {found: boolean; exhausted: boolean; path: string[]} => {
      const maxNodes = opts?.maxNodes ?? 200_000;
      const start = snapshot.getNodeById(fromId);
      if (start == null || snapshot.getNodeById(toId) == null) {
        return {found: false, exhausted: false, path: []};
      }
      // `seen` is seeded with `fromId`, so the BFS below can never reach it
      // again and the trivial 0-hop path would come back as "no path".
      if (fromId === toId) {
        return {
          found: true,
          exhausted: false,
          path: [`@${fromId} ${start.name}`],
        };
      }
      const prev = new Map<number, {via: string; from: number}>();
      const seen = new Set<number>([fromId]);
      let queue: IHeapNode[] = [start];
      let visited = 0;
      while (queue.length > 0) {
        const next: IHeapNode[] = [];
        for (const node of queue) {
          if (++visited > maxNodes) {
            return {found: false, exhausted: true, path: []};
          }
          for (const e of node.references) {
            const t = e.toNode;
            if (t.id <= 3 || seen.has(t.id)) continue;
            seen.add(t.id);
            prev.set(t.id, {via: String(e.name_or_index), from: node.id});
            if (t.id === toId) {
              const path: string[] = [];
              let cur = toId;
              while (cur !== fromId) {
                const p = prev.get(cur);
                if (p == null) break;
                const n = snapshot.getNodeById(cur);
                path.unshift(`.${p.via} -> @${cur} ${n?.name ?? ''}`);
                cur = p.from;
              }
              path.unshift(`@${fromId} ${start.name}`);
              return {found: true, exhausted: false, path};
            }
            next.push(t);
          }
        }
        queue = next;
      }
      return {found: false, exhausted: false, path: []};
    };

    // Named result sets are SESSION-scoped, not snapshot-scoped: comparing
    // a baseline scan against a final scan is the whole job, and the old
    // per-snapshot scratch dropped the baseline the moment the next rung
    // was loaded — exactly when it was needed.
    //
    // Node ids, however, are per-capture. A set of ids saved against one
    // snapshot means nothing against another, so a cross-snapshot load is
    // refused unless the caller opts in. Counts and strings are portable;
    // ids are not, and silently letting them through is the failure this
    // whole class of guard exists to prevent.
    // What the code holds of each value it saved or loaded: it can still put
    // nodes into one after `save` or `load` returned it.
    const heldSaves = new Map<string, unknown>();
    const save = <T>(name: string, value: T): T => {
      setSavedResult(name, detachHeapObjects(value), currentHandle);
      dropPopulationAcross(name);
      heldSaves.set(name, value);
      return value;
    };
    const load = (name: string, opts?: {allowCrossSnapshot?: boolean}) => {
      const entry = getSavedResult(name);
      if (entry == null) {
        throw new Error(
          `No saved result named "${name}". Saved names: ${savedNames().join(', ') || '(none)'}. ` +
            'Save one with the save_as parameter or helpers.save(name, value).',
        );
      }
      if (entry.handle !== currentHandle && opts?.allowCrossSnapshot !== true) {
        throw new Error(
          `"${name}" was saved against snapshot "${entry.handle}" and the current snapshot is "${currentHandle}". Node ids are per-capture, so ids from another snapshot resolve to unrelated objects or to nothing. ` +
            'If the value is counts/strings/shapes rather than ids, pass {allowCrossSnapshot: true} to read it anyway.',
        );
      }
      heldSaves.set(name, entry.value);
      return entry.value;
    };
    // Nodes for an id list or a saved name. The ids, not the nodes, are what
    // gets saved, so a saved set never pins a snapshot.
    const byIds = (idsOrName: unknown): unknown[] => {
      let ids: unknown[];
      if (typeof idsOrName === 'string') {
        const saved = savedIds(idsOrName, currentHandle);
        if ('error' in saved) throw new Error(saved.error);
        ids = saved.ids;
      } else if (
        Array.isArray(idsOrName) ||
        Object.prototype.toString.call(idsOrName) === '[object Set]'
      ) {
        ids = [...(idsOrName as Iterable<unknown>)];
      } else {
        throw new Error(
          'helpers.byIds takes an array of node ids or the name of a saved result.',
        );
      }
      const out: unknown[] = [];
      let missing = 0;
      for (const x of ids) {
        const id = typeof x === 'number' ? x : toNodeId(x as NodeRef);
        const n = typeof id === 'number' ? nodeByIdOrStray(snapshot, id) : null;
        if (n != null) out.push(wrapNode(n));
        else missing++;
      }
      Object.defineProperty(out, 'missing', {value: missing});
      return out;
    };
    // One node by id (`123`, `"@123"`) or by anything with an `id`: the
    // node itself, a brief, a mapEntryNodes row's `keyNode`.
    const nodeHelper = (x: unknown): unknown => {
      if (x == null) return null;
      const id =
        typeof x === 'number'
          ? x
          : typeof x === 'string' && /^@?\d+$/.test(x.trim())
            ? Number(x.trim().replace(/^@/, ''))
            : toNodeId(x as NodeRef);
      const n = typeof id === 'number' ? nodeByIdOrStray(snapshot, id) : null;
      return n != null ? wrapNode(n) : null;
    };
    // Cross-SESSION persistence. `save`/`load` above are scoped to the current
    // snapshot and dropped when it is unloaded, which is right for an id list
    // (ids are per-capture) and wrong for a derived fact — a decoded cap, a
    // per-entry cost, a conclusion. Those are what a later session needs and
    // the only thing that can meaningfully outlive the heap they came from.
    const remember = <T>(name: string, value: T): T => {
      updateEvalStore(store => {
        Object.defineProperty(store, name, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      });
      return value;
    };
    const recall = (name?: string): unknown => {
      const store = loadEvalStore();
      return name == null ? Object.keys(store) : store[name];
    };

    /**
     * Named FUNCTIONS that outlive one eval.
     *
     * `save`/`load` and `remember`/`recall` persist DATA; there was nothing
     * for code. The same edge-name walk was rewritten in four separate evals
     * of one session, each time slightly differently, which is both the cost
     * and the bug source — a walk re-derived by hand is a walk that can be
     * re-derived wrong.
     *
     * Stored under a reserved prefix in the same on-disk store as `remember`,
     * so a helper written once is available in a LATER session, not just a
     * later call.
     */
    const FN_PREFIX = '__fn:';
    const defineFn = (name: string, src: string): string => {
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
        throw new Error(
          `helpers.defineFn: "${name}" is not a usable function name. Use an identifier.`,
        );
      }
      // Compile NOW, so a syntax error is reported at definition time rather
      // than at the first use in some later probe.
      const compiled = compileFn(name, src);
      updateEvalStore(store => {
        store[FN_PREFIX + name] = src;
      });
      // REPLACE the cached implementation. `fn` returns the cache before
      // reading the store, so without this a redefinition inside one eval is
      // invisible to that eval and visible to the next —
      // `defineFn('f','()=>1'); fn('f')(); defineFn('f','()=>2'); fn('f')()`
      // returned 1 here and 2 everywhere afterwards.
      fnCache.set(name, compiled);
      return name;
    };
    const fnCache = new Map<string, unknown>();
    const compileFn = (name: string, src: string): unknown => {
      const ctx = evalContext;
      if (ctx == null) {
        throw new Error(
          'helpers.defineFn / helpers.fn are only usable from inside a running eval.',
        );
      }
      // The SAME light-snapshot refusal the preflight applies to `code` and
      // `prelude`. That check reads only those two, so a function defined
      // on a full snapshot and recalled by name here smuggled its
      // `dominatorNode` / `retainedSize` reference past it — and the node
      // proxy does not refuse those on a light load, so the stored function
      // returned confident zeros where the identical inline code is
      // refused. Checked at compile, which is the one place every stored
      // source passes through.
      if (isLightSnapshot()) {
        const needs = RETENTION_IDENTIFIERS.filter(id =>
          new RegExp(`\\b${id}\\b`).test(src),
        );
        if (needs.length > 0) {
          throw new Error(
            `helpers.fn("${name}") references ${needs.map(i => `\`${i}\``).join(', ')}, and this snapshot was loaded in LIGHT mode. ` +
              'Those read 0 / undefined rather than failing, so the stored function is refused for the same reason inline code would be. Reload without `light`.',
          );
        }
      }
      try {
        return vm.runInContext(`(${src})`, ctx, {
          filename: `memlab_eval:fn:${name}`,
        });
      } catch (e) {
        throw new Error(
          `helpers.defineFn("${name}"): the source is not a function expression — ${
            e instanceof Error ? e.message : String(e)
          }. Pass something like "id => helpers.props(id).foo", not a statement.`,
        );
      }
    };
    const fn = (name: string): unknown => {
      const cached = fnCache.get(name);
      if (cached != null) return cached;
      const store = loadEvalStore();
      const src = store[FN_PREFIX + name];
      if (typeof src !== 'string') {
        const known = Object.keys(store)
          .filter(k => k.startsWith(FN_PREFIX))
          .map(k => k.slice(FN_PREFIX.length));
        throw new Error(
          `helpers.fn("${name}") is not defined.${
            known.length > 0
              ? ` Defined: ${known.join(', ')}.`
              : ' Nothing has been defined yet — use helpers.defineFn(name, src).'
          }`,
        );
      }
      const compiled = compileFn(name, src);
      fnCache.set(name, compiled);
      return compiled;
    };
    const listFns = (): Array<{name: string; src: string}> =>
      Object.entries(loadEvalStore())
        .filter(([k]) => k.startsWith(FN_PREFIX))
        .map(([k, v]) => ({name: k.slice(FN_PREFIX.length), src: String(v)}));
    const forgetFn = (name: string): boolean => {
      let had = false;
      updateEvalStore(store => {
        had = FN_PREFIX + name in store;
        if (!had) return false;
        delete store[FN_PREFIX + name];
      });
      fnCache.delete(name);
      return had;
    };

    // Evenly-spaced sampling, not random: two calls over the same population
    // return the same members, so a follow-up question lands on the objects
    // the first answer described. Math.random() here would silently make
    // every re-run a different measurement.
    const sample = <T>(items: Iterable<T>, n: number): T[] => {
      const arr = Array.isArray(items) ? (items as T[]) : [...items];
      if (n <= 0 || arr.length === 0) return [];
      if (arr.length <= n) return arr.slice();
      const step = arr.length / n;
      const out: T[] = [];
      for (let i = 0; i < n; i++) out.push(arr[Math.floor(i * step)]);
      return out;
    };

    const listSaved = (): Array<{name: string; handle: string}> =>
      listSavedResults();

    // Sandbox code holds PROXIED nodes (see wrapNode). The helpers below
    // read `retainedSize`, which the proxy refuses on purpose, so they take
    // the real node: unwrap at the boundary rather than making every caller
    // remember which helpers are proxy-safe.
    // The retention-bearing fields of a serialized node, blanked on a LIGHT
    // snapshot. The dominator pass never ran there, so they serialize as 0 /
    // null-by-accident — a confident wrong number. Blanked rather than
    // refused because everything else these two return (id, name, type,
    // self size, edge/referrer counts, string value) is genuinely available
    // on a light load, and refusing would take that away too.
    const blankRetentionOnLight = (
      s: NodeSummary | NodeDetail,
    ): Record<string, unknown> => {
      if (!light) return {...s};
      const out: Record<string, unknown> = {...s, retained_size: null};
      if ('dominator_id' in s) out.dominator_id = null;
      return out;
    };

    // One wrapped snapshot for the sandbox and the walk helpers, so both
    // count against the same budget.
    const wrappedSnapshot = wrapSnapshot(snapshot, budget) as {
      nodes: {forEach: (cb: (node: unknown) => unknown) => void};
    };
    // `snapshot.nodes.forEach` under the name people try first.
    const forEachNode = (cb: (node: unknown) => unknown): void => {
      if (typeof cb !== 'function') {
        throw new TypeError('helpers.forEachNode(cb): pass a function.');
      }
      wrappedSnapshot.nodes.forEach(cb);
    };
    const nodes = () => iterateNodes(snapshot.nodes, budget);
    const edges = () => iterateEdges(snapshot.edges, budget);
    // `helpers.rung` / `helpers.isSettle`: which rung this is, so one program
    // run across a ladder can treat the settle rung (or the baseline) apart.
    const rungInfo =
      rung !== undefined
        ? rung
        : rungContextFor(getSnapshotMetadata()?.filePath);
    const helpersImpl = {
      /**
       * Run SEVERAL predicates in ONE pass over the heap.
       *
       * The node-visit budget is cumulative across an eval, not per walk, and a
       * full `snapshot.nodes.forEach` on a multi-million-node graph is most of
       * it. Writing two questions as two walks is the natural thing to do and it
       * aborts: a measured session lost a pass to
       * "Walk aborted after 9,000,000 node visits" from exactly that shape.
       * Fusing them costs one pass for any number of questions.
       *
       *   result = helpers.walk({
       *     vcRecords: n => n.type === 'object' && hasProp(n, 'isMediaVCElement'),
       *     domRects:  n => n.type === 'object' && hasProp(n, 'bottom'),
       *   });                       // -> {vcRecords: 59218, domRects: 140888}
       *
       * Pass `{collect: true}` to get the matching ids instead of counts, which
       * composes with `helpers.aggregateRetained` and `helpers.save`.
       */
      walk: (
        predicatesOrNode: unknown,
        optsOrPath?: unknown,
      ): Record<string, number | number[]> | WalkPathResult => {
        // `walk(nodeOrId, "a.b.c")` / `walk(nodeOrId, ["a", "b", 0])`: a path.
        if (isWalkRoute(optsOrPath)) {
          return walkPath(predicatesOrNode, optsOrPath);
        }
        if (typeof predicatesOrNode === 'number') {
          throw new Error(
            'helpers.walk(id, path) needs the path: `helpers.walk(id, "a.b[0].c")` or `helpers.walk(id, ["a", "b", 0, "c"])`.',
          );
        }
        const predicates = (predicatesOrNode ?? {}) as Record<
          string,
          (node: unknown) => boolean
        >;
        const opts = optsOrPath as
          {collect?: boolean; limit?: number} | undefined;
        const names = Object.keys(predicates);
        // Reject a non-function predicate instead of counting zero matches for
        // it. The natural way to call this is
        // `walk([{name, predicate}, ...])` — an array of specs is how the same
        // idea is usually spelled, and it is the shape this helper was
        // requested in. That array lands here as an object keyed "0", "1", …
        // whose values are spec OBJECTS, not functions, so every predicate
        // matched nothing and the call returned `{"0": 0, "1": 0}` after a full
        // pass over the graph: a silent, plausible, completely wrong answer,
        // which is the exact failure mode this tool exists to prevent.
        const bad = names.filter(n => typeof predicates[n] !== 'function');
        if (bad.length > 0 || names.length === 0) {
          throw new Error(
            names.length === 0
              ? 'helpers.walk needs at least one predicate: walk({name: node => boolean, ...}).'
              : `helpers.walk got a non-function predicate for ${bad
                  .map(n => `\`${n}\``)
                  .join(', ')}. The signature is an OBJECT mapping name to ` +
                  'predicate — `walk({maps: n => n.name === "Map", arrays: n => n.name === "Array"})` ' +
                  '— not an array of `{name, predicate}` specs. An array arrives here keyed "0", "1", … ' +
                  'with objects as values, which would match nothing and report zero for everything.',
          );
        }
        const collect = opts?.collect === true;
        const limit = opts?.limit ?? Infinity;
        const counts: Record<string, number> = {};
        const ids: Record<string, number[]> = {};
        for (const n of names) {
          counts[n] = 0;
          ids[n] = [];
        }
        snapshot.nodes.forEach((node: IHeapNode) => {
          for (const name of names) {
            let hit = false;
            try {
              hit = predicates[name](node);
            } catch {
              // A throwing predicate must not cost the other questions their
              // pass — that is the whole reason they were fused.
              hit = false;
            }
            if (!hit) continue;
            counts[name]++;
            if (collect && ids[name].length < limit) ids[name].push(node.id);
          }
        });
        const out: Record<string, number | number[]> = {};
        for (const name of names)
          out[name] = collect ? ids[name] : counts[name];
        return out;
      },
      serializeNodeSummary: (n: unknown) =>
        blankRetentionOnLight(serializeNodeSummary(unwrapNode(n) as IHeapNode)),
      serializeNodeDetail: (n: unknown) =>
        blankRetentionOnLight(serializeNodeDetail(unwrapNode(n) as IHeapNode)),
      formatBytes,
      formatNumber,
      markdownTable,
      isNodeWorthInspecting: (n: unknown, ...rest: unknown[]) =>
        (isNodeWorthInspecting as (...a: unknown[]) => boolean)(
          unwrapNode(n),
          ...rest,
        ),
      // Both of these RANK by `node.retainedSize`, so both need the real
      // snapshot and a non-light load. The previous wrapper renamed the
      // first parameter `nodes` and mapped it as an array, which matched
      // neither utility's signature — `filterLargestObjects(snapshot,
      // filter, limit)` — and did nothing. Unwrapping is what was actually
      // needed: sandbox code only ever holds the PROXIED snapshot, whose
      // nodes refuse the very `retainedSize` read these two rank on.
      //
      // `RETENTION_IDENTIFIERS` catches `filterLargestObjects` textually
      // before the code runs; these runtime guards cover both, and cover
      // them precisely (a `queryNodes` count needs no retention at all).
      filterLargestObjects: (
        snap: unknown,
        filter: (node: IHeapNode) => boolean,
        limit: number,
      ) => {
        requireRetention('filterLargestObjects');
        return filterLargestObjects(
          unwrapNode(snap) as IHeapSnapshot,
          filter,
          limit,
        );
      },
      queryNodes: (
        snap: unknown,
        filter: (node: IHeapNode) => boolean,
        opts: Parameters<typeof queryNodes>[2],
      ) => {
        if (opts?.outputMode !== 'count') requireRetention('queryNodes');
        return queryNodes(unwrapNode(snap) as IHeapSnapshot, filter, opts);
      },
      groupReferrersByEdge,
      groupByShape,
      topRetainers,
      referrerChains,
      edgeWalk,
      groupArrayElementsByProperty,
      isOrphaned,
      countUniqueTargets,
      retainedSize,
      retainedSizes,
      nodeBrief,
      mapEntries,
      setElements,
      mapEntryNodes,
      setElementNodes,
      stringValue,
      fiberHooks,
      fibersOf,
      hookQueueChain,
      parallelArrays,
      fiberOf,
      componentName: componentNameHelper,
      hooks: hooksHelper,
      memoCacheSlots,
      rootPathAvoidingDev,
      module: moduleHelper,
      moduleSource: moduleSourceHelper,
      moduleExportProp: moduleExportPropHelper,
      minified,
      promiseReactions: promiseReactionsHelper,
      value: valueHelper,
      numbersCaptured: () => numbersCaptured(snapshot),
      pathTree: pathTreeHelper,
      familyOf: familyOfHelper,
      isArtifact: isArtifactHelper,
      prodReachable,
      pathLabel: pathLabelHelper,
      shapeFamily: shapeFamilyHelper,
      stringsWithPrefix,
      stringsBySize,
      scripts: scriptsHelper,
      newest,
      ageRank,
      maxObjectId,
      sourceOf,
      stableKey,
      byStableKey,
      props,
      getProp,
      ownProps,
      shapeKeys,
      hasShape,
      rootPath,
      shapeSignature,
      byClass,
      byTypename,
      byShape,
      withProp,
      byEdgeName,
      allByEdgeName,
      aggregateRetained,
      contextOf,
      ctxVars,
      arrayLen,
      len: arrayLen,
      arrayInfo,
      firstRetainer,
      byContextSlot,
      byContextVar,
      contextSlotCensus,
      closureCensus,
      listenerRecords,
      detachedNamed,
      isRealDetached,
      detachedElements,
      countShapes,
      countStrings,
      moduleState,
      fiberText,
      iterByClass,
      nodesByClass,
      iterByType,
      classCounts,
      edgeTarget,
      walkChain,
      elements,
      byReferrerEdge,
      targets,
      derefPath,
      pathAll,
      findWithin,
      entries,
      dominates,
      owner,
      histogram,
      groupCount: histogram,
      entryNodes: mapEntryNodes,
      retained: retainedSize,
      closureVars: ctxVars,
      str: stringValue,
      moduleName,
      strongPath,
      pathBetween,
      save,
      load,
      listSaved,
      byIds,
      node: nodeHelper,
      remember,
      recall,
      defineFn,
      fn,
      listFns,
      forgetFn,
      sample,
      sampleNatives,
      forEachNode,
      nodes,
      edges,
      ownPropNodes,
      rung: rungInfo,
      isSettle: rungInfo?.isSettle === true,
      global: globalHelper,
      help: helperHelp,
      ctx: evalCtx(),
      match,
    } satisfies Record<(typeof HELPER_NAMES)[number], unknown>;

    /**
     * A mistyped helper name used to fail as `helpers.foo is not a function`,
     * with no clue what the right name was. The surface is 40+ helpers and
     * `describe_env` is a separate round trip that costs ~10 KB of tokens, so
     * the cheapest fix is to answer the question at the point it is asked.
     */
    const helperNames = Object.keys(helpersImpl).sort();
    if (skip_lint !== true) {
      const refusals = lintRefusals(
        prelude != null && prelude.trim() !== ''
          ? `${prelude}\n;\n${code}`
          : (code as string),
        helperNames,
      );
      if (refusals.length > 0) {
        return errorResult(
          new Error(
            `${LINT_REFUSED} nothing was run:\n${refusals.map(r => `- ${r}`).join('\n')}\n` +
              'Fix the code, or pass `skip_lint: true` if the match is wrong (for example, inside a string).',
          ),
        );
      }
    }
    const helpers = new Proxy(helpersImpl, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target)) {
          const lower = prop.toLowerCase();
          const synonym = HELPER_SYNONYMS[prop];
          const near = [
            ...(synonym != null ? [synonym] : []),
            ...helperNames.filter(
              n =>
                n !== synonym &&
                (n.toLowerCase().includes(lower) ||
                  lower.includes(n.toLowerCase()) ||
                  editDistanceWithin(n.toLowerCase(), lower, 2)),
            ),
          ];
          throw new Error(
            `helpers.${prop} does not exist.` +
              (near.length > 0
                ? ` Did you mean: ${near.slice(0, 5).join(', ')}?`
                : '') +
              ` All helpers: ${helperNames.join(', ')}.` +
              ' `helpers.help("name")` gives a signature; mode:"describe_env" the whole surface.',
          );
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const sandbox = {
      snapshot: wrappedSnapshot,
      utils,
      helpers,
      h: helpers,
      ctx: helpersImpl.ctx,
      ...(compareTo != null
        ? {a: wrappedSnapshot, b: wrapSnapshot(compareTo.snapshot, budget)}
        : {}),
      console: capturedConsole,
      result: undefined as unknown,
      // Standard JS globals
      Array,
      Object,
      Map,
      Set,
      JSON: SANDBOX_JSON,
      Math,
      RegExp,
      String,
      Number,
      Boolean,
      Date,
      Error,
      TypeError,
      RangeError,
      WeakMap,
      WeakSet,
      Symbol,
      parseInt,
      parseFloat,
      isNaN,
      isFinite,
      Infinity,
      NaN,
      undefined,
    };

    const context = vm.createContext(sandbox);
    // The prelude runs in the same context, immediately before `code`, as one
    // script: a probe repeated across `metrics` entries is written once.
    const source = joinPrelude(prelude, code as string);
    // COMPILED FIRST, and only then published to the module-level binding.
    // Assigning before this line meant a syntax error in `code` or `prelude`
    // threw past the `finally` that clears it, leaving the sandbox — and
    // through it the snapshot — reachable from module scope until the next
    // eval happened to overwrite it. A retained heap inside the tool for
    // finding retained heaps, reachable from a typo.
    //
    // Late-bound rather than passed, so `helpers.fn` can compile a stored
    // source INSIDE this context; `fn` only runs during execution, which is
    // after this point.
    const compiled = compileEvalScript(source, 'memlab_eval');
    const script = compiled.script;
    wrapperLines = compiled.wrapperLines;
    evalContext = context;
    // A budget abort is a controlled stop, not a failure: whatever the code
    // had already assigned to `result` is still returned, annotated below.
    let wallClockTimedOut = false;
    let memoryStopped = false;
    let salvagedNames: string[] = [];
    const reserved = new Set(Object.keys(sandbox));
    try {
      try {
        walkStats.startedAt = Date.now();
        script.runInContext(context, scriptTimeoutOption(timeout_ms));
      } finally {
        // Released as soon as the script stops, on every path.
        //
        // `evalContext` is a MODULE-level binding, so leaving it set keeps
        // the whole sandbox alive after `runEval` returns: the snapshot
        // proxy, every helper closure, the result, and whatever the eval
        // assigned to a global. Nothing the caller does — including
        // unloading the snapshot — can release it, and it survives until
        // the next eval overwrites it. That is a retained heap inside the
        // tool for finding retained heaps.
        //
        // `helpers.fn` only compiles DURING a run, so nothing needs it
        // afterwards; a later call gets the next run's context.
        evalContext = null;
        fnCache.clear();
        for (const [name, held] of heldSaves) {
          const entry = getSavedResult(name);
          if (entry == null) continue;
          const detached = detachHeapObjects(held);
          if (detached !== entry.value) {
            setSavedResult(name, detached, entry.handle);
          }
        }
      }
    } catch (err) {
      // A wall-clock timeout used to discard everything and return only
      // "Execution timed out", while a `max_nodes` overrun returned the partial
      // value with a warning. That asymmetry is the expensive one: a probe that
      // ran 120s, was backgrounded and died at 600s produced ZERO information,
      // which is a strong argument against ever writing an ambitious eval
      // again. V8 terminates the script but the sandbox keeps whatever was
      // already assigned, so the partial value is right there.
      if (isScriptTimeout(err)) {
        // Code that assigns `result` only after its loop finished lost the
        // whole count to a timeout. Its top-level variables are still in the
        // context, as they stood when the script was stopped.
        if (sandbox.result === undefined && wrapperLines === 0) {
          const kept = salvageTopLevel(context, code as string, reserved);
          if (kept != null) {
            sandbox.result = kept.value;
            salvagedNames = kept.names;
          }
        }
        if (sandbox.result === undefined) throw err;
        wallClockTimedOut = true;
      } else if (err instanceof MemoryExceeded) {
        memoryStopped = true;
      } else if (!(err instanceof BudgetExceeded)) {
        // Keyed on the error itself, never on `budget.exceeded`: code that
        // catches the abort and then throws for an unrelated reason must
        // still surface that error.
        throw err;
      }
    }

    // Actionable hint when nothing was assigned to `result` (the #1 user
    // error — code that `return`s a value or runs a value-returning IIFE
    // never populates `result`, so output is silently "undefined").
    if (memoryStopped && sandbox.result === undefined) {
      return limitErrorResult(
        `Walk stopped: ${memoryStop != null ? new MemoryExceeded(memoryStop).message : 'the server heap neared its limit'} (an eval may take it to ${Math.round(evalHeapFraction * 100)}%), and the code assigned no \`result\`. ` +
          'An eval runs in the server process, beside every resident snapshot, so running out would end the session. ' +
          'Accumulate less (counts rather than node lists), unload snapshots you are done with, or assign to `result` before the loop so a stop returns what was gathered.',
        limitError('memory', budget, timeout_ms, false),
      );
    }
    if (
      sandbox.result === undefined &&
      consoleOutput.length === 0 &&
      !budget.exceeded
    ) {
      return toolResult(
        'Your code ran without error but never assigned to `result`, so there is nothing to return.\n' +
          'Assign the value you want back to `result`, or `return` it, e.g.:\n' +
          '  `result = someValue;`\n' +
          // Worth spelling out: when this code is a PROBE (memlab_ladder_probe,
          // memlab_replicate, memlab_eval_across), the missing assignment is not
          // a local mistake — the caller reports "a rung produced no number" and
          // discards a multi-rung run that may have cost several minutes of
          // loading. A measured replicate lost six snapshot loads to exactly this.
          'If this code is a PROBE for memlab_ladder_probe / memlab_replicate / ' +
          'memlab_eval_across, the probe must END in an assignment — ' +
          '`result = snapshot.nodes.length;`, not `snapshot.nodes.length`. ' +
          'A probe that returns nothing fails the whole multi-rung run after every ' +
          'rung has already been loaded.\n' +
          'Check a probe WITHOUT loading anything first: memlab_eval({code, mode:"lint"}).\n' +
          'Use mode:"describe_env" to see the full calling convention.',
      );
    }

    // `undefined` is never worth persisting: on reload it is
    // indistinguishable from a name that was never saved, and the usual
    // cause is the "never assigned to `result`" mistake — which the hint
    // above only catches when the run produced no console output.
    const nothingToSave = sandbox.result === undefined;
    if (
      save_as != null &&
      !budget.exceeded &&
      !wallClockTimedOut &&
      !memoryStopped &&
      !nothingToSave
    ) {
      setSavedResult(save_as, detachHeapObjects(sandbox.result), currentHandle);
      dropPopulationAcross(save_as);
    }

    const stopped: EvalStop | null = wallClockTimedOut
      ? 'timeout'
      : budget.exceeded
        ? 'max_nodes'
        : memoryStopped
          ? 'memory'
          : null;
    onResult?.(sandbox.result, stopped);
    const budgetBytes = max_result_bytes ?? MAX_OUTPUT_SIZE;
    let safeResult: unknown;
    try {
      safeResult = jsonSafeResult(sandbox.result);
    } catch (err) {
      safeResult = `[result could not be serialized: ${describeThrown(err)}]`;
    }
    const table =
      spill != null ? renderTableResult(safeResult, budgetBytes) : null;
    const tableClipped = table != null && table.shown < table.rows;
    const cellsClipped = table != null && table.clippedCells > 0;
    const shrunk =
      table != null
        ? {
            value: safeResult,
            truncated: false,
            droppedEntries: 0,
            keptEntries: -1,
            summary: undefined,
          }
        : shrinkResult(safeResult, budgetBytes, {summarize: spill != null});
    const spilled =
      spill != null && (shrunk.truncated || tableClipped || cellsClipped)
        ? spillResult(spill, safeResult)
        : null;

    let output: string;
    if (table != null) {
      output = table.text;
    } else {
      try {
        output = JSON.stringify(shrunk.value, null, 2) ?? 'undefined';
      } catch {
        output = String(shrunk.value);
      }
    }

    // Pretty-printing adds indentation the byte budget above did not account
    // for, so the string clamp stays as a backstop; it should rarely fire now.
    output = truncateOutput(output, budgetBytes * 2);

    if (consoleOutput.length > 0) {
      const consolePart = truncateOutput(
        consoleOutput.join('\n'),
        MAX_OUTPUT_SIZE - output.length > 1024 ? 4096 : 1024,
      );
      output += '\n\n--- console output ---\n' + consolePart;
    }

    const footer: string[] = [];
    for (const [cls, miss] of idMisses) {
      footer.push(
        `ℹ️ \`${cls}\`: ` +
          [
            miss.unresolved > 0
              ? `${formatNumber(miss.unresolved)} id(s) the snapshot's id index does not map, resolved from the class index instead (\`snapshot.getNodeById\` and every helper accept them)`
              : null,
            miss.shared > 0
              ? `${formatNumber(miss.shared)} id(s) another node also carries, so \`snapshot.getNodeById\` returns that node — use \`helpers.iterByClass\`, which returns these nodes themselves`
              : null,
          ]
            .filter(x => x != null)
            .join('; ') +
          '.',
      );
    }
    const heapBytes = getSnapshotMetadata()?.totalSize ?? 0;
    const implausible = implausibleByteFields(safeResult, heapBytes);
    if (implausible.length > 0) {
      footer.push(
        `⚠️ IMPLAUSIBLE TOTAL — ${implausible
          .map(h => `\`${h.path}\` = ${formatBytes(h.bytes)}`)
          .join(
            ', ',
          )} exceeds the whole snapshot (${formatBytes(heapBytes)}). ` +
          'A byte total larger than the heap is a DOUBLE-COUNT, not a big number. The usual cause is walking a ' +
          'Map/Set backing `table`, which yields KEYS as well as values and whose members are frequently shared ' +
          'across many containers, so the same node is measured once per container. Deduplicate by node id ' +
          '(`const seen = new Set()`) and re-run. If you meant to sum overlapping retained subtrees, use ' +
          '`helpers.aggregateRetained(ids)` for the dominator-deduplicated figure.',
      );
    }
    // Attached to the RESULT of the call that hand-rolled a built-in, because
    // that is the one moment the caller is guaranteed to read. Never suppresses
    // or alters the value above it.
    // A footnote all the same, so `suppress_suggestions` silences it too.
    const hintText =
      code != null && !getSessionConfig().suppressSuggestions
        ? formatEvalHints(hintsForEval(code))
        : null;
    if (hintText != null) footer.push(hintText);
    const spillText =
      spilled == null
        ? ''
        : 'path' in spilled
          ? ` The full result (${formatBytes(spilled.bytes)}) is in \`${spilled.path}\`; read it from there instead of re-running.`
          : ` The full result could not be saved: ${spilled.error}.`;
    if (table != null && cellsClipped) {
      footer.push(
        `ℹ️ ${formatNumber(table.clippedCells)} cell(s) longer than ${TABLE_CELL_CHARS} characters are cut with "…".` +
          (tableClipped ? '' : spillText),
      );
    }
    if (table != null && tableClipped) {
      footer.push(
        `⚠️ truncated: true — ${formatNumber(table.rows - table.shown)} of the ${formatNumber(table.rows)} rows did not fit in ${formatNumber(budgetBytes)} bytes; the table shows the leading ones, so sort before returning.` +
          spillText +
          ' Raise `max_result_bytes`, or return fewer rows.',
      );
    } else if (shrunk.summary != null) {
      const s = shrunk.summary;
      footer.push(
        `⚠️ truncated: true — the result exceeded ${formatNumber(budgetBytes)} bytes, so it is summarized: ` +
          `\`__count\` is its ${formatNumber(s.count)} entries, ` +
          (s.topBy != null ? `\`__top\` the largest by \`${s.topBy}\`, ` : '') +
          `\`__sample\` the first ${formatNumber(s.sampled)} (nested values cut at depth 2).` +
          spillText +
          ' Raise `max_result_bytes` to print more.',
      );
    } else if (shrunk.truncated) {
      const nothingFit = shrunk.keptEntries === 0 && shrunk.droppedEntries > 0;
      footer.push(
        `⚠️ truncated: true — the result exceeded ${formatNumber(budgetBytes)} bytes` +
          (nothingFit
            ? `, and NOT EVEN ONE of the ${formatNumber(shrunk.droppedEntries)} entries fit inside it. ` +
              'The value above is NOT a result: it is `__entries`, the real count, and — when even a ' +
              'clipped first entry did not fit — nothing else. Do not read it as a leading subset. ' +
              'A single entry is larger than the whole budget, so raise `max_result_bytes` ' +
              'substantially or return less per entry.'
            : shrunk.droppedEntries > 0
              ? `, so the last ${formatNumber(shrunk.droppedEntries)} entr${shrunk.droppedEntries === 1 ? 'y was' : 'ies were'} dropped. ` +
                'Entries are dropped whole, so what is shown is still valid and still the leading rows — ' +
                'sort your result before assigning it if the ones you want are not first.'
              : '.') +
          ' Raise `max_result_bytes`, or aggregate in the eval instead of returning raw rows.' +
          spillText,
      );
    }
    if (wallClockTimedOut) {
      footer.push(
        `⚠️ WALL-CLOCK TIMEOUT after ${formatNumber(timeout_ms)}ms — the value above is PARTIAL. ` +
          (salvagedNames.length > 0
            ? `\`result\` was never assigned, so it is the code's top-level variable${salvagedNames.length === 1 ? '' : 's'} ` +
              `${salvagedNames.map(n => `\`${n}\``).join(', ')} as they stood when the script was terminated; treat every count in it as a FLOOR, not a measurement. `
            : 'It is whatever your code had assigned to `result` when the script was terminated, so treat every count in ' +
              'it as a FLOOR, not a measurement. ') +
          'Raise `timeout_ms`, narrow the scan with an indexed helper ' +
          '(`helpers.byClass` / `byTypename` / `withProp` / `byReferrerEdge`), or run `dry_run: true` first — a nested ' +
          'walk over `.references` inside a `nodes.forEach` costs edge-visits, not node-visits.',
        timeoutProgress(budget),
        ...edgeLoopCostHints(code as string, null, timeout_ms).map(
          h => `⚠️ ${h}`,
        ),
      );
      if (save_as != null) {
        footer.push(
          `Not saved as "${save_as}" — a partial result would be indistinguishable from a complete one on reload.`,
        );
      }
    }
    if (budget.exceeded) {
      // A partial walk that also produced NO value is not a degraded answer, it
      // is no answer — and it prints as a bare `undefined`, which is exactly
      // what a legitimate empty census looks like. Refuse it instead: the
      // accumulator is usually assigned after the loops, so this is the common
      // shape of the failure, not an edge case.
      const producedNothing =
        sandbox.result === undefined || sandbox.result === null;
      if (producedNothing) {
        return limitErrorResult(
          `Walk aborted after ${formatNumber(budget.max)} node visits (max_nodes) and the code assigned no \`result\`. ` +
            'Refusing to return the empty value: an aborted walk that produced nothing is indistinguishable from a genuine empty result, ' +
            'and reads as "this pattern is not in the heap".\n\n' +
            `This snapshot has ${formatNumber(getSnapshotMetadata()?.nodeCount ?? 0)} nodes, so the default budget allows ~6 full passes. ` +
            'Either raise `max_nodes`, narrow the scan with an indexed helper (`helpers.byClass` / `byTypename` / `withProp`) instead of a full ' +
            '`snapshot.nodes` walk, or assign to `result` incrementally so a partial answer is still meaningful — then re-run.',
          limitError('max_nodes', budget, timeout_ms, false),
        );
      }
      footer.push(
        `⚠️ Walk aborted after ${formatNumber(budget.max)} node visits (max_nodes). The value above is PARTIAL. ` +
          'Raise max_nodes, or narrow the scan with an indexed helper (`helpers.byClass` / `byTypename` / `withProp`) instead of a full `snapshot.nodes` walk.',
      );
      if (save_as != null) {
        footer.push(
          `Not saved as "${save_as}" — a partial result would be indistinguishable from a complete one on reload.`,
        );
      }
    } else if (budget.visited > 0) {
      footer.push(`nodes_visited: ${formatNumber(budget.visited)}`);
      if (edgeSkipTotal() > 0) {
        const t = edgeSkips;
        footer.push(
          `⚠️ skipped_edge_reads: ${formatNumber(edgeSkipTotal())} — the walk hit edges it could not read and SKIPPED them rather than failing ` +
            `(${formatNumber(t.malformed)} malformed, ${formatNumber(t.iteration)} truncated an edge list, ${formatNumber(t.target)} unreadable target). ` +
            `First error: ${t.firstError ?? 'none'}. This counts READS, not distinct edges — several helpers can walk the same node in one eval — so it is an upper bound on how short the counts above are. ` +
            '`snapshot.__skippedEdges` has the same breakdown inside the eval.',
        );
      }
      const stride = budget.sampleEvery ?? 1;
      if (stride > 1) {
        footer.push(
          `⚠️ ESTIMATE — sampled 1-in-${formatNumber(stride)}: the walk considered ` +
            `${formatNumber(budget.seen ?? 0)} nodes and ran your callback on ` +
            `${formatNumber(budget.visited)} of them. **Counts above are roughly ` +
            `${formatNumber(stride)}x low**; multiply to estimate, and re-run with ` +
            '`sample: 1` before recording any number. A ZERO here is not absence — ' +
            `a population smaller than ~${formatNumber(stride)} is easily missed entirely.`,
        );
      }
      // A whole-heap walk that matched NOTHING is reported as a confident
      // negative — "there are no closures with captured scopes" — when the
      // overwhelmingly likelier cause is a predicate that cannot match.
      //
      // The edge-type filter is the canonical way to get here: a JSFunction's
      // hop to its Context is an `internal` edge NAMED `context`, so the
      // reflexive `e.type === 'context'` matches zero edges on every heap and
      // returns a clean 0 with no error. That silent zero is worse than a
      // throw, because nothing in the output suggests re-checking the filter.
      if (
        (budget.sampleEvery ?? 1) === 1 &&
        budget.visited >= ZERO_MATCH_WALK_THRESHOLD &&
        isEmptyCensusResult(sandbox.result)
      ) {
        footer.push(
          `⚠️ ZERO matches over ${formatNumber(budget.visited)} node visits. This may be a real negative — ` +
            'but a whole-heap walk that matches nothing is more often a predicate that cannot match. ' +
            'Check the edge-type filter first: a closure→scope hop is an `internal` edge NAMED `context` ' +
            "(`e.name_or_index === 'context'`), NOT `e.type === 'context'`; `props()` adds provenance keys so " +
            'shape tests must use `helpers.shapeKeys`/`hasShape`; and `byClass` needs the exact class name. ' +
            'Confirm with a deliberately broad version of the same predicate before recording this as "not present".',
        );
      }
    }
    if (save_as != null && !budget.exceeded) {
      footer.push(
        nothingToSave
          ? `Not saved as "${save_as}" — \`result\` was undefined, and a saved \`undefined\` is indistinguishable from a name that was never saved. Assign the value you want to keep to \`result\` (do NOT \`return\` at the top level) and re-run.`
          : `Saved as "${save_as}" — read it back in a later call with \`helpers.load("${save_as}")\`.` +
              savedPopulationNote(save_as, sandbox.result, currentHandle),
      );
    }
    // ONCE per session: the helper surface, in signature form. A session that
    // does not know the API writes evals against invented helpers — measured,
    // four in a row — and the recovery path (`mode:"describe_env"`) is a
    // ~10 KB document nobody reaches for mid-probe. Fifteen lines here costs
    // a fraction of that and arrives before the first mistake.
    // Honour the session-level suppression too. The once-per-session guard is
    // scoped to the PROCESS, and an analysis loop that spawns a fresh server
    // per batch therefore pays this on the first eval of every batch — which,
    // across a long sweep, is the single largest repeated block of text the
    // server emits. A caller that has already read it can now turn it off for
    // good with memlab_snapshots({suppress_suggestions: true}).
    // Order matters, and both halves mutate. `suggestionsSuppressed` ADVANCES
    // the trailer budgets, so asking it on every eval spent one of the 12
    // global slots on a note emitted at most once per process — starving a
    // later tool of its own first-time trailer, and suppressing this cheat
    // sheet outright once 12 trailers had already been printed. `noteAlreadyEmitted`
    // is the non-marking read, so the budget is consulted only for the one
    // call that is otherwise about to print, and the note stays unmarked when
    // suppression wins.
    if (
      !noteAlreadyEmitted('eval:helper-cheatsheet') &&
      !suggestionsSuppressed('eval') &&
      shouldEmitNote('eval:helper-cheatsheet')
    ) {
      footer.push(
        'helpers (once per session; `helpers.help()` / `helpers.help("name")` for signatures, `mode:"describe_env"` for everything): ' +
          'walk(id, "a.b.c") follows a path without throwing ({id, stoppedAt, available}); ' +
          'walk({name: pred}, {collect}) runs SEVERAL predicates in ONE pass — the ' +
          'node budget is cumulative across the eval, so two forEach passes on a ' +
          'multi-million-node graph aborts; byClass, nodesByClass, iterByClass, ' +
          'byTypename, withProp, byEdgeName, allByEdgeName, byContextVar, hasShape, shapeKeys, queryNodes, findWithin ' +
          '(name-based: they read 0 on a MINIFIED build — use module(name) / moduleExportProp(name, prop, {class}) there); ' +
          'retainedSize(id), retainedSizes(ids), aggregateRetained(ids) — ' +
          '(node.retainedSize reads through retainedSize(id)); rootPath, pathBetween, owner, contextOf, ' +
          'groupReferrersByEdge, detachedNamed, listenerRecords, closureCensus; ' +
          'entries/mapEntries/elements/setElements for Map/Set/array contents ' +
          '(they hang off internal `table`/`elements` edges, not properties); ' +
          'save/load/listSaved keep an id set SERVER-SIDE across calls, which is ' +
          'how a multi-step investigation avoids printing ids into the transcript.',
      );
    }
    if (memoryStopped) {
      footer.push(
        `⚠️ MEMORY LIMIT — the walk was stopped: ${memoryStop != null ? new MemoryExceeded(memoryStop).message : 'the server heap neared its limit'} (an eval may take it to ${Math.round(evalHeapFraction * 100)}%). The value above is PARTIAL. ` +
          'Accumulate less (counts rather than node lists), or unload snapshots you are done with.' +
          (save_as != null ? ` Not saved as "${save_as}".` : ''),
      );
    }
    if (footer.length > 0) {
      output += '\n\n--- ' + footer.join('\n');
    }

    return stopped != null
      ? structuredResult(output, {
          error: limitError(stopped, budget, timeout_ms, true),
        })
      : toolResult(output);
  } catch (err) {
    const tagged = (err as {memlabWrapperLines?: unknown} | null)
      ?.memlabWrapperLines;
    const loc =
      mode == null || mode === 'eval'
        ? locateEvalError(err, {
            code: code ?? '',
            prelude,
            wrapperLines: typeof tagged === 'number' ? tagged : wrapperLines,
          })
        : null;
    if (isScriptTimeout(err)) {
      return limitErrorResult(
        timedOutMessage(code ?? '', timeout_ms, budget),
        limitError('timeout', budget, timeout_ms, false),
      );
    }
    return errorResult(new Error(actionableEvalError(err, loc)));
  }
}

/**
 * Measures a per-edge path walk on the loaded snapshot for the lint cost hint:
 * the node's edge count, and the median cost of the helper on an even sample
 * of its targets (about 2 s at most). Null with no snapshot loaded.
 */
function edgeLoopMeasurer():
  ((call: EdgeLoopCall, id: number) => EdgeLoopMeasure | null) | null {
  let snapshot: IHeapSnapshot;
  try {
    snapshot = getSnapshot({allowLight: true});
  } catch {
    return null;
  }
  // A light load has no shortest-path edges, so stableKey returns at once.
  const light = isLightSnapshot();
  return (call, id) => {
    if (call.over === 'nodes') return measureFullWalk(snapshot, light);
    const node = snapshot.getNodeById(id);
    if (node == null) return null;
    const list = lazyEdges(node, call.over) ?? node[call.over];
    const all = [...list];
    if (light || all.length === 0) {
      return {
        nodeId: id,
        edges: all.length,
        perCallMs: null,
        sampled: 0,
        light,
      };
    }
    stableKeyOf(snapshot, node);
    const want = Math.min(12, all.length);
    const times: number[] = [];
    const started = Date.now();
    for (let k = 0; k < want && Date.now() - started < 2000; k++) {
      const e = all[Math.floor((k * all.length) / want)];
      const target = call.over === 'references' ? e.toNode : e.fromNode;
      const t0 = process.hrtime.bigint();
      stableKeyOf(snapshot, target);
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    times.sort((a, b) => a - b);
    return {
      nodeId: id,
      edges: all.length,
      perCallMs: times.length > 0 ? times[Math.floor(times.length / 2)] : null,
      sampled: times.length,
    };
  };
}

/** `stableKey` on a sample of nodes spread over the whole snapshot. */
function measureFullWalk(
  snapshot: IHeapSnapshot,
  light: boolean,
): EdgeLoopMeasure {
  const count = snapshot.nodes.length;
  if (light || count === 0) {
    return {nodeId: 0, edges: count, perCallMs: null, sampled: 0, light};
  }
  const want = Math.min(12, count);
  const times: number[] = [];
  const started = Date.now();
  for (let k = 0; k < want && Date.now() - started < 2000; k++) {
    const node = snapshot.nodes.get(Math.floor((k * count) / want));
    if (node == null) continue;
    const t0 = process.hrtime.bigint();
    stableKeyOf(snapshot, node);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  return {
    nodeId: 0,
    edges: count,
    perCallMs: times.length > 0 ? times[Math.floor(times.length / 2)] : null,
    sampled: times.length,
  };
}

/**
 * `structuredContent.error` of an eval a limit stopped: which limit, its
 * value (ms, node visits, or heap bytes), and what the run did before it.
 * `partial` is true when the partial `result` was returned.
 */
function limitError(
  kind: EvalStop,
  budget: VisitBudget,
  timeoutMs: number | undefined,
  partial: boolean,
): Record<string, unknown> {
  const limit =
    kind === 'timeout'
      ? (timeoutMs ?? null)
      : kind === 'max_nodes'
        ? budget.max
        : memoryStop != null
          ? Math.round(evalHeapFraction * memoryStop.limitBytes)
          : null;
  return {
    kind,
    limit,
    elapsed_ms: Date.now() - walkStats.startedAt,
    nodes_visited: budget.visited,
    edges_visited: walkStats.edges,
    partial,
    ...(kind === 'memory' && memoryStop != null
      ? {
          heap_used_bytes: memoryStop.usedBytes,
          heap_limit_bytes: memoryStop.limitBytes,
        }
      : {}),
  };
}

/** An error result that also carries `structuredContent.error`. */
function limitErrorResult(text: string, error: Record<string, unknown>) {
  return {...errorResult(new Error(text)), structuredContent: {error}};
}

/** What a timed-out run did before it was stopped, as one JSON line. */
function timeoutProgress(budget: VisitBudget): string {
  return `partial: ${JSON.stringify({
    edges_visited: walkStats.edges,
    nodes_visited: budget.visited,
    elapsed_ms: Date.now() - walkStats.startedAt,
  })}`;
}

/** A timeout with nothing to return: what ran, and how to keep the next one. */
function timedOutMessage(
  code: string,
  timeoutMs: number | undefined,
  budget: VisitBudget,
): string {
  return [
    `Execution timed out after ${formatNumber(timeoutMs ?? 0)}ms with nothing assigned to \`result\`. ` +
      'Increase timeout_ms, or narrow the scan (filter earlier, use a dedicated tool like ' +
      'memlab_find_by_property/memlab_property_distribution instead of a full snapshot.nodes walk). ' +
      'Assign the accumulator to `result` BEFORE the loop (`const out = {}; result = out;`), so a timeout returns what was counted.',
    timeoutProgress(budget),
    ...edgeLoopCostHints(code, null, timeoutMs ?? null),
  ].join('\n');
}

/**
 * The code's top-level `const` / `let` / `var` values, read from the context
 * a timed-out script ran in. Names the sandbox itself provides are skipped, and
 * so are functions and values still undefined (or in their TDZ).
 */
function salvageTopLevel(
  context: vm.Context,
  code: string,
  reserved: Set<string>,
): {value: Record<string, unknown>; names: string[]} | null {
  const names = [
    ...new Set(
      [
        ...stripComments(code).matchAll(
          /(?:^|[;{}\n])\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,
        ),
      ].map(m => m[1]),
    ),
  ]
    .filter(n => !reserved.has(n))
    .slice(0, 12);
  if (names.length === 0) return null;
  let read: Record<string, unknown>;
  try {
    read = new vm.Script(
      `(() => { const __out = {};\n${names
        .map(n => `try { __out[${JSON.stringify(n)}] = ${n}; } catch (e) {}`)
        .join('\n')}\nreturn __out; })()`,
    ).runInContext(context, {timeout: 2000}) as Record<string, unknown>;
  } catch {
    return null;
  }
  const value: Record<string, unknown> = {};
  for (const n of names) {
    const v = read[n];
    if (v === undefined || typeof v === 'function') continue;
    value[n] = v;
  }
  const kept = Object.keys(value);
  return kept.length === 0 ? null : {value, names: kept};
}

/**
 * True for the `vm` module's wall-clock timeout.
 *
 * Keyed on `err.code`, which is a documented Node error code, with the message
 * text only as a fallback. Matching the prose alone couples salvaging a partial
 * result to V8's exact wording: a reworded message would silently stop matching
 * and quietly revert to throwing away the partial value, which is the behaviour
 * this branch exists to prevent.
 */
function isScriptTimeout(err: unknown): boolean {
  // Deliberately NOT `err instanceof Error`. `vm` raises this from the script's
  // OWN realm, whose `Error` is a different constructor, so a cross-realm
  // instanceof is false — measured, not assumed. Gating on it made the salvage
  // below unreachable: every wall-clock timeout fell through to `throw err` and
  // the partial `result` was discarded, which is the exact behaviour this
  // branch was written to end.
  if (err == null || typeof err !== 'object') return false;
  const e = err as {code?: unknown; message?: unknown};
  if (e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return true;
  return (
    typeof e.message === 'string' &&
    e.message.includes('Script execution timed out')
  );
}

// Map the opaque VM errors that the documented calling-convention mistakes
// produce into actionable guidance (Feedback §3).
function actionableEvalError(
  err: unknown,
  loc: EvalErrorLocation | null = null,
): string {
  const raw = err instanceof Error ? err.message : String(err);
  // The location goes right under the message, before any hint.
  const msg = loc != null ? `${raw}\n${formatEvalLocation(loc)}` : raw;
  if (isScriptTimeout(err)) {
    return `Execution timed out. Increase timeout_ms, or narrow the scan (filter earlier, use a dedicated tool like memlab_find_by_property/memlab_property_distribution instead of a full snapshot.nodes walk).`;
  }
  const hint = notIterableHint(raw) ?? evalErrorHint(raw);
  return hint != null
    ? `${msg}\nHint: ${hint}\n${VALIDATE_WITHOUT_LOADING}`
    : `${msg}\n${VALIDATE_WITHOUT_LOADING}`;
}

/**
 * Every eval failure ends with this.
 *
 * `mode: "lint"` and `dry_run` already existed and were, in a long measured
 * session, not found until someone read the schema for an unrelated reason —
 * after four failed evals, each of which had cost a full snapshot load in CLI
 * mode (snapshots are not resident across `memlab-cli.js script` invocations).
 * The skill states the rule this violates: a fallback nobody finds at the
 * moment of failure is not a fallback. So the failure path names it.
 */
const VALIDATE_WITHOUT_LOADING =
  'Iterate cheaply: `memlab_eval({code, mode: "lint"})` checks syntax and helper ' +
  'names WITHOUT loading a snapshot, and `dry_run: true` reports the walk it ' +
  'would do before doing it. `mode: "describe_env"` lists every helper and its ' +
  'signature.';

/**
 * What a `save_as` reply says about the saved value as a population: its id
 * count and where to pass it, or that it is not a node-id list.
 */
export function savedPopulationNote(
  name: string,
  value: unknown,
  handle: string,
): string {
  const ids = idsOfValue(value);
  if (ids == null) {
    return ' Not a node-id list, so it is not a population other tools can read.';
  }
  return (
    ` **Population \`${name}\`: ${formatNumber(ids.length)} node id(s) on \`${handle}\`** — ` +
    `pass \`population: "${name}"\` to memlab_retainer_summary, memlab_trace_all, memlab_what_if, memlab_island_doors or memlab_validate_finding (with a ladder).`
  );
}

/**
 * The node ids in a saved result (`save_as` / `helpers.save`): an array of
 * ids, or of objects with a numeric `id`. Refused when the name is unknown,
 * when it was saved against another snapshot (ids are per capture), or when
 * it holds no ids.
 */
export function savedIds(
  name: string,
  currentHandle: string,
): {ids: number[]} | {error: string} {
  const entry = getSavedResult(name);
  if (entry == null) {
    return {
      error: `No saved result named "${name}". Saved names: ${savedNames().join(', ') || '(none)'}.`,
    };
  }
  if (entry.handle !== currentHandle) {
    return {
      error: `"${name}" was saved against snapshot "${entry.handle}" and the current snapshot is "${currentHandle}"; node ids are per capture, so its ids do not name the same objects here.`,
    };
  }
  const v = entry.value;
  // A Set made in the sandbox is from another realm, so not `instanceof Set`.
  const isSet = Object.prototype.toString.call(v) === '[object Set]';
  const list: unknown[] = Array.isArray(v)
    ? v
    : isSet
      ? [...(v as Set<unknown>)]
      : [];
  const ids = list
    .map(x =>
      typeof x === 'number'
        ? x
        : x != null && typeof (x as {id?: unknown}).id === 'number'
          ? (x as {id: number}).id
          : null,
    )
    .filter((x): x is number => x != null && Number.isInteger(x));
  if (ids.length === 0 && list.length > 0) {
    return {
      error: `"${name}" holds no node ids (an array of ids, or of objects with an \`id\`).`,
    };
  }
  if (!Array.isArray(v) && !isSet) {
    return {
      error: `"${name}" is not a list of node ids (it is ${v === null ? 'null' : typeof v}).`,
    };
  }
  return {ids};
}

function savedNames(): string[] {
  return listSavedResults()
    .map(r => r.name)
    .sort();
}

/** One-line shape description so `list_saved` is useful without re-dumping the data. */
function describeSavedValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value))
    return `array (${formatNumber(value.length)} items)`;
  if (typeof value === 'string') {
    return `string (${formatNumber(value.length)} chars)`;
  }
  if (typeof value === 'object') {
    // The sandbox is seeded with the host realm's Map/Set/Date/typed arrays, so
    // `instanceof` holds for values built inside eval. Without these cases every
    // one of them reports `object (0 keys)` — a container holding millions of
    // entries would look empty here.
    if (value instanceof Map) {
      return `Map (${formatNumber(value.size)} entries)`;
    }
    if (value instanceof Set) {
      return `Set (${formatNumber(value.size)} items)`;
    }
    if (value instanceof Date) {
      return `Date (${value.toISOString()})`;
    }
    if (ArrayBuffer.isView(value)) {
      const ctor = value.constructor?.name ?? 'TypedArray';
      const len = (value as unknown as {length?: number}).length;
      return typeof len === 'number'
        ? `${ctor} (${formatNumber(len)} items)`
        : `${ctor} (${formatNumber(value.byteLength)} bytes)`;
    }
    const keys = formatNumber(Object.keys(value as object).length);
    // A named constructor (WeakMap, a class instance, …) is reported by name so
    // a `0 keys` line is attributable rather than just puzzling.
    const ctor = (value as {constructor?: {name?: string}}).constructor?.name;
    return ctor == null || ctor === 'Object'
      ? `object (${keys} keys)`
      : `${ctor} (${keys} own keys)`;
  }
  return typeof value;
}

function describeSaved(): string {
  const saved = listSavedResults();
  if (saved.length === 0) {
    return [
      '# Saved result sets: (none)',
      '',
      'Save one by passing `save_as: "<name>"` on a memlab_eval call, or calling `helpers.save("<name>", value)` inside your code.',
      'Read it back in a later call with `helpers.load("<name>")`.',
      'Saved sets last for the SERVER SESSION and survive loading another snapshot, so a baseline scan can be compared against a later rung. The snapshot each was saved against is recorded: reading one back under a different snapshot is refused unless you pass `{allowCrossSnapshot: true}`, because node ids are per-capture.',
    ].join('\n');
  }
  const current = getCurrentHandle();
  return [
    `# Saved result sets (${saved.length}) — session-scoped`,
    '',
    markdownTable(
      ['name', 'saved against', 'shape'],
      saved.map(r => [
        r.name,
        r.handle === current ? `${r.handle} (current)` : r.handle,
        describeSavedValue(getSavedResult(r.name)?.value),
      ]),
    ),
    '',
    'Read one back with `helpers.load("<name>")`. Ids saved against another snapshot need `helpers.load("<name>", {allowCrossSnapshot: true})` — and are only meaningful if the value is counts/strings/shapes rather than node ids.',
  ].join('\n');
}

/**
 * A result that says "none of them" — 0, `[]`, `{}`, or an empty Map/Set.
 *
 * `undefined`/`null` are deliberately NOT included: those mean "the code
 * assigned nothing", which is a different failure and is already handled.
 */
export function isEmptyCensusResult(v: unknown): boolean {
  if (v === 0) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (v instanceof Map || v instanceof Set) return v.size === 0;
  if (v != null && typeof v === 'object') {
    return Object.keys(v as Record<string, unknown>).length === 0;
  }
  return false;
}

/**
 * How many node visits make a zero result worth questioning.
 *
 * Below this the caller probably scanned an indexed subset and legitimately
 * found nothing; above it they walked the whole graph and got no match, which
 * is far more often a wrong predicate than an empty heap.
 */
const ZERO_MATCH_WALK_THRESHOLD = 100000;

/**
 * Property names that make an object look like an event-listener record. Kept
 * identical to `stale-collections.ts` on purpose: two tools disagreeing about
 * what a listener record IS produces two incomparable counts of the same thing.
 */
const LISTENER_CALLBACK_PROPS = new Set([
  'callback',
  'fn',
  'handler',
  'listener',
]);
const LISTENER_CONTEXT_PROPS = new Set([
  'context',
  'ctx',
  'this',
  'target',
  'scope',
]);

/**
 * Syntax-check an eval and report what it references — WITHOUT a snapshot.
 *
 * The only way to discover a typo in a 40-line eval used to be to pay a 2–4
 * minute snapshot load first, which is enough friction that most exploratory
 * ideas were never written down. Everything here is decidable from the source
 * text alone, so the cost of a wrong guess drops from minutes to seconds.
 */
function lintEval(
  code: string,
  measure: ((call: EdgeLoopCall, id: number) => EdgeLoopMeasure | null) | null,
  timeoutMs: number,
): string {
  const lines: string[] = ['## memlab_eval lint — nothing was executed', ''];
  if (code.trim() === '') {
    return 'Pass `code` to lint. Nothing to check.';
  }

  let syntaxOk = true;
  try {
    // Compiling does not run anything; it is the same parse the real call does.
    compileEvalSource(code, 'memlab_eval_lint');
    lines.push('- **Syntax:** parses cleanly.');
  } catch (err) {
    syntaxOk = false;
    lines.push(
      `- **Syntax ERROR:** ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!/\bresult\s*=/.test(code) && !hasTopLevelReturn(code)) {
    lines.push(
      '- ⚠ **No assignment to `result`** — the call will run and return nothing. This is the single most common eval mistake.',
    );
  }

  const referenced = helperRefs(code).sort();
  if (referenced.length > 0) {
    lines.push(`- **Helpers referenced:** ${referenced.join(', ')}.`);
    const table: readonly string[] = HELPER_NAMES;
    {
      const unknown = referenced.filter(n => !table.includes(n));
      if (unknown.length === 0) {
        lines.push('  All exist.');
      } else {
        for (const name of unknown) {
          const lower = name.toLowerCase();
          const synonym = HELPER_SYNONYMS[name];
          const near = [
            ...(synonym != null ? [synonym] : []),
            ...table.filter(
              n =>
                n !== synonym &&
                (n.toLowerCase().includes(lower) ||
                  lower.includes(n.toLowerCase()) ||
                  editDistanceWithin(n.toLowerCase(), lower, 2)),
            ),
          ];
          lines.push(
            `  - ❌ \`helpers.${name}\` does not exist.` +
              (near.length > 0
                ? ` Did you mean ${near.slice(0, 4).join(', ')}?`
                : ''),
          );
        }
      }
    }
  }

  const fullWalk = FULL_HEAP_WALK.test(code);
  const nesting = maxTraversalNesting(code);
  if (fullWalk) {
    lines.push(
      `- **Full-heap walk:** yes${nesting > 0 ? `, with a nested \`.references\`/\`.referrers\` traversal at depth ${nesting}` : ''}.` +
        (nesting >= 2
          ? ' At depth 2 or more the cost is edge-visits and typically runs for minutes — run `dry_run: true` against the loaded snapshot for a concrete estimate.'
          : ''),
    );
  } else {
    lines.push('- **Full-heap walk:** none detected by text match.');
  }

  for (const h of edgeLoopCostHints(stripComments(code), measure, timeoutMs)) {
    lines.push(`- ⚠ ${h}`);
  }
  for (const r of contextTypeRefusal(stripComments(code))) {
    lines.push(`- ❌ ${r}`);
  }
  for (const r of arrayMethodMisuse(stripComments(code))) {
    lines.push(`- ❌ ${r}`);
  }
  for (const r of protoKeyTrap(stripComments(code))) {
    lines.push(`- ⚠ ${r}`);
  }

  lines.push(
    '',
    syntaxOk
      ? '_Re-run with `mode:"eval"` (the default) to execute._'
      : '_Fix the syntax error first._',
  );
  return lines.join('\n');
}

/** Start of a pre-scan refusal; `memlab_eval_across` stops on it. */
export const LINT_REFUSED = 'Refused before the scan:';

/**
 * Mistakes decidable from the source alone, each of which otherwise costs a
 * full scan: a helper typo used after a whole-heap walk throws only once the
 * walk is done, code that never sets `result` returns nothing after it, and a
 * closure-to-scope hop filtered on `e.type === 'context'` matches no edge on
 * any heap and returns a confident zero.
 */
function lintRefusals(source: string, helperNames: string[]): string[] {
  const code = stripComments(source);
  const out: string[] = [];
  const unknown = helperRefs(code).filter(n => !helperNames.includes(n));
  for (const name of unknown) {
    const lower = name.toLowerCase();
    const synonym = HELPER_SYNONYMS[name];
    const near = [
      ...(synonym != null ? [synonym] : []),
      ...helperNames.filter(
        n =>
          n !== synonym &&
          (n.toLowerCase().includes(lower) ||
            lower.includes(n.toLowerCase()) ||
            editDistanceWithin(n.toLowerCase(), lower, 2)),
      ),
    ];
    out.push(
      `\`helpers.${name}\` does not exist.` +
        (near.length > 0
          ? ` Did you mean ${near.slice(0, 4).join(', ')}?`
          : ` No helper has a similar name. The helpers are: ${helperNames.join(', ')}.`),
    );
  }
  // Printing, saving and defining are outputs too.
  if (
    !/\bresult\b/.test(code) &&
    !/\bconsole\s*\.|(?:\bhelpers|(?<![\w$.])h)\.(save|remember|defineFn)\b|(?<![\w$.])ctx\s*[.[]/.test(
      code,
    ) &&
    !hasTopLevelReturn(source)
  ) {
    out.push(
      'Nothing sets `result` and there is no top-level `return`, so the call would run and return nothing.',
    );
  }
  out.push(...contextTypeRefusal(code));
  out.push(...arrayMethodMisuse(code));
  return out;
}

function contextTypeRefusal(code: string): string[] {
  if (!/\.type\s*===?\s*['"`]context['"`]/.test(code)) return [];
  // Code that reaches a scope object first is filtering that scope's
  // variables, where `context` IS the edge type.
  if (/Context|scope|byContextVar|name_or_index/.test(code)) return [];
  return [
    "`e.type === 'context'` with no scope object in sight: a closure's hop to its scope is an `internal` edge NAMED `context`, so this matches nothing on any heap. Use `e.name_or_index === 'context'`, or `helpers.byContextVar(name)` for a captured variable.",
  ];
}

function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function describeEnv(section?: string): string {
  const all = describeEnvLines();
  if (section == null || section.trim() === '') return all.join('\n');
  const wanted = section.trim().toLowerCase();
  // Split on `## ` headings and keep the ones that match. The calling
  // conventions always travel with the answer: they are what an eval gets wrong
  // when it is written from a partial read of this document.
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const line of all) {
    if (line.startsWith('## ')) {
      if (current.length > 0) blocks.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current);
  const headings = blocks
    .map(b => b[0])
    .filter(h => h.startsWith('## '))
    .map(h => h.slice(3));
  const isConventions = (heading: string): boolean =>
    heading.toLowerCase().includes('calling convention');
  const required = blocks.filter(b => isConventions(b[0]));
  const matched = blocks.filter(
    b =>
      b[0].startsWith('## ') &&
      b[0].toLowerCase().includes(wanted) &&
      !isConventions(b[0]),
  );
  // Naming the calling conventions is not a miss. That block is kept out of
  // `matched` only because `required` always emits it, so treating it as
  // unmatched answered `section: "calling"` — or "convention", or the
  // "(REQUIRED)" in its own heading — with `no section matches`, for the one
  // section guaranteed to be in every reply.
  const wantedConventions = required.some(b =>
    b[0].toLowerCase().includes(wanted),
  );
  if (matched.length === 0 && !wantedConventions) {
    return [
      `# memlab_eval environment — no section matches "${section}"`,
      '',
      `Sections: ${headings.map(h => `"${h}"`).join(', ')}.`,
      'Omit `section` for the whole document.',
    ].join('\n');
  }
  return [
    '# memlab_eval environment (filtered)',
    '',
    ...required.flatMap(b => [...b, '']),
    ...matched.flatMap(b => [...b, '']),
    `_Other sections: ${headings
      .filter(h => !isConventions(h) && !matched.some(b => b[0].slice(3) === h))
      .map(h => `"${h}"`)
      .join(', ')}. Omit \`section\` for all of them._`,
  ].join('\n');
}

/**
 * What each collection helper returns, for `describe_env` and for the lint
 * that flags an array method on a helper that does not return an array.
 * `ids[]` is `number[]`; `nodes[]` holds node objects; `rows[]` holds plain
 * objects. Every other value is named as it is.
 */
export const HELPER_RETURNS: Readonly<Record<string, string>> = {
  byIds: 'nodes[]',
  node: 'node | null',
  byClass: 'ids[]',
  byTypename: 'ids[]',
  byShape: 'ids[]',
  withProp: 'ids[]',
  byEdgeName: 'ids[]',
  byReferrerEdge: 'ids[]',
  targets: 'ids[]',
  byContextSlot: 'ids[]',
  byContextVar: 'ids[]',
  stringsWithPrefix: 'ids[]',
  newest: 'ids[]',
  detachedElements: 'ids[]',
  iterByClass: 'nodes[]',
  nodesByClass: 'nodes[]',
  iterByType: 'nodes[]',
  setElementNodes: 'nodes[]',
  mapEntryNodes: 'rows[] ({keyNode, valueNode})',
  mapEntries: 'rows[] ({key, value})',
  entryNodes: 'rows[] ({keyNode, valueNode})',
  setElements: 'rows[] (briefs)',
  entries: 'rows[] ({key, value})',
  classCounts: 'rows[]',
  histogram: 'rows[] ({key, count})',
  groupCount: 'rows[] ({key, count})',
  contextSlotCensus: 'rows[]',
  closureCensus: 'rows[]',
  listenerRecords: 'rows[]',
  detachedNamed: 'rows[] ({id, name})',
  allByEdgeName: 'rows[]',
  sampleNatives: 'rows[]',
  memoCacheSlots: 'rows[]',
  fiberHooks: 'rows[]',
  fibersOf: 'ids[]',
  parallelArrays: 'rows[] ({length, shape, arrays, sharedElements, retained})',
  hookQueueChain: 'object {length, bytes, terminated, …} | null',
  sample: 'the same items, as an array',
  hooks: 'rows[] | null',
  pathAll: 'object {ids, hops} — use `.ids`',
  walkChain: 'object {length, terminated, …}',
  pathBetween: 'object {found, exhausted, path}',
  aggregateRetained: 'object {retained, exact}',
  retainedSizes: 'object {id: bytes}',
  countShapes: 'object {shape: count}',
  props: 'object',
  ownProps: 'object (for-of iterable as [name, value])',
  ownPropNodes: '[name, node][]',
  forEachNode: 'undefined',
  nodes: 'iterable of nodes',
  edges: 'iterable of edges',
  shapeKeys: 'Set<string> — use `.size` / `.has`',
  module: 'object | null',
  ctxVars: 'object | null',
  promiseReactions: 'object | null',
  value: 'number | null',
  numbersCaptured: 'boolean',
  owner: 'object',
  elements: 'object | null',
  pathTree: 'object',
  countStrings: 'number',
  moduleState: 'rows[] | null',
  fiberText: 'rows[] ({fiber, text})',
  retainedSize: 'number',
  arrayLen: 'number',
  arrayInfo: '{length, exact, lower, upper, method, elementsKind, note}',
  len: 'number',
};

const ARRAY_METHODS =
  /^\s*\.\s*(map|filter|forEach|reduce|slice|some|every|find|findIndex|flatMap|sort|concat|includes|join|indexOf|length|at)\b/;

/**
 * `helpers.X(...).map(...)` where X does not return an array: the cheapest
 * place to catch it is before a load that takes a minute.
 */
export function arrayMethodMisuse(code: string): string[] {
  const out = new Set<string>();
  const re = /helpers\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (let m = re.exec(code); m != null; m = re.exec(code)) {
    const shape = HELPER_RETURNS[m[1]];
    if (shape == null || /\[\]/.test(shape) || shape.startsWith('the same')) {
      continue;
    }
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < code.length && depth > 0; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') depth--;
    }
    const after = ARRAY_METHODS.exec(code.slice(i));
    // A Set has its own forEach, and `object {length, …}` its own `length`.
    const fields =
      /\{([^}]*)\}/
        .exec(shape)?.[1]
        .split(',')
        .map(f => f.trim()) ?? [];
    if (
      after != null &&
      !(shape.startsWith('Set') && after[1] === 'forEach') &&
      !fields.includes(after[1])
    ) {
      out.add(
        `\`helpers.${m[1]}(...).${after[1]}\`: \`${m[1]}\` returns ${shape}, not an array.`,
      );
    }
  }
  return [...out];
}

/**
 * `const by = {}; … by[node.name] …`: a plain object keyed by heap names. A
 * key of `constructor`, `toString` or `__proto__` reads the prototype, so
 * `by[k].push(…)` throws or `by[k] ??= []` skips it, partway through a scan.
 */
export function protoKeyTrap(code: string): string[] {
  const out: string[] = [];
  const decl =
    /(?:\b(?:const|let|var)\s+|,\s*)([A-Za-z_$][\w$]*)\s*=\s*\{\s*\}/g;
  for (let m = decl.exec(code); m != null; m = decl.exec(code)) {
    const name = m[1];
    // A computed key that is not a literal: a name read off the heap. A
    // `.name[k]` is some other object's property; a spread `...name[k]` is not.
    const dynamic = new RegExp(
      `(?<![\\w$])(?<!(?<!\\.\\.)\\.)${name.replace(/\$/g, '\\$')}\\[\\s*(?!(?:'[^']*'|"[^"]*"|\`[^\`$]*\`|\\d+)\\s*\\])[^\\]]+\\]`,
    );
    if (dynamic.test(code.slice(m.index + m[0].length))) {
      out.push(
        `\`${name}\` is a plain \`{}\` indexed by computed keys. A heap name such as \`constructor\`, \`toString\` or \`__proto__\` reads its prototype instead of a missing key (so \`${name}[k].push\` throws partway through a scan). Use \`new Map()\` or \`Object.create(null)\`.`,
      );
    }
  }
  return out;
}

function describeEnvLines(): string[] {
  return [
    '# memlab_eval environment',
    '',
    '## Calling conventions (REQUIRED)',
    '- Assign your output to `result`, or `return` it: code with a top-level `return` runs as a function body, and the value it returns becomes `result`.',
    '- Iterate all nodes with `snapshot.nodes.forEach(node => { ... })`, `for (const node of snapshot.nodes)` or `helpers.forEachNode(node => { ... })`; `helpers.nodes()` and `helpers.edges()` are the same walks as iterables (edges count against `max_nodes` too). `snapshot.edges.forEach(...)` passes raw edges.',
    '- `node.references` (outgoing) and `node.referrers` (incoming) ARE for-of iterable, and also take `.filter`, `.map`, `.find`, `.some`, `.every`, `.reduce`, `.slice`, `.flatMap`, `.at`, `.forEach` and `.length` (`.toArray()` for a plain array).',
    '- `node.props` is `{name: node}` for its property edges and, on a context, its variables (the first edge of each name).',
    "- Key a tally by heap names with `new Map()` or `Object.create(null)`, not `{}`: a class or property named `constructor`, `toString` or `__proto__` reads the plain object's prototype.",
    '',
    '## In-scope globals',
    "- `helpers.help(name?) -> string` — every helper's signature with a short purpose, or one helper in full with `name` (with near names when it does not exist). Cheaper than this whole page.",
    '- `snapshot` — IHeapSnapshot: `.nodes.forEach(cb)`, `.edges.forEach(cb)`, `.getNodeById(id)`.',
    '- `utils` — @memlab/core utils (e.g. `aggregateDominatorMetrics`, `isFiberNode`, `isDetachedDOMNode`).',
    '- `a`, `b` — only with the `compare_to` parameter: `a` is the active snapshot (the same as `snapshot`) and `b` the one `compare_to` names, both with `.nodes`, `.getNodeById` and the same walk budget. Node ids are not shared between captures: `h.match(nodeOfA)` finds the counterpart in `b`. Helpers read `a`; read `b` through its nodes.',
    '- `helpers.match(nodeOrId, {minScore = 0.5}) -> node | null` — with `compare_to`: the node of `b` that corresponds to this node of `a`. The best class + property-shape + retainer-path candidate (the scoring of `memlab_match_object`) when exactly one scores highest at or above `minScore`, else the node of `b` at the same `stableKey`, else null (no counterpart, or several equally good ones).',
    '- `h` — the same object as `helpers`, shorter to type (`h.byClass(name)`), with short aliases: `h.retained` is `retainedSize`, `h.closureVars` is `ctxVars`, `h.str` is `stringValue`. `mode: "recipes"` has worked examples written with it.',
    '- `helpers` — `serializeNodeSummary`, `serializeNodeDetail`, `formatBytes`, `formatNumber`, `markdownTable`, `isNodeWorthInspecting`, `filterLargestObjects`, `queryNodes`, `groupReferrersByEdge(nodeId)`, `groupByShape(ids, {limit})`, `topRetainers(ids, {limit})`, `referrerChains(id, {depth, limit})`, `edgeWalk(id, [edge names])`, `groupArrayElementsByProperty(arrayNodeId, prop)`, `isOrphaned(nodeId, ownerEdges[])`, `countUniqueTargets(arrayNodeId, prop)`, `retainedSize(id) -> number`, `retainedSizes(ids[]) -> Record<id, bytes>` (an OBJECT keyed by id, NOT an array — use `sizes[id]` or `Object.values(sizes)`, not `.reduce`/`.map` directly).',
    '- Standard JS built-ins (Array, Object, Map, Set, JSON, Math, RegExp, …). No require/process/fs/network.',
    '',
    '## Return shapes',
    '- Every id lookup returns `ids[]` (a plain `number[]`), every node iteration `nodes[]`, every census `rows[]`; none returns an iterator. The rest are named here: `.map` on one of them is the commonest failed eval.',
    ...Object.entries(
      Object.entries(HELPER_RETURNS).reduce<Record<string, string[]>>(
        (acc, [name, shape]) => {
          (acc[shape] ??= []).push(`\`${name}\``);
          return acc;
        },
        {},
      ),
    ).map(([shape, names]) => `- ${shape}: ${names.join(', ')}`),
    '',
    '## Collection / shape / index helpers (prefer these over hand-rolling)',
    '- `helpers.value(nodeOrId, prop?) -> number | null` — the value of a number node (`smi number` / `heap number`), or of the numeric property `prop` of a node: a cap (`maxSize`), a counter, a timer delay. Only a capture with numeric values records them (CDP `captureNumericValue: true`, `v8.writeHeapSnapshot(file, {exposeNumericValues: true})`); otherwise it is null, and `helpers.numbersCaptured()` says false.',
    '- `helpers.numbersCaptured() -> boolean` — whether this capture recorded numeric values.',
    '- `helpers.stringValue(nodeOrId, {maxLen=10000, slices="parent"}) -> string` — text of any string node. Flattens `(concatenated string)` ropes and reads a `(sliced string)` as its whole parent (the snapshot records no slice offset); `slices: "marker"` renders `‹slice›` instead, for grouping. The snapshot keeps only the first 1,024 chars of a flat string, so a longer one comes back cut (with a warning): its `.length` is not the string length, and equal texts are the same string only if `self_size` matches too. `toStringNode().stringValue` returns `<sliced string of @id>` for a slice and throws on a broken rope.',
    '- `helpers.mapEntries(mapId, limit=1000) -> [{key, value}]` and `helpers.setElements(setId, limit=1000) -> [brief]` — CORRECT Map/Set/WeakMap enumeration. Handles browser `internal`-typed backing slots and SMI-value gaps (naive `type === "element"` filtering or positional `[i],[i+1]` pairing silently returns 0 / mispairs). Each brief is a plain summary `{id, name, type, self_size, retained_size, string}`, NOT a node: `.references` on it is undefined. A call that hits its limit prints a warning.',
    '- `helpers.mapEntryNodes(mapId, limit?) -> [{keyNode, valueNode}]` and `helpers.setElementNodes(setId, limit?) -> [node]` — the same enumeration returning NODES (`.references`, `.self_size`, `.id` work; `valueNode` is null for an SMI value), with no default cap. A row has exactly those two fields: `row.key`, `row.value` and `row[0]` are undefined, so read a string key as `helpers.stringValue(row.keyNode)` and a value as `row.valueNode`. Use these to count entries or walk into them. `helpers.entryNodes` is the same helper as `mapEntryNodes`, and a Map row of `mapEntries` / `entries` also answers `.keyNode` / `.valueNode` (not printed). All four also take the backing store of a Map or Set (`table`), or a hidden class (`system / Map`) that only one Map/Set uses, and read the owning collection (with a note).',
    "- `helpers.props(nodeOrId) -> {prop: scalar | {ref, name, type}}` and `helpers.getProp(nodeOrId, name)` — read an object's own properties without the `for (const e of n.references) …` boilerplate. Number-valued props surface as a ref to a `smi number`/`heap number` node; their actual numeric value is not in the snapshot format. ⚠️ **`props()` is for INSPECTION, not for SHAPE MATCHING** — on a node with no `property` edges it falls back to a named internal/shortcut/hidden edge walk and adds `length`/`map`/`__via`/`__note`, so a shape test written against `Object.keys(props(id))` returns ZERO matches on objects that plainly have the shape. Use the next line for that. On a global proxy (`Window / <url>`, `[JSGlobalProxy]`, which holds no page globals) `getProp` reads through its `global_object` edge.",
    '- `helpers.global(name?) -> node | null` — the value of a page global (a property of the main realm\'s global object: the `[JSGlobalObject]` with the most edges, else the object behind `Window / <url>`, else the Node.js `global` object), e.g. `helpers.global("clearInterval")`; no `name` returns the global object itself. The main realm\'s globals are where most owner paths start.',
    '- `helpers.shapeKeys(nodeOrId) -> Set<string>`, `helpers.ownProps(nodeOrId) -> {…}` (also `for (const [name, value] of helpers.ownProps(id))`), `helpers.ownPropNodes(nodeOrId) -> [[name, node]]`, `helpers.hasShape(nodeOrId, ["a","b"], {exact?, exclude?}) -> boolean` — own JS properties ONLY (`property` edges, no `__proto__`, no fallback, no provenance keys). **This is the correct way to ask "what shape is this object".** `hasShape(id, ["element","record"], {exact: true})` is the whole test.',
    '- `helpers.rootPath(nodeOrId, {maxHops?, skipDev?}) -> [{id, name, type, edge}]` — the GC-root path for one node, root first, exactly as `memlab_retainer_trace` walks it (`skipDev: true` = the production path on a dev build). Saves hand-writing the `while (cur.hasPathEdge) cur = cur.pathEdge.fromNode` loop inside a larger eval (which gets rewritten, slightly differently, every time a probe needs to name an owner).',
    '- `helpers.strongPath(nodeOrId, {maxNodes = 2000000}) -> [{id, name, type, edge}] | null` — the shortest root path that crosses no `weak` or `shortcut` edge, root first, in the shape of `rootPath`: the shortest path when it is already strong, else a breadth-first search back over strong referrers (throws past `maxNodes`). Null when only weak references reach the node, i.e. it is collectable.',
    '- `helpers.shapeSignature(nodeOrId, {maxStringLen?}) -> string` — stable shallow content signature (sorted prop names + scalar values) for duplicate-record detection. Numeric values are NOT captured (see `memlab_duplicate_objects`), so records differing only in a number field hash the same.',
    '- `helpers.byClass(name, {type?}) -> ids[]`, `helpers.byTypename(name) -> ids[]`, `helpers.withProp(name, {edgeTypes?}) -> ids[]` — INDEXED id lookups. The class/typename index is built once per snapshot and memoized in a session scratch, so a follow-up call is index-speed, not another full `snapshot.nodes` scan. `byClass` indexes EVERY node type (closure, string, array, native, …), matching `memlab_find_nodes_by_class`; pass `{type: "object"}` to narrow. `byTypename` is object-only because `__typename` is a JS property. (See also the `memlab_duplicate_objects` tool for a ready-made dedup report.)',
    '- ⚠️ **`withProp` matches `property` AND `context` edges by default.** A variable a closure captured is not a property of anything — it is a `context`-typed edge on a `system / Context / scope` node — so a `property`-only match answers `[]` for a population that is plainly there, and a ladder then fits that all-zero series and calls it a verified negative. Pass `{edgeTypes: ["property"]}` when you mean own properties only. The `withProp(...).filter(hasShape)` recipe is unaffected: scopes carry no property edges, so `hasShape` drops them.',
    '- `helpers.allByEdgeName(name, {edgeTypes?, countEntries?}) -> [{holder, holderName, holderType, edgeType, target, targetName, entries}]` — EVERY holder of that name, with what it points at and how many entries that container has. The plural case as the default: a name is rarely held once (`tracedInteractions` had three holders), and a probe that resolves the name and then `break`s on the first — which is how it gets written — measured ONE of three and reported 1 for a population of 1,206. Sum `entries` across the rows, or pick a holder deliberately.',
    '- `helpers.byEdgeName(name) -> ids[]` — every holder of an edge NAMED `name`, whatever its type (`property`, `context`, `internal`, `element`, `hidden`, …). Use when you do not know, or do not care, how the name is attached. It returns HOLDERS: for a page global that is the global object itself, never the value (filter it to closures and it is `[]`); `helpers.global(name)` or `helpers.targets(name)` give the value. `helpers.byContextVar(name, {returns?, chain?}) -> ids[]` is the closure-variable case spelled out: the scopes holding a captured variable of that name (`{returns: "closures"}` for the closures instead). Both are indexed.',
    '- `helpers.nodesByClass(name, {type?}) -> node[]` (alias of `iterByClass`) — the same lookup returning NODE OBJECTS. Prefer it over `byClass`: ids from `byClass` are not all resolvable through `snapshot.getNodeById` — native classes such as `AudioContext` / `OpusRecorder` come back null — so the reflexive `byClass(x).map(id => getNodeById(id).referrers)` throws `Cannot read properties of null` and needs defensive `if (!n) continue` boilerplate on every native-touching eval.',
    '- `helpers.iterByClass(name, {type?}) -> node[]` / `helpers.iterByType(type) -> node[]` — indexed iteration; no full scan, index built once per snapshot.',
    '- `helpers.classCounts({pattern?, type?, minCount?, baseline?, minDelta?}) -> [{name, type, count, selfSize, baselineCount?, delta?}]` — one-pass class histogram, cached; `pattern` is a case-insensitive regex (substring fallback). With `baseline` (a resident snapshot handle) it returns only classes that grew by at least `minDelta` (default 1), largest delta first.',
    '- `helpers.entries(nodeOrId) -> [{key, value}]` — generic container walk: Map/WeakMap (paired, SMI gaps handled), Set/WeakSet, Array (both direct `element` edges and the `(object elements)` backing store), plain object properties. Holes and `__proto__`/`map` are filtered.',
    '- `helpers.walk(nodeOrId, "clearInterval.context.s.table") -> {found, id, node, at, stoppedAt, missingEdge, available}` — follow a path of edges (a dotted string, `[n]` for an element edge, or an array such as `["listeners", 0, "callback"]`) WITHOUT throwing: on a missing hop `id` is null, `at` is the last node reached, `stoppedAt` the part walked, and `available` the edges that node does have. Use it instead of chaining `edgeTarget(...)`, which fails the whole eval with "Cannot read properties of null" at the first missing hop. (`helpers.walk({name: predicate}, {collect?})` is the one-pass multi-predicate walk below.)',
    '- `helpers.derefPath(nodeOrId, "value._PSD.trans") -> {found, stoppedAt, missingEdge?, available?, node}` — walk a dotted edge path and, on failure, say WHICH hop failed and what was there instead. Use this instead of chaining edgeTarget: a null halfway looks identical to a null at the end, which is how a probe tests the wrong level and reports a confident zero.',
    '- `helpers.pathAll(idOrIds, "mirror.listeners[*].callback") -> {ids, hops: [{hop, nodes}]}` — every node a dotted path reaches, from one node or many. `[*]` fans out over the entries of an Array, Map or Set (as `entries` reads them) and `*` over every property. `hops` gives the node count after each hop, so an empty `ids` says which level was wrong. Distinct ids: a node reached twice counts once.',
    '- `helpers.targets(edgeName, {from?}) -> ids[]` — the nodes an edge of that name POINTS AT (distinct), across the heap or only from the `from` nodes. `byEdgeName` returns the holders.',
    '- `helpers.findWithin(nodeOrId, edgeName, {maxDepth}) -> [{path,id,name}]` — is this property anywhere within N hops, and at what path? Answers "which level is it on?" in one call.',
    '- `helpers.edgeTarget(nodeOrId, edgeName, {strict?}) -> node | null` — the node behind a named edge, when you need the node and not the `{ref,name,type}` wrapper `props()` returns. Null when the edge is missing; with `{strict: true}` it throws instead, listing the edges the node has.',
    '- `helpers.walkChain(startOrNode, edgeName, {maxHops?, collectIds?}) -> {length, terminated: "cycle" | "end" | "cap", truncated}` — walk a linked structure (`.next` update queues, `.prev` closure chains, LRU lists) and report HOW it ended. Use this rather than a hand-written loop: React update queues are CIRCULAR, and a hand-rolled `while (next && next.id !== start)` with a hop guard reports the guard as the length. A measured case printed 800 for a chain of 2,066. `terminated: "cap"` means the length is a floor. For the full per-link report (what each link captures, distinct vs repeated) use the `memlab_chain_walk` tool.',
    '- `helpers.isRealDetached(node) -> boolean` — the oddball/root filtering the detached-DOM tools apply internally, so hand-written eval counts the same set they do.',
    '- `helpers.detachedElements() -> ids[]` — detached DOM elements (`Detached <div …>`, `Detached Text`), without the Blink records attached to them.',
    '- `helpers.countShapes({name: [props]}) -> {name: count}` — plain objects having every listed property, per name, through the property index.',
    '- `helpers.countStrings(regex, {prefix?, maxLen?}) -> number` — string nodes whose value matches, read from the type index (strings only) and memoized per regex; `prefix` limits the scan to strings starting with it, `maxLen` skips longer ones.',
    "- `helpers.moduleState(moduleName, {limit=50}) -> [{kind: 'scope'|'export', name, id, type, class, self_size, retained_size}] | null` — a module's scope variables and export properties with their sizes, largest retained first: the `helpers.module(...).scope.find(...)` + `getProp` walk in one call.",
    "- `helpers.parallelArrays({minLength=100, limit=10}) -> [{length, shape, arrays: [{id, holder, retained}], sharedElements, retained}]` — arrays with the same element count whose first element has the same shape, grouped (two or more per group), by total retained size: structurally parallel parses of the same records. `sharedElements` counts elements held by more than one array of the group; 0 means each array is an independent copy, the repeated-parse retention no single dominator shows. `holder` is each array's `pathLabel`.",
    "- `helpers.fibersOf(componentName, {limit=1000}) -> ids[]` — the fibers rendering a component, matched by fiber shape (`elementType`, `memoizedProps`, `return`, …) and `elementType` name, never by class name: a development build's fibers can be plain `Object`, where filtering on `FiberNode` returns an empty list.",
    "- `helpers.hookQueueChain(fiberOrId, hookIndex, {maxChain=100000}) -> {fiber, hookIndex, statefulOrdinal, kind, queue, length, bytes, terminated} | null` — one hook's pending update chain (`queue.pending`, circular): its record count, the self bytes of those records, and `terminated` (`cycle` = the whole chain, `cap` = a floor). `hookIndex` is the position in the hook list, the `Hook #` of `memlab_react_update_queues`. Null when the fiber or the hook does not exist.",
    '- `helpers.fiberText(componentName, {limit=20, maxLen=300}) -> [{fiber, text}]` — what each mounted instance of a component renders (text fibers and single string children of its subtree, joined like `textContent`), a fiber and its alternate once. Reads rows below the fold that no screenshot shows.',
    '- `helpers.dominates(id, {population?, limit?}) -> {count, selfSize, ids, truncated}` — what this node actually owns (bounded 500-hop dominator walk). `population` is a predicate over nodes.',
    '- `helpers.pathTree() -> {subtreeBytes(id), parent(id), children(id, {minBytes?, limit?}), roots()}` — the shortest-path tree with app bytes per subtree (loaded code and bundle text count 0). It PARTITIONS the heap, so a shared cache keeps its size. Built once per snapshot and kept across eval calls; `memlab_path_tree` prints it.',
    '- `helpers.prodReachable(nodeOrId, {path?}) -> boolean` — is this node production memory? True when it is reachable from a GC root or a production module scope once every React DEV (`_owner`, `_debug*`), Fast Refresh, devtools and console-handle edge is CUT: the dev-only verdict of `memlab_dev_artifacts` and `isArtifact`, not "is the shortest path a dev one" (on a dev build that is true for nearly everything). A dev root itself is false. With `{path: true}` it returns `{reachable, route, devHop, path}`: `route` is `production` (the shortest path has no dev edge), `production-dev-shortest` (the shortest path crosses `devHop`, a production path survives) or `dev-only`, and `path` the surviving production path (as `rootPathAvoidingDev`). Filter a population with it: `ids.filter(id => helpers.prodReachable(id))`.',
    "- `helpers.isArtifact(nodeOrId) -> family | null` — the reason `memlab_artifact_budget` does not count the node as app memory, as a family name: a dev/automation family when it is a dev root or reachable only through dev roots (`harness` for the measurement harness's wrappers and `__memlab*` globals, `console`, `a11y`, `devGlobal`, `reactDebugStack`, `reactFastRefresh`, `devEdge` for a React DEV edge or a devtools module), else a known-artifact kind (`ax`, `cdp-network`, `cdp-perf`, `cdp-console`, `stack-capture`, `warmup`). Null for app memory, and for loaded code, bundle text and other realms. Built once per snapshot; filter an owner tally with it, e.g. `ids.filter(id => helpers.isArtifact(id) == null)`.",
    "- `helpers.familyOf(nodeOrId)`, `helpers.pathLabel(nodeOrId)`, `helpers.shapeFamily(nodeOrId)` — the memoized attribution `memlab_memory_partition` uses: nearest framework family on the dominator chain; first `module:<Name>.<export>` / `global:<name>` owner on the shortest path (else `script:<file>:<line>:<col>` of the nearest closure); the node's own record family. Per-snapshot memos persist across calls, so a whole-heap attribution walk costs one pass the first time and almost nothing after.",
    '- `helpers.owner(idOrNode, {maxHops?}) -> {id, name, type, hops, selfSize, named} | null` — nearest dominator carrying a class identity, skipping V8 containers (`Object`, `Array`, `system / …`, `(closure)`); memoized per snapshot at the default `maxHops`. Minified single-letter names are KEPT: in a production bundle they are the only identity there is — pair with `memlab_identify`. `named:false` means the walk found only containers and is reporting the furthest node reached.',
    '- `helpers.defineFn(name, src)` / `helpers.fn(name)` / `helpers.listFns()` / `helpers.forgetFn(name)` — persist CODE, not just data. `save`/`load` and `remember`/`recall` keep values; there was nothing for the edge-name walk that gets rewritten, slightly differently, in every fourth eval. `src` is a FUNCTION EXPRESSION (`"id => helpers.props(id).foo"`), compiled at definition time so a syntax error is reported there rather than inside a later probe, and compiled inside the running eval\'s context so it sees `helpers` and `snapshot`. Stored on disk, so it survives into a later session. For setup that is only needed for THIS call, pass `prelude` instead — it runs in the same context immediately before `code`, and `memlab_ladder_probe` applies it to every metric.',
    '- `helpers.remember(name, value)` / `helpers.recall(name?)` — persist a derived fact to disk (`~/.memlab/eval-store.json`, override with `MEMLAB_STATE_DIR`) and read it back in a LATER session. `save`/`load` are per-snapshot and dropped on unload, which is right for id lists (ids are per-capture) and wrong for a conclusion. `recall()` with no name lists the keys.',
    '- `helpers.sample(items, n) -> items[]` — evenly-spaced sample, NOT random: two calls over the same population return the same members, so a follow-up question lands on the objects the first answer described.',
    '- `helpers.histogram(ids, keyFn, {limit?}) -> [{key, count}]` — group-and-count over ids (or nodes), sorted by count; `keyFn` is called as `keyFn(node, id)`, node first; a null/undefined key becomes `(none)` rather than being dropped. `helpers.groupCount` is the same helper.',
    '- `helpers.pathBetween(fromId, toId, {maxNodes?}) -> {found, exhausted, path[]}` — BFS over outgoing edges; `exhausted:true` means the budget ran out, which is NOT the same as "no path".',
    '- `helpers.save(name, value)` / `helpers.load(name, {allowCrossSnapshot?})` / `helpers.listSaved()` — named result sets, SESSION-scoped: they survive loading another snapshot, which is what makes a baseline-vs-final comparison possible. The snapshot each was saved against is recorded, and a cross-snapshot read is refused unless you opt in — node ids are per-capture and mean nothing in another snapshot. To compare collections across snapshots, save `{stableKey → count}` instead of ids (recipe 18).',
    '- `helpers.aggregateRetained(ids[]) -> {retained, exact}` — dominator-deduped retained size for a SET of ids (does not double-count when one id dominates another); `exact:false` means the bounded walk was truncated (upper bound).',
    '',
    '## Populations that get hand-rolled every round (use these instead)',
    "Each of these was rewritten by hand in round after round, slightly differently each time — which makes two rounds' numbers incomparable for reasons that have nothing to do with the app, and in one case (the edge filter) returns a confident zero.",
    '- `helpers.detachedNamed(substr) -> [{id, name}]` — detached nodes whose CLASS NAME contains `substr`, with the same oddball/root filtering the detached-DOM tools apply. ⚠️ A detached node\'s name is its element or Blink class (`Detached EventListener`, `Detached blink::RegisteredEventListener`, `Detached HTMLDivElement`) and **never a `data-testid`** — filtering these for an app-level testid matches nothing on any heap. For "which UI element leaked", use `memlab_detached_dom`, which groups by nearest non-detached dominator.',
    '- `helpers.listenerRecords(callbackName? | {callbackName?, emitterClass?, event?}) -> [{id, callback, context, event?, emitter?}]` — objects carrying BOTH a callback-ish and a context-ish property, i.e. event-listener records. Narrow by callback (how the question is actually asked: "how many `subscribe_$0` records are held?"), and by the emitter class and event name, which are then reported per record. COUNT RECORDS, NOT CLOSURES: one callback closure is a single node shared by every registration, so `iterByClass(callbackName, {type: "closure"})` returns ~1 while the records number in the hundreds. As a per-rung ladder metric: `result = helpers.listenerRecords({callbackName: "X"}).length` in `memlab_ladder_probe`. Cached; the definition matches `memlab_stale_collections` exactly.',
    '- `helpers.byContextSlot(name, {returns, chain}) -> ids[]` — the REVERSE of `contextOf`, and the question a retention hunt actually asks: not what a closure captured but WHO still holds `cache`. Returns the closure ids capturing a variable of that name (`{returns: "scopes"}` for the Context objects instead). Pass `{chain: true}` to include closures that reach the variable through an OUTER scope — without it a variable declared in an enclosing function under-reports. Indexed: one pass, then map lookups.',
    '- `helpers.contextSlotCensus({minCount, limit}) -> [{slot, scopes, closures}]` — every captured variable name in the heap ranked by how many scopes hold it. Use it to FIND the name to pass to `byContextSlot` when the leak is a closure capture and the class names are minified.',
    '- `helpers.contextOf(nodeOrId) -> node | null` — the scope a closure captured, e.g. `system / Context / scope @767271`. **Do not hand-roll this**: the hop is an `internal` edge NAMED `context`, not a `context`-TYPED edge, so the reflexive filter returns null on every closure in the heap (see the edge-type section below). Returns null for a non-closure — note `helpers.byClass`/`nodesByClass` also match the class-NAME STRING node, so filter on `type === "closure"` before asking for a scope.',
    '- `helpers.closureCensus({minCount?, pattern?}) -> [{name, count, withScope}]` — closure classes with how many instances captured a scope. `count` alone cannot separate "1,000 copies of a function" from "1,000 copies each pinning a distinct scope", and only the second is a retention story. Cached.',
    '',
    '## Age by node id (same isolate only)',
    "V8 gives a heap object an ODD snapshot id the first time the heap profiler sees it, and those ids only grow within one isolate (one tab session, no reload). So a larger id was first seen later. Across two rungs of one isolate, ids above the earlier rung's `maxObjectId()` were allocated after it. Within the objects first seen by ONE capture, id order is heap-walk order, not allocation order (unless allocation tracking was on). Native and synthetic nodes have EVEN ids derived from an address or hash: they carry no age, and a plain max over all ids picks one of them.",
    '- `helpers.newest(ids, n = 10) -> ids[]` — the n largest heap-object ids, newest first (even ids are dropped). `helpers.newest(helpers.byClass(name), n)` is the newest n of a class.',
    "- `helpers.ctxVars(contextOrClosure) -> {variable: brief}` — a scope's captured variables, from a context or through a closure over it.",
    "- `helpers.arrayLen(nodeOrId) -> number | null` — entries of an Array, Map, Set or object, not backing-store slots (a Map's table holds each key and value, so counting slots doubles it). `helpers.len` is the same helper. An Array of numbers has no element edges (a snapshot does not record small integers or doubles), so its length is read from the backing store's capacity, with a note; a dictionary (sparse) array gives `arrayInfo`'s lower bound, its highest visible index + 1, or null (with a note) when no entry holds an object.",
    '- `helpers.arrayInfo(nodeOrId) -> {length, exact, lower, upper, method, elementsKind, visible, capacity, note}` — how long an Array is and how that was worked out: `element-edges` (the highest index holding an object + 1), `store-capacity` (numbers or holes only: the store\'s slots, exact for an array built at its size, an upper bound for one grown by push), `dictionary` (sparse: a lower bound only) or `empty`. `elementsKind` is V8\'s kind (`PACKED_DOUBLE_ELEMENTS`, …) when the capture records it. For a Map, Set or object: `method: "entries"`.',
    '- `helpers.sampleNatives(cls, n = 10) -> [{id, name, selfSize, wrapper, ageRank}]` — an evenly spaced sample of a NATIVE class (`File`, `HTMLImageElement`, …), each aged by its own id when that is odd, else by its JS wrapper (the first strong referrer with an odd id). `ageRank: null` means neither can be aged.',
    '- `helpers.firstRetainer(nodeOrId, {skipWeak = true, skipInternal = false}) -> {edge, edgeType, holder} | null` — the holder one hop up on the shortest path to the roots, else the first other referrer.',
    "- `helpers.ageRank(nodeOrId) -> number | null` — the share of this snapshot's heap objects with a smaller id: 0 is the oldest, 1 the newest. Null for an even id or one not in this snapshot. The sorted id list is built once per snapshot.",
    '- `helpers.maxObjectId() -> id` — the largest heap-object id in this snapshot. To split a population into "existed at the earlier rung" and "allocated since", save it on the earlier rung (`helpers.save("maxId", helpers.maxObjectId())`) and compare ids against it on the later rung with `helpers.load("maxId", {allowCrossSnapshot: true})` — only for rungs of the same isolate.',
    '',
    '## Modules and their source',
    "A bundled app keeps its module registry and every script's source text in the heap. These reach both by module NAME, which survives minification.",
    "- `helpers.module(name) -> {id, exports, defaultExport, scope: [{variable, id, name, type}]} | null` — a module's registry record, exports and top-level variables (variable names are mangled on a minified build).",
    '- `helpers.moduleExportProp(name, prop, {class?}) -> id | null` — an export property, else a top-level variable named `prop`, else (with `class`, e.g. `{class: "Map"}`) the module\'s only top-level variable of that class.',
    '- `helpers.moduleSource(name, {maxLen = 20000}) -> [{script, offset, kind, length, source}]` — the module\'s served source: the `__d("<name>", …)` span of every script that defines it (`kind: "haste"`), or a script whose URL names it (`kind: "script"`). The same read as `memlab_module_source`, inside an eval. See recipe 17.',
    '- `helpers.scripts({match?}) -> [{id, url, sourceId, length}]` — every script and its source string, longest first (`match` is a URL substring). Read a source with `helpers.stringValue(sourceId, {maxLen})`; searching these is far cheaper than scanning every string node.',
    '- `helpers.stringsBySize({minLen = 1000, limit = 1000}) -> [{id, length}]` — flat string nodes, longest first, from an index built once per snapshot (strings of 32+ characters; a smaller `minLen` walks the heap). Node.js snapshots truncate string contents at 1024 characters, so lengths cap there.',
    "- `helpers.sourceOf(nodeOrId) -> {module, via, hops, script, location, original?}` — the module whose code a node belongs to, read through its closure's scope chain. `original` is `{source, line, column, name}` (1-based) from the app's source map, when one is configured (`memlab_snapshots({source_map})` or `MEMLAB_SOURCEMAP_DIR`) and covers the script.",
    '- `helpers.moduleName(nodeOrId) -> string | null` — just the `module` of `sourceOf`, for grouping: `h.histogram(ids, n => h.moduleName(n))`.',
    '- `helpers.stableKey(nodeOrId) -> string | null` and `helpers.byStableKey(key) -> id | null` — `<Module>.<edge>…` from the module scope down to the node, the same at every rung of a ladder.',
    '',
    '## Rung context',
    '- `helpers.rung -> {label, index, of, cycles, isSettle} | null` — which snapshot this run is on: its file name without `.heapsnapshot`, its position among the snapshots of one `memlab_eval_across` call (`index` of `of`; null in `memlab_eval`), the cycles driven at that rung (run.json, else a `_c<N>` name; null for a settle rung) and whether it is the settle rung. Null when the snapshot has no file.',
    "- `helpers.isSettle -> boolean` — `helpers.rung.isSettle`, false without a rung. One program across a ladder can then skip, or treat apart, the settle rung: `if (helpers.isSettle) result = {held: helpers.byClass('X').length}; else …`.",
    '',
    '## Named result sets (multi-step exploration)',
    'Keep intermediate sets SERVER-SIDE instead of round-tripping them through the transcript — the ids never have to be printed, so a long investigation costs a fraction of the tokens.',
    '- `save_as: "<name>"` (tool parameter) — saves this call\'s `result` under that name after it completes. An `undefined` `result` is NOT saved (it would be indistinguishable from an unsaved name); the response says so. A list of node ids (array or Set of ids or nodes, or `{ids}`) is also a named population: `population: "<name>"` on memlab_retainer_summary / trace_all / what_if / island_doors / validate_finding.',
    '- `helpers.save(name, value) -> value` — save mid-script (returns the value, so it composes inline).',
    '- `helpers.load(name) -> value` — read a saved set back in a later call. Throws with the list of known names if it does not exist.',
    '- `helpers.listSaved() -> names[]`, or call the tool with `mode:"list_saved"` for names + shapes.',
    '- `helpers.byIds(idsOrSavedName) -> nodes[]` — the nodes for an id list or a saved name (ids that resolve to nothing are skipped; `.missing` counts them). `restrict_to_ids: "<name>"` (tool parameter) limits the node walk to a saved id list.',
    '- `ctx` (also `helpers.ctx`) — one plain object per loaded snapshot that keeps its values LIVE from one eval call to the next: build a fiber index, a Map or a dominator lookup once (`ctx.byOwner ??= new Map(...)`) and read it back in later calls. Unlike `helpers.save` it keeps nodes and closures as they are, so only this snapshot can use it; it is dropped when the snapshot is unloaded, and each snapshot (each rung of `memlab_eval_across`) has its own.',
    '- `helpers.node(idOrNode) -> node | null` — one node by id or `"@id"`. Also takes anything with an `id` (a brief, a row\'s `keyNode`); natives included, null when absent.',
    'Save plain data (ids, counts, strings) — NOT node objects or proxies. Sets last for the session and record the snapshot they were saved against; reading one on another snapshot is refused unless `{allowCrossSnapshot: true}`, so a saved id list is not silently read against the wrong capture.',
    'Typical shape: call 1 `save_as:"candidates"` builds the id list; call 2 does `const ids = helpers.load("candidates");` and measures them; call 3 traces only the survivors.',
    '',
    '## Traversal budget',
    `Limits: \`timeout_ms\` (default scaled: 60 s floor, ~1 s per 40k nodes), \`max_nodes\` (default 6 full passes, at least 20,000,000), and the server heap (walks stop past ${Math.round(EVAL_HEAP_FRACTION * 100)}% of its limit, since an eval shares the process with every resident snapshot). Whichever stops a run is reported as \`structuredContent.error = {kind: "timeout" | "max_nodes" | "memory", limit, elapsed_ms, nodes_visited, edges_visited, partial}\` beside the partial \`result\`, or alone in an error result when there was nothing to return.`,
    'Every call reports `nodes_visited`. Pass `max_nodes` to bound a `snapshot.nodes.forEach` walk: on overrun the walk aborts and the PARTIAL `result` is returned with a warning rather than failing, so a broad exploratory scan is safe to attempt. A partial result is never saved by `save_as`.',
    '**The budget is CUMULATIVE across the whole eval, not per walk.** Two `snapshot.nodes.forEach` passes over a 6.5M-node graph is 13M visits and aborts against the 9M default — a measured session lost a pass to exactly that. Use `helpers.walk` to fuse several questions into ONE pass:',
    '```',
    'result = helpers.walk({',
    "  vcRecords: n => n.type === 'object' && [...n.references].some(e => e.name_or_index === 'isMediaVCElement'),",
    "  domRects:  n => n.type === 'object' && [...n.references].some(e => e.name_or_index === 'bottom'),",
    '});                    // -> {vcRecords: 59218, domRects: 140888}',
    'helpers.walk({big: p}, {collect: true})   // ids instead of counts',
    '```',
    '',
    '## IHeapNode API',
    '`.id`, `.name`, `.type`, `.self_size`, `.edge_count`, `.is_detached`, `.numOfReferrers` (alias `.referrer_count`), `.isString`, `.toStringNode()?.stringValue`, `.hasPathEdge`, `.pathEdge`, `.dominatorNode`, `.location` (`script_id`/`line`/`column`).',
    '',
    '## `.retainedSize` is read by id',
    '`node.retainedSize` / `node.retained_size` inside eval return `helpers.retainedSize(node.id)`: read straight off a node they were observed coming back ~0 on some loads, while the id-resolved value is right. For many nodes use `helpers.retainedSizes([ids])` (a `Record<id, bytes>` OBJECT — index it as `sizes[id]` or iterate `Object.values(sizes)`, do not `.map`/`.reduce` it directly), and `helpers.aggregateRetained([ids])` for a dominator-deduped total (per-node sizes overlap). On a LIGHT load there are no retained sizes, and the read is refused. `node.self_size` is read straight from the snapshot and is reliable.',
    '',
    '## IHeapEdge API',
    '`.name_or_index`, `.type` (property/element/context/internal/hidden/shortcut), `.toNode`, `.fromNode`.',
    '',
    '**Write the obvious loop.** `for (const e of node.references) { … }` is safe: a large heap contains edges whose `.type` throws `TypeError: Cannot read properties of undefined`, and the iterator SKIPS those rather than letting the throw escape and kill the eval. No `try`/`catch` boilerplate is needed, and none should be written — a bare `catch { return }` inside a `forEach` reads like `continue` and is not. An unreadable `.toNode`/`.fromNode` comes back as `null`. Every skip is counted: `snapshot.__skippedEdges` -> `{total_reads, iteration, malformed, unreadable_target, first_error}` inside the eval, and a non-zero total is reported as `skipped_edge_reads` in the result footer so a short count is never silent. Those are edge READS, not distinct edges — one bad edge is counted once per helper that walked it, so the total is an upper bound.',
    '',
    '### Edge TYPE vs edge NAME — the silent-zero trap',
    'These are different fields and the reflexive guess is wrong for the most-asked question. A closure and its captured scope are linked like this:',
    '```',
    "closure --(type: 'internal', name_or_index: 'context')--> 'system / Context / scope @<id>'",
    "'system / Context / scope @<id>' --(type: 'context', name_or_index: '<varName>')--> captured value",
    '```',
    "So the hop FROM a function TO its scope is an **`internal` edge named `context`** — filtering a function's `.references` on `e.type === 'context'` matches **zero edges on every heap** and returns a clean `0`. The `context` TYPE only appears on the edges INSIDE the scope object, one per captured variable. (Measured on a 2.9M-node browser capture: 37,791 `context`-NAMED edges out of closures, every one of them `internal`, and not a single `context`-TYPED edge among the 255,084 edges leaving closures; the scope objects they point at emit 60,513 `context`-typed edges between them.) Rule of thumb: match `e.name_or_index` for a specific named hop, `e.type` only for a category.",
    'The same shape bites elsewhere: array backing stores hang off an `internal` edge named `elements`, and Map/Set contents live behind `internal` `table` — which is why `helpers.entries` / `mapEntries` exist.',
    '',
    '## Runnable example',
    '```',
    'const counts = Object.create(null);',
    'snapshot.nodes.forEach(node => { counts[node.type] = (counts[node.type] || 0) + 1; });',
    'result = counts;',
    '```',
  ];
}

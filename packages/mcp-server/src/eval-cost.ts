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
 * Cost hints for an eval that calls a path-walking helper once per edge.
 *
 * `for (const e of snapshot.getNodeById(id).references) helpers.stableKey(e.toNode)`
 * reads as one loop over one object, but each `stableKey` walks the target up
 * to module scope and resolves the key back down through the same holder, so
 * over a dictionary of tens of thousands of entries the loop is quadratic and
 * runs into the wall-clock timeout. The source alone shows the shape; the
 * edge count and the per-call cost come from the loaded snapshot when there is
 * one (see `measure` below).
 */

/** Helpers whose every call walks a retainer path. */
const PATH_WALK_HELPERS = ['stableKey'] as const;

export interface EdgeLoopCall {
  helper: (typeof PATH_WALK_HELPERS)[number];
  /** The edge list the loop iterates. */
  over: 'references' | 'referrers';
}

const FOR_OF = /\bfor\s*\(\s*(?:const|let|var)\s+[^;)]*?\bof\b/g;
const EDGE_LIST = /\.\s*(references|referrers)\b/;
const METHOD_EDGES =
  /\.\s*(references|referrers)\s*(?:\.\s*toArray\s*\(\s*\))?\s*\.\s*(?:forEach|map|filter|reduce|some|every|flatMap|find|findIndex)\s*\(/g;

/** Index just past the bracket that closes the one opening at `open`. */
function closingIndex(code: string, open: number): number {
  const pair: Record<string, string> = {'(': ')', '{': '}', '[': ']'};
  const stack: string[] = [];
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c in pair) {
      stack.push(pair[c]);
    } else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return code.length;
}

/** The statement a `for (…)` header at `headerOpen` runs: a block or one statement. */
function forBody(code: string, headerOpen: number): string {
  const afterHeader = closingIndex(code, headerOpen);
  let i = afterHeader;
  while (i < code.length && /\s/.test(code[i])) i++;
  if (code[i] === '{') return code.slice(i, closingIndex(code, i));
  const end = code.slice(i).search(/[;\n]/);
  return end < 0 ? code.slice(i) : code.slice(i, i + end);
}

/**
 * The path-walking helpers called inside a loop over a node's edges, one per
 * (helper, edge list). Textual: a call reached through another function is
 * not seen.
 */
export function pathWalksPerEdge(code: string): EdgeLoopCall[] {
  const out: EdgeLoopCall[] = [];
  const add = (body: string, over: string): void => {
    for (const helper of PATH_WALK_HELPERS) {
      if (!new RegExp(`\\b${helper}\\s*\\(`).test(body)) continue;
      const call = {helper, over: over as EdgeLoopCall['over']};
      if (!out.some(c => c.helper === call.helper && c.over === call.over)) {
        out.push(call);
      }
    }
  };
  for (const m of code.matchAll(FOR_OF)) {
    const open = code.indexOf('(', m.index ?? 0);
    // Only the header's iterable: the body may read `.references` too.
    const over = code.slice(open, closingIndex(code, open)).match(EDGE_LIST);
    if (over != null) add(forBody(code, open), over[1]);
  }
  for (const m of code.matchAll(METHOD_EDGES)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    add(code.slice(open, closingIndex(code, open)), m[1]);
  }
  return out;
}

/** Node ids the code names as literals (`getNodeById(123)`, `helpers.x(123, …)`). */
export function literalNodeIds(code: string): number[] {
  const ids = new Set<number>();
  for (const m of code.matchAll(
    /\b(?:getNodeById|helpers\s*\.\s*[A-Za-z]+)\s*\(\s*@?(\d{2,})\b/g,
  )) {
    ids.add(Number(m[1]));
  }
  return [...ids];
}

export interface EdgeLoopMeasure {
  nodeId: number;
  edges: number;
  /** Median ms per helper call on a sample of the node's edges; null when not measured. */
  perCallMs: number | null;
  sampled: number;
}

const formatCount = (n: number): string => n.toLocaleString('en-US');

/** A measured loop under this needs no advice. */
const CHEAP_MS = 1000;

function formatSeconds(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  return s < 120
    ? `${s.toFixed(s < 10 ? 1 : 0)} s`
    : `${Math.round(s / 60)} min`;
}

/**
 * One line per path-walking helper called per edge, with the estimate when
 * `measure` can read the node the code names. `timeoutMs` is the run's
 * wall-clock limit, quoted when the estimate passes it.
 */
export function edgeLoopCostHints(
  code: string,
  measure:
    ((call: EdgeLoopCall, nodeId: number) => EdgeLoopMeasure | null) | null,
  timeoutMs: number | null,
): string[] {
  const calls = pathWalksPerEdge(code);
  if (calls.length === 0) return [];
  const ids = literalNodeIds(code);
  return calls.map(call => {
    const measured =
      measure == null
        ? []
        : ids
            .map(id => measure(call, id))
            .filter((m): m is EdgeLoopMeasure => m != null)
            .sort((a, b) => b.edges - a.edges);
    const top = measured[0];
    const head = `\`helpers.${call.helper}\` per edge`;
    const why =
      `${call.helper} walks each target up to module scope and resolves the key back down through the same holder, ` +
      'so over a large dictionary the loop is quadratic. Key the holder once and name each entry by `e.name_or_index` ' +
      '(or iterate `helpers.mapEntryNodes` / `helpers.entries`), or collect the targets first and key only the few you keep.';
    if (top == null) {
      return (
        `Cost: ${head} of \`.${call.over}\`. ${why} ` +
        'With the snapshot loaded and the node id written as a literal, `mode: "lint"` measures the per-call cost.'
      );
    }
    const edges = `${formatCount(top.edges)} ${call.over === 'references' ? 'edges' : 'referrers'} of @${top.nodeId}`;
    if (top.perCallMs == null) {
      return `Cost: ${head} × ${edges}: one path walk per edge. ${why}`;
    }
    const total = top.perCallMs * top.edges;
    const over =
      timeoutMs != null && timeoutMs > 0 && total > timeoutMs
        ? `, past the ${formatSeconds(timeoutMs)} timeout`
        : '';
    const perCall =
      top.perCallMs < 0.1
        ? top.perCallMs.toPrecision(2)
        : top.perCallMs.toFixed(top.perCallMs < 10 ? 2 : 0);
    const measuredText = `(${perCall} ms per call, median of ${top.sampled} measured)`;
    return total < CHEAP_MS
      ? `Cost: ${head} × ${edges} ≈ ${formatSeconds(total)} ${measuredText}: cheap at this size.`
      : `Cost: ${head} × ${edges} ≈ ${formatSeconds(total)}${over} ${measuredText}. ${why}`;
  });
}

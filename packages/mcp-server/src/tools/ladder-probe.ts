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
import {rungMetricsSection} from '../rung-metrics.js';
import {z} from 'zod';
import {
  armScanBudgetFor,
  residentFirst,
  resolveRungs,
  scaledTimeoutMs,
  withSnapshotAt,
} from '../snapshot-borrow.js';
import {
  errorResult,
  escapeRegExp,
  formatNumber,
  markdownTable,
  pathsHeader,
  toolResult,
} from '../utils.js';
import {
  runEval,
  scaledWalkBudget,
  storedFnSources,
  type EvalStop,
} from './eval.js';
import {snapshotExists} from '../snapshot-index.js';
import {resolveLadderPaths} from './ladder.js';
import fs from 'fs';
import path from 'path';
import {
  expandMetricRefs,
  judgeExpectation,
  PROBE_EXPECTATIONS,
  resolveMetricRef,
  resolveProbeSet,
} from '../probe-sets.js';
import type {ProbeExpectation} from '../probe-sets.js';
import {
  describeCycleAxis,
  ladderSpanSeconds,
  resolveLadderInputs,
  describeSegmentSelection,
  segmentArg,
  SEGMENT_ARG_DESCRIPTION,
  retentionWindowCaveat,
  isSettleRungFilename,
} from '../run-manifest.js';

/** The tool result shape the MCP SDK expects; runEval returns exactly this. */
type TextResult = {content: Array<{type: 'text'; text: string}>};

function textOf(result: unknown): string {
  const content = (result as TextResult)?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map(c => (typeof c?.text === 'string' ? c.text : ''))
    .join('\n')
    .trim();
}

/**
 * Pull a single number out of whatever the probe returned.
 *
 * `memlab_eval` renders `result` as text, so the value has to be recovered
 * rather than read. A bare number is the documented contract; a one-key object
 * (`{count: 42}`) is accepted because that is what people write by reflex.
 *
 * Anything else is REFUSED rather than guessed. An earlier version fell back to
 * "take the last number in the output", which turned `result = {a: 1, b: 2}`
 * into the value 2 — a plausible series built from the wrong field. A probe
 * that silently measures something other than what was asked is worse than one
 * that errors, because the rate it produces looks exactly as trustworthy as a
 * real one.
 */
export function extractNumber(text: string): number | null {
  // `memlab_eval` wraps the value: a "> Snapshot: ..." session header above it
  // and a "--- ..." footer below carrying `nodes_visited`, truncation notes,
  // save confirmations and built-in-tool hints. Both have to come off before
  // the value can be read.
  //
  // The footer is not cosmetic to get wrong. A probe whose code happens to
  // trigger a hint — say a `{callback, context}` census, which is one of the
  // populations this tool exists to measure — otherwise produces
  // `"1125\n\n--- note: ..."`, which parses as neither a number nor JSON, so
  // EVERY rung reports "probe did not yield a number" and the measurement is
  // lost. Found by running a real ladder, not by reading the code.
  const lines = text.split('\n');
  const footerAt = lines.findIndex(line => line.startsWith('--- '));
  const body = footerAt >= 0 ? lines.slice(0, footerAt) : lines;
  const trimmed = body
    .filter(line => !line.startsWith('> '))
    .join('\n')
    .trim();
  if (trimmed === '') return null;
  // A hypothesis written as a predicate: true / false count as 1 / 0.
  if (trimmed === 'true') return 1;
  if (trimmed === 'false') return 0;
  const direct = Number(trimmed);
  if (Number.isFinite(direct)) return direct;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'number' && Number.isFinite(parsed)) return parsed;
    if (typeof parsed === 'boolean') return parsed ? 1 : 0;
    if (
      parsed != null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
    ) {
      const values = Object.values(parsed as Record<string, unknown>);
      if (
        values.length === 1 &&
        typeof values[0] === 'number' &&
        Number.isFinite(values[0])
      ) {
        return values[0];
      }
    }
  } catch {
    // Not JSON, and not a bare number: refuse.
  }
  return null;
}

export type HypothesisVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

/**
 * A hypothesis row's verdict from its expectation line. INCONCLUSIVE when
 * the expectation could not be judged, a rung gave no reading, the probe
 * did not find its holder (-1) at any rung, or the series is all zero while
 * the visibility control saw nothing either.
 */
export function hypothesisVerdict(
  judged: string | null,
  opts: {
    rungErrors: number;
    blind: boolean;
    notFound: boolean;
    allZero: boolean;
    /** Rungs where the probe returned -1, left out of the series. */
    lost?: number;
  },
): {verdict: HypothesisVerdict; why: string} {
  if (judged == null) return {verdict: 'INCONCLUSIVE', why: 'no expectation'};
  if (opts.notFound) {
    return {
      verdict: 'INCONCLUSIVE',
      why: 'holder not found (-1 at every rung)',
    };
  }
  if ((opts.lost ?? 0) > 0) {
    return {
      verdict: 'INCONCLUSIVE',
      why: `holder not found (-1) at ${opts.lost} rung(s)`,
    };
  }
  if (opts.rungErrors > 0) {
    return {
      verdict: 'INCONCLUSIVE',
      why: `${opts.rungErrors} rung(s) gave no reading`,
    };
  }
  if (opts.allZero && opts.blind) {
    return {
      verdict: 'INCONCLUSIVE',
      why: 'all zero, and the visibility control saw nothing either',
    };
  }
  if (judged.startsWith('OK')) {
    return {verdict: 'PASS', why: judged.replace(/^OK \((.*)\)$/, '$1')};
  }
  if (judged.startsWith('VIOLATED')) {
    return {verdict: 'FAIL', why: judged.replace(/^VIOLATED \((.*)\)$/, '$1')};
  }
  return {
    verdict: 'INCONCLUSIVE',
    why: judged.replace(/^CANNOT JUDGE \((.*)\)$/, '$1'),
  };
}

export interface LinearFit {
  slope: number;
  intercept: number;
  r2: number;
}

/**
 * Least-squares fit of value against x.
 *
 * r-squared is the point. "Grew at every step" is a weak claim on four rungs —
 * it is one bit of information and any noisy upward drift satisfies it. A slope
 * with r2 ~= 1.0 says the population is a linear function of interaction count,
 * which is the actual shape of an unbounded per-cycle leak and is what
 * distinguishes it from a cache filling toward a plateau.
 *
 * A perfectly flat series has zero variance to explain; r2 is reported as 1
 * there because "the line explains the data" is true and the alternative (NaN,
 * from 0/0) reads as a failure when the answer is a clean negative.
 */
export function linearFit(xs: number[], ys: number[]): LinearFit {
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const intercept = meanY - slope * meanX;
  const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
  return {slope, intercept, r2};
}

/**
 * How a probe reaches its population, as a set of access MECHANISMS.
 *
 * A visibility control is only a control if it exercises the same mechanism as
 * the probe it is vouching for. `helpers.byClass('Object').length` — the
 * default — proves the snapshot parses and that class lookup works. It proves
 * nothing at all about a `withProp` probe, and the verdict text nevertheless
 * said "verified negative rather than a blind one".
 *
 * Textual, and honest about it: this reads the source of the expression, not
 * what it does. That is enough to catch the mismatch that matters, which is a
 * control written with a different helper family.
 */
const WALK_CALL = /\bhelpers\.walk\s*\(/g;
const CLOSERS: Record<string, string> = {'(': ')', '[': ']', '{': '}'};

/**
 * Index of the `,` or `)` that ends the argument starting at `i`, at bracket
 * depth 0 and outside strings; -1 when the code ends first.
 */
function argumentEnd(code: string, i: number): number {
  const stack: string[] = [];
  for (let j = i; j < code.length; j++) {
    const c = code[j];
    if (c === '"' || c === "'" || c === '`') {
      let k = j + 1;
      while (k < code.length && code[k] !== c) k += code[k] === '\\' ? 2 : 1;
      j = k;
    } else if (c in CLOSERS) {
      stack.push(CLOSERS[c]);
    } else if (stack.length === 0 && (c === ',' || c === ')')) {
      return j;
    } else if (c === stack[stack.length - 1]) {
      stack.pop();
    }
  }
  return -1;
}

/**
 * The two `helpers.walk` forms the code calls. `helpers.walk(<node or id>,
 * <path>)` has a string, template or array path as its second argument;
 * every other call is the predicate walk (`walk(preds, opts)`), whether
 * `preds` is a literal, a variable or a call, nested to any depth.
 */
export function walkForms(code: string): {path: boolean; predicate: boolean} {
  const out = {path: false, predicate: false};
  for (const m of code.matchAll(WALK_CALL)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = argumentEnd(code, start);
    const second = end >= 0 && code[end] === ',' ? code.slice(end + 1) : '';
    if (/^\s*['"`[]/.test(second)) {
      out.path = true;
    } else {
      out.predicate = true;
    }
  }
  return out;
}

export const ACCESS_MECHANISMS: ReadonlyArray<{
  id: string;
  label: string;
  pattern: RegExp;
}> = [
  {
    id: 'edge-name',
    label:
      'edge-name lookup (withProp / byEdgeName / edgeTarget / derefPath / walk(id, path))',
    pattern: new RegExp(
      String.raw`\b(withProp|byEdgeName|edgeTarget|derefPath|findWithin|getProp)\s*\(`,
    ),
  },
  {
    id: 'shape',
    label: 'shape matching (hasShape / byShape / shapeKeys / ownProps)',
    pattern: /\b(hasShape|byShape|shapeKeys|ownProps|shapeSignature)\s*\(/,
  },
  {
    id: 'class',
    label: 'class-name lookup (byClass / nodesByClass / iterByClass)',
    pattern: /\b(byClass|nodesByClass|iterByClass|classCounts|byTypename)\s*\(/,
  },
  {
    id: 'context',
    label: 'closure capture (byContextSlot / byContextVar / contextOf)',
    pattern:
      /\b(byContextSlot|byContextVar|contextOf|contextSlotCensus|closureCensus)\s*\(/,
  },
  {
    id: 'container',
    label: 'container enumeration (entries / mapEntries / setElements)',
    // Anchored to a RECEIVER. Bare `entries(` also matches `Object.entries(`,
    // which is ordinary JavaScript and not a heap-access mechanism at all —
    // and a control containing one would then "share" this mechanism with an
    // unrelated probe and turn a real other-path mismatch into a false
    // `verified-same-path`, defeating the fix this file exists for.
    pattern: /\.(entries|mapEntries|setElements|elements)\s*\(/,
  },
  {
    id: 'referrer',
    label: 'referrer walk (byReferrerEdge / groupReferrersByEdge / referrers)',
    pattern: /\b(byReferrerEdge|groupReferrersByEdge)\s*\(|\.referrers\b/,
  },
  {
    id: 'detached',
    label: 'detached-DOM matching (detachedNamed / isRealDetached)',
    pattern: /\b(detachedNamed|isRealDetached)\s*\(/,
  },
  {
    id: 'listener',
    label: 'listener records (listenerRecords)',
    pattern: /\blistenerRecords\s*\(/,
  },
  {
    id: 'raw-walk',
    label: 'raw graph walk (snapshot.nodes / .references)',
    pattern: new RegExp(
      String.raw`\bsnapshot\s*\.\s*(nodes|edges)\b|\.references\b`,
    ),
  },
];

export function accessMechanisms(code: string): Set<string> {
  const out = new Set<string>();
  for (const m of ACCESS_MECHANISMS) if (m.pattern.test(code)) out.add(m.id);
  // A walk's form needs its first argument read whole, nested calls included.
  const walk = walkForms(code);
  if (walk.path) out.add('edge-name');
  if (walk.predicate) out.add('raw-walk');
  return out;
}

export function describeMechanisms(ids: ReadonlySet<string>): string {
  if (ids.size === 0) return 'no recognised helper';
  return ACCESS_MECHANISMS.filter(m => ids.has(m.id))
    .map(m => m.label)
    .join(', ');
}

/**
 * What the visibility control established about ONE metric.
 *
 * `verified-other-path` is the case this type exists for: the control returned
 * a number, so the heap is readable, but it reached it a different way — so it
 * says nothing about whether THIS probe can see its population.
 */
export type VisibilityStatus =
  | 'blind'
  | 'verified-same-path'
  | 'verified-other-path'
  /**
   * The probe uses no helper this file knows how to classify — one added
   * since, or a name built at runtime. Distinct from `verified-other-path`,
   * which asserts a MISMATCH: claiming one from a failure to classify is the
   * same false confidence, pointing the other way, as the bug this status
   * type exists to fix.
   */
  | 'unclassified';

export function verdictFor(
  values: number[],
  fit: LinearFit,
  axisAssumed = false,
  visibility: VisibilityStatus = 'blind',
): string {
  const n = values.length;
  const delta = values[n - 1] - values[0];
  // FLAT is the strongest negative claim this produces, so it has to mean the
  // whole series was flat — not merely that the two ENDS coincide. A series like
  // [10, 5, 15, 10] has delta 0 while swinging by 10 in between, and calling
  // that "identical at both ends" reads as "nothing happened" when something
  // clearly did. Check the full range before claiming it.
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) {
    // Zero at every rung is the one series this tool CANNOT interpret on its
    // own, because two very different situations produce byte-identical output:
    // the population genuinely does not grow, or the probe cannot observe the
    // population at all and is reporting the absence of its own reach.
    //
    // The second is not hypothetical. A probe written with `shapeKeys` against
    // React Scheduler's `timerQueue` returned 0 at every rung of a real ladder
    // while the population was in the tens of thousands — the array is a
    // CLOSURE-CAPTURED variable, which is not a property of any object, so no
    // amount of property or shape matching can see it. A sibling probe counting
    // Set entries returned 23 for a population of the same order. Both read as
    // clean negatives and one of them nearly closed a round.
    //
    // So an all-zero series is reported as UNKNOWN unless the caller supplied a
    // `visibility_probe` that came back non-zero, which is the only evidence
    // available that this probe family can see anything here at all.
    if (max === 0 && visibility === 'blind') {
      return (
        'UNKNOWN — 0 at every rung, and the visibility control ALSO returned ' +
        '0, so this heap did not answer either probe. That is the signature of ' +
        'a snapshot the probes cannot read (a light load, a truncated capture), ' +
        'not of a clean population. Do NOT record this as a negative result.'
      );
    }
    // "verified negative" is the strongest claim this tool makes, and it is
    // only earned by a control that reached its number the SAME way `code`
    // does. A control on a different access path proves the snapshot is
    // readable and nothing else — which is exactly the state in which a
    // property-only probe reported 0 at every rung against a true series of
    // 0 / 253 / 492 / 718 / 751 and was certified.
    if (max === 0 && visibility === 'unclassified') {
      return (
        'FLAT (UNVERIFIED — the probe could not be classified) — 0 at every ' +
        'rung. The control returned a number, so the snapshot is readable, ' +
        'but this probe uses no helper whose access path is recognised, so ' +
        'there is no way to tell whether the control exercised the same one. ' +
        'Write the probe with a named helper (`byClass`, `withProp`, ' +
        '`byShape`, `byContextVar`, …), or pass a `visibility_probe` that is ' +
        'literally the same expression with a name known to be present.'
      );
    }
    if (max === 0 && visibility === 'verified-other-path') {
      return (
        'FLAT (UNVERIFIED — the control uses a DIFFERENT access path) — 0 at ' +
        'every rung. The visibility control did return a number, so the ' +
        'snapshot is readable, but it reached it by a different mechanism than ' +
        '`code` does, so it says nothing about whether THIS probe can see its ' +
        'population. A probe that cannot reach its population returns exactly ' +
        'these zeros. Pass a `visibility_probe` written with the SAME helpers ' +
        'as `code` before recording a negative — see the access-path note above.'
      );
    }
    return max === 0
      ? 'FLAT — 0 at every rung, and a visibility control on the SAME access ' +
          'path returned a non-zero value on this ladder, so this is a ' +
          'verified negative rather than a blind one'
      : 'FLAT — identical at every rung';
  }
  if (delta === 0) {
    return (
      `ends where it started (${formatNumber(values[0])}) but swung between ` +
      `${formatNumber(min)} and ${formatNumber(max)} in between — NOT flat; ` +
      'usually GC timing rather than a trend, but read the per-rung deltas above'
    );
  }
  if (delta < 0) return 'shrank';
  // "grew every step" must mean STRICTLY increasing. Accepting non-decreasing
  // let a step function claim steady growth: the series [924, 924, 1297, 1297]
  // was reported as "grew every step (but not a clean line)" when two of its
  // three steps were zero. That is the opposite diagnosis — one jump then a
  // plateau is bounded first-mount allocation, not an unbounded per-cycle leak —
  // and the wording sent a reader looking for a slope that is not there.
  let nonDecreasing = true;
  let strictlyIncreasing = true;
  let risingSteps = 0;
  let flatSteps = 0;
  let firstJump = -1;
  for (let i = 1; i < n; i++) {
    if (values[i] < values[i - 1]) {
      nonDecreasing = false;
      strictlyIncreasing = false;
    } else if (values[i] === values[i - 1]) {
      strictlyIncreasing = false;
      flatSteps++;
    } else {
      risingSteps++;
      if (firstJump < 0) firstJump = i;
    }
  }
  if (strictlyIncreasing && fit.r2 >= 0.98) {
    return 'LINEAR — grew every step, r2 >= 0.98 (unbounded per-cycle shape)';
  }
  if (strictlyIncreasing) {
    // r2 is invariant under an affine change of x, so when the cycle axis was
    // INFERRED as evenly spaced this number is really a fit against rung index.
    // A population that is exactly linear in cycles but sampled at uneven
    // cycle counts (0 / 2.5k / 5k / 10k, say) is then guaranteed to score below
    // 1.0 and gets reported as "not a clean line" — a property of the assumed
    // axis, not of the data. Nothing in the series can distinguish the two, so
    // say so rather than asserting non-linearity the tool cannot see.
    return axisAssumed
      ? 'grew every step; r2 < 0.98 against an ASSUMED evenly-spaced axis — ' +
          'if the rungs were NOT evenly spaced in cycles, pass cycles_per_rung ' +
          'and re-read the fit before concluding the growth is non-linear'
      : 'grew every step (but not a clean line)';
  }
  // Non-decreasing with at least one flat step. Name the shape instead of
  // rounding it up to growth; a single jump is the classic bounded allocation.
  if (nonDecreasing) {
    if (risingSteps === 1) {
      return (
        `STEP FUNCTION — flat except for ONE jump at rung ${firstJump} ` +
        `(${formatNumber(values[firstJump - 1])} → ${formatNumber(values[firstJump])}), ` +
        'flat on the other ' +
        `${flatSteps} step(s). NOT a per-cycle slope — this is the shape of a ` +
        'bounded one-time allocation (e.g. first mount of a surface), so size ' +
        'what it actually retains before treating it as a leak'
      );
    }
    return (
      `non-decreasing but NOT strictly increasing — ${risingSteps} rising step(s) ` +
      `and ${flatSteps} flat step(s); read the per-rung deltas above rather than ` +
      'the trend line, since flat steps mean growth is episodic, not per-cycle'
    );
  }
  return 'grew net, not monotonic — often GC/navigation noise';
}

interface Rung {
  label: string;
  localPath: string;
  value: number | null;
  error: string | null;
}

type ProbeOutcome = {value: number | null; error: string | null};

/**
 * What to show when a probe returned something other than a number.
 *
 * A blanket `slice(0, 120)` cut the most useful failure in half. `helpers.foo
 * does not exist` errors carry the full helper list and a "did you mean" —
 * exactly what recovery needs — and truncating them at 120 chars ended a
 * measured session mid-identifier (`...byTypename, classCo`), so the agent had
 * to spend a separate `describe_env` round trip to learn the API. Errors are
 * kept whole; ordinary output is still clipped, on a boundary.
 */
export function summarizeProbeText(text: string): string {
  const t = text.trim();
  if (t === '') return 'empty';
  // The recovery information IS the message; never clip it.
  if (/does not exist|is not a function|is not defined|SyntaxError/.test(t)) {
    return t;
  }
  if (t.length <= 200) return t;
  const cut = t.slice(0, 200);
  const lastBreak = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'));
  return `${cut.slice(0, lastBreak > 120 ? lastBreak : 200)}…`;
}

/**
 * Run EVERY metric against one rung, inside a single load of that rung.
 *
 * The load is what costs: a 300 MB capture takes far longer to parse and build
 * dominators for than any probe takes to run against it. Measured usage of this
 * tool is a dozen calls over the same ladder, each asking a one-line question —
 * `helpers.byClass(X).length` — and each re-loading every rung. Batching the
 * metrics collapses that to one pass over the ladder.
 */
export async function probeRung(
  localPath: string,
  metrics: Array<{name: string; code: string}>,
  timeoutMs: number,
  maxNodes: number | undefined,
  prelude?: string,
): Promise<Map<string, ProbeOutcome>> {
  const out = new Map<string, ProbeOutcome>();
  try {
    await withSnapshotAt(localPath, async () => {
      const budget = maxNodes ?? scaledWalkBudget();
      for (const metric of metrics) {
        try {
          let stopped: EvalStop | null = null;
          const res = await runEval({
            mode: 'eval',
            code: metric.code,
            prelude,
            timeout_ms: timeoutMs,
            max_nodes: budget,
            onResult: (_, why) => {
              stopped = why;
            },
          });
          const text = textOf(res);
          const value = extractNumber(text);
          out.set(
            metric.name,
            stopped != null
              ? {
                  value: null,
                  error:
                    (stopped === 'timeout'
                      ? `probe timed out after ${timeoutMs}ms`
                      : stopped === 'memory'
                        ? 'probe walk stopped at the server memory limit'
                        : `probe walk stopped at max_nodes (${budget})`) +
                    `, so its value${value == null ? '' : ` ${value}`} is a partial floor, not a reading; ${stopped === 'memory' ? 'accumulate less' : `raise ${stopped === 'timeout' ? 'timeout_ms' : 'max_nodes'}`} or narrow the probe`,
                }
              : value == null
                ? {
                    value: null,
                    error: `probe did not yield a number (got: ${summarizeProbeText(text)})`,
                  }
                : {value, error: null},
          );
        } catch (e) {
          // One metric failing must not cost the others their rung: the whole
          // point of batching is that they share an expensive load.
          out.set(metric.name, {
            value: null,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    for (const metric of metrics) {
      if (!out.has(metric.name)) out.set(metric.name, {value: null, error});
    }
  }
  return out;
}

/**
 * The string literals a probe matches edge NAMES against.
 *
 * Only the helpers that take a name are read, and only literal arguments — a
 * name built at runtime cannot be recovered from source, and guessing would
 * produce a diagnostic about a name the probe never asked for.
 */
export function extractProbedNames(code: string): string[] {
  const out = new Set<string>();
  const add = (s: string): void => {
    // A backslash means the naive quote capture stopped somewhere other
    // than the real end of the literal — `'a\\'b'` yields `a\\`. Re-probing
    // for that truncated name finds nothing and the series reads as a
    // verified absence of a name the probe never looked for. Dropping the
    // candidate costs a re-probe and never a wrong certification.
    if (s.length > 0 && s.length <= 80 && !s.includes('\\')) out.add(s);
  };
  const str = `(?:'([^']*)'|"([^"]*)")`;
  // withProp('x') / byEdgeName('x') / byContextSlot('x') / byTypename('x') …
  const single = new RegExp(
    `\\b(?:withProp|byEdgeName|allByEdgeName|byContextSlot|byContextVar|byReferrerEdge)\\s*\\(\\s*${str}`,
    'g',
  );
  // edgeTarget(id, 'x') / getProp(id, 'x') / findWithin(id, 'x') /
  // moduleExportProp('Module', 'x')
  const second = new RegExp(
    `\\b(?:edgeTarget|getProp|findWithin|walkChain|moduleExportProp)\\s*\\([^,()]*,\\s*${str}`,
    'g',
  );
  // hasShape(id, ['a','b']) / byShape(['a','b'])
  const arrays = /\b(?:hasShape|byShape)\s*\([^[]*\[([^\]]*)\]/g;
  for (const re of [single, second]) {
    let m;
    while ((m = re.exec(code)) != null) add(m[1] ?? m[2] ?? '');
  }
  // byStableKey('Module.edge.edge'): the last edge is the name the heap
  // must contain for the key to resolve.
  const stable = new RegExp(`\\bbyStableKey\\s*\\(\\s*${str}`, 'g');
  let m;
  while ((m = stable.exec(code)) != null) {
    const key = m[1] ?? m[2] ?? '';
    add(key.slice(key.lastIndexOf('.') + 1));
  }
  while ((m = arrays.exec(code)) != null) {
    for (const lit of m[1].matchAll(/'([^']*)'|"([^"]*)"/g)) {
      add(lit[1] ?? lit[2] ?? '');
    }
  }
  return [...out];
}

/**
 * The class names a probe looks nodes up by (`byClass('X')`, …). On a minified
 * build these are mangled, so their absence is what turns a 0 into
 * UNRESOLVABLE rather than a measured absence.
 */
export function extractProbedClasses(code: string): string[] {
  const out = new Set<string>();
  const re =
    /\b(?:byClass|nodesByClass|iterByClass)\s*\(\s*(?:'([^'\\]*)'|"([^"\\]*)")/g;
  let m;
  while ((m = re.exec(code)) != null) {
    const name = m[1] ?? m[2] ?? '';
    if (name.length > 0 && name.length <= 80) out.add(name);
  }
  return [...out];
}

/**
 * Source for the relaxed re-probe: for each candidate NAME, how many holders
 * carry an edge of that name, broken down by edge TYPE.
 *
 * One full pass for every name at once. The point is to answer "is the
 * population there at all, reached some other way?" — the single question an
 * all-zero series cannot answer about itself.
 */
/**
 * `complete: true` is assigned only after the node walk RETURNS. A scan cut
 * short by the node budget throws out of `forEach`, so that line never runs
 * and `parseAutoVisibility` rejects the result — "the name is absent" and "we
 * stopped looking" must not render the same, because this probe's answer is
 * what certifies a flat zero as a real absence.
 */
/**
 * The subset of `prelude` a probe actually reaches, as source text.
 *
 * The prelude is shared by every probe AND by the visibility control, so
 * prepending it whole credited each of them with every mechanism any helper
 * in it mentions. A control calling only `helpers.byClass` then appeared to
 * share the `context` mechanism with a metric calling `byContextVar`, purely
 * because some third prelude helper used one — and an all-zero metric was
 * certified a verified negative on the strength of an unrelated control.
 *
 * Attribution is line-based, not a parse: a definition header opens a block
 * and everything up to the next header belongs to it. That is enough to tell
 * "this probe calls that helper" from "this probe was compiled beside it",
 * and it errs toward INCLUDING a block, which keeps the classifier
 * conservative — a probe credited with a mechanism it does not use fails the
 * subset test and is reported unverified, never falsely verified.
 */
export function preludeReachedBy(
  prelude: string | undefined,
  probeCode: string,
): string {
  if (prelude == null || prelude.trim() === '') return '';
  const blocks: Array<{name: string; text: string}> = [];
  // TOP-LEVEL declarations only — no leading whitespace. `\s*` also matched
  // a `const` inside a helper's body, which started a new block there and
  // handed the rest of that helper (including the `helpers.*` call that
  // gives it its mechanism) to the local variable's name. The helper then
  // classified as reaching nothing, so a probe calling it lost the very
  // mechanism this expansion exists to find.
  const header =
    /^(?:export\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/;
  for (const line of prelude.split('\n')) {
    const m = header.exec(line);
    if (m != null) blocks.push({name: m[1], text: line});
    else if (blocks.length > 0) blocks[blocks.length - 1].text += '\n' + line;
  }
  if (blocks.length === 0) return prelude;
  const taken = new Set<string>();
  // To a fixpoint: a helper the probe calls may itself call another.
  for (let changed = true; changed;) {
    changed = false;
    const scope =
      probeCode +
      '\n' +
      blocks
        .filter(b => taken.has(b.name))
        .map(b => b.text)
        .join('\n');
    for (const b of blocks) {
      if (taken.has(b.name)) continue;
      // `$` ESCAPED. It is legal in a JS identifier and is also the regex
      // end-anchor, so `$cache` compiled to a pattern matching nothing and
      // the helper was treated as unreferenced — dropping it from the
      // probe's classified source and, with it, the mechanism it uses.
      // `\b` also does not fire next to `$`, so the boundaries are widened
      // to "not an identifier character" on each side.
      const esc = escapeRegExp(b.name);
      if (new RegExp(`(?<![\\w$])${esc}(?![\\w$])`).test(scope)) {
        taken.add(b.name);
        changed = true;
      }
    }
  }
  return blocks
    .filter(b => taken.has(b.name))
    .map(b => b.text)
    .join('\n');
}

export function autoVisibilityCode(
  names: readonly string[],
  classes: readonly string[] = [],
): string {
  return `
const WANT = new Set(${JSON.stringify(names)});
const CLASSES = new Set(${JSON.stringify(classes)});
const counts = {};
let skipped = 0;
snapshot.nodes.forEach(node => {
  if (node.id <= 3) return;
  if (CLASSES.has(node.name)) {
    const k = 'class ' + node.name;
    counts[k] = counts[k] || {};
    counts[k].node = (counts[k].node || 0) + 1;
  }
  let refs;
  try { refs = node.references; } catch (e) { return; }
  const seen = new Set();
  for (const e of refs) {
    let name, type;
    try { name = String(e.name_or_index); type = e.type; } catch (x) { continue; }
    if (!WANT.has(name)) continue;
    const k = name + '\\u0000' + type;
    if (seen.has(k)) continue;
    seen.add(k);
    counts[name] = counts[name] || {};
    counts[name][type] = (counts[name][type] || 0) + 1;
  }
});
if (typeof snapshot.__skippedEdges === 'object' && snapshot.__skippedEdges != null) {
  skipped = snapshot.__skippedEdges.total_reads || 0;
}
result = {counts, complete: true, skipped_edge_reads: skipped, minified: helpers.minified().minified};`.trim();
}

/** Run one expression against one rung and hand back its raw text. */
async function evalOnRung(
  localPath: string,
  code: string,
  timeoutMs: number,
  maxNodes: number | undefined,
): Promise<string> {
  let text = '';
  await withSnapshotAt(localPath, async () => {
    text = textOf(
      await runEval({
        mode: 'eval',
        code,
        timeout_ms: timeoutMs,
        max_nodes: maxNodes,
      }),
    );
  });
  return text;
}

/** Pull the `{name: {edgeType: count}}` object back out of eval's text. */
/** The re-probe's top-level `minified` flag; a name in `counts` cannot fake it. */
function autoVisibilityMinified(text: string): boolean {
  try {
    const parsed = JSON.parse(
      text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1),
    ) as {minified?: unknown} | null;
    return parsed?.minified === true;
  } catch {
    return false;
  }
}

export function parseAutoVisibility(
  text: string,
): Record<string, Record<string, number>> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  // The SHAPE is checked, not just "is an object". This function's answer is
  // what certifies a zero as a real absence, and the text it reads is a whole
  // tool result — a footer, a wrapper, an error object, anything with braces
  // parses. A wrong shape read as an empty count table certifies the absence
  // of a name nothing ever looked for.
  if (parsed == null || typeof parsed !== 'object') return null;
  const envelope = parsed as Record<string, unknown>;
  if (envelope.complete !== true) return null;
  const counts = envelope.counts;
  if (counts == null || typeof counts !== 'object') return null;
  const out: Record<string, Record<string, number>> = {};
  for (const [name, byType] of Object.entries(
    counts as Record<string, unknown>,
  )) {
    if (byType == null || typeof byType !== 'object') return null;
    const inner: Record<string, number> = {};
    for (const [type, n] of Object.entries(byType as Record<string, unknown>)) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return null;
      inner[type] = n;
    }
    out[name] = inner;
  }
  return out;
}

/** True when `runDir`'s run.json records an A/B round (both arms). */
function isAbRound(runDir: string): boolean {
  try {
    const m = JSON.parse(
      fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
    ) as {ab?: {off?: unknown; on?: unknown} | null};
    return m.ab?.off != null && m.ab?.on != null;
  } catch {
    return false;
  }
}

export function registerLadderProbe(server: McpServer): void {
  server.tool(
    'memlab_ladder_probe',
    'Run ONE numeric probe across an ORDERED ladder of snapshots and report the series, the per-cycle rate and a linear fit. ' +
      'This is the "what is the rate of X?" tool, where X is any population YOU can express — not one of the built-in class histograms.\n\n' +
      '`memlab_leak_report` and `memlab_sequence_analysis` answer this for CLASSES. Every other question — how many ' +
      '`{callback, context}` listener records are held per event, how many entries a named cache holds, how many update ' +
      'records match a shape, how large a specific registry has grown — has to be written as an eval, and answering it ' +
      'across a six-rung ladder by hand costs a load + eval + save + unload per rung and a manual diff at the end. ' +
      'That friction is enough that the question often just does not get asked, so the round reports a class-level verdict ' +
      'and the actual finding goes unmeasured.\n\n' +
      'Differs from `memlab_eval_across`, which requires every snapshot to be RESIDENT simultaneously — impossible for a ' +
      'ladder of large captures. This resolves PATHS, reuses any rung that happens to be resident, and otherwise loads ' +
      'and drops one graph at a time, restoring your active snapshot when it finishes.\n\n' +
      'Report `r2` alongside the slope: "grew at every step" is one bit and any noisy drift satisfies it, whereas a slope ' +
      'with r2 near 1.0 is the signature of an unbounded per-cycle leak and is what separates it from a cache filling ' +
      'toward a plateau.',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's output directory (the one holding run.json and snapshots/). PREFERRED over `paths`: the rung paths, the exact per-rung cycle counts and the total cycles driven are all read from run.json, so the x-axis is measured rather than assumed. Rungs are placed on a schedule, so a real ladder is unevenly spaced (e.g. 0/200/375/450) and an assumed-even axis silently reports wrong rates.",
        ),
      segment: segmentArg(
        `${SEGMENT_ARG_DESCRIPTION} On an A/B round (run.json \`ab\`), \`"all"\` instead measures every arm in one pass and fits each on its own, returning the \`memlab_ab_compare\` table: per-arm series and rates and the verdict per metric.`,
      ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Ordered snapshot paths, oldest rung first. Local paths, manifold:// URLs, bare filenames, or a single ["ladder:<name>"] reference. Ignored when `run_dir` is given. When these are named `rung_NN_cNNN.heapsnapshot` the cycle axis is recovered from the filenames.',
        ),
      code: z
        .string()
        .optional()
        .describe(
          'JavaScript run against each rung, exactly as in memlab_eval, which must assign a NUMBER to `result` — e.g. `result = helpers.byClass("OpusRecorder").length`. A one-key object such as {count: n} is also accepted. Provide this OR `metrics`.',
        ),
      metrics: z
        .record(
          z.union([
            z.string(),
            z.object({
              code: z.string(),
              expect: z.enum(PROBE_EXPECTATIONS).optional(),
              cap: z.number().optional(),
            }),
          ]),
        )
        .optional()
        .describe(
          'SEVERAL named probes measured in ONE pass over the ladder: {"detached_rows": "result = …", "listener_records": "result = …"}. Strongly preferred over calling this tool once per question — the snapshot LOAD dominates the cost, so N metrics in one call costs roughly the same as one, where N separate calls costs N times as much. Each value follows the same rules as `code` (a boolean `result` counts as 1 / 0); one metric failing does not cost the others their rung. ' +
            'A value may instead be a HYPOTHESIS, `{code, expect, cap?}` with `expect` one of `flat`, `bounded` (under `cap`, or slowing), `grows` (up at every step), `absent` (0 at every rung) or `present` (above 0 at the last rung): the report then opens with a Hypotheses table, PASS / FAIL / INCONCLUSIVE per hypothesis, so many theories cost one ladder load.',
        ),
      // Accepts an ARRAY too, and treats it as `cycles_per_rung`. The two
      // ladder tools disagreed on this one parameter's type — memlab_leak_report
      // required an array and rejected a scalar, this one required a scalar and
      // rejected an array — so a caller moving between the two, which the skill
      // recipe asks for on every round, hit a validation error in each
      // direction. Neither type is wrong; accept both on both.
      cycles: z
        .union([z.number(), z.array(z.number())])
        .optional()
        .describe(
          'Interaction cycles driven between the FIRST and LAST rung. When given, the rate is reported per cycle (the number a leak is actually quoted in) and the fit is against cycle count rather than rung index. Rungs are assumed evenly spaced in cycles unless cycles_per_rung is given. An ARRAY is accepted as an alias for cycles_per_rung (the exact cumulative count at each rung), which is the form memlab_leak_report takes.',
        ),
      cycles_per_rung: z
        .array(z.number())
        .optional()
        .describe(
          'Exact cumulative cycle count at each rung, when the ladder is NOT evenly spaced (the common case — rungs are placed on a schedule, not at equal intervals). Must match `paths` in length; overrides `cycles`.',
        ),
      probes: z
        .string()
        .optional()
        .describe(
          'A probe set saved with `memlab_probes`, measured alongside `code` / `metrics`. With neither given and a `run_dir`, the set whose `match` appears in the round\'s URL filter is used. Probes with an `expect` get an OK / VIOLATED line. `"none"` (or `""`) uses no set.',
        ),
      visibility_probe: z
        .string()
        .optional()
        .describe(
          'A CONTROL expression, evaluated on every rung exactly like `code`, whose value MUST be non-zero on a healthy heap. Its only job is to answer "can a probe of this kind see anything here?". IT MUST USE THE SAME HELPERS AS `code`: a control written with different helpers proves only that the snapshot is readable, and an all-zero series is then reported as FLAT (UNVERIFIED) rather than as a verified negative. Without it a default class-lookup control is used, which is almost never the same access path. Supply it whenever a zero result would be recorded as "no leak here".',
        ),
      prelude: z
        .string()
        .optional()
        .describe(
          'Source run in the SAME context immediately before EVERY metric. This is where shared setup belongs: one measured call pasted an identical 200-character edge-name walk into six `metrics` entries, which is six places for it to drift. Define helpers here and call them from each probe. `visibility_probe` gets it too, so a same-access-path control costs one line.',
        ),
      include_settle: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          "In `run_dir` mode, append the round's settle rung (`rung_99_settle`) to the ladder, measure every metric on it too, and report an `after settle` line per metric with a drained/held verdict. It is EXCLUDED from the rate and the shape verdict automatically — the settle drives no cycles, so it sits at the last driven rung's cycle count. This is the measurement that separates in-flight backlog from retention; without it a burst of promise chains, scheduler queues and request buffers reads as a linear leak.",
        ),
      auto_visibility: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'On an all-zero series, re-probe the LAST rung for the edge NAMES `code` matches on, counting holders by edge TYPE, and report any name that is present in the heap by a route the probe does not index (a `context` edge for a closure-captured variable, an `internal` edge for a backing slot). This is what turns "0 everywhere" into "present, but you looked for it as a property". When no name or class the probe looks up exists at all, the metric is reported UNRESOLVABLE (the probe found no holder; its 0 is not a measurement), with a minified-build warning when the heap is minified. Costs one extra load of the last rung, and only fires when a reported metric is zero (or -1) at every rung.',
        ),
      label: z
        .string()
        .optional()
        .describe('Name for the probed population, used in the report header.'),
      timeout_ms: z
        .number()
        .optional()
        .describe(
          'Per-rung execution timeout. Defaults to a value scaled from the largest rung (a full-heap walk on a multi-million-node graph does not finish in the 60 s eval default). `0` runs with no time limit.',
        ),
      max_nodes: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Per-rung node-visit budget for full-heap walks. Defaults to a budget scaled from each rung (6 full passes, floored at 20,000,000), as in `memlab_eval_across`.',
        ),
      max_file_size_mb: z
        .number()
        .optional()
        .describe('Per-file size ceiling, matching memlab_load_snapshot.'),
    },
    async ({
      run_dir,
      segment,
      paths,
      code,
      metrics,
      probes,
      cycles,
      cycles_per_rung,
      visibility_probe,
      prelude,
      include_settle,
      auto_visibility,
      label,
      timeout_ms,
      max_nodes,
      max_file_size_mb,
    }) => {
      try {
        // `@name` / `@set.probe` is a saved metric's code.
        metrics = expandMetricRefs(metrics);
        if (code != null) code = resolveMetricRef(code)?.code ?? code;
        // On an A/B round, "all" means every arm, each fitted on its own:
        // one pass that answers what a call per segment plus an
        // `ab_compare` call answered in three.
        if (segment === 'all' && run_dir != null && isAbRound(run_dir)) {
          const {abCompare} = await import('./ab-compare.js');
          const res = await abCompare({
            run_dir,
            // `code` and `metrics` together, as on a single ladder below.
            metrics:
              code != null && code.trim() !== ''
                ? {[label ?? 'probe']: code, ...metrics}
                : metrics,
            probes,
            prelude,
            timeout_ms,
            max_nodes,
            totals: true,
          });
          const first = res.content?.[0];
          if (!('isError' in res && res.isError) && first?.type === 'text') {
            first.text =
              '_An A/B round with `segment: "all"`: each arm is measured and fitted on its own, in one pass (the `memlab_ab_compare` table)._\n\n' +
              first.text;
          }
          return res;
        }
        // An array in `cycles` IS a per-rung axis; normalise before anything
        // reads it, so the rest of the tool keeps seeing a scalar.
        let cyclesScalar: number | undefined;
        let axisCameFromCycles = false;
        if (Array.isArray(cycles)) {
          // Two spellings of the axis must not become two axes. Preferring one
          // and dropping the other fits the rate against an x-axis the caller
          // did not ask for, and the output cannot show that it happened.
          if (cycles_per_rung != null) {
            return errorResult(
              new Error(
                'An array in `cycles` IS `cycles_per_rung` — pass one or the other. Both were given, and silently choosing between them would fit the rate against an axis you did not write.',
              ),
            );
          }
          cycles_per_rung = cycles;
          cyclesScalar = undefined;
          // Remembered so a length-mismatch error can name the argument the
          // caller actually wrote. Post-normalisation the message said
          // `cycles_per_rung`, which appears nowhere in their call.
          axisCameFromCycles = true;
        } else {
          cyclesScalar = cycles;
        }
        // One place decides the x-axis for every trend tool; see
        // ../run-manifest.ts for why reconstructing it per caller is unsafe.
        let inputs;
        try {
          inputs = resolveLadderInputs({
            run_dir,
            segment,
            paths,
            cycles: cyclesScalar,
            cycles_per_rung,
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // Only the length-mismatch message is rewritten, and only when the
          // axis came from `cycles`. Rewriting every throw replaced unrelated
          // failures (a missing `run_dir`, a bad `segment`) with a new Error
          // that lost the original type and stack.
          if (axisCameFromCycles && msg.startsWith('cycles_per_rung')) {
            throw new Error(
              msg.replace(/^cycles_per_rung/, '`cycles` (as an array)'),
            );
          }
          throw e;
        }
        const {paths: resolved} = resolveLadderPaths(inputs.paths);
        cycles_per_rung = inputs.cyclesPerRung ?? undefined;
        // Append the settle rung, when the round captured one and it is not
        // already in the ladder.
        //
        // Measuring a population across the driven rungs AND after idle used
        // to mean listing `paths` by hand and inventing a cycle number for the
        // settle rung — one operator wrote `[0,175,350,475,476]`, because a
        // rung sharing a cycle count is dropped from the fit. That is a hack,
        // and it was done five times in one sweep. The settle rung belongs at
        // the cycle count of the last DRIVEN rung (it drives nothing), which
        // is exactly the duplicate-x case the fit already excludes — so the
        // value is measured and reported without ever entering the rate.
        let settleAppended = false;
        // The manifest named a settle rung that is not on disk. Distinct from
        // "captured none": the round was DRIVEN with one, and the file went
        // missing after — pruned, or the capture was interrupted. Reporting
        // that as "re-drive with --settle-minutes 7" sends the reader to
        // re-run a round they already have.
        let settleMissingPath: string | null = null;
        // Which rung is the settle one, so the axis can give it the cycle
        // count of the last DRIVEN rung. The duplicate x is the whole
        // mechanism keeping it out of the fit, and it has to hold on EVERY
        // axis: a scalar `cycles` spreads the rungs evenly over the rung
        // COUNT, and with no cycle information the axis is the rung index —
        // on both, an appended rung silently gets an x of its own and
        // flattens the rate it was added to sit outside of.
        let settleIndex: number | null = null;
        if (
          include_settle !== false &&
          inputs.manifest?.settleRungPath != null &&
          !resolved.some(p => p === inputs.manifest?.settleRungPath)
        ) {
          const settlePath = inputs.manifest.settleRungPath;
          if (snapshotExists(settlePath)) {
            resolved.push(settlePath);
            if (cycles_per_rung != null) {
              cycles_per_rung = [
                ...cycles_per_rung,
                cycles_per_rung[cycles_per_rung.length - 1],
              ];
            }
            settleIndex = resolved.length - 1;
            settleAppended = true;
          } else {
            settleMissingPath = settlePath;
          }
        }
        // A single narrowed scalar from here down. `cycles` is a
        // number|number[] union at the parameter, and reassigning the resolved
        // scalar back into it leaves every later arithmetic use fighting the
        // array arm of the union.
        const cyclesResolved: number | undefined = inputs.cycles;
        const axisSource = inputs.source;
        const ladderSpanS =
          inputs.spanSeconds ?? ladderSpanSeconds(inputs.manifest);
        if (resolved.length < 2) {
          return errorResult(
            new Error(
              `memlab_ladder_probe needs at least 2 rungs; got ${resolved.length}. A rate needs two points.`,
            ),
          );
        }
        if (
          cycles_per_rung != null &&
          cycles_per_rung.length !== resolved.length
        ) {
          return errorResult(
            new Error(
              `cycles_per_rung has ${cycles_per_rung.length} entries but the ladder has ${resolved.length} rungs.`,
            ),
          );
        }

        // `code` and `metrics` are the same feature at different arities; one
        // pass over the ladder answers either.
        const metricList: Array<{
          name: string;
          code: string;
          expect?: ProbeExpectation;
          cap?: number;
        }> = [];
        if (code != null && code.trim() !== '') {
          metricList.push({name: label ?? 'probe', code});
        }
        for (const [name, m] of Object.entries(metrics ?? {})) {
          metricList.push(
            typeof m === 'string'
              ? {name, code: m}
              : {name, code: m.code, expect: m.expect, cap: m.cap},
          );
        }
        const picked =
          probes != null
            ? resolveProbeSet(probes, run_dir)
            : metricList.length === 0
              ? resolveProbeSet(undefined, run_dir)
              : null;
        if (picked != null) {
          for (const [name, p] of Object.entries(picked.set.probes)) {
            // A metric the caller named wins over a set probe of that name.
            if (metricList.some(m => m.name === name)) continue;
            metricList.push({name, code: p.code, expect: p.expect, cap: p.cap});
          }
          // The set's probes need its prelude; the caller's runs after it.
          if (picked.set.prelude != null) {
            prelude =
              prelude == null
                ? picked.set.prelude
                : `${picked.set.prelude}\n${prelude}`;
          }
        }
        if (metricList.length === 0) {
          return errorResult(
            new Error(
              'Pass `code` for a single probe, `metrics` for several measured in one pass over the ladder, or `probes` for a set saved with `memlab_probes`.',
            ),
          );
        }

        // The control rides along as an ordinary metric so it shares the rung
        // loads — the whole reason this tool batches. `probeRung` keys outcomes
        // by metric NAME, so the control uses a sentinel a caller cannot type as
        // a JSON key by accident; a collision with someone's `label` or `metrics`
        // key would merge the control's series into a reported one and silently
        // corrupt both.
        const VISIBILITY_METRIC = '<<memlab:visibility-control>>';
        const reportedCount = metricList.length;
        const callerVisibilityProbe =
          visibility_probe != null && visibility_probe.trim() !== '';
        // Run a control ALWAYS, not only when asked. Without one, an all-zero
        // series can only be reported as UNKNOWN — "does not grow" and "this
        // probe is blind" produce identical numbers — and that verdict is the
        // caller's to resolve, usually by driving another whole round. The
        // control rides along as an extra metric inside the SAME rung loads and
        // is an indexed lookup, so the cost is negligible against a
        // hundreds-of-megabytes parse; the default turns most UNKNOWNs into a
        // definite verdict for free. A caller-supplied probe is strictly better
        // (it can be chosen to exercise the same access path as `code`), so it
        // still wins when given.
        const DEFAULT_VISIBILITY_PROBE =
          "result = helpers.byClass('Object').length";
        const visibilityCode = callerVisibilityProbe
          ? (visibility_probe as string)
          : DEFAULT_VISIBILITY_PROBE;
        const hasVisibilityProbe = true;
        metricList.push({name: VISIBILITY_METRIC, code: visibilityCode});

        const {rungs: locals, largestMB} = resolveRungs(
          resolved,
          max_file_size_mb,
        );
        const effectiveTimeout = scaledTimeoutMs(largestMB, timeout_ms);

        // Parallel to metricList by INDEX rather than keyed by name: a name is
        // not guaranteed unique (a `label` can collide with a `metrics` key),
        // and a keyed map would silently merge two series into one.
        // Filled by rung index: the rungs already parsed are read first.
        const perMetric: Rung[][] = metricList.map(
          () => new Array<Rung>(locals.length),
        );
        const order = residentFirst(locals.map(r => r.localPath));
        for (const ri of order) {
          const {label: rungLabel, localPath} = locals[ri];
          // Per rung, not once: the budget is a wall clock, so a six-rung
          // ladder would otherwise spend rung 1's allowance and starve rung 6.
          armScanBudgetFor(effectiveTimeout);
          // Keyed by index: `probeRung` keys outcomes by name.
          const outcomes = await probeRung(
            localPath,
            metricList.map((m, mi) => ({name: String(mi), code: m.code})),
            effectiveTimeout,
            max_nodes,
            prelude,
          );
          metricList.forEach((_m, mi) => {
            const o = outcomes.get(String(mi)) ?? {
              value: null,
              error: 'metric not measured',
            };
            perMetric[mi][ri] = {
              label: rungLabel,
              localPath,
              value: o.value,
              error: o.error,
            };
          });

          // Fail fast on a ladder that cannot answer anything. A typo'd helper
          // is not detectable until a probe RUNS, and a measured session spent
          // a full four-rung pass on 300-500 MB captures to be told three of
          // four metrics referenced helpers that do not exist. Rung 0 already
          // knows that; the remaining rungs only make the same discovery more
          // expensive. Some metrics failing is fine — the survivors still earn
          // the pass — but all of them failing means there is nothing to learn.
          if (ri === order[0]) {
            const firstRung = perMetric.map(rows => rows[ri]);
            const allFailed =
              firstRung.length > 0 && firstRung.every(r => r?.value == null);
            if (allFailed) {
              const detail = metricList
                .map(
                  (m, mi) =>
                    `- \`${m.name}\`: ${firstRung[mi]?.error ?? 'no value'}`,
                )
                .join('\n');
              return errorResult(
                new Error(
                  `every probe failed on the first rung read (${rungLabel}), so the remaining ${
                    locals.length - 1
                  } rung(s) were not loaded (each is a full pass over a multi-hundred-MB graph).\n\n` +
                    `${detail}\n\n` +
                    'Fix the probe(s) and re-run. `memlab_eval({mode:"describe_env"})` lists the helper API.',
                ),
              );
            }
          }
        }

        const xsFor = (n: number): number[] => {
          // The settle rung is not a driven rung, so it is not one of the n
          // the even spread divides between.
          const driven = settleIndex != null ? n - 1 : n;
          return Array.from({length: n}, (_, i) => {
            const at = i === settleIndex ? i - 1 : i;
            if (cycles_per_rung != null) return cycles_per_rung[at];
            if (cyclesResolved != null)
              return (cyclesResolved * at) / Math.max(1, driven - 1);
            return at;
          });
        };
        const perCycleKnown = cyclesResolved != null || cycles_per_rung != null;
        // `cycles` alone spreads the rungs evenly over the range. That is a
        // guess about how the ladder was driven, and it silently becomes the
        // x-axis every fit is scored against.
        const axisAssumed =
          axisSource === 'assumed-even' ||
          (cyclesResolved != null && cycles_per_rung == null);

        // A control that came back non-zero anywhere proves a probe of this
        // kind can observe this heap; that is the whole claim, so one rung is
        // enough to establish it.
        const visibilityIndex = hasVisibilityProbe
          ? metricList.findIndex(m => m.name === VISIBILITY_METRIC)
          : -1;
        const visibilityValues =
          visibilityIndex >= 0 ? perMetric[visibilityIndex] : [];
        const visibilityVerified = visibilityValues.some(
          r => r.value != null && r.value !== 0,
        );
        const visibilityBlind =
          hasVisibilityProbe &&
          visibilityValues.length > 0 &&
          !visibilityVerified;
        // Same-path is decided per REPORTED metric, because `metrics` can hold
        // probes written with different helper families and one control cannot
        // vouch for all of them.
        // The prelude is part of every probe's source, so a helper defined
        // there is classified for the probe that calls it. Without this a
        // `prelude`-based probe looks like "no recognised helper" and can
        // never match its control.
        // Prelude AND persisted functions. A probe body of
        // `helpers.fn('countX')()` names no recognised helper of its own,
        // so classifying it on its own text made it unclassified — and a
        // control built the same way could never match it. The stored
        // source is what will actually run, so it is what gets classified.
        // PER PROBE, not shared. A single flag meant one metric hitting
        // the pass limit marked every later metric unclassified too — the
        // whole report degraded by one probe's shared-code depth.
        //
        // An expansion that stops early is built from a partial source, so
        // it can miss the mechanism the probe actually reaches through —
        // and a missed mechanism on the METRIC side makes its set a subset
        // of the control's, which is exactly what certifies a zero. Better
        // to report that probe unverified than to certify from a partial
        // read.
        const incomplete = new Set<string>();
        const withPrelude = (probeCode: string): string => {
          // To a FIXPOINT, because the two sources reach into each other: a
          // prelude helper can call `helpers.fn('inner')`, and a stored
          // function can call another stored function or a prelude helper.
          // Expanding each once left those hops unclassified — and an
          // all-zero probe whose real mechanism hid one hop down, sharing
          // only an incidental `byClass` with the control, was then
          // certified a verified negative.
          let text = probeCode;
          for (let i = 0; i < 8; i++) {
            const grown = [
              preludeReachedBy(prelude, text),
              storedFnSources(text),
              probeCode,
            ]
              .filter(p => p !== '')
              .join('\n');
            if (grown === text) return text;
            text = grown;
          }
          // Fell out of the loop still growing.
          incomplete.add(probeCode);
          return text;
        };
        const controlMechanisms = accessMechanisms(withPrelude(visibilityCode));
        const visibilityFor = (probeCode: string): VisibilityStatus => {
          if (!visibilityVerified) return 'blind';
          const mine = accessMechanisms(withPrelude(probeCode));
          // Nothing recognised is not a mismatch; it is an unknown. Falling
          // through the empty loop to 'verified-other-path' asserts the
          // control took a DIFFERENT path, which is the same false confidence
          // this status type exists to remove, pointing the other way.
          if (mine.size === 0 || incomplete.has(probeCode)) {
            return 'unclassified';
          }
          // EVERY mechanism, not any one. A probe that reaches its real
          // population through `byContextVar` while incidentally calling
          // `byClass` shares the second with almost any control, and one
          // shared mechanism was enough to certify the whole probe — so the
          // path that actually produced the zero went unchecked. The failure
          // this direction is a spurious "paths differ" warning; the other
          // direction is a zero published as a verified negative.
          for (const id of mine) {
            if (!controlMechanisms.has(id)) return 'verified-other-path';
          }
          return 'verified-same-path';
        };

        const lines: string[] = [];
        const multi = reportedCount > 1;
        lines.push(
          multi
            ? `## Ladder probe — ${reportedCount} metrics over ${locals.length} rungs`
            : `## Ladder probe — \`${metricList[0].name}\``,
        );
        lines.push('');
        if (multi) {
          lines.push(
            `_All ${reportedCount} metrics were measured in a single pass over the ladder — each rung was loaded once._`,
          );
          lines.push('');
        }
        if (picked != null) {
          lines.push(
            `_Probe set \`${picked.name}\`${picked.auto ? ` (its \`match\` \`${picked.set.match}\` is in the round's URL filter)` : ''}._`,
            '',
          );
        }
        // State how the axis was obtained. A reader cannot otherwise tell a
        // measured axis from an assumed one, and the tables look identical.
        lines.push(describeCycleAxis(axisSource, cycles_per_rung ?? null));
        const segmentNote = describeSegmentSelection(
          inputs.segment,
          inputs.manifest,
        );
        if (segmentNote != null) lines.push(segmentNote);
        lines.push('');
        if (visibilityBlind) {
          lines.push(
            '> ⚠️ **The visibility control itself never returned a non-zero value.** ' +
              'It was supposed to be non-zero on any healthy heap, so the likely reading is ' +
              'that probes of this kind cannot reach anything here — a wrong snapshot, a ' +
              'helper that does not apply to this heap, or an expression that never ran. ' +
              'Treat EVERY series below as unverified, including the non-zero ones.',
            '',
          );
        }

        let anyUsable = false;
        let allMetricsFlat = true;
        // Names worth re-probing: those belonging to a metric that read 0 at
        // every rung. Collected here, resolved once after the loop.
        const zeroSeriesNames = new Set<string>();
        const zeroSeriesClasses = new Set<string>();
        // Per all-zero metric, the names and `class X` keys it looks up.
        // Keyed by metric index with the first line of its output: names are
        // not unique (a `label` can equal a `metrics` key).
        const zeroSeriesMetrics = new Map<
          number,
          {name: string; keys: string[]; body: number}
        >();
        // Explanations repeated under every metric of one call (seven per
        // battery) are said in full once, then shortened.
        const said = new Set<string>();
        const once = (key: string, full: string, short: string): string => {
          if (said.has(key)) return short;
          said.add(key);
          return full;
        };
        // A metric with an `expect` is a hypothesis: one table row each,
        // spliced in above the per-metric sections once they are judged.
        const hypothesesAt = lines.length;
        const hypotheses: string[][] = [];
        const tally: Record<HypothesisVerdict, number> = {
          PASS: 0,
          FAIL: 0,
          INCONCLUSIVE: 0,
        };
        const cell = (r: Rung) =>
          r.value != null ? formatNumber(r.value) : '?';
        // The settle rung drives no cycles and is judged apart from the
        // series, so it is shown apart too.
        const seriesText = (rungs: Rung[]) => {
          const settle = rungs.filter(r => isSettleRungFilename(r.label));
          return (
            rungs
              .filter(r => !isSettleRungFilename(r.label))
              .map(cell)
              .join(' → ') + settle.map(r => ` (settle ${cell(r)})`).join('')
          );
        };
        // Each hypothesis row's metric index and verdict, so a later finding
        // (an UNRESOLVABLE zero) can overturn the row. By index, as for
        // `zeroSeriesMetrics`: names are not unique.
        const hypothesisOf: Array<{mi: number; verdict: HypothesisVerdict}> =
          [];
        const addHypothesis = (
          mi: number,
          rungs: Rung[],
          result: {verdict: HypothesisVerdict; why: string},
        ) => {
          const m = metricList[mi];
          tally[result.verdict]++;
          hypothesisOf.push({mi, verdict: result.verdict});
          hypotheses.push([
            m.name,
            `${m.expect}${m.expect === 'bounded' && m.cap != null ? ` ≤ ${formatNumber(m.cap)}` : ''}`,
            seriesText(rungs),
            `**${result.verdict}** ${result.why}`,
          ]);
        };
        for (let mi = 0; mi < reportedCount; mi++) {
          const m = metricList[mi];
          const rungs = perMetric[mi];
          const isHypothesis = m.expect != null && m.expect !== 'any';
          const xs = xsFor(rungs.length);
          const usable = rungs.filter(
            (r): r is Rung & {value: number} => r.value != null,
          );
          if (multi) {
            lines.push(`### \`${m.name}\``);
            lines.push('');
          }
          const body = lines.length;
          if (usable.length < 2) {
            const errs = rungs
              .filter(r => r.error != null)
              .map(r => `- ${r.label}: ${r.error}`)
              .join('\n');
            if (isHypothesis) {
              addHypothesis(mi, rungs, {
                verdict: 'INCONCLUSIVE',
                why: `unmeasured: ${usable.length} rung(s) produced a number`,
              });
            }
            lines.push(
              `**UNMEASURED** — only ${usable.length} rung(s) produced a number, so no rate can be computed. The probe must assign a NUMBER to \`result\`.`,
            );
            if (errs) lines.push('', errs);
            lines.push('');
            continue;
          }
          anyUsable = true;

          const usableXs: number[] = [];
          const usableYs: number[] = [];
          const usableIsSettle: boolean[] = [];
          // A -1 on SOME rungs is the probe losing its holder there, not a
          // reading of -1: fitted, it drags the rate. Those rungs leave the
          // fit; -1 at every rung is UNRESOLVED below.
          const resolvedSomewhere = rungs.some(
            r => r.value != null && r.value !== -1,
          );
          const lostAt = resolvedSomewhere
            ? rungs.filter(r => r.value === -1).map(r => r.label)
            : [];
          rungs.forEach((r, i) => {
            if (r.value != null && !(resolvedSomewhere && r.value === -1)) {
              usableXs.push(xs[i]);
              usableYs.push(r.value);
              usableIsSettle.push(isSettleRungFilename(r.label));
            }
          });
          // The settle rung sits at the SAME cycle count as the rung before it,
          // so it is a second y at one x. The fit and the shape verdict have to
          // agree about whether it counts, and the answer is that it does not:
          // a rate is a statement about DRIVEN cycles, and a settle y that
          // differs from the driven one (it usually does — a GC ran) drags the
          // slope while the verdict describes the driven rungs only.
          // Deduped by VALUE, not by adjacency: a hand-supplied list can
          // repeat an x non-consecutively, and an adjacency test keeps both
          // copies. At a shared x the DRIVEN rung wins regardless of order —
          // keeping whichever came first assumed the settle is always last,
          // and a settle listed first would have fitted the GC'd value while
          // discarding the driven one.
          const keepAt = new Map<number, number>();
          usableXs.forEach((x, i) => {
            const held = keepAt.get(x);
            if (held == null || (usableIsSettle[held] && !usableIsSettle[i])) {
              keepAt.set(x, i);
            }
          });
          const distinct = usableXs.map((x, i) => keepAt.get(x) === i);
          // Whether the exclusion actually applied. It only does at a SHARED
          // x, and a settle rung listed by hand in `paths` never gets one —
          // the append guard sees it already present, so no duplicate is
          // created and it is fitted as though it drove cycles. Claiming the
          // exclusion regardless is how a rate contaminated by a GC'd reading
          // gets published as clean.
          const settleUsableIdx = usableIsSettle.findIndex(Boolean);
          const settleInFit = settleUsableIdx >= 0 && distinct[settleUsableIdx];
          // Where the settle reading landed inside `fitYs`, when it was not
          // deduped out. `fitYs` is `usableYs` filtered by `distinct`, so
          // the position is the number of kept entries before it.
          const settleFitIdx = settleInFit
            ? distinct.slice(0, settleUsableIdx).filter(Boolean).length
            : -1;
          const fitXs = usableXs.filter((_, i) => distinct[i]);
          const fitYs = usableYs.filter((_, i) => distinct[i]);
          const droppedRepeatedX = usableXs.length - fitXs.length;
          const fit = linearFit(fitXs, fitYs);
          // One distinct x is not a ladder. linearFit on a single point
          // reports slope 0 / r2 1.0000, which reads as a measured, perfectly
          // clean rate — the most confident possible way to say nothing.
          const singleX = fitXs.length < 2;
          // Normally the header states what the fit used, so it cannot read
          // "10 → 10 (Δ +0)" beside a positive rate when the settle y differs.
          // On a degenerate axis the deduped series collapses to ONE point, and
          // reporting from it would claim Δ +0 and FLAT over a table that
          // visibly grows — so there the header describes what the reader can
          // see, and the verdict is withheld instead.
          const headerYs = singleX ? usableYs : fitYs;
          const first = headerYs[0];
          const last = headerYs[headerYs.length - 1];
          const delta = last - first;
          const seriesFlat = Math.min(...headerYs) === Math.max(...headerYs);
          if (!seriesFlat) allMetricsFlat = false;
          // -1 is a probe's own "holder not found" return. Stuck there at
          // every rung, the series is not a flat measurement, and a rate of 0
          // with r2 = 1.0000 beside it reads as a clean pass.
          const notFound = headerYs.length > 0 && headerYs.every(y => y === -1);

          const rows = rungs.map((r, i) => [
            r.label,
            perCycleKnown ? formatNumber(xs[i]) : String(i),
            r.value != null
              ? formatNumber(r.value)
              : `(${r.error ?? 'no value'})`,
            r.value != null && i > 0 && rungs[i - 1].value != null
              ? formatNumber(r.value - (rungs[i - 1].value as number))
              : '',
          ]);
          lines.push(
            markdownTable(
              [
                'Rung',
                perCycleKnown ? 'Cycles' : 'Index',
                'Value',
                'Δ vs prev',
              ],
              rows,
            ),
          );
          lines.push('');
          lines.push(
            `**${formatNumber(first)} → ${formatNumber(last)}** (Δ ${delta >= 0 ? '+' : ''}${formatNumber(delta)}) across ${usableXs.length} usable rung(s).`,
          );
          const expectation = judgeExpectation(headerYs, m.expect, m.cap);
          if (expectation != null) {
            lines.push(`**Expectation:** ${expectation}`);
          }
          if (isHypothesis) {
            addHypothesis(
              mi,
              rungs,
              hypothesisVerdict(expectation, {
                rungErrors: rungs.filter(r => r.value == null).length,
                blind: visibilityFor(m.code) === 'blind',
                notFound,
                allZero: headerYs.every(y => y === 0),
                lost: lostAt.length,
              }),
            );
          }
          // `singleX` is tested FIRST: when both apply, the assumed-axis text
          // tells the reader to pass `run_dir`/`cycles_per_rung`, which fixes
          // nothing if every rung shares one cycle count. Same withheld rate,
          // wrong remedy.
          if (notFound) {
            lines.push(
              '**RATE UNAVAILABLE** — the probe returned -1 (not found) at every rung, so there is no population to fit.',
            );
          } else if (singleX) {
            lines.push(
              `**RATE UNAVAILABLE** — the ${formatNumber(usableXs.length)} usable rung(s) share a single cycle count (${formatNumber(fitXs[0] ?? 0)}), so there is no x-axis to fit against. A slope from one distinct x is 0 with r2 = 1.0000 and means nothing. Capture rungs at different cycle counts, or pass the real \`cycles_per_rung\`.`,
            );
          } else if (perCycleKnown && axisAssumed && !seriesFlat) {
            // DO NOT print a rate against a guessed x-axis. The old behaviour
            // printed the rate and the r2 in bold and put the caveat
            // underneath, which reads as boilerplate — and the numbers are not
            // approximately right, they are wrong: a measured ladder read
            // `+2.135/cycle, r2 = 0.9424` assumed-even against `+2.000/cycle,
            // r2 = 1.0000` on its true axis, which is a different VERDICT
            // ("episodic" vs "dead linear"), not a rounding difference.
            //
            // A number that is wrong is worse than no number, so withhold it
            // and say exactly how to get the real one. The series itself is
            // printed above and is unaffected by the axis.
            lines.push(
              '**RATE UNAVAILABLE — the cycle axis is assumed, not measured.** ' +
                `\`cycles: ${formatNumber(cyclesResolved ?? 0)}\` was split evenly across ` +
                `${usable.length} rung(s), but rungs are placed on a schedule and a real ` +
                'ladder is rarely evenly spaced. Re-run with `run_dir` (the axis is then ' +
                'read from run.json) or pass `cycles_per_rung` with the real per-rung ' +
                'counts. The series above is correct either way.',
            );
          } else if (perCycleKnown) {
            lines.push(
              `**Rate: ${fit.slope >= 0 ? '+' : ''}${fit.slope.toFixed(3)} per cycle**, r2 = ${fit.r2.toFixed(4)}.` +
                (droppedRepeatedX > 0
                  ? once(
                      'fit',
                      ` _(fitted on ${fitXs.length} rung(s) at distinct cycle counts; ${droppedRepeatedX} rung(s) repeat a cycle count already present and are excluded from the fit and the verdict. Usually that is the settle rung — read it with \`memlab_settle_check\` — but a hand-supplied \`cycles_per_rung\` with a duplicate drops a DRIVEN rung the same way.)_`,
                      ` _(fitted on ${fitXs.length} rung(s); ${droppedRepeatedX} repeated-count rung(s) excluded, as above)_`,
                    )
                  : ''),
            );
          } else {
            lines.push(
              `**Slope: ${fit.slope >= 0 ? '+' : ''}${fit.slope.toFixed(3)} per rung**, r2 = ${fit.r2.toFixed(4)}. ` +
                'Pass `cycles` or `cycles_per_rung` to get a per-cycle rate, which is the unit a leak is quoted in.',
            );
          }
          lines.push('');
          // The SHAPE verdict is judged on rungs at distinct cycle counts.
          //
          // The settle rung sits at the same cycle count as the last driven
          // rung, because the settle drives nothing — so it is flat by
          // construction and contributed a phantom "flat step" to every ladder
          // that had one. Since the runner appends a settle rung by default,
          // that was every properly-run round: a dead-linear series read back
          // as "non-decreasing but NOT strictly increasing … growth is
          // episodic".
          // The settle reading, pulled out of the series so the verdict can be
          // stated rather than inferred from a repeated row.
          const settleRow = rungs.find(
            r => isSettleRungFilename(r.label) && r.value != null,
          );
          const shapeYs = fitYs;
          const status = visibilityFor(m.code);
          const verdictText = notFound
            ? 'UNRESOLVED — the probe never found its holder (-1 at every rung). On a minified build that is the expected outcome for a lookup by source name; resolve the holder by shape or through the module registry before reading this as clean.'
            : singleX
              ? 'UNMEASURABLE AXIS — every rung shares one cycle count, so the series has no shape to read. The values above are real; the trend is not derivable from them.'
              : verdictFor(shapeYs, fit, axisAssumed, status);
          lines.push(`**Verdict:** ${verdictText}`);
          if (lostAt.length > 0) {
            lines.push(
              `_Left out of the fit: ${formatNumber(lostAt.length)} rung(s) where the probe returned -1 (holder not found): ${lostAt.join(', ')}._`,
            );
          }
          // `fitYs.length > 0` is not decoration: the fit series is the
          // deduped driven rungs, and a ladder whose every rung failed to
          // measure leaves it empty. `base` is then undefined, `grew` is NaN,
          // and the row renders "(NaN% of the growth held)" beside a
          // confident DRAINED or HELD word.
          if (settleRow != null && fitYs.length > 0) {
            const idle = settleRow.value as number;
            // DRIVEN rungs only. When the settle rung was hand-listed in
            // `paths` at a cycle count of its own it is not deduped out, so
            // it sits inside `fitYs` — and scoring the settle value against
            // a series that already contains it compares the reading to
            // itself. `grew` collapses toward zero and the row reports HELD
            // on arithmetic that has nothing to do with retention.
            const drivenYs =
              settleFitIdx >= 0
                ? fitYs.filter((_, fi) => fi !== settleFitIdx)
                : fitYs;
            const base = drivenYs.length > 0 ? drivenYs[0] : fitYs[0];
            const lastDriven =
              drivenYs.length > 0 ? drivenYs[drivenYs.length - 1] : last;
            const grew = lastDriven - base;
            // Scored against the GROWTH, not the total: a population with a
            // large standing baseline that was never part of the burst would
            // otherwise always read as held.
            // Clamped to [0, 1]. Unclamped, a settle reading below the
            // starting baseline renders "-33% of the growth held", which is
            // not a fraction of anything — the class released all of its
            // growth and then some, and 0% is what that is.
            // `grew <= 0` is NOT "fully held". A non-monotonic series whose
            // last driven rung sits at or below the first has no growth to
            // hold a fraction of, and forcing 1 there printed a confident
            // "100% of the growth held" over a series that never grew —
            // and suppressed both other verdicts while doing it.
            const kept =
              grew > 0 ? Math.max(0, Math.min(1, (idle - base) / grew)) : null;
            const drained = kept != null && kept <= 0.1;
            // Above the last DRIVEN value. Nothing "held" more than all of
            // the growth, so a fraction over 1 is not a held fraction at
            // all — it is the population still climbing while the settle
            // rung was captured, and "142% of the growth held" reads as a
            // mis-rendered percentage rather than as the finding it is.
            const stillClimbing = grew > 0 && idle > lastDriven;
            // Above the baseline with no net growth to explain it: the
            // series went up and came back down, and the settle rung still
            // sits higher than where it started.
            const aboveBaseNoGrowth = grew <= 0 && idle > base;
            lines.push(
              '',
              `**After settle: ${formatNumber(idle)}** (${
                stillClimbing
                  ? 'HIGHER than the last driven rung — the population was still climbing when the settle rung was captured'
                  : kept != null
                    ? `${(kept * 100).toFixed(0)}% of the growth held`
                    : aboveBaseNoGrowth
                      ? `no net growth across the driven rungs, yet the settle rung sits above the first (${formatNumber(base)})`
                      : 'nothing grew, so there is nothing to drain'
              }) — ${
                drained
                  ? '💧 **DRAINED. This is in-flight backlog, not retention** — the rate above is real and is not a leak. Do not file it.'
                  : stillClimbing
                    ? '**HELD, and then some.** Nothing was released during the settle; the idle period was not long enough to see this one level off, so treat the rate above as a lower bound.'
                    : kept != null
                      ? '**HELD.** The growth survived idle + GC, so it is retention rather than work in flight.'
                      : aboveBaseNoGrowth
                        ? 'NO VERDICT — the driven series is non-monotonic, so there is no growth to score this against. Read the per-rung values above directly.'
                        : 'no verdict available.'
              }${
                settleInFit
                  ? " ⚠️ **NOT excluded from the rate above**: this rung was listed in `paths` at a cycle count of its own, so the fit treated it as a driven rung. Remove it from `paths` and let `include_settle` append it, or give it the last driven rung's count in `cycles_per_rung`."
                  : once(
                      'settle-excluded',
                      ' Excluded from the rate and the shape verdict: the settle drives no cycles.',
                      '',
                    )
              }`,
            );
          } else if (settleMissingPath != null) {
            lines.push(
              '',
              `> ⚠️ **UNSETTLED — the settle rung is missing from disk.** The round records one at \`${settleMissingPath}\`, but the file is not there (pruned, or the capture was interrupted). The rate above cannot be told apart from in-flight backlog. The round does not need re-driving if the file can be restored.`,
            );
          } else if (
            include_settle !== false &&
            inputs.manifest != null &&
            !settleAppended
          ) {
            lines.push(
              '',
              once(
                'unsettled',
                '> ⚠️ **UNSETTLED** — this round captured no settle rung, so the rate above cannot be told apart from in-flight backlog. Re-drive with the runner default (`--settle-minutes 7`).',
                '> ⚠️ **UNSETTLED** (no settle rung; see above).',
              ),
            );
          }
          // `every`, not `Math.max(...) === 0`. Spreading an empty array
          // into Math.max gives -Infinity, which is not 0, so a metric that
          // failed to measure at EVERY rung skipped the re-probe that exists
          // to tell a real absence from an unobservable one.
          // -1 is the conventional "not found" from an index lookup, so a
          // series stuck at -1 is the same blind spot as one stuck at 0.
          const allZero =
            headerYs.length > 0 &&
            (headerYs.every(y => y === 0) || headerYs.every(y => y === -1));
          if (allZero) {
            const keys: string[] = [];
            for (const n of extractProbedNames(withPrelude(m.code))) {
              zeroSeriesNames.add(n);
              keys.push(n);
            }
            for (const c of extractProbedClasses(withPrelude(m.code))) {
              zeroSeriesClasses.add(c);
              keys.push(`class ${c}`);
            }
            if (keys.length > 0) {
              zeroSeriesMetrics.set(mi, {name: m.name, keys, body});
            }
          }
          if (allZero && status === 'unclassified') {
            lines.push(
              '',
              '> **Access path unclassified.** The control returned a number, ' +
                'so the snapshot is readable, but `code` reaches its ' +
                'population through no helper this server recognises, so ' +
                'there is no way to tell whether the control exercised the ' +
                'same one. Rewrite the probe around a named helper, or pass ' +
                'a `visibility_probe` that differs from it only in the name ' +
                'it looks for.',
            );
          }
          if (allZero && status === 'verified-other-path') {
            lines.push(
              '',
              `> **Access paths differ.** \`code\` reaches its population by ${describeMechanisms(
                accessMechanisms(withPrelude(m.code)),
              )}; the control used ${describeMechanisms(controlMechanisms)}${
                callerVisibilityProbe
                  ? ''
                  : ' (the DEFAULT control — you did not pass `visibility_probe`)'
              }.`,
            );
          }
          // LINEAR is the verdict most often read as "unbounded leak". Over a
          // ladder shorter than the app's retention window it is equally
          // consistent with a bounded working set.
          if (/LINEAR/.test(verdictText) && !said.has('window')) {
            said.add('window');
            lines.push('');
            lines.push(retentionWindowCaveat(ladderSpanS));
          }
          if (usable.length === 2) {
            // A line through two points fits them perfectly, so r2 is 1.0000 by
            // construction and "grew every step" is the same statement as "grew".
            // Measured: a 2-rung probe reported detached DOM as
            // "LINEAR, r2 = 1.0000, +0.927/cycle" on the same population a
            // 4-rung probe had just reported FLAT at 880 -> 880. The verdict
            // wording is exactly as confident in both cases, which is what makes
            // it dangerous. `memlab_leak_report` already warns at n=2; this did not.
            lines.push(
              '',
              '> ⚠️ **Only 2 rungs: r2 is 1.0000 by construction** and the verdict above carries no more ' +
                'information than the sign of the delta. A line through two points always fits. Add a third ' +
                'rung before treating this as a rate — and if a longer ladder of the same population ' +
                'disagreed, believe the longer one.',
            );
          }

          const failed = rungs.filter(r => r.error != null);
          if (failed.length > 0) {
            lines.push('');
            lines.push(
              `_${failed.length} rung(s) produced no value and were excluded from the fit:_`,
            );
            for (const f of failed) lines.push(`- ${f.label}: ${f.error}`);
          }
          lines.push('');
        }
        const hypothesesTable = () => [
          '### Hypotheses',
          '',
          markdownTable(
            ['Hypothesis', 'Expect', 'Series', 'Verdict'],
            hypotheses,
          ),
          '',
          `**${tally.PASS} PASS / ${tally.FAIL} FAIL / ${tally.INCONCLUSIVE} INCONCLUSIVE** of ${hypotheses.length} hypothesis(es), all from one load of each rung. The per-metric sections below give each series, its rate and verdict.`,
          '',
        ];
        if (hypotheses.length > 0) {
          const table = hypothesesTable();
          lines.splice(hypothesesAt, 0, ...table);
          // The saved section starts below the table moved down with it.
          for (const z of zeroSeriesMetrics.values()) {
            if (z.body >= hypothesesAt) z.body += table.length;
          }
        }

        if (!anyUsable) {
          return errorResult(
            new Error(
              `No metric produced two usable rungs, so nothing can be fitted; the probe must assign a NUMBER to \`result\`. Each metric's rungs:\n\n${lines.join('\n').trim()}`,
            ),
          );
        }

        // An all-zero series cannot tell "absent" from "unreachable by this
        // probe" on its own. Ask the heap directly: for every name the probe
        // matched on, how many holders carry an edge of that name, by edge
        // TYPE? A non-zero total is proof the population is there and the
        // probe was looking down the wrong kind of edge.
        if (
          auto_visibility !== false &&
          (zeroSeriesNames.size > 0 || zeroSeriesClasses.size > 0)
        ) {
          const classKeys = [...zeroSeriesClasses].map(c => `class ${c}`);
          const names = [...zeroSeriesNames, ...classKeys];
          const last = locals[locals.length - 1];
          armScanBudgetFor(effectiveTimeout);
          let found: Record<string, Record<string, number>> | null = null;
          let minifiedHeap = false;
          let reprobeError: string | null = null;
          try {
            const text = await evalOnRung(
              last.localPath,
              autoVisibilityCode([...zeroSeriesNames], [...zeroSeriesClasses]),
              effectiveTimeout,
              max_nodes,
            );
            found = parseAutoVisibility(text);
            minifiedHeap = autoVisibilityMinified(text);
          } catch (e) {
            reprobeError = e instanceof Error ? e.message : String(e);
          }
          lines.push('### Auto-visibility re-probe (all-zero series)');
          lines.push('');
          if (reprobeError != null) {
            lines.push(
              `_Could not re-probe \`${last.label}\`: ${reprobeError}_`,
              '',
            );
          } else if (found == null) {
            // `parseAutoVisibility` returns null WITHOUT throwing when the
            // eval produced nothing parseable, so `reprobeError` is null and
            // the absence branch below would positively certify "the zero is
            // a real absence" on the strength of a parse failure. That is the
            // same false negative this whole feature exists to prevent.
            lines.push(
              `_The re-probe of \`${last.label}\` returned no parseable result, so reachability is UNDETERMINED — this is not evidence of absence. Re-run with \`auto_visibility: false\` and probe the names by hand._`,
              '',
            );
          } else {
            const present = names.filter(
              n => Object.keys(found?.[n] ?? {}).length > 0,
            );
            const isPresent = new Set(present);
            // A metric none of whose names or classes exists found no HOLDER,
            // so its 0 is not a count of anything. On a minified build that
            // is the expected outcome for any source name, and reporting
            // "real absence" there certified live leaks as clean.
            const unresolvable = [...zeroSeriesMetrics]
              .filter(([, {keys}]) => keys.every(k => !isPresent.has(k)))
              .map(([mi, z]) => ({mi, ...z}));
            const notRewritten: string[] = [];
            for (const {mi, name: metric, body} of unresolvable) {
              let rewritten = false;
              for (let li = body; li < lines.length; li++) {
                if (lines[li].startsWith('### ')) break;
                if (lines[li].startsWith('**Verdict:**')) {
                  lines[li] =
                    '**Verdict:** UNRESOLVABLE — the probe found no holder (see the auto-visibility re-probe below), so its 0 is not a measurement.';
                  rewritten = true;
                  break;
                }
              }
              if (!rewritten) notRewritten.push(metric);
              // A PASS or FAIL read off that zero is not a result either.
              const row = hypothesisOf.findIndex(h => h.mi === mi);
              if (row >= 0 && hypothesisOf[row].verdict !== 'INCONCLUSIVE') {
                tally[hypothesisOf[row].verdict]--;
                tally.INCONCLUSIVE++;
                hypothesisOf[row].verdict = 'INCONCLUSIVE';
                hypotheses[row][3] =
                  '**INCONCLUSIVE** UNRESOLVABLE: the probe found no holder, so its 0 is not a measurement';
                const table = hypothesesTable();
                lines.splice(hypothesesAt, table.length, ...table);
              }
            }
            if (unresolvable.length > 0) {
              lines.push(
                `**UNRESOLVABLE — ${unresolvable.map(({name: n}) => `\`${n}\``).join(', ')}.** ` +
                  `Nothing in \`${last.label}\` is named ${[
                    ...new Set(unresolvable.flatMap(({keys}) => keys)),
                  ]
                    .map(n => `\`${n}\``)
                    .join(
                      ', ',
                    )} — by ANY edge type — so the probe found no holder, and its 0 is not ` +
                  'a measurement. Do NOT record it as a negative.' +
                  (notRewritten.length > 0
                    ? ` This supersedes the verdict printed above for ${notRewritten.map(n => `\`${n}\``).join(', ')}.`
                    : ''),
                '',
                minifiedHeap
                  ? '⚠ **This heap is MINIFIED**: source names of classes and closure variables are mangled, ' +
                      "so their absence says nothing about the population. Reach module state with `helpers.module('<ModuleName>')` " +
                      "or `helpers.moduleExportProp('<ModuleName>', '<prop>', {class: 'Map'})`, which resolve through the module " +
                      "registry's records, or rewrite the probe by shape (`byShape`)."
                  : 'The name may be built at runtime (unreadable from source), belong to a module this page never ' +
                      'loaded, or be mangled by a bundler. Confirm the holder exists before reading the zero as an absence.',
                '',
              );
            }
            if (present.length > 0) {
              lines.push(
                '⚠️ **The name IS in this heap.** The probe read 0 at every rung, ' +
                  'but these holders carry an edge with that name:',
                '',
              );
              lines.push(
                markdownTable(
                  ['Name', 'Edge type', 'Holders'],
                  present.flatMap(n =>
                    Object.entries(found?.[n] ?? {})
                      .sort((a, b) => b[1] - a[1])
                      .map(([type, count]) => [
                        `\`${n}\``,
                        `\`${type}\``,
                        formatNumber(count),
                      ]),
                  ),
                ),
              );
              lines.push(
                '',
                'A `context` edge is a CLOSURE-CAPTURED variable — it is not a property ' +
                  'of anything, so property or shape matching cannot see it; use ' +
                  '`helpers.byContextVar(name)` or `helpers.withProp(name, {edgeTypes:["context"]})`. ' +
                  'An `internal` / `hidden` edge is an engine backing slot (a Map `table`, ' +
                  'an array `elements`) — reach it with `helpers.entries()` / ' +
                  '`helpers.edgeTarget()`. `helpers.byEdgeName(name)` ignores edge type ' +
                  'entirely and is the widest re-probe.',
                '',
                `_Measured on the last rung (\`${last.label}\`) only — this establishes reachability, not a rate. Re-run the probe on the right access path to get the series._`,
                '',
              );
            }
          }
        }

        // Every metric flat across three or more rungs is worth stopping on. A
        // driven surface moves SOMETHING — even a clean one churns caches and
        // scheduler records — so a ladder where nothing at all changed is more
        // often a harness that stopped driving than an app with no growth.
        //
        // Measured: three consecutive rounds of a real hunt were voided after
        // the page silently logged out mid-run. The hammer found no opener, the
        // ladder froze flat, and the output was indistinguishable from a clean
        // surface. They were only caught because the number was implausibly
        // stable. The natural output of that failure is a FALSE NEGATIVE, which
        // is the most expensive thing this tool can emit.
        if (allMetricsFlat && anyUsable && locals.length >= 3) {
          lines.push(
            `> ⚠️ **SUSPECT — every metric was flat across all ${locals.length} rungs.** ` +
              'That can mean the surface is clean, but it is also exactly what a harness ' +
              'that stopped driving the app produces: a logged-out page, a selector that ' +
              'stopped matching, or an interaction that silently no-ops still yields a ' +
              'perfectly stable ladder. Before recording a negative, confirm the run ' +
              'actually drove the app — a per-cycle mount/unmount or node-count delta, and ' +
              'a logged-in assertion at the LAST rung, not just the first.',
            '',
          );
        }

        if (run_dir != null && run_dir !== '') {
          lines.push(...rungMetricsSection(run_dir));
        }

        lines.push(
          '_A rate is not a cause. Confirm the population with `memlab_retainer_trace` / `memlab_retainer_layers` ' +
            'on a sample before calling it a leak — and check `memlab_dev_artifacts`, since a dev-only population ' +
            'grows just as linearly as a real one._',
        );

        return toolResult(
          lines.join('\n'),
          pathsHeader(locals.map(r => r.label)),
        );
      } catch (e) {
        return errorResult(e instanceof Error ? e : new Error(String(e)));
      }
    },
  );
}

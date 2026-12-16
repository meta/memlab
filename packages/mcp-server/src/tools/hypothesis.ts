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
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'fs';
import vm from 'vm';
import {z} from 'zod';
import {
  recordWatch,
  unwatch,
  watchedFor,
  type WatchExpectation,
  type WatchOutcome,
} from '../hypothesis-watch.js';
import memlabHeapAnalysis from '@memlab/heap-analysis';
const {getFullHeapFromFile} = memlabHeapAnalysis;
import {resolveSnapshotPath} from './load-snapshot.js';
import {
  activeTimeoutMs_,
  checkAnalysisDeadline,
  scaleBudgetToHeap,
  ScanTimeoutError,
  tickAnalysis,
} from '../analysis-budget.js';
import {resolveLadderPaths} from './ladder.js';
import {resolveLadderInputs} from '../run-manifest.js';
import {classifyArtifact} from '../artifact-classes.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  pathsHeader,
  toolResult,
} from '../utils.js';
import {missingSnapshotMessage} from '../rung-select.js';

// Property names used to fingerprint a shape, matching the other shape tools.
const SHAPE_PROP_CAP = 12;
// Shapes tracked per rung. Once this many distinct shapes are seen, tracking
// STOPS and the tail is uncounted (not folded into an "(other)" bucket) — the
// report says so explicitly. A heap with a million distinct shapes must not turn
// this into a memory problem of its own.
const MAX_SHAPES = 2000;

function shapeKey(node: IHeapNode): string {
  if (node.edge_count > 1024) return `${node.name} (too wide)`;
  const props: string[] = [];
  node.forEachReference(edge => {
    if (edge.type === 'property') {
      props.push(String(edge.name_or_index));
      if (props.length >= SHAPE_PROP_CAP) return {stop: true};
    }
  });
  props.sort();
  return `${node.name} {${props.join(',')}}`;
}

type Expectation = 'grows' | 'flat' | 'absent' | 'present';

/**
 * Judge one hypothesis against what it predicted.
 *
 * Returns null when the data cannot decide — a `grows` expectation on a single
 * snapshot has no trend to check, and reporting that as a FAIL would be the tool
 * asserting something the ladder never measured.
 */
function judge(
  expect: Expectation,
  counts: number[],
): {pass: boolean; note?: string} | null {
  const last = counts[counts.length - 1];
  const net = last - counts[0];
  switch (expect) {
    case 'absent':
      return {pass: counts.every(c => c === 0)};
    case 'present':
      return {pass: last > 0};
    case 'grows':
      if (counts.length < 2) return null;
      // Decided on the DISCRIMINANT, not on the rendered label. Comparing
      // against the literal '↑ every step' coupled the verdict to display text:
      // rewording the label (or changing the glyph) would have turned every
      // `grows` expectation into a silent ❌ FAIL with no compile-time or test
      // signal.
      return {pass: shapeOf(counts).upEveryStep};
    case 'flat': {
      if (counts.length < 2) return null;
      // `net <= 0` alone accepted any series whose last rung is not above its
      // first, so 0 → 5,000 → 0 and 1,000 → 500 → 100 both passed as "flat"
      // while the count table beside them showed a large excursion or a clear
      // downward trend. `flat` has to mean no material move at ANY step, which
      // means bounding the FALLS too: bounding only the rises still passed
      // 1,000 → 500 → 100, the second case this comment cites.
      const {upEveryStep, maxStepRise, maxStepFall} = shapeOf(counts);
      // 2% of the series' largest magnitude, not of `counts[0]` alone: a ladder
      // that starts at 0 (0 → 1 → 1) would otherwise collapse the tolerance to
      // the floor of 1 and read as "flat", when its later rungs are exactly what
      // the verdict is about.
      const tolerance = Math.max(
        1,
        Math.max(...counts.map(c => Math.abs(c))) * 0.02,
      );
      if (maxStepRise > tolerance) {
        return {
          pass: false,
          // Only a series that came back "returned". Saying so unconditionally
          // described 0 → 5,000 → 9,000 as having returned to where it started.
          note:
            net <= tolerance
              ? `rose ${formatNumber(maxStepRise)} at one step before returning`
              : upEveryStep
                ? `rose at every step (net +${formatNumber(net)})`
                : `rose ${formatNumber(maxStepRise)} at one step and stayed up (net +${formatNumber(net)})`,
        };
      }
      if (maxStepFall > tolerance) {
        return {
          pass: false,
          note: `fell ${formatNumber(maxStepFall)} at one step; a decline is not flat`,
        };
      }
      return {
        pass: net <= tolerance,
        note:
          net > tolerance
            ? `grew ${formatNumber(net)} net, in steps too small to flag individually`
            : undefined,
      };
    }
  }
}

/**
 * The shape facts a verdict needs, separate from how the trend is rendered.
 */
function shapeOf(counts: number[]): {
  upEveryStep: boolean;
  maxStepRise: number;
  maxStepFall: number;
} {
  let up = true;
  let maxStepRise = 0;
  let maxStepFall = 0;
  for (let i = 1; i < counts.length; i++) {
    if (counts[i] <= counts[i - 1]) up = false;
    const step = counts[i] - counts[i - 1];
    maxStepRise = Math.max(maxStepRise, step);
    maxStepFall = Math.max(maxStepFall, -step);
  }
  const net = counts[counts.length - 1] - counts[0];
  return {upEveryStep: up && net > 0, maxStepRise, maxStepFall};
}

function trendOf(counts: number[]): string {
  const {upEveryStep} = shapeOf(counts);
  const net = counts[counts.length - 1] - counts[0];
  if (upEveryStep) return '↑ every step';
  if (net > 0) return 'grew net';
  if (net < 0) return 'shrank';
  return 'flat';
}

/**
 * The questions every leak-hunt round asks, as predicates.
 *
 * A measured round carried ~15 candidate explanations and tested four,
 * because writing fifteen predicates by hand is fifteen chances to mistype a
 * class name. Every round asks the same opening set — is this contaminated
 * by a known artifact family? is it a DOM leak? is it listeners? is it
 * promises or timers? — and the answers are one walk each, shared.
 *
 * Every entry states its `expect`, so the output is PASS/FAIL rather than
 * counts to interpret — and every label is phrased as the CLEAN-round
 * expectation, so PASS always means "nothing to see here". Labelling them as
 * the hypothesis instead ("Maps accumulate" … PASS) reads as a confirmation
 * of the thing that did not happen. The artifact families come from `artifact-classes.ts`
 * rather than from a list written here, so they cannot drift apart: an
 * `absent` PASS means the round is clean of that family, and a FAIL means a
 * population that must be excluded from any total.
 */
const AUTO_HYPOTHESES: ReadonlyArray<{
  label: string;
  predicate: string;
  expect: Expectation;
}> = [
  {
    label: 'clean of V8 JIT warmup',
    predicate: "artifact === 'warmup'",
    expect: 'absent',
  },
  {
    label: 'clean of a11y cache (automation-inflated)',
    predicate: "artifact === 'ax'",
    expect: 'absent',
  },
  {
    label: 'clean of CDP network log',
    predicate: "artifact === 'cdp-network'",
    expect: 'absent',
  },
  {
    label: 'clean of CDP performance timeline',
    predicate: "artifact === 'cdp-perf'",
    expect: 'absent',
  },
  {
    label: 'clean of CDP console retention',
    predicate: "artifact === 'cdp-console'",
    expect: 'absent',
  },
  {
    label: 'clean of captured Error stacks',
    predicate: "artifact === 'stack-capture'",
    expect: 'absent',
  },
  {
    label: 'clean of dev-only / automation modules',
    // Every alternative anchored, inside ONE group. Alternation binds
    // looser than `^`, so the original anchored only `BrowserTools` and
    // `__REACT_DEVTOOLS`; the rest matched anywhere in a name, and a string
    // node's class name IS its content — any string mentioning `webdriver`
    // or `playwright` then failed an `expect: 'absent'` probe and reported
    // the round as automation-contaminated.
    predicate:
      '/^(?:BrowserTools|DevToolsInterop|\\$RefreshSig\\$|\\$RefreshReg\\$|RefreshRuntime|__REACT_DEVTOOLS|webdriver|puppeteer|playwright)/.test(node.name)',
    expect: 'absent',
  },
  {
    label: 'detached DOM does NOT grow',
    predicate: "node.name.startsWith('Detached ') || node.is_detached === true",
    expect: 'flat',
  },
  {
    label: 'Promises do NOT accumulate',
    predicate: "node.name === 'Promise'",
    expect: 'flat',
  },
  {
    label: 'timer / scheduler closures do NOT accumulate',
    predicate:
      "node.type === 'closure' && /Timeout|Interval|scheduler|Scheduler/.test(node.name)",
    expect: 'flat',
  },
  {
    label: 'Maps do NOT accumulate',
    predicate: "node.name === 'Map' && node.type === 'object'",
    expect: 'flat',
  },
  {
    label: 'Sets do NOT accumulate',
    predicate: "node.name === 'Set' && node.type === 'object'",
    expect: 'flat',
  },
  {
    label: 'no string over 1 MB is retained',
    predicate:
      "(node.type === 'string' || node.type === 'concatenated string') && node.self_size > 1048576",
    expect: 'absent',
  },
  {
    label: 'only one Window realm',
    predicate: '/^Window /.test(node.name)',
    expect: 'flat',
  },
  {
    label: 'WeakMaps do NOT accumulate',
    predicate: "node.name === 'WeakMap'",
    expect: 'flat',
  },
];

/**
 * Direct holders of `n`, plus the holders of a holder that is V8 storage (a
 * collection's backing table, a context): enough to see the Set behind a
 * Set's element or the closure behind a captured variable. Weak edges are
 * not holders. Embedded in the predicates below, which run sandboxed.
 */
const HOLDERS_FN = `(n) => {
  const out = [];
  for (const e of n.referrers) {
    if (e.type === 'weak' || e.type === 'shortcut') continue;
    const f = e.fromNode;
    out.push({edge: String(e.name_or_index), type: e.type, from: f});
    if (f.type === 'array' || f.type === 'hidden' || /^system \\/|^\\(/.test(f.name)) {
      for (const e2 of f.referrers) {
        if (e2.type === 'weak' || e2.type === 'shortcut') continue;
        out.push({edge: String(e2.name_or_index), type: e2.type, from: e2.fromNode});
      }
    }
  }
  return out;
}`;

/**
 * Closures whose scope captures `n`, as `(n) => [closure]`. A scope holds a
 * variable through a `context` edge, or a hidden indexed one for a
 * block-scoped binding, so the holder is matched by name.
 */
const CAPTURERS_FN = `(n) => {
  const out = [];
  for (const e of n.referrers) {
    if (e.type === 'weak' || e.fromNode.name !== 'system / Context') continue;
    for (const c of e.fromNode.referrers) {
      if (c.fromNode.type === 'closure') out.push(c.fromNode);
    }
  }
  return out;
}`;

/**
 * The standard explanations for one class's growth, as predicates scoped to
 * its instances, each expected to `grow`: the row that PASSes names the
 * mechanism that holds the new instances. The first row counts every
 * instance, for scale.
 */
export function classHypotheses(
  className: string,
  closures = false,
): Array<{
  label: string;
  predicate: string;
  expect?: Expectation;
}> {
  // Labels end with the class (a table clips the end, not the mechanism):
  // watched hypotheses are keyed by label, and two classes watched in one
  // run must not share one.
  const c = JSON.stringify(className);
  // A class's instances, not the constructor V8 names after it; for a name
  // only closures carry (`closures`), the closures are the population.
  const is = closures
    ? `node.name === ${c} && node.type === 'closure'`
    : `node.name === ${c} && !/string|^closure$|^code$/.test(node.type)`;
  const holders = `(${HOLDERS_FN})`;
  const capturers = `(${CAPTURERS_FN})`;
  return [
    {label: `all ${className}`, predicate: is},
    {
      label: `captured by closures in a Set/Map (subscriber set) · ${className}`,
      predicate: `${is} && ${capturers}(node).some(fn => ${holders}(fn).some(h => /^(Set|Map)$/.test(h.from.name)))`,
      expect: 'grows',
    },
    {
      label: `a Map value or plain-Object property (cache, no eviction) · ${className}`,
      predicate: `${is} && ${holders}(node).some(h => h.from.name === 'Map' || (h.from.name === 'Object' && h.from.type === 'object' && h.type === 'property'))`,
      expect: 'grows',
    },
    {
      label: `reached via queue / pending / next (update queue) · ${className}`,
      predicate: `${is} && ${holders}(node).some(h => /^(queue|pending|next|baseQueue|shared|first|last)$/.test(h.edge))`,
      expect: 'grows',
    },
    {
      label: `held under a detached DOM node · ${className}`,
      predicate: `${is} && (node.is_detached === true || ${holders}(node).some(h => h.from.is_detached === true || /^Detached /.test(h.from.name)))`,
      expect: 'grows',
    },
    {
      label: `captured beside a fiber / stateNode (closure over a component) · ${className}`,
      predicate: `${is} && node.referrers.some(e => e.fromNode.name === 'system / Context' && e.fromNode.references.some(r => (r.type === 'context' || r.type === 'hidden') && (/^(fiber|stateNode|_reactInternals|_reactInternalFiber)$/.test(String(r.name_or_index)) || r.toNode.name === 'FiberNode')))`,
      expect: 'grows',
    },
    {
      label: `captured by a timer or listener callback · ${className}`,
      predicate: `${is} && ${capturers}(node).some(fn => fn.referrers.some(e => /^(_onTimeout|callback|listener|handler|handleEvent|_listener)$/.test(String(e.name_or_index)) || /Timeout|Timer|EventListener/.test(e.fromNode.name)))`,
      expect: 'grows',
    },
  ];
}

/**
 * How many nodes named `className` are instances, and how many closures. A
 * name only closures carry (a function created per use, such as an event
 * handler) is a closure population, and the instance-only predicates counted
 * zero of it.
 */
export function classKinds(
  snapshot: {nodes: {forEach(cb: (n: IHeapNode) => void): void}},
  className: string,
): {instances: number; closures: number} {
  let instances = 0;
  let closures = 0;
  snapshot.nodes.forEach(node => {
    if (node.name !== className) return;
    if (node.type === 'closure') closures++;
    else if (!/string|^code$/.test(node.type)) instances++;
  });
  return {instances, closures};
}

function resultLabel(pass: boolean | null): string {
  return pass == null ? 'undecidable' : pass ? 'PASS' : 'FAIL';
}

function watchSection(outcomes: WatchOutcome[]): string[] {
  const flipped = outcomes.filter(
    o => o.before != null && o.before.pass !== o.pass,
  );
  return [
    `### Watched for this sweep (${outcomes.length})`,
    '',
    flipped.length > 0
      ? `**${flipped.length} FLIPPED since the previous round:** ${flipped
          .map(
            o =>
              `\`${o.label}\` ${resultLabel(o.before?.pass ?? null)} in ${o.before?.round} → ${resultLabel(o.pass)}`,
          )
          .join('; ')}.`
      : outcomes.some(o => o.before != null)
        ? 'No result changed since the previous round.'
        : 'First round for these; a later round will say which results changed.',
    '',
    markdownTable(
      ['Hypothesis', 'This round', 'Previous'],
      outcomes.map(o => [
        o.label,
        resultLabel(o.pass),
        o.before != null
          ? `${resultLabel(o.before.pass)} (${o.before.round})`
          : '—',
      ]),
    ),
  ];
}

export function registerHypothesis(server: McpServer): void {
  server.tool(
    'memlab_hypothesis',
    'Test one hypothesis against EVERY rung of a snapshot ladder in a single call: supply a JavaScript predicate over heap nodes and get its match count, total self size, and trend per rung. ' +
      'This is the "is my theory true across the whole ladder?" tool. Without it, confirming a specific theory — "the growth is Maps with a `_pending` field", "it is closures capturing `chatId`" — meant loading each rung separately and re-running a query by hand, at minutes per rung, which is why theories tended to be checked against one snapshot and generalized. ' +
      'Set group_by_shape to break matches down by property shape per rung instead of a single count, which answers "WHICH variant of this class is the one accumulating?" — the shape sweep that otherwise required a separate pass. Snapshots are loaded one at a time and released, so a long ladder is memory-safe.\n\n' +
      'Give each entry in `predicates` an `expect` (`grows` / `flat` / `absent` / `present`) to get a PASS/FAIL column instead of counts to interpret. A measured round carried ~15 candidate explanations and tested four, because a table of fifteen count-rows still has to be read against what you thought would happen, one row at a time. Stating the prediction up front also stops the counts from deciding, after the fact, what they showed.',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's output directory. Resolves the rung list from run.json, so `paths` does not have to be typed out — and is what `auto` needs.",
        ),
      auto: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Run the STANDARD opening hypothesis set instead of supplying predicates: the known artifact families (JIT warmup, a11y cache, CDP network/perf/console, captured Error stacks, dev-only modules — each expected ABSENT, so a FAIL names a population to exclude from any total) plus the structural questions every round asks (detached DOM, Promises, timer closures, Maps, Sets, a >1 MB string, extra Window realms, WeakMaps). One measured round carried ~15 candidate explanations and tested four, because writing fifteen predicates by hand is fifteen chances to mistype a class name. All of them share one walk per rung.',
        ),
      paths: z
        // No `.min(1)`. `paths` became optional when `run_dir` was added,
        // and the handler already answers an empty list with the message
        // that names BOTH ways to supply a ladder — a schema rejection
        // pre-empts it with a generic "array must contain at least 1
        // element" that mentions neither.
        .array(z.string())
        .optional()
        .describe(
          'Ordered snapshot paths (oldest first). Local paths, manifold:// URLs, bare filenames, or a single ["ladder:<name>"] reference to a ladder saved with memlab_ladder.',
        ),
      predicates: z
        .array(
          z.object({
            label: z.string().describe('Short name for this hypothesis.'),
            predicate: z
              .string()
              .describe('The expression, as for `predicate`.'),
            expect: z
              .enum(['grows', 'flat', 'absent', 'present'])
              .optional()
              .describe(
                'What this hypothesis PREDICTS, turning the row into a pass/fail. Without it the table is 15 rows of counts that still have to be read one at a time against what you thought would happen, which is the step that gets skipped at hypothesis 12. `grows` = up every step (needs >=2 rungs); `flat` = no material move at any step, in either direction (a large excursion that returns, and a steady decline, both FAIL); `absent` = zero matches everywhere; `present` = non-zero in the last rung.',
              ),
          }),
        )
        .optional()
        .describe(
          'Test SEVERAL hypotheses in the same pass. Each rung is loaded and walked ONCE and every predicate is applied to each node, so N theories cost what one costs — the load and the walk are the expensive parts, not the predicate. Use this when a question has several candidate explanations: testing them together also makes their counts directly comparable, which sequential calls do not guarantee if a rung is reloaded in between. Mutually exclusive with `predicate`.',
        ),
      predicate: z
        .string()
        .optional()
        .describe(
          'JavaScript expression over `node` returning a boolean, e.g. `node.name === "Map" && node.retainedSize > 10000`, or `node.type === "closure" && node.name.includes("chat")`. Also in scope: `artifact`, this node\'s dev/automation family as a string ("warmup", "ax", "cdp-network", "cdp-perf", "cdp-console", "stack-capture", or "" for none) — so `artifact === "warmup"` matches the warm-up artifacts without restating their name patterns. Evaluated in a sandbox with no I/O; `node` and `artifact` are the only things exposed. Compiled once and applied per node, so keep it cheap — avoid walking `node.references` for every node in a multi-million-node heap.',
        ),
      group_by_shape: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Break matches down by property-shape fingerprint per rung (default false: one count per rung). Use to find which variant of a class is accumulating.',
        ),
      limit: z
        .number()
        .optional()
        .default(15)
        .describe('Maximum shape rows to report when group_by_shape is set.'),
      max_file_size_mb: z
        .number()
        .optional()
        .describe('Per-file size ceiling in MB; see memlab_load_snapshot.'),
      watch: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "With `run_dir`: keep these `predicates` (each needs an `expect`) for the round's sweep, its parent directory, and say which results changed since the previous round. Without `predicates`, re-judges the ones already kept. `memlab_analysis_battery` does that on every round of a sweep with a kept list.",
        ),
      unwatch: z
        .array(z.string())
        .optional()
        .describe(
          "With `run_dir`: stop keeping these labels for the round's sweep.",
        ),
      class_name: z
        .string()
        .optional()
        .describe(
          'Generate the standard explanations for ONE growing class, each a predicate over its instances expected to grow: captured by closures held in a Set/Map (a subscriber set), held as a Map value or plain-Object property (a cache without eviction), reached via a queue/pending/next edge (an update queue), held under a detached DOM node, captured beside a fiber/stateNode (a closure over a component), and captured by a timer or listener callback. A first row counts every instance for scale, and an Example column gives one matching node id on the last rung as evidence. Instead of `predicate`/`predicates`/`auto`.',
        ),
    },
    async ({
      run_dir,
      auto,
      paths,
      predicate,
      predicates,
      group_by_shape,
      limit,
      max_file_size_mb,
      watch,
      unwatch: unwatchLabels,
      class_name,
    }) => {
      try {
        if (unwatchLabels != null && unwatchLabels.length > 0) {
          if (run_dir == null || run_dir === '') {
            return errorResult('`unwatch` needs `run_dir`.');
          }
          const removed = unwatch(run_dir, unwatchLabels);
          const left = watchedFor(run_dir).map(w => `\`${w.label}\``);
          return toolResult(
            `Stopped watching ${removed} hypothesis(es) for this sweep. Still watched: ${left.length > 0 ? left.join(', ') : 'none'}.`,
          );
        }
        if (watch) {
          if (run_dir == null || run_dir === '') {
            return errorResult(
              '`watch` needs `run_dir`: hypotheses are kept per sweep, the parent directory of a round.',
            );
          }
          if (predicate != null || auto) {
            return errorResult(
              '`watch` takes `predicates` with an `expect` each, or none to re-judge the kept list.',
            );
          }
          if (predicates == null || predicates.length === 0) {
            predicates = watchedFor(run_dir).map(w => ({
              label: w.label,
              predicate: w.predicate,
              expect: w.expect,
            }));
            if (predicates.length === 0) {
              return errorResult(
                'No hypotheses are watched for this sweep. Pass `predicates` (each with an `expect`) and `watch: true` to start.',
              );
            }
          }
          const unexpected = predicates.filter(p => p.expect == null);
          if (unexpected.length > 0) {
            return errorResult(
              `A watched hypothesis needs an \`expect\`, so a later round can say it changed: ${unexpected.map(p => `\`${p.label}\``).join(', ')}.`,
            );
          }
        }
        // `run_dir` resolves the ladder, and `auto` supplies the predicates.
        // Both are conveniences over the same machinery below, so an `auto`
        // run is byte-for-byte a `predicates` run with a list nobody had to
        // type.
        if (run_dir != null && run_dir !== '') {
          // Named, not swallowed by the outer handler. `resolveLadderInputs`
          // throws for a missing directory, an absent or malformed run.json
          // and a rung with no cycle count — four different operator
          // mistakes that all arrive here as one unlabelled error, at the
          // top of a tool whose next move is a multi-minute ladder walk.
          try {
            paths = resolveLadderInputs({run_dir}).paths;
          } catch (e) {
            return errorResult(
              `could not read the ladder from \`${run_dir}\`: ${e instanceof Error ? e.message : String(e)}\n\n` +
                'Pass the round directory that holds `run.json` (the hunt runner writes it), or list the rungs directly with `paths`.',
            );
          }
        }
        if (paths == null || paths.length === 0) {
          return errorResult(
            'Pass `run_dir` (recommended — it reads the rung list from run.json) or `paths`.',
          );
        }
        if (class_name != null && class_name !== '') {
          if (
            auto ||
            predicate != null ||
            (predicates != null && predicates.length > 0)
          ) {
            return errorResult(
              '`class_name` generates its own predicate set; pass it without `auto`, `predicate` or `predicates`.',
            );
          }
          predicates = classHypotheses(class_name);
        }
        if (auto) {
          if (
            predicate != null ||
            (predicates != null && predicates.length > 0)
          ) {
            return errorResult(
              '`auto` supplies the predicate set; passing `predicate`/`predicates` as well leaves it ambiguous which set the verdict is about. Run them as two calls, or drop `auto` and include the standard ones yourself.',
            );
          }
          predicates = AUTO_HYPOTHESES.map(h => ({...h}));
        }
        const batch = predicates != null && predicates.length > 0;
        if (batch && predicate != null) {
          return errorResult(
            'Pass `predicate` OR `predicates`, not both — with both there is no single expression the verdict could be about.',
          );
        }
        if (!batch && (predicate == null || predicate === '')) {
          return errorResult(
            'Pass `predicate` (one hypothesis) or `predicates` (several tested in the same pass).',
          );
        }
        let specs: Array<{
          label: string;
          predicate: string;
          expect?: Expectation;
        }> = batch
          ? (predicates ?? [])
          : [{label: predicate as string, predicate: predicate as string}];

        type Test = (node: IHeapNode, artifact: string) => boolean;
        const compile = (list: typeof specs): Test[] | string => {
          const out: Test[] = [];
          for (const spec of list) {
            try {
              // Compiled ONCE, in a context with NOTHING in it.
              //
              // The artifact family arrives as a second ARGUMENT rather than
              // as a callable in the context. A host function in the context
              // hands the predicate `fn.constructor` — a `Function` from the
              // host realm — and `classifyArtifact.constructor('return
              // process')()` then returns the real `process`. Passing the
              // already-computed string keeps `artifact-classes.ts` as the one
              // definition of those families without adding that reference.
              //
              // This bounds MISTAKES, not an attacker: `node` is itself a host
              // object, so `node.constructor.constructor` reaches the same
              // realm, and `vm` is not a security boundary in Node in any
              // case. The predicate comes from whoever is already calling this
              // server, who has `memlab_eval` — an arbitrary-code tool by
              // design. The empty context is worth keeping because it makes a
              // typo'd global fail loudly instead of resolving to something.
              out.push(
                vm.runInNewContext(
                  `(function(node, artifact){ return !!(${spec.predicate}); })`,
                  vm.createContext(Object.create(null)),
                  {timeout: 1000},
                ) as Test,
              );
            } catch (e) {
              return `Could not compile predicate${batch ? ` "${spec.label}"` : ''}: ${e instanceof Error ? e.message : String(e)}. It must be a JavaScript EXPRESSION over \`node\` and \`artifact\` (no statements, no return).`;
            }
          }
          return out;
        };
        const compiled = compile(specs);
        if (typeof compiled === 'string') return errorResult(compiled);
        let tests = compiled;

        // Per rung, per predicate. One walk feeds all of them.
        const rungs: Array<{
          label: string;
          scanned: number;
          matched: number[];
          selfBytes: number[];
          shapes: Array<Map<string, number>>;
          examples: Array<number | null>;
        }> = [];

        const {paths: rungPaths} = resolveLadderPaths(paths);
        let stopped: string | null = null;
        let closureClass = false;
        let singletonClosureOffset = 0;
        for (const [ri, p] of rungPaths.entries()) {
          const {localPath, fetchedFrom} = resolveSnapshotPath(p);
          if (!fs.existsSync(localPath)) {
            return errorResult(missingSnapshotMessage(localPath));
          }
          const sizeMB = fs.statSync(localPath).size / (1024 * 1024);
          if (max_file_size_mb != null && sizeMB > max_file_size_mb) {
            return errorResult(
              `${p} is ${sizeMB.toFixed(0)} MB, over the ${max_file_size_mb} MB limit.`,
            );
          }
          try {
            checkAnalysisDeadline();
          } catch (e) {
            if (!(e instanceof ScanTimeoutError)) throw e;
            stopped = `before rung ${ri + 1} of ${rungPaths.length}`;
            break;
          }
          const snapshot = await getFullHeapFromFile(localPath);
          scaleBudgetToHeap(snapshot.nodes.length);
          if (ri === 0 && class_name != null && class_name !== '') {
            const kinds = classKinds(snapshot, class_name);
            if (kinds.instances === 0 && kinds.closures > 0) {
              const closureSpecs = classHypotheses(class_name, true);
              if (kinds.closures === 1) {
                // A lone closure might be a constructor whose instances appear later.
                singletonClosureOffset = specs.length;
                specs = [...specs, ...closureSpecs];
              } else {
                specs = closureSpecs;
                closureClass = true;
              }
              const again = compile(specs);
              if (typeof again === 'string') return errorResult(again);
              tests = again;
            }
          }
          const matched = specs.map(() => 0);
          const selfBytes = specs.map(() => 0);
          const examples: Array<number | null> = specs.map(() => null);
          let scanned = 0;
          let predicateError: string | null = null;
          let failingLabel = '';
          // memlab's nodes.forEach has no early exit, so a predicate that throws
          // on the first node would otherwise still walk every remaining node in
          // a multi-million-node heap before the error is reported. Throwing a
          // sentinel out of the callback actually stops the walk.
          // Only when a predicate actually reads it. `classifyArtifact`
          // runs a pattern set per node, and on a multi-million-node heap
          // that is a full extra pass charged to every caller — including
          // the majority whose predicates never mention `artifact`.
          const wantsArtifact = specs.some(sp =>
            /\bartifact\b/.test(sp.predicate),
          );
          class AbortWalk extends Error {}
          const shapes = specs.map(() => new Map<string, number>());
          try {
            snapshot.nodes.forEach(node => {
              tickAnalysis();
              scanned++;
              // Once per NODE, not once per node per test. `auto` runs 15
              // predicates over a multi-million-node heap, so classifying
              // inside the inner loop ran the pattern set 15x more often
              // than it needs to for an answer that cannot differ between
              // tests of the same node.
              const artifact = wantsArtifact
                ? (classifyArtifact(node.name) ?? '')
                : '';
              for (let t = 0; t < tests.length; t++) {
                let hit = false;
                try {
                  hit = tests[t](node, artifact);
                } catch (e) {
                  // Report the predicate's own failure rather than a silent
                  // zero: a predicate that throws on the first node would
                  // otherwise look exactly like a hypothesis that is false.
                  predicateError = e instanceof Error ? e.message : String(e);
                  failingLabel = specs[t].label;
                  throw new AbortWalk();
                }
                if (!hit) continue;
                matched[t]++;
                if (examples[t] == null) examples[t] = node.id;
                selfBytes[t] += node.self_size;
                if (group_by_shape && shapes[t].size < MAX_SHAPES) {
                  const k = shapeKey(node);
                  shapes[t].set(k, (shapes[t].get(k) ?? 0) + 1);
                }
              }
            });
          } catch (e) {
            if (e instanceof ScanTimeoutError) {
              stopped = `while scanning rung ${ri + 1} of ${rungPaths.length} (${formatNumber(scanned)} of ${formatNumber(snapshot.nodes.length)} nodes)`;
              break;
            }
            if (!(e instanceof AbortWalk)) throw e;
          }
          if (predicateError != null) {
            return errorResult(
              `Predicate${batch ? ` "${failingLabel}"` : ''} threw while scanning ${p}: ${predicateError}. Guard against missing fields — it is applied to every node in the heap, not just the ones you have in mind.`,
            );
          }
          rungs.push({
            label: fetchedFrom ?? p.replace(/^.*\//, ''),
            matched,
            selfBytes,
            scanned,
            shapes,
            examples,
          });
        }

        const limitS = Math.round(activeTimeoutMs_() / 1000);
        if (stopped != null && rungs.length === 0) {
          return toolResult(
            `⚠ Analysis stopped at the ${limitS}s analysis budget ${stopped}; no rung was counted. Pass a larger \`timeout_ms\` (0 disables the budget).`,
          );
        }
        if (singletonClosureOffset > 0) {
          // The first predicate counts the entire instance population.
          closureClass = rungs.every(rung => rung.matched[0] === 0);
          const start = closureClass ? singletonClosureOffset : 0;
          const end = start + singletonClosureOffset;
          specs = specs.slice(start, end);
          for (const rung of rungs) {
            rung.matched = rung.matched.slice(start, end);
            rung.examples = rung.examples.slice(start, end);
            rung.selfBytes = rung.selfBytes.slice(start, end);
            rung.shapes = rung.shapes.slice(start, end);
          }
        }
        const lines: string[] = [];
        if (stopped != null) {
          lines.push(
            `> ⚠ **Partial: stopped at the ${limitS}s analysis budget ${stopped}.** Only the first ${rungs.length} of ${rungPaths.length} rungs are counted below, and the trend and any verdict cover those rungs only. Pass a larger \`timeout_ms\` for the rest.`,
            '',
          );
        }

        if (batch) {
          // One row per hypothesis, so the candidate explanations are compared
          // side by side rather than across separate calls whose rungs may not
          // have been the same load.
          const expectations = specs.map(sp => sp.expect ?? null);
          const anyExpect = expectations.some(e => e != null);
          const verdicts = specs.map((_, t) => {
            const e = expectations[t];
            return e == null
              ? null
              : judge(
                  e,
                  rungs.map(r => r.matched[t]),
                );
          });
          lines.push(
            `## ${specs.length} hypotheses across ${rungs.length} snapshot(s)`,
            '',
            markdownTable(
              [
                'Hypothesis',
                ...rungs.map((_, i) => `#${i + 1}`),
                ...(rungs.length > 1 ? ['Δ', 'Trend'] : []),
                ...(anyExpect ? ['Expected', 'Result'] : []),
                ...(class_name != null ? ['Example (last rung)'] : []),
              ],
              specs.map((spec, t) => {
                const per = rungs.map(r => r.matched[t]);
                const net = per[per.length - 1] - per[0];
                const v = verdicts[t];
                return [
                  spec.label.length > 40
                    ? spec.label.slice(0, 37) + '…'
                    : spec.label,
                  ...per.map(c => formatNumber(c)),
                  ...(rungs.length > 1
                    ? [
                        `${net >= 0 ? '+' : '−'}${formatNumber(Math.abs(net))}`,
                        trendOf(per),
                      ]
                    : []),
                  ...(anyExpect
                    ? [
                        expectations[t] ?? '—',
                        v == null
                          ? expectations[t] == null
                            ? '—'
                            : 'undecidable'
                          : `${v.pass ? '✅ PASS' : '❌ FAIL'}${
                              v.note != null ? ` — ${v.note}` : ''
                            }`,
                      ]
                    : []),
                  ...(class_name != null
                    ? [
                        (() => {
                          const id = rungs[rungs.length - 1]?.examples[t];
                          return id != null ? `@${id}` : '—';
                        })(),
                      ]
                    : []),
                ];
              }),
              new Set(rungs.map((_, i) => i + 1).concat([rungs.length + 1])),
            ),
            '',
            `_All ${specs.length} predicates were applied in the SAME walk of each rung, so the counts are of one heap state and are directly comparable. Rungs: ${rungs.map(r => r.label).join(' → ')}._`,
          );
          if (class_name != null) {
            lines.push(
              '',
              `_Each row is one way \`${class_name}\` instances can be held, expected to grow: a PASS names a mechanism holding the new instances, and its example id is the node to \`memlab_retainer_trace\`. The holder checks look one level up (two through V8 storage), so a FAIL rules out only that direct holder._`,
              ...(closureClass
                ? [
                    '',
                    `_\`${class_name}\` names only closures in the first rung, so the rows count those closures._`,
                  ]
                : []),
            );
          }
          if (anyExpect) {
            const decided = verdicts.filter(v => v != null);
            const passed = decided.filter(v => v?.pass).length;
            const undecidable = verdicts.filter(
              (v, t) => v == null && expectations[t] != null,
            ).length;
            lines.push(
              '',
              `**${passed} of ${decided.length} stated expectations held.**` +
                (undecidable > 0
                  ? ` ${undecidable} could not be decided on ${rungs.length} rung(s) — \`grows\` and \`flat\` need at least two.`
                  : '') +
                ' A FAIL is a result: it rules the explanation out, which is what makes it worth stating the' +
                ' expectation up front rather than reading the counts and deciding afterwards what they showed.',
            );
          }
          const allZero = specs.every((_, t) =>
            rungs.every(r => r.matched[t] === 0),
          );
          if (allZero) {
            lines.push(
              '',
              '_Every hypothesis matched zero nodes in every rung. All predicates compiled and ran against every node, so these are real negatives — check the class/property names with `memlab_class_histogram` before concluding the theories are all wrong._',
            );
          }
          if (rungs.length === 2) {
            lines.push(
              '',
              '> ⚠️ With 2 rungs "↑ every step" is the same statement as "grew overall" and cannot separate a trend from a single GC-band sample. Add a third rung.',
            );
          }
          if (watch && run_dir != null && stopped == null) {
            lines.push(
              '',
              ...watchSection(
                recordWatch(
                  run_dir,
                  specs.map((sp, t) => ({
                    label: sp.label,
                    predicate: sp.predicate,
                    expect: sp.expect as WatchExpectation,
                    pass: verdicts[t]?.pass ?? null,
                  })),
                ),
              ),
            );
          }
        } else {
          const counts = rungs.map(r => r.matched[0]);
          const net = counts[counts.length - 1] - counts[0];
          lines.push(
            `## Hypothesis across ${rungs.length} snapshot(s)`,
            '',
            `\`${predicate}\``,
            '',
            markdownTable(
              ['#', 'Snapshot', 'Matches', 'Self size', 'Scanned'],
              rungs.map((r, i) => [
                String(i + 1),
                r.label.length > 38 ? '…' + r.label.slice(-37) : r.label,
                formatNumber(r.matched[0]),
                formatBytes(r.selfBytes[0]),
                formatNumber(r.scanned),
              ]),
              new Set([2, 3, 4]),
            ),
            '',
          );

          if (rungs.length > 1) {
            lines.push(
              `**Verdict: ${trendOf(counts)}** — ${net >= 0 ? '+' : '−'}${formatNumber(Math.abs(net))} matches across the ladder (${formatNumber(counts[0])} → ${formatNumber(counts[counts.length - 1])}).`,
            );
            if (rungs.length === 2) {
              lines.push(
                '',
                '> ⚠️ With 2 rungs "↑ every step" is the same statement as "grew overall" and cannot separate a trend from a single GC-band sample. Add a third rung.',
              );
            }
          } else {
            lines.push(
              '_Single snapshot: this is a count, not a trend. Pass an ordered ladder to test whether the hypothesis holds over time._',
            );
          }

          if (counts.every(c => c === 0)) {
            lines.push(
              '',
              '_Zero matches in every rung. The predicate compiled and ran against every node, so this is a real negative — the hypothesis is false as written, or the property/class is named differently than assumed (check with `memlab_class_histogram`)._',
            );
          }
        }

        if (group_by_shape) {
          const allShapes = new Set<string>();
          for (const r of rungs)
            for (const m of r.shapes)
              for (const k of m.keys()) allShapes.add(k);
          const shapeRows = [...allShapes]
            .map(k => ({
              shape: k,
              // Summed across predicates in batch mode: a shape breakdown per
              // hypothesis would be a table per hypothesis, which is not what
              // this flag is for.
              per: rungs.map(r =>
                r.shapes.reduce((a, m) => a + (m.get(k) ?? 0), 0),
              ),
            }))
            .map(x => ({
              ...x,
              net: x.per[x.per.length - 1] - x.per[0],
            }))
            .sort(
              (a, b) =>
                b.net - a.net ||
                b.per[b.per.length - 1] - a.per[a.per.length - 1],
            )
            .slice(0, limit);
          if (shapeRows.length > 0) {
            lines.push(
              '',
              '### Matches by shape',
              '',
              markdownTable(
                [
                  'Shape',
                  ...rungs.map((_, i) => `#${i + 1}`),
                  'Δ',
                  ...(rungs.length > 1 ? ['Trend'] : []),
                ],
                shapeRows.map(r => [
                  r.shape.length > 56 ? r.shape.slice(0, 53) + '…}' : r.shape,
                  ...r.per.map(c => formatNumber(c)),
                  `${r.net >= 0 ? '+' : '−'}${formatNumber(Math.abs(r.net))}`,
                  ...(rungs.length > 1 ? [trendOf(r.per)] : []),
                ]),
                new Set(rungs.map((_, i) => i + 1).concat([rungs.length + 1])),
              ),
            );
            if (rungs.some(r => r.shapes.some(m => m.size >= MAX_SHAPES))) {
              lines.push(
                '',
                `_⚠ Shape tracking capped at ${formatNumber(MAX_SHAPES)} distinct shapes per rung; the tail is not counted. Narrow the predicate._`,
              );
            }
          }
        }

        return toolResult(
          lines.join('\n'),
          pathsHeader(rungPaths.map(p => p.replace(/^.*\//, ''))),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

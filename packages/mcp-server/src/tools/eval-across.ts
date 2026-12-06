/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {withProbeSetCode} from '../probe-set-code.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {resolveMetricRef} from '../probe-sets.js';
import {
  findResidentByPath,
  getCurrentHandle,
  getMetadataByHandle,
  getSnapshot,
  listSnapshots,
  resolveHandle,
  runWithBorrowedHandle,
  snapshotRefHelpText,
} from '../heap-state.js';
import {currentProgress} from '../progress.js';
import {
  idsOfValue,
  type PopulationRung,
  savePopulationAcross,
} from '../result-handles.js';
import {
  annotatorFor,
  type FamilyAnnotator,
  knownFamiliesLine,
  withKnownColumn,
} from '../app-families.js';
import {
  errorResult,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';
import {
  EVAL_RESULT_BYTES,
  jsonSafeResult,
  LINT_REFUSED,
  resolveEvalSource,
  rungContextFor,
  runEval,
} from './eval.js';
import {
  ladderSegments,
  loadRunManifest,
  resolveLadderInputs,
  segmentArg,
  settleRungForSegment,
} from '../run-manifest.js';
import {
  growthShape,
  type GrowthShapeResult,
  intervalRatesCell,
  isSettleLabel,
  lastDeltaCell,
  SHAPE_RULE,
  shapeCell,
} from '../ladder-shape.js';
import path from 'path';
import {
  INLINE_JOB_BUDGET_MS,
  predictEvalMs,
  prependNote,
  ranInlineNote,
  startJob,
} from './jobs.js';
import {rungFilesOf} from '../auto-job.js';
import {runWithReadScope} from '../read-scope.js';
import {
  resolveRungSelectors,
  rungsParam,
  type RungSelector,
} from '../rung-select.js';
import {
  armScanBudgetFor,
  residentFirst,
  resolveRungs,
  scaledTimeoutMs,
  withSnapshotAt,
} from '../snapshot-borrow.js';

/** One snapshot to run against: its report label and how to make it active. */
interface Target {
  label: string;
  /** The rung's file, for a target loaded from a path. */
  path?: string;
  /** For a path: the resident handle it resolved to, and what the run did. */
  via?: PathVia;
  /** Runs `fn` with this snapshot active; false when it cannot be. */
  run: <T>(fn: () => Promise<T>) => Promise<{ok: true; value: T} | {ok: false}>;
}

/**
 * `run_dir` rung selectors to file paths (see `resolveRungSelectors`):
 * `[0, -1]` is the baseline and the last driven rung, `["c50", "settle"]` the
 * rung at 50 cycles and the settle rung.
 */
export function rungPaths(
  runDir: string,
  rungs: RungSelector[] | undefined,
  opts: {includeSettle?: boolean} = {},
): string[] {
  return resolveRungSelectors(runDir, rungs, opts);
}

/**
 * The rungs of `runDir` one call reads. A run split by a reload, or into A/B
 * arms, holds one isolate per segment, and a series across two of them is no
 * ladder: such a run needs `segment`, which reads that segment's rungs (the
 * ones still on disk) and its own settle rung. `segment: "all"` reads the
 * whole ladder as one.
 */
export function evalAcrossRungPaths(
  runDir: string,
  rungs: RungSelector[] | undefined,
  opts: {includeSettle?: boolean; segment?: number | 'all'} = {},
): string[] {
  const picked = rungs != null && rungs.length > 0;
  if (opts.segment === 'all') {
    return resolveRungSelectors(runDir, rungs, {
      includeSettle: opts.includeSettle,
    });
  }
  const manifest = loadRunManifest(runDir);
  const segments = ladderSegments(manifest);
  // Throws for a split run without `segment`, or a segment it does not have.
  const inputs = resolveLadderInputs({run_dir: runDir, segment: opts.segment});
  if (segments.length <= 1) {
    const out = picked
      ? resolveRungSelectors(runDir, rungs)
      : [...inputs.paths];
    if (opts.includeSettle) {
      for (const p of resolveRungSelectors(runDir, undefined, {
        includeSettle: true,
      })) {
        if (!manifest.paths.includes(p) && !out.includes(p)) out.push(p);
      }
    }
    return out;
  }
  const segment = inputs.segment as NonNullable<typeof inputs.segment>;
  const own = settleRungForSegment(manifest, segment, inputs.segmentCount);
  let out = [...inputs.paths];
  if (picked) {
    // "settle" is this segment's own settle rung: the round's is captured in
    // the last segment's isolate.
    out = rungs.flatMap(sel => {
      if (typeof sel !== 'string' || sel.trim().toLowerCase() !== 'settle') {
        return resolveRungSelectors(runDir, [sel]);
      }
      if (own.path == null) {
        throw new Error(`\`rungs\` names "settle", but ${own.note}`);
      }
      return [own.path];
    });
    const outside = out.filter(p =>
      manifest.paths.includes(p) ? !segment.paths.includes(p) : p !== own.path,
    );
    if (outside.length > 0) {
      throw new Error(
        `\`rungs\` names ${outside.map(p => `\`${path.basename(p)}\``).join(', ')}, outside segment ${segment.index} (rungs ${segment.firstRung}-${segment.lastRung}) and its own settle rung: a series across segments spans two isolates. Pick rungs of one segment, or pass \`segment: "all"\` to override.`,
      );
    }
  }
  if (opts.includeSettle && own.path != null && !out.includes(own.path)) {
    out = [...out, own.path];
  }
  return out;
}

/** How one `paths` entry was served: by a resident handle, or parsed. */
export interface PathVia {
  /** The resident handle the path resolved to before the run, if any. */
  resident: string | null;
  /** The handle the run read (the resident one, or the one it parsed). */
  handle?: string;
  parsedMs?: number;
}

/**
 * The `path → handle` line of the report header: which paths were served by
 * a resident snapshot and which were parsed, so the next call can pass
 * `handles` (or knows the paths are cheap).
 */
export function pathHandleLine(
  targets: ReadonlyArray<{label: string; via?: PathVia}>,
  stillResident: (handle: string) => boolean,
): string | null {
  const rows = targets.filter(t => t.via != null);
  if (rows.length === 0) return null;
  const name = (t: {label: string}) => t.label.replace(/ — .*$/, '');
  const cells = rows.map(t => {
    const v = t.via as PathVia;
    if (v.resident != null) return `${name(t)} → \`${v.resident}\` (resident)`;
    if (v.handle == null) return `${name(t)} → not loaded`;
    const secs =
      v.parsedMs != null
        ? ` in ${Math.max(1, Math.round(v.parsedMs / 1000))} s`
        : '';
    return stillResident(v.handle)
      ? `${name(t)} → \`${v.handle}\` (parsed${secs}, kept in the rung cache)`
      : `${name(t)} → parsed${secs}, released`;
  });
  const parsed = rows.filter(t => t.via?.resident == null).length;
  const handles = rows.map(t => t.via?.resident ?? t.via?.handle);
  const hint =
    parsed === 0
      ? ' Every path was already resident: nothing was parsed.'
      : handles.every(h => h != null && stillResident(h))
        ? ` Every rung is resident now: \`handles: ${JSON.stringify(handles)}\` reads them without a path lookup.`
        : '';
  return `Paths → handles: ${cells.join(' · ')}.${hint}`;
}

// The tool result shape the MCP SDK expects; runEval returns exactly this.
type TextResult = {content: Array<{type: 'text'; text: string}>};

function textOf(result: unknown): string {
  const content = (result as TextResult)?.content;
  if (!Array.isArray(content)) return '(no output)';
  return content
    .map(c => (typeof c?.text === 'string' ? c.text : ''))
    .join('\n')
    .trim();
}

type Cell = string | number | boolean | null;

/**
 * A result as table cells: a scalar is one `result` cell, a flat object of
 * scalars one cell per key. Anything nested is not tabulated (null).
 */
function tableCells(v: unknown): Record<string, Cell> | null {
  const scalar = (x: unknown): x is Cell =>
    x === null || ['string', 'number', 'boolean'].includes(typeof x);
  if (scalar(v)) return {result: v};
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, Cell> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!scalar(x)) return null;
    out[k] = x;
  }
  return out;
}

const MAX_TABLE_KEYS = 60;

/** One key × rung table, with a first-to-last Δ for numeric rows; null if any rung is not tabular. */
function pivotTable(
  values: Array<{label: string; value: unknown; ok: boolean}>,
): string | null {
  if (values.length === 0) return null;
  const rows = values as Array<{
    label: string;
    value: Record<string, Cell> | null;
    ok: boolean;
  }>;
  if (rows.some(r => r.ok && r.value == null)) return null;
  const keys = [...new Set(rows.flatMap(r => Object.keys(r.value ?? {})))];
  if (keys.length === 0 || keys.length > MAX_TABLE_KEYS) return null;
  const show = (c: Cell | undefined): string =>
    c === undefined ? '—' : typeof c === 'number' ? formatNumber(c) : String(c);
  const body = keys.map(k => {
    const cells = rows.map(r => (r.ok ? r.value?.[k] : undefined));
    // Between the first and last rungs that measured it: a failed end rung
    // must not blank the growth across the rest.
    const measured = cells.filter((c): c is number => typeof c === 'number');
    const first = measured[0];
    const last = measured[measured.length - 1];
    const delta =
      measured.length > 1
        ? `${last - first >= 0 ? '+' : '−'}${formatNumber(Math.abs(last - first))}`
        : '';
    return [k, ...cells.map(show), ...(rows.length > 1 ? [delta] : [])];
  });
  return markdownTable(
    [
      '',
      ...rows.map(r => (r.ok ? r.label : `${r.label} (error)`)),
      ...(rows.length > 1 ? ['Δ'] : []),
    ],
    body,
    new Set(Array.from({length: rows.length + 1}, (_, i) => i + 1)),
  );
}

/**
 * The cycles driven at each rung: from run.json when `runDir` lists the rung
 * (matched by file name), else a `_c<N>` in the file name, else null (a
 * settle rung, or a file with no cycle count).
 */
export function rungCycles(
  files: readonly string[],
  runDir?: string,
): Array<number | null> {
  const byName = new Map<string, number>();
  if (runDir != null && runDir !== '') {
    try {
      const m = loadRunManifest(runDir);
      m.paths.forEach((p, i) =>
        byName.set(path.basename(p), m.cyclesPerRung[i]),
      );
    } catch {
      // No usable run.json: fall back to the file names.
    }
  }
  return files.map(f => {
    const name = path.basename(f);
    const known = byName.get(name);
    if (known != null && Number.isFinite(known)) return known;
    const m = /_c(\d+)(?:\D|$)/.exec(name);
    return m != null ? Number(m[1]) : null;
  });
}

/**
 * A rung's result as `{key: number}`, or why it is not one. `skipped` names
 * the keys whose value was not a finite number: the report leaves them out
 * of the ranking rather than counting them as 0.
 */
export function growthInput(
  v: unknown,
): {values: Record<string, number>; skipped: string[]} | {error: string} {
  const safe = jsonSafeResult(v);
  if (typeof safe === 'number') return {values: {result: safe}, skipped: []};
  if (safe == null || typeof safe !== 'object' || Array.isArray(safe)) {
    return {
      error: `\`compare: "growth"\` needs \`result\` to be \`{key: number}\` or a number; got ${Array.isArray(safe) ? 'an array' : safe === null ? 'null' : typeof safe}`,
    };
  }
  const values: Record<string, number> = {};
  const skipped: string[] = [];
  for (const [k, x] of Object.entries(safe as Record<string, unknown>)) {
    if (typeof x === 'number' && Number.isFinite(x)) values[k] = x;
    else skipped.push(k);
  }
  if (Object.keys(values).length === 0 && skipped.length > 0) {
    return {
      error: `\`compare: "growth"\` needs numeric values; \`${skipped[0]}\` is not a number`,
    };
  }
  return {values, skipped};
}

export interface GrowthRow {
  key: string;
  /** Per rung (null where the key is absent), for the rungs that ran. */
  values: Array<number | null>;
  first: number;
  last: number;
  delta: number;
  perCycle: number | null;
  /** Growth shape of the driven rungs, read against the settle rung. */
  shape: GrowthShapeResult;
}

/**
 * Per-key growth across rungs, largest |Δ| first. A key absent from a rung
 * counts as 0 there, so a key that appears later grows from 0. `cycles`
 * gives Δ/cycle between the first and last rung when both are known.
 */
export function growthRows(
  rungs: ReadonlyArray<Record<string, number>>,
  cycles: ReadonlyArray<number | null>,
  limit: number,
  // Which rungs are settle rungs: left out of the shape's driven series and
  // read as its settle value (the last one).
  settleAt: ReadonlyArray<boolean> = [],
): {rows: GrowthRow[]; total: number; grew: number; shrank: number} {
  const drivenIdx = rungs.flatMap((_, i) => (settleAt[i] === true ? [] : [i]));
  const settleIdx = rungs.flatMap((_, i) => (settleAt[i] === true ? [i] : []));
  const lastSettle =
    settleIdx.length > 0 ? settleIdx[settleIdx.length - 1] : null;
  const keys = new Set(rungs.flatMap(r => Object.keys(r)));
  const span =
    rungs.length > 1 &&
    cycles[0] != null &&
    cycles[rungs.length - 1] != null &&
    (cycles[rungs.length - 1] as number) > (cycles[0] as number)
      ? (cycles[rungs.length - 1] as number) - (cycles[0] as number)
      : null;
  const all: GrowthRow[] = [...keys].map(key => {
    // Own keys only: `constructor` or `toString` absent at a rung reads null.
    const values = rungs.map(r =>
      Object.prototype.hasOwnProperty.call(r, key) ? r[key] : null,
    );
    const ys = values.map(v => v ?? 0);
    const first = ys[0];
    const last = ys[ys.length - 1];
    const delta = last - first;
    return {
      key,
      values,
      first,
      last,
      delta,
      perCycle: span != null ? delta / span : null,
      shape: growthShape(
        drivenIdx.map(i => ys[i]),
        {
          cycles: drivenIdx.map(i => cycles[i] ?? null),
          settle: lastSettle != null ? ys[lastSettle] : null,
        },
      ),
    };
  });
  return {
    rows: all
      .sort(
        (a, b) =>
          Math.abs(b.delta) - Math.abs(a.delta) || a.key.localeCompare(b.key),
      )
      .slice(0, limit),
    total: all.length,
    grew: all.filter(r => r.delta > 0).length,
    shrank: all.filter(r => r.delta < 0).length,
  };
}

/** Two decimals, or two significant digits below 0.01 (a slow leak). */
export function perCycleText(n: number): string {
  const a = Math.abs(n);
  return `${n >= 0 ? '+' : '−'}${a === 0 || a >= 0.01 ? a.toFixed(2) : a.toPrecision(2)}`;
}

function growthTable(
  rows: GrowthRow[],
  labels: string[],
  hasSettle: boolean,
  annotator: FamilyAnnotator | null,
): {table: string; matched: number} {
  const signed = (n: number) =>
    `${n >= 0 ? '+' : '−'}${formatNumber(Math.abs(n))}`;
  const perCycle = rows.some(r => r.shape.perCycle);
  const known = withKnownColumn(
    [
      'Key',
      `Per rung (${labels.join(' → ')})`,
      'Δ',
      'Δ/cycle',
      'Last-interval Δ',
      perCycle ? 'Rate/cycle per interval' : 'Δ per interval',
      'Shape',
    ],
    rows.map(r => [
      `\`${r.key.replace(/\|/g, '\\|').replace(/`/g, "'")}\``,
      r.values.map(v => (v == null ? '—' : formatNumber(v))).join(' → '),
      signed(r.delta),
      r.perCycle == null ? '—' : perCycleText(r.perCycle),
      lastDeltaCell(r.shape),
      intervalRatesCell(r.shape),
      shapeCell(r.shape, hasSettle),
    ]),
    rows.map(r => annotator?.note(r.key) ?? null),
  );
  return {
    table: markdownTable(known.headers, known.rows, new Set([2, 3, 4])),
    matched: known.matched,
  };
}

export function registerEvalAcross(server: McpServer): void {
  server.tool(
    'memlab_eval_across',
    'Run ONE `memlab_eval` program against SEVERAL snapshots and return the results side by side: resident ones by `handles`, or files by `paths` or `run_dir` + `rungs`, which are loaded one at a time and released after (a resident one is reused). ' +
      'Exists because the interesting questions in a leak hunt are comparative — "how many of these were there at each rung?", ' +
      '"did this collection grow?", "is the new population retained the same way as the old one?" — and answering them with ' +
      '`memlab_eval` alone costs one switch + one paste + one manual diff per rung, which is enough friction that the question ' +
      'often just does not get asked. The code, the sandbox and the helper surface are identical to `memlab_eval` (this calls the ' +
      'same implementation, not a copy), so anything that runs there runs here.\n\n' +
      'Node ids match across rungs only when they come from one isolate (one tab session, no reload; memlab_diff_snapshots reports this), so write code that computes COMPARABLE values (counts, sizes, shapes, string values) rather than ' +
      'code that hardcodes ids from one rung. `helpers.rung` (`{label, index, of, cycles, isSettle}`) and `helpers.isSettle` say which rung the code is on, so one program can treat the settle rung apart. `helpers.load(name)` still refuses cross-snapshot reads unless you pass ' +
      '`{allowCrossSnapshot: true}`.\n\n' +
      'The active snapshot is restored when the run finishes, including on failure, so this does not disturb an in-progress investigation.',
    {
      code: z
        .string()
        .optional()
        .describe(
          'JavaScript to run against each snapshot. Same conventions as memlab_eval: assign to `result`, iterate with `snapshot.nodes.forEach`, use `helpers.*`. Run `memlab_eval({mode:"describe_env"})` for the full surface.',
        ),
      code_file: z
        .string()
        .optional()
        .describe('Path to a .js file to run instead of `code`.'),
      prelude: z
        .string()
        .optional()
        .describe(
          'Source run before `code` on every snapshot, as in `memlab_eval`.',
        ),
      use: z
        .array(z.string())
        .optional()
        .describe(
          "Saved libraries (probe-set preludes) to run before `prelude`, as in `memlab_eval`. With no `code`, the probes of these sets are the code: each probe runs on every rung and the result is one probe × rung table, on the first set's saved `run_dir` when no `run_dir`, `paths` or `handles` is passed.",
        ),
      handles: z
        .array(z.string())
        .optional()
        .describe(
          'Snapshot handles to run against, in the order you want them reported (oldest rung first reads best). Defaults to every resident snapshot in load order.',
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Snapshot files to run against instead of resident handles, in report order. A path naming a resident snapshot (the same file by path, symlink, hard link or its `.gz` spelling) reads that graph without a parse; the others are loaded one at a time for their run and released after (or kept in the rung cache), so two 500 MB rungs need not be resident together. The header prints each path → the handle it read.',
        ),
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's directory: run against its rungs (run.json), loaded one at a time like `paths`.",
        ),
      rungs: rungsParam(
        'which rungs, in report order (`[0, -1]` = baseline and last)',
      ),
      include_settle: z
        .boolean()
        .optional()
        .describe(
          'With `run_dir`: also run on the settle rung, after the rungs chosen: the round\'s, or on a split run the settle rung of `segment` (its own isolate\'s, none when it has none). The same as adding "settle" to `rungs`.',
        ),
      segment: segmentArg(),
      timeout_ms: z
        .number()
        .optional()
        .describe(
          "Execution timeout in milliseconds, applied PER snapshot. Default: scaled from each rung's size (60 s floor, about 1 s per 40,000 nodes), as in `memlab_eval`. `0` runs with no time limit.",
        ),
      max_nodes: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Per-snapshot node-visit budget for full-heap walks. Defaults to a budget SCALED from each loaded graph (6 full passes, floored at 20,000,000). On overrun that rung reports a partial result instead of failing the whole run.',
        ),
      skip_lint: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Run the code even when the pre-scan lint refuses it (default false), as in `memlab_eval`. A refused run stops after the first rung.',
        ),
      max_result_bytes: z
        .number()
        .int()
        .min(1024)
        .optional()
        .describe(
          `Byte budget for each rung's printed \`result\` (default ${EVAL_RESULT_BYTES} divided by the number of rungs, at least 2048; also accepted as \`max_output_chars\`). Over it, the rung's result is summarized as in \`memlab_eval\` and written whole to a JSON file whose path is printed in that rung's section.`,
        ),
      stop_on_error: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Stop at the first snapshot whose code throws (default false: record the error for that rung and continue, so one bad rung does not discard the others).',
        ),
      async: z
        .boolean()
        .optional()
        .describe(
          'Run as a background job and return a job id at once; collect the result with `memlab_job_status({job_id, wait_s})`. A full-heap walk over four multi-million-node rungs takes longer than the client tool timeout (~120 s), and a call that runs past it is backgrounded with no handle.',
        ),
      save_as: z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
        .optional()
        .describe(
          'Save each rung\'s `result` as one named POPULATION when it is a list of node ids (an array or Set of ids or nodes, or `{ids: [...]}`): one id list per rung, kept for the session with the rung it came from. Pass `population: "<name>"` to memlab_validate_finding (it gates the per-rung counts, no ladder needed) or, with `snapshot` naming one rung, to memlab_retainer_summary, memlab_trace_all, memlab_what_if or memlab_island_doors. The reply prints the count per rung.',
        ),
      compare: z
        .enum(['growth'])
        .optional()
        .describe(
          '"growth": each rung\'s `result` is `{key: number}` (or a number), and the call returns ONE table of per-key growth across the rungs: the value per rung, Δ first → last, Δ/cycle (cycles from run.json or a `_c<N>` rung name), the last-interval Δ, the rate per cycle of each interval and a Shape (`linear`, `step→flat`, `late-step`, `drains-at-settle`, `transient`, `flat`, `unknown`; a settle rung is read as the end state, not an interval), largest |Δ| first, up to `limit` rows (no cap on keys). A key missing from a rung counts as 0. With `helpers.stableKey(node)` keys this is per-object growth in one call. Replaces the per-rung sections and `format`.',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('With `compare`: the most rows to print (default 30).'),
      format: z
        .enum(['sections', 'table', 'json'])
        .optional()
        .default('sections')
        .describe(
          '"table": when every rung\'s `result` is a scalar or a flat object of scalars (e.g. `{maps: 12, entries: 340}`), print ONE key × rung table with a first-to-last Δ column instead of a block per rung. Results of any other shape fall back to "sections" (the default). "json": ONE `{rung: result}` object (rung = file name without `.heapsnapshot`, a failed rung `{error: true}`, an unset `result` null, a repeated name `<name> (2)`) for results of any shape, while it fits the result budget.',
        ),
    },
    async raw => {
      let args: Omit<typeof raw, 'use' | 'code_file'>;
      try {
        args = resolveEvalSource(withProbeSetCode(raw));
        // `@name` / `@set.probe` is a saved metric's code.
        if (args.code != null) {
          args = {
            ...args,
            code: resolveMetricRef(args.code)?.code ?? args.code,
          };
        }
      } catch (err) {
        return errorResult(err);
      }
      if (args.code == null || args.code.trim() === '') {
        return errorResult(new Error('Pass `code` or `code_file`.'));
      }
      if (args.async === true) {
        // Every rung in memory and a short walk: a job would only cost the
        // caller a second call to collect what is ready in seconds.
        const predicted = residentWalkMs(args);
        if (predicted != null && predicted < INLINE_JOB_BUDGET_MS) {
          return prependNote(
            await runEvalAcross(args),
            ranInlineNote(predicted),
          );
        }
        const job = startJob(
          'memlab_eval_across',
          () => runWithReadScope(() => runEvalAcross(args)),
          null,
          {predictedMs: predicted},
        );
        if (typeof job === 'string') return errorResult(new Error(job));
        return toolResult(
          `Started \`memlab_eval_across\` as job \`${job.id}\`. Collect it with ` +
            `\`memlab_job_status({job_id: "${job.id}", wait_s: 90})\`.`,
        );
      }
      return runEvalAcross(args);
    },
  );
}

/**
 * Predicted wall time of the eval walks when every rung the call reads is
 * already resident, else null (a parse is due, and is priced by the auto-job
 * estimate instead).
 */
export function residentWalkMs(args: {
  handles?: string[];
  paths?: string[];
  run_dir?: string;
  rungs?: RungSelector[];
  include_settle?: boolean;
}): number | null {
  const files = rungFilesOf(args as Record<string, unknown>);
  if (files.length > 0) {
    let ms = 0;
    for (const f of files) {
      const hit = findResidentByPath(f);
      if (hit == null) return null;
      ms += predictEvalMs(hit.nodeCount);
    }
    return ms;
  }
  if (args.paths != null && args.paths.length > 0) return null;
  if (args.run_dir != null && args.run_dir !== '') return null;
  const handles =
    args.handles != null && args.handles.length > 0
      ? args.handles
      : listSnapshots().map(m => m.handle);
  let ms = 0;
  for (const h of handles) {
    const meta = getMetadataByHandle(h);
    if (meta == null) return null;
    ms += predictEvalMs(meta.nodeCount);
  }
  return ms;
}

async function runEvalAcross({
  code,
  prelude,
  handles,
  paths,
  run_dir,
  rungs,
  include_settle,
  segment,
  timeout_ms,
  max_nodes,
  stop_on_error,
  skip_lint,
  max_result_bytes,
  compare,
  limit = 30,
  format = 'sections',
  save_as,
}: {
  save_as?: string;
  format?: 'sections' | 'table' | 'json';
  max_result_bytes?: number;
  compare?: 'growth';
  limit?: number;
  code?: string;
  prelude?: string;
  handles?: string[];
  paths?: string[];
  run_dir?: string;
  rungs?: RungSelector[];
  include_settle?: boolean;
  segment?: number | 'all';
  timeout_ms?: number;
  max_nodes?: number;
  stop_on_error: boolean;
  skip_lint?: boolean;
}) {
  try {
    const given = [
      handles != null && handles.length > 0,
      paths != null && paths.length > 0,
      run_dir != null && run_dir !== '',
    ].filter(Boolean).length;
    if (given > 1) {
      return errorResult(
        new Error('Pass one of `handles`, `paths` or `run_dir`.'),
      );
    }
    if (
      (rungs != null || include_settle === true || segment != null) &&
      (run_dir == null || run_dir === '')
    ) {
      return errorResult(
        new Error(
          `\`${rungs != null ? 'rungs' : include_settle === true ? 'include_settle' : 'segment'}\` needs \`run_dir\`.`,
        ),
      );
    }
    let targets: Target[];
    const files =
      run_dir != null && run_dir !== ''
        ? evalAcrossRungPaths(run_dir, rungs, {
            includeSettle: include_settle === true,
            segment,
          })
        : (paths ?? []);
    if (files.length > 0) {
      const {rungs: resolved} = resolveRungs(files);
      targets = resolved.map(rung => {
        // A path names a resident snapshot when it is the same file (path,
        // symlink, hard link or the `.gz` spelling): that graph is borrowed,
        // not parsed again.
        const via: PathVia = {
          resident: findResidentByPath(rung.localPath)?.handle ?? null,
        };
        return {
          label: rung.label,
          path: rung.localPath,
          via,
          run: async fn => {
            armScanBudgetFor(scaledTimeoutMs(rung.sizeMB, timeout_ms));
            const started = Date.now();
            let ranAt: number | null = null;
            const value = await withSnapshotAt(rung.localPath, () => {
              ranAt = Date.now();
              via.handle = getCurrentHandle() ?? undefined;
              return fn();
            });
            if (via.resident == null && ranAt != null) {
              via.parsedMs = (ranAt as number) - started;
            }
            return {ok: true as const, value};
          },
        };
      });
    } else {
      const resident = listSnapshots().map(m => m.handle);
      if (resident.length === 0) {
        return errorResult(
          new Error(
            'No snapshots are loaded. Pass `paths` or `run_dir` to load rungs for the run, or load them with memlab_load_snapshot({keep_previous: true}) first.',
          ),
        );
      }
      // An alias (`r0`, `last`, a file stem) reads as the handle it names.
      const chosen =
        handles != null && handles.length > 0
          ? handles.map(h => resolveHandle(h) ?? h)
          : resident;
      const unknown = chosen.filter(h => getMetadataByHandle(h) == null);
      if (unknown.length > 0) {
        return errorResult(
          new Error(
            `Unknown snapshot handle(s): ${unknown.join(', ')}. ${snapshotRefHelpText()} ` +
              'Handles come from memlab_snapshots or the alias passed to memlab_load_snapshot.',
          ),
        );
      }
      targets = chosen.map(handle => {
        const meta = getMetadataByHandle(handle);
        return {
          label: `${handle}${meta ? ` — ${meta.fileName}` : ''}`,
          run: async fn =>
            getMetadataByHandle(handle) != null
              ? {
                  ok: true as const,
                  value: await runWithBorrowedHandle(handle, fn),
                }
              : {ok: false as const},
        };
      });
    }
    if (targets.length < 2) {
      // Not an error — a single-handle run is a legitimate way to script
      // one rung — but the whole point of the tool is the comparison.
      // Saying so beats silently returning a one-row report.
      // (falls through and runs)
    }

    // Filled by ladder index, so the report keeps ladder order while the
    // rungs already parsed run first.
    const sectionsAt: string[][] = targets.map(() => []);
    const valuesAt: Array<{label: string; value: unknown; ok: boolean} | null> =
      targets.map(() => null);
    // `compare`: each rung's result as `{key: number}`, or why it is not.
    const growthAt: Array<ReturnType<typeof growthInput> | null> = targets.map(
      () => null,
    );
    // What a table would hide: a failed rung's error, a rung's warnings.
    const notesAt: string[][] = targets.map(() => []);
    let failures = 0;
    // stop_on_error stops at the first failing rung in ladder order, so it
    // runs in that order.
    const perRungBytes =
      max_result_bytes ??
      Math.max(2048, Math.floor(EVAL_RESULT_BYTES / targets.length));
    // `helpers.rung` per target: position, cycles and whether it is settle.
    const cyclesAt = rungCycles(
      targets.map(t => t.path ?? t.label.replace(/^.* — /, '')),
      run_dir,
    );
    // `format: "json"`: each rung's whole result, keyed by rung.
    const jsonAt: Array<{label: string; value: unknown} | null> = targets.map(
      () => null,
    );
    // `save_as`: each rung's node ids, with the snapshot they were read on.
    const savedAt: Array<PopulationRung | null> = targets.map(() => null);
    const order =
      !stop_on_error && targets.every(t => t.path != null)
        ? residentFirst(targets.map(t => t.path as string))
        : targets.map((_, i) => i);
    for (const [step, ti] of order.entries()) {
      const target = targets[ti];
      currentProgress().phase(
        step + 1,
        order.length,
        `${target.label.replace(/ — .*$/, '')}: ${target.via == null || target.via.resident != null ? 'resident' : 'parsing'}`,
      );
      const sections = sectionsAt[ti];
      const notes = notesAt[ti];
      const header = `### ${target.label}`;
      let value: unknown;
      let growth: ReturnType<typeof growthInput> | null = null;
      try {
        const ran = await target.run(() =>
          runEval({
            code,
            prelude,
            timeout_ms,
            max_nodes,
            skip_lint,
            max_result_bytes: perRungBytes,
            // The growth table is the answer; a file per rung is not needed.
            spill:
              compare != null || format === 'json' ? undefined : 'eval_across',
            rung: rungContextFor(
              target.path ?? target.label.replace(/^.* — /, ''),
              {index: ti, of: targets.length, cycles: cyclesAt[ti]},
            ),
            onResult: (v, stopped) => {
              value = tableCells(v);
              if (save_as != null && stopped == null) {
                savedAt[ti] = populationRungOf(target, v);
              }
              if (compare != null) {
                growth =
                  stopped == null
                    ? growthInput(v)
                    : {
                        error: `stopped at its ${stopped === 'timeout' ? 'timeout' : 'max_nodes'} with a partial value, which is not a reading`,
                      };
              }
              if (format === 'json') {
                jsonAt[ti] = {
                  label: target.label
                    .replace(/ — .*$/, '')
                    .replace(/\.heapsnapshot(\.gz)?$/, ''),
                  value: jsonSafeResult(v),
                };
              }
            },
          }),
        );
        if (!ran.ok) {
          sections.push(`${header}\n\n(could not switch to this snapshot)`);
          failures++;
          continue;
        }
        // The section title names the snapshot; runEval's own header would
        // list every rung this call has read so far.
        const body = textOf(ran.value).replace(/^> Snapshots?: .*\n+/, '');
        const failed = /^Error:/m.test(body);
        if (failed) failures++;
        valuesAt[ti] = {
          label: target.label.replace(/ — .*$/, ''),
          value,
          ok: !failed,
        };
        if (!failed) growthAt[ti] = growth;
        const warnings = rungWarnings(
          body,
          failed,
          compare != null && growth != null,
        );
        if (warnings.length > 0) {
          notes.push(
            `- \`${target.label.replace(/ — .*$/, '')}\`: ${warnings.join(' ')}`,
          );
        }
        sections.push(`${header}\n\n${body}`);
        // The refusal is the error itself, not text a result happens to
        // contain.
        if (body.startsWith(`Error: ${LINT_REFUSED}`)) {
          sections.push(
            '_Stopped here: the lint refuses the same code on every rung._',
          );
          break;
        }
        if (stop_on_error && /^Error:/m.test(body)) {
          sections.push(
            '_Stopped here: stop_on_error is set and this rung failed._',
          );
          break;
        }
      } catch (err) {
        failures++;
        const msg = err instanceof Error ? err.message : String(err);
        sections.push(`${header}\n\nError: ${msg}`);
        const label = target.label.replace(/ — .*$/, '');
        valuesAt[ti] = {label, value: undefined, ok: false};
        notes.push(`- \`${label}\`: Error: ${msg}`);
        if (stop_on_error) {
          sections.push(
            '_Stopped here: stop_on_error is set and this rung failed._',
          );
          break;
        }
      }
    }

    const sections = sectionsAt.flat();
    const notes = notesAt.flat();
    const values = valuesAt.filter(
      (v): v is {label: string; value: unknown; ok: boolean} => v != null,
    );
    const mapping = pathHandleLine(
      targets,
      h => getMetadataByHandle(h) != null,
    );
    const savedLines =
      save_as != null ? savePopulationOf(save_as, targets, savedAt) : [];
    if (compare === 'growth') {
      return toolResult(
        growthReport(targets, valuesAt, growthAt, notesAt.flat(), {
          mapping,
          files,
          runDir: run_dir,
          limit,
          failures,
          annotator: await targetsAnnotator(targets, run_dir),
        }) + (savedLines.length > 0 ? `\n\n${savedLines.join('\n')}` : ''),
      );
    }
    const table =
      format === 'table'
        ? pivotTable(values)
        : format === 'json'
          ? jsonTable(targets, jsonAt, valuesAt)
          : null;
    const lines = [
      `## eval across ${targets.length} snapshot(s)`,
      '',
      `Order: ${targets.map(t => t.label.replace(/ — .*$/, '')).join(' → ')}${failures > 0 ? ` · ${failures} rung(s) reported an error` : ''}`,
      '',
      ...(mapping != null ? [mapping, ''] : []),
      ...(targets.length < 2
        ? [
            '_Only one snapshot targeted — this tool exists for the comparison; pass a second path or rung, or load one with `keep_previous: true`._',
            '',
          ]
        : []),
      ...(table != null
        ? [table, ...(notes.length > 0 ? ['', ...notes] : [])]
        : [
            ...(format === 'table'
              ? [
                  '_`format: "table"` needs every rung to return a scalar or a flat object of scalars; showing each rung instead._',
                  '',
                ]
              : format === 'json'
                ? [
                    `_\`format: "json"\` is over ${formatNumber(EVAL_RESULT_BYTES)} bytes; showing each rung instead, each cut to ${formatNumber(perRungBytes)} bytes (the default format writes a rung over that budget to a file)._`,
                    '',
                  ]
                : []),
            sections.join('\n\n'),
          ]),
      ...(savedLines.length > 0 ? ['', ...savedLines] : []),
      '',
      '_Values are comparable across rungs. Node ids are only comparable between captures of ONE isolate (same tab, no reload) — memlab_diff_snapshots detects that and matches objects by id; otherwise compare counts, sizes, shapes and string values._',
    ];
    return toolResult(lines.join('\n'));
  } catch (err) {
    return errorResult(err);
  }
}

/**
 * One rung's result as a population rung (an empty list is a rung with no
 * member), or null when it is not a node-id list.
 */
function populationRungOf(target: Target, v: unknown): PopulationRung | null {
  const ids = idsOfValue(v, {allowEmpty: true});
  if (ids == null) return null;
  const handle = getCurrentHandle();
  return {
    label: target.label.replace(/ — .*$/, ''),
    handle,
    file:
      target.path ??
      (handle != null ? (getMetadataByHandle(handle)?.filePath ?? null) : null),
    ids,
  };
}

/**
 * `save_as`: save the rungs that returned node ids as one population, and
 * the reply lines that say what was saved (or why nothing was).
 */
export function savePopulationOf(
  name: string,
  targets: ReadonlyArray<{label: string; path?: string | null}>,
  savedAt: ReadonlyArray<PopulationRung | null>,
): string[] {
  const rungs = savedAt.filter((r): r is PopulationRung => r != null);
  const short = (t: {label: string}) => t.label.replace(/ — .*$/, '');
  // A handle label (`s4 — rung_99_settle.heapsnapshot`) names the settle
  // capture only after the dash, or in its path.
  const isSettle = (t: {label: string; path?: string | null}) =>
    isSettleLabel(t.label) ||
    (t.path != null && isSettleLabel(path.basename(t.path)));
  const unsaved = targets.filter((_, i) => savedAt[i] == null);
  const missingLabels = unsaved.map(short);
  const missingSettle = unsaved.filter(isSettle).map(short);
  // The gate reads the last saved settle rung, so an unsaved one beside it
  // (a re-capture) leaves the ladder with a settle reading.
  const savedSettle = targets.filter(
    (t, i) => savedAt[i] != null && isSettle(t),
  );
  const readSettle =
    savedSettle.length > 0 ? short(savedSettle[savedSettle.length - 1]) : null;
  const gaps = missingLabels.filter(l => !missingSettle.includes(l));
  const quote = (ls: string[]) => ls.map(l => `\`${l}\``).join(', ');
  if (rungs.length === 0) {
    return [
      `_Not saved as "${name}": no rung's \`result\` was a list of node ids (an array or Set of ids or nodes, or \`{ids: [...]}\`)._`,
    ];
  }
  savePopulationAcross(name, rungs, missingLabels, missingSettle);
  return [
    `**Saved population \`${name}\`: ${rungs.map(r => formatNumber(r.ids.length)).join(' → ')} node id(s)** over ${rungs.length} rung(s) (${rungs.map(r => `\`${r.label}\``).join(' → ')}).` +
      (gaps.length > 0
        ? ` Not saved on ${quote(gaps)} (no node-id list, the code failed there, or it stopped at its timeout or max_nodes with a partial list): the leak gate reads its Shape as \`unknown\`.`
        : '') +
      (missingSettle.length > 0
        ? readSettle != null
          ? ` Not saved on the settle rung ${quote(missingSettle)}: the leak gate reads the saved settle rung \`${readSettle}\` instead.`
          : ` Not saved on the settle rung ${quote(missingSettle)}: the leak gate reads the ladder as having no settle reading.`
        : ''),
    `Pass \`population: "${name}"\` to memlab_validate_finding to gate these per-rung counts, or with \`snapshot\` naming one rung to memlab_retainer_summary / memlab_trace_all / memlab_what_if / memlab_island_doors.`,
  ];
}

/**
 * `format: "json"`: one `{rung: result}` object, a failed rung as
 * `{error: true}`, a rung that left `result` unset as null, in ladder order.
 * A rung name seen before (two rounds' rungs of the same name) is keyed
 * `<name> (2)`, `(3)`, …. Null when it is over the result budget.
 */
function jsonTable(
  targets: readonly Target[],
  jsonAt: ReadonlyArray<{label: string; value: unknown} | null>,
  valuesAt: ReadonlyArray<{label: string; ok: boolean} | null>,
): string | null {
  const out: Record<string, unknown> = {};
  targets.forEach((t, i) => {
    const base = t.label
      .replace(/ — .*$/, '')
      .replace(/\.heapsnapshot(\.gz)?$/, '');
    let label = base;
    for (let n = 2; Object.hasOwn(out, label); n++) label = `${base} (${n})`;
    const ran = jsonAt[i];
    out[label] =
      valuesAt[i]?.ok === true && ran != null
        ? (ran.value ?? null)
        : {error: true};
  });
  const text = JSON.stringify(out, null, 1);
  if (text.length > EVAL_RESULT_BYTES) return null;
  return '```json\n' + text + '\n```';
}

/**
 * The known-families annotator for the targets: run.json `families_file`, else
 * the app detected from a rung (its sidecar, or the resident snapshot).
 */
async function targetsAnnotator(
  targets: readonly Target[],
  runDir?: string,
): Promise<FamilyAnnotator | null> {
  const paths = targets.flatMap(t => (t.path != null ? [t.path] : []));
  if (runDir != null || paths.length > 0) {
    return annotatorFor({runDir, paths});
  }
  const last = targets[targets.length - 1];
  if (last == null) return null;
  const r = await last.run(async () => annotatorFor({snapshot: getSnapshot()}));
  return r.ok ? r.value : null;
}

/** The `compare: "growth"` report: one table instead of per-rung sections. */
/**
 * The lines of one rung's output worth repeating under the comparison: its
 * error, else its warnings. A growth table reads each rung's whole value, so
 * the note that the printed copy was cut is left out of it.
 */
export function rungWarnings(
  body: string,
  failed: boolean,
  fullGrowth: boolean,
): string[] {
  return body
    .split('\n')
    .filter(l => (failed ? /^Error:/.test(l) : /^(?:--- )?[_>*\s]*⚠/.test(l)))
    .filter(l => !(fullGrowth && /⚠️ truncated: true/.test(l)));
}

function growthReport(
  targets: Target[],
  valuesAt: Array<{label: string; value: unknown; ok: boolean} | null>,
  growthAt: Array<ReturnType<typeof growthInput> | null>,
  notes: string[],
  opts: {
    files: string[];
    runDir?: string;
    limit: number;
    failures: number;
    annotator?: FamilyAnnotator | null;
    mapping?: string | null;
  },
): string {
  const labelOf = (t: Target) => t.label.replace(/ — .*$/, '');
  const cyclesAll =
    opts.files.length === targets.length
      ? rungCycles(opts.files, opts.runDir)
      : rungCycles(targets.map(t => t.label.replace(/^.* — /, '')));
  const used: number[] = [];
  const problems: string[] = [];
  targets.forEach((t, i) => {
    const g = growthAt[i];
    if (g != null && 'values' in g) used.push(i);
    else if (g != null) problems.push(`- \`${labelOf(t)}\`: ${g.error}`);
    else if (valuesAt[i] != null && valuesAt[i]?.ok === true) {
      problems.push(`- \`${labelOf(t)}\`: no \`result\``);
    }
  });
  const head = [
    `## eval across ${targets.length} snapshot(s): growth`,
    '',
    `Order: ${targets.map(labelOf).join(' → ')}${opts.failures > 0 ? ` · ${opts.failures} rung(s) reported an error` : ''}`,
    '',
    ...(opts.mapping != null ? [opts.mapping, ''] : []),
  ];
  const tail = [
    ...(notes.length > 0 || problems.length > 0
      ? ['', ...new Set([...notes, ...problems])]
      : []),
  ];
  if (used.length < 2) {
    return [
      ...head,
      `_\`compare: "growth"\` needs two or more rungs with a \`{key: number}\` result; ${used.length} had one._`,
      ...tail,
    ].join('\n');
  }
  // A key that is not a number at some rung is not ranked at all: as 0 it
  // would read as growth or shrinkage that never happened.
  const nonNumeric = new Map<string, string>();
  for (const i of used) {
    for (const k of (growthAt[i] as {skipped: string[]}).skipped) {
      if (!nonNumeric.has(k)) nonNumeric.set(k, labelOf(targets[i]));
    }
  }
  if (nonNumeric.size > 0) {
    const listed = [...nonNumeric].slice(0, 5);
    tail.push(
      `- Not ranked, not a number at a rung: ${listed.map(([k, at]) => `\`${k}\` (${at})`).join(', ')}${nonNumeric.size > listed.length ? `, and ${nonNumeric.size - listed.length} more` : ''}.`,
    );
  }
  // A settle rung by its rung selector or file name: the idle + GC capture.
  const settleAt = used.map(i => {
    const t = targets[i];
    return (
      isSettleLabel(labelOf(t)) || isSettleLabel(path.basename(t.path ?? ''))
    );
  });
  const {rows, total, grew, shrank} = growthRows(
    used.map(i => {
      const values = {
        ...(growthAt[i] as {values: Record<string, number>}).values,
      };
      for (const k of nonNumeric.keys()) delete values[k];
      return values;
    }),
    used.map(i => cyclesAll[i] ?? null),
    opts.limit,
    settleAt,
  );
  const hasSettle = settleAt.some(Boolean);
  const candidates = rows.filter(r => r.shape.leakCandidate).length;
  const annotator = opts.annotator ?? null;
  const {table, matched} = growthTable(
    rows,
    used.map(i => labelOf(targets[i]).replace(/\.heapsnapshot$/, '')),
    hasSettle,
    annotator,
  );
  return [
    ...head,
    `${formatNumber(total)} key(s): ${formatNumber(grew)} grew, ${formatNumber(shrank)} shrank, ${formatNumber(total - grew - shrank)} unchanged between ${labelOf(targets[used[0]])} and ${labelOf(targets[used[used.length - 1]])}` +
      (rows.length < total
        ? `; the ${formatNumber(rows.length)} largest |Δ| below (\`limit\` for more).`
        : '.') +
      ' A key missing from a rung counts as 0.',
    '',
    SHAPE_RULE,
    `${formatNumber(candidates)} of the ${formatNumber(rows.length)} shown ${candidates === 1 ? 'is' : 'are'} \`linear\` leak candidate(s).` +
      (hasSettle
        ? ' The settle rung is read as the end state, not as another interval.'
        : ' No settle rung was read, so survival is unknown: add `include_settle: true` with `run_dir`.'),
    '',
    table,
    ...(annotator != null && matched > 0
      ? ['', knownFamiliesLine(annotator, matched)]
      : []),
    ...tail,
  ].join('\n');
}

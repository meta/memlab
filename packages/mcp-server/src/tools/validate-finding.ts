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
 * Does a finding write-up carry the evidence its claim needs, and does the
 * ladder let the population be called a leak at all?
 *
 * Findings have been filed, and later withdrawn, on a single run, on a dev
 * build, on a population that was still draining, or on a fix nobody measured.
 * Each was a check that was skipped while the write-up still read as complete.
 * This makes every check an explicit entry with a status, and refuses a claim
 * whose required checks were not actually measured. It validates what the
 * write-up declares; it does not re-run the measurements.
 *
 * Given a population (`key`, `node_ids` or `population`) and its ladder, it
 * also runs the leak gate (`leakGate`) on the ladder itself: PASS only when the
 * growth is linear, still rising in the last interval, kept at settle, held on
 * a production path after the dev cut, and not explained by a bounded, dev or
 * transient family. `memlab_verdict_table`'s `Validate` column is the same
 * gate on every row.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'fs';
import {z} from 'zod';
import {GATE_RULE, type GateResult} from '../leak-gate.js';
import {splitClassKey} from './sequence-analysis.js';
import {lastDeltaCell, shapeCell} from '../ladder-shape.js';
import {noteRecord, recordLabel} from '../session-record.js';
import {structuredResult} from '../structured.js';
import {
  clampLabel,
  errorResult,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';
import {
  getPopulation,
  resolveSavedNodeIds,
  type SavedPopulation,
  savedPopulationRef,
} from '../result-handles.js';
import {
  computeIdsVerdict,
  computePopulationVerdict,
  computeVerdictTable,
  drivenGaps,
  settleSkippedNote,
  type LadderAxis,
  type VerdictKind,
  type VerdictRow,
  verdictRowJson,
  type VerdictTableResult,
} from './verdict-table.js';

const STATUSES = ['measured', 'unavailable', 'not_applicable', 'blocked'];

/** Every finding declares these. */
export const FINDING_CHECKS: Record<string, string> = {
  reproduced:
    'the effect reproduces across independently driven runs (memlab_replicate)',
  at_rest:
    'the population survives at rest, not in-flight work (memlab_settle_check)',
  production_like:
    'it is present on a production-like build, not only a dev build (memlab_dev_artifacts)',
  retainer_path: 'the retainer path from a GC root (memlab_retainer_trace)',
  per_cycle_rate:
    'its growth per interaction cycle (memlab_ladder_probe / memlab_rate_model)',
  not_known_artifact:
    'it is not a known or already-fixed finding or a measurement artifact (memlab_finding_index)',
};

/** Checks a claim cannot rest on unless they were measured. */
const MUST_MEASURE: Record<string, string[]> = {
  leak: ['reproduced', 'at_rest', 'retainer_path', 'per_cycle_rate'],
  fixed: [
    'reproduced',
    'at_rest',
    'retainer_path',
    'per_cycle_rate',
    'fix_verdict',
  ],
  not_a_leak: [],
};

/**
 * `checks` as an object keyed by check id, also when it was given as a list
 * of entries that each name their check (`id`, `check` or `name`): agents
 * write both, and a list read as an object made every check "missing".
 */
export function checksOf(raw: unknown): Record<string, unknown> {
  if (Array.isArray(raw)) {
    const out: Record<string, unknown> = {};
    for (const entry of raw) {
      if (entry == null || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const id = [e.id, e.check, e.name].find(v => typeof v === 'string');
      if (typeof id === 'string') out[id] = e;
    }
    return out;
  }
  return raw != null && typeof raw === 'object'
    ? (raw as Record<string, unknown>)
    : {};
}

export function validateFinding(finding: unknown): string[] {
  const problems: string[] = [];
  const f = (finding ?? {}) as {
    claim?: unknown;
    checks?: unknown;
  };
  const claim = typeof f.claim === 'string' ? f.claim : '';
  // The per-claim rules below say nothing useful about an unknown claim.
  const knownClaim = Object.prototype.hasOwnProperty.call(MUST_MEASURE, claim);
  if (!knownClaim) {
    problems.push(
      `\`claim\` must be one of ${Object.keys(MUST_MEASURE).join(', ')} (got ${JSON.stringify(f.claim ?? null)}).`,
    );
  }
  const checks = checksOf(f.checks);
  const required = [
    ...Object.keys(FINDING_CHECKS),
    ...(claim === 'fixed' ? ['fix_verdict'] : []),
  ];
  for (const id of required) {
    const c = checks[id] as
      | {
          status?: unknown;
          evidence?: unknown;
          result?: unknown;
          reason?: unknown;
        }
      | undefined;
    if (c == null || typeof c !== 'object') {
      problems.push(
        `\`checks.${id}\` is missing (\`checks\` is an object keyed by check id, or a list of entries with an \`id\`).`,
      );
      continue;
    }
    const status = typeof c.status === 'string' ? c.status : '';
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    if (!STATUSES.includes(status)) {
      problems.push(
        `\`checks.${id}.status\` must be one of ${STATUSES.join(', ')}.`,
      );
      continue;
    }
    const mustMeasure = knownClaim && MUST_MEASURE[claim].includes(id);
    if (status === 'measured') {
      if (text(c.evidence) === '') {
        problems.push(
          `\`checks.${id}\` is measured but has no \`evidence\` (the tool call, run directory or snapshot it rests on).`,
        );
      }
      if (text(c.result) === '') {
        problems.push(`\`checks.${id}\` is measured but has no \`result\`.`);
      }
    } else if (text(c.reason) === '' && !mustMeasure) {
      problems.push(
        `\`checks.${id}\` is ${status} but gives no \`reason\`. Missing instrumentation or a convincing hypothesis is not a reason to skip a check.`,
      );
    }
    if (mustMeasure && status !== 'measured') {
      problems.push(
        `a \`${claim}\` claim needs \`checks.${id}\` measured, not ${status}.`,
      );
    }
    if (
      knownClaim &&
      id === 'production_like' &&
      claim !== 'not_a_leak' &&
      status !== 'measured' &&
      status !== 'not_applicable'
    ) {
      problems.push(
        `a \`${claim}\` claim needs \`checks.production_like\` measured, or not_applicable with a reason (an app with no separate dev build).`,
      );
    }
  }
  if (claim === 'fixed') {
    const fv = checks.fix_verdict as
      {status?: unknown; result?: unknown} | undefined;
    if (
      fv?.status === 'measured' &&
      typeof fv.result === 'string' &&
      !/FIX CONFIRMED/i.test(fv.result)
    ) {
      problems.push(
        '`checks.fix_verdict.result` does not say FIX CONFIRMED; a `fixed` claim rests on a confirmed memlab_verify_fix verdict.',
      );
    }
  }
  return problems;
}

/** The evidence a ladder-backed leak gate gave one claim, as recorded. */
export interface ClaimGate {
  pass: boolean;
  ambiguous?: boolean;
  rows: ReadonlyArray<
    Pick<VerdictRow, 'kind' | 'series' | 'settle' | 'shape' | 'gate'>
  >;
}

const CLAIMS = Object.keys(MUST_MEASURE);

function claimLabel(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== ''
    ? recordLabel(value.trim().slice(0, 256), 'object')
    : null;
}

/**
 * The `finding_claim` record of one `memlab_validate_finding` call: the
 * claim, each declared check's status, and what the leak gate measured on
 * the ladder, so a verifier outside the session can check the claim against
 * the round's own records (design doc tab 15, 15.5 B). Statuses, counts and
 * check ids only: no evidence or reason text, and the population and
 * fingerprint go through `recordLabel` like every other class name.
 */
export function claimRecordData(
  finding: unknown,
  problems: readonly string[] | null,
  gate: ClaimGate | null,
  params: {key?: string; population?: string; segment?: number},
): Record<string, unknown> {
  const f = (finding ?? {}) as Record<string, unknown>;
  const claim =
    typeof f.claim === 'string' && CLAIMS.includes(f.claim) ? f.claim : null;
  const checks = checksOf(f.checks);
  const statuses: Record<string, string> = {};
  for (const id of [...Object.keys(FINDING_CHECKS), 'fix_verdict']) {
    const status = (checks[id] as {status?: unknown} | undefined)?.status;
    if (typeof status === 'string' && STATUSES.includes(status)) {
      statuses[id] = status;
    }
  }
  const fixResult = (checks.fix_verdict as {result?: unknown} | undefined)
    ?.result;
  const row = gate?.rows.length === 1 ? gate.rows[0] : null;
  return {
    claim,
    population:
      claimLabel(params.population) ??
      claimLabel(params.key) ??
      claimLabel(f.population) ??
      claimLabel(f.key) ??
      claimLabel(f.class),
    fingerprint: claimLabel(f.fingerprint),
    checks: statuses,
    ...(typeof fixResult === 'string'
      ? {fix_confirmed: /FIX CONFIRMED/i.test(fixResult)}
      : {}),
    declared:
      problems == null ? null : problems.length === 0 ? 'VALID' : 'INVALID',
    problems: problems?.length ?? 0,
    gate:
      gate == null
        ? null
        : {
            verdict: gate.pass ? 'PASS' : gate.ambiguous ? 'AMBIGUOUS' : 'FAIL',
            populations: gate.rows.length,
            ...(row != null
              ? {
                  kind: row.kind,
                  classification: row.gate.classification,
                  failed: row.gate.reasons.map(r => r.id),
                  shape: row.shape.shape,
                  last_interval_delta: row.shape.lastDelta,
                  settle_kept: row.shape.settleKept,
                  rungs: row.series.length,
                  settle: row.settle != null,
                }
              : {}),
            segment: params.segment ?? null,
          },
  };
}

const KINDS = [
  'class',
  'collection',
  'detached',
  'pending',
  'listener',
  'update',
] as const;

/** `collection:LoggerImpl.logs` → kind + key; a bare string is a key. */
export function parsePopulation(p: string): {kind?: VerdictKind; key: string} {
  const m =
    /^(class|collection|detached|pending|listener|update)\s*:\s*(.+)$/s.exec(
      p.trim(),
    );
  return m != null
    ? {kind: m[1] as VerdictKind, key: m[2].trim()}
    : {key: p.trim()};
}

const MAX_GATE_ROWS = 6;

function verdictLine(g: GateResult): string {
  if (g.pass) {
    return '✅ **PASS** — the ladder supports calling this a production leak: it grows at one rate through the last interval, survives settle, is held on a production path once every dev edge is cut, and nothing known bounds it. Still trace the retainer path before filing.';
  }
  return `❌ **FAIL — report it as ${g.classification}**, not as a production leak or "unbounded": ${g.reasons.map(r => r.detail).join('; ')}.`;
}

/** One population's gate: its ladder line, the checks, the verdict. */
export function gateSection(r: VerdictRow, hasSettle: boolean): string[] {
  const g = r.gate;
  return [
    `### \`${clampLabel(r.key, 100)}\` (${r.kind})`,
    '',
    `Per rung${hasSettle ? ' (→ settle)' : ''}: ${r.series.map(formatNumber).join(' → ')}${r.settle != null ? ` → ${formatNumber(r.settle)}` : ''} · Shape ${shapeCell(r.shape, hasSettle)} · last-interval Δ ${lastDeltaCell(r.shape)}`,
    `Production owner (dev cut): ${r.owner}${r.exampleId != null ? ` (example @${r.exampleId})` : ''}`,
    '',
    markdownTable(
      ['Check', '', 'Detail'],
      g.checks.map(c => [c.label, c.ok ? '✅' : '❌', c.detail]),
    ),
    ...(r.bound != null
      ? [
          '',
          `Bound evidence (memlab_bound_evidence on @${r.exampleId}): **${r.bound.verdict}**`,
          ...r.bound.lines.map(l => `- ${l}`),
        ]
      : []),
    '',
    verdictLine(g),
  ];
}

export interface GateParams {
  key?: string;
  kind?: VerdictKind;
  node_ids?: number[];
  population?: string;
  snapshot?: string;
  run_dir?: string;
  paths?: string[];
  handles?: string[];
  segment?: number;
  families?: string;
  include_settle: boolean;
  timeout_ms?: number;
  axis?: LadderAxis;
  axis_path?: string;
}

/**
 * What the rungs a saved population has no ids on do to its gate: a driven
 * gap makes the Shape `unknown`; a missing settle rung only leaves the
 * ladder without a settle reading.
 */
function missingRungNotes(
  pop: SavedPopulation,
  settleLabel: string | null,
): string[] {
  const gaps = drivenGaps(pop);
  const settle = (pop.missing ?? []).filter(l => !gaps.includes(l));
  const list = (ls: string[]) => ls.map(l => `\`${l}\``).join(', ');
  return [
    ...(gaps.length > 0
      ? [
          `> ⚠️ No node-id list on ${list(gaps)} (the code failed there, or returned something else): the series has a gap, so its Shape is \`unknown\`. Fix the code for that rung and save it again.`,
        ]
      : []),
    ...(settle.length > 0 && settleLabel != null
      ? [
          `_No node-id list on the settle rung ${list(settle)}; the gate reads the saved settle rung \`${settleLabel}\` instead._`,
        ]
      : settle.length > 0
        ? [
            `> ⚠️ No node-id list on the settle rung ${list(settle)}: the gate reads this ladder as having no settle reading. Fix the code for that rung and save it again to check survival at settle.`,
          ]
        : []),
  ];
}

/** The gate of a per-rung saved population: its own rungs are the ladder. */
async function savedPopulationGate(
  pop: SavedPopulation,
  p: GateParams,
): Promise<{lines: string[]; rows: VerdictRow[]; pass: boolean}> {
  const {row, t} = await computePopulationVerdict(pop, {
    families: p.families,
    timeout_ms: p.timeout_ms,
  });
  const hasSettle = t.settleLabel != null;
  const given =
    (p.run_dir != null && p.run_dir !== '') ||
    (p.paths ?? []).length + (p.handles ?? []).length > 0;
  return {
    lines: [
      `## Leak gate: saved population \`${pop.name}\``,
      '',
      `Ladder: the ${t.labels.length} rungs it was saved on (${t.labels[0]} → ${t.labels[t.labels.length - 1]})${hasSettle ? `, settle \`${t.settleLabel}\`` : `, no settle rung (${t.settleNote ?? 'none saved'})`}.`,
      `_${GATE_RULE}_`,
      '_Each rung counts the node ids the saved code returned there; class, owner and bound are read on the last driven rung._',
      ...missingRungNotes(pop, t.settleLabel ?? null),
      ...(settleSkippedNote(t) != null ? [settleSkippedNote(t) as string] : []),
      ...(given
        ? [
            '_The ladder passed with this call was not read: a per-rung population is gated on the rungs it was saved on._',
          ]
        : []),
      '',
      ...gateSection(row, hasSettle),
    ],
    rows: [row],
    pass: row.gate.pass,
  };
}

/**
 * The leak gate of one population. `pass` only when exactly one population
 * matched and it passes: a key that matches several (a substring, or one name
 * in two kinds) cannot PASS, and is `ambiguous` when any of them passes.
 */
export async function evidenceGate(p: GateParams): Promise<{
  lines: string[];
  rows: VerdictRow[];
  pass: boolean;
  ambiguous?: boolean;
}> {
  const savedName =
    p.population != null ? savedPopulationRef(p.population) : null;
  const saved = savedName != null ? getPopulation(savedName) : null;
  if (savedName != null && saved == null) {
    // `saved:<name>` that is not saved: say what is.
    resolveSavedNodeIds(savedName, null);
  }
  if (saved != null && saved.rungs.length > 1) {
    return savedPopulationGate(saved, p);
  }
  if (
    (p.run_dir == null || p.run_dir === '') &&
    (p.paths ?? []).length + (p.handles ?? []).length === 0
  ) {
    throw new Error(
      'the leak gate reads a ladder: pass `run_dir` or `paths` / `handles` (oldest first, with the settle rung).',
    );
  }
  const input = {
    run_dir: p.run_dir,
    paths: p.paths,
    handles: p.handles,
    segment: p.segment,
    families: p.families,
    include_settle: p.include_settle,
    timeout_ms: p.timeout_ms,
    axis: p.axis,
    axis_path: p.axis_path,
    top: 20,
  };
  let t: VerdictTableResult;
  const notes: string[] = [];
  let title: string;
  const one = saved?.rungs[0];
  const ids = one != null ? one.ids : p.node_ids;
  if (ids != null && ids.length > 0) {
    const res = await computeIdsVerdict(
      input,
      ids,
      one != null ? (one.file ?? one.handle) : (p.snapshot ?? null),
    );
    t = res.t;
    title =
      one != null
        ? `saved population \`${savedName}\` (${formatNumber(ids.length)} node id(s) from \`${one.label}\`)`
        : `${formatNumber(ids.length)} node id(s)`;
    notes.push(
      '_For node ids, each rung counts how many of these ids exist there with the same class; ids taken from the last rung count up as they were allocated, and settle is how many survived._',
    );
    if (res.renumbered > 0) {
      notes.push(
        `> ⚠️ ${formatNumber(res.renumbered)} id reading(s) found a different class under the same id: these rungs do not share an id space, so the shape is unknown. Pass \`key\` instead.`,
      );
    }
  } else {
    const sel =
      p.population != null
        ? parsePopulation(p.population)
        : {kind: p.kind, key: p.key as string};
    t = await computeVerdictTable(input, sel);
    title = `\`${sel.key}\`${sel.kind != null ? ` (${sel.kind})` : ''}`;
    if (t.rows.length === 0) {
      return {
        lines: [
          `## Leak gate: ${title}`,
          '',
          `No ${sel.kind ?? 'class, collection, detached, pending, listener or update'} population on this ladder is named \`${sel.key}\` (exactly or as a substring). Copy a Key from \`memlab_verdict_table\`, or pass \`node_ids\`.`,
        ],
        rows: [],
        pass: false,
      };
    }
  }
  const rows = t.rows.slice(0, MAX_GATE_ROWS);
  const hasSettle = t.settleLabel != null;
  const lines = [
    `## Leak gate: ${title}`,
    '',
    `Ladder: ${t.labels.length} rungs (${t.labels[0]} → ${t.labels[t.labels.length - 1]})${hasSettle ? `, settle \`${t.settleLabel}\`` : `, no settle rung${t.settleNote != null ? ` (${t.settleNote})` : ''}`}.`,
    `_${GATE_RULE}_`,
    ...(t.axisNote != null ? [t.axisNote] : []),
    ...(settleSkippedNote(t) != null ? [settleSkippedNote(t) as string] : []),
    ...(t.missingNote != null ? [t.missingNote] : []),
    ...notes,
    ...((t.widened ?? []).length > 0
      ? [
          `> ⚠️ The exact match for the key did not grow; the growing population(s) that contain it are gated beside it: ${(t.widened ?? []).map(w => `\`${clampLabel(w, 90)}\``).join(', ')}. Pass \`population: "<kind>:<key>"\` to gate one.`,
        ]
      : []),
  ];
  if (t.rows.length > 1) {
    lines.push(
      '',
      `${formatNumber(t.rows.length)} populations match${t.rows.length > MAX_GATE_ROWS ? ` (the ${MAX_GATE_ROWS} that grew most shown)` : ''}; each is gated on its own.` +
        (gateOutcome(t.rows, t.exactMatch === true).ambiguous
          ? ` **Overall: AMBIGUOUS, not a PASS** — ${formatNumber(t.rows.filter(r => r.gate.pass).length)} of them pass, and the key does not say which population is meant. Gate one with \`population: "<kind>:<key>"\` and its full key.`
          : ''),
    );
  }
  for (const r of rows) lines.push('', ...gateSection(r, hasSettle));
  if (t.alsoMatching.length > 0) {
    const shown = t.alsoMatching
      .slice(0, 5)
      .map(m => `\`${clampLabel(m, 90)}\``);
    lines.push(
      '',
      `_Also containing the key, not gated: ${shown.join(', ')}${t.alsoMatching.length > 5 ? `, … (${formatNumber(t.alsoMatching.length - 5)} more)` : ''}. Pass \`population: "<kind>:<key>"\` with the full key to gate one._`,
    );
  }
  return {lines, rows, ...gateOutcome(t.rows, t.exactMatch === true)};
}

/**
 * The overall verdict of the rows a key matched. One population: its gate.
 * Several: PASS when they are one class split by node type (every row a
 * `class` row of one name) and any of them passes, since every row is that
 * class; otherwise the key does not say which population is meant (two
 * pending chains under one owner, one collection in two modules), and any
 * pass makes it `ambiguous`.
 */
export function gateOutcome(
  rows: ReadonlyArray<{
    kind: string;
    classKey: string | null;
    gate: {pass: boolean};
  }>,
  exact: boolean,
): {pass: boolean; ambiguous: boolean} {
  const passing = rows.filter(r => r.gate.pass).length;
  const oneName =
    exact &&
    rows.every(r => r.kind === 'class' && r.classKey != null) &&
    new Set(rows.map(r => splitClassKey(r.classKey as string).name)).size === 1;
  const pass = passing > 0 && (rows.length === 1 || oneName);
  return {pass, ambiguous: !pass && passing > 0};
}

/** The leak-gate parameters (population and ladder), shared with memlab_counterevidence. */
export function gateParamsShape() {
  return {
    key: z
      .string()
      .optional()
      .describe(
        'Leak gate: the population to gate, as memlab_verdict_table prints its Key (exact match first, else a case-blind substring; an exact match that did not grow is gated beside the growing populations that contain the key). Any growth, not only the top rows.',
      ),
    kind: z
      .enum(KINDS)
      .optional()
      .describe('Leak gate: only rows of this kind match `key`.'),
    population: z
      .string()
      .optional()
      .describe(
        'Leak gate: `<kind>:<key>` (e.g. `collection:Logger.logs`), the same as `kind` + `key`; or a saved node-id population (`save_as` on memlab_eval / memlab_eval_across) by its name or `saved:<name>`. A per-rung population (memlab_eval_across) is gated on the rungs it was saved on with no ladder; a one-snapshot one counts its ids on the ladder passed, like `node_ids`. A `<kind>:` prefix (class, collection, detached, pending, listener, update) always reads as a kind; `update:<component or setter>` gates the pending React update records memlab_react_update_queues counts for that label.',
      ),
    node_ids: z
      .array(z.number().int())
      .optional()
      .describe(
        'Leak gate: node ids of one rung (`snapshot`, default the last driven rung); each rung counts how many of them it holds.',
      ),
    snapshot: z
      .string()
      .optional()
      .describe('With `node_ids`: the rung (path or handle) they come from.'),
    run_dir: z
      .string()
      .optional()
      .describe(
        'Leak gate: round directory with run.json (driven rungs and settle rung).',
      ),
    paths: z
      .array(z.string())
      .optional()
      .describe(
        'Leak gate: rung files or resident handles, oldest first; a file named `*settle*` is the settle rung.',
      ),
    handles: z
      .array(z.string())
      .optional()
      .describe('Leak gate: resident snapshot handles, oldest first.'),
    segment: z
      .number()
      .int()
      .optional()
      .describe('Leak gate: the segment of a split run_dir.'),
    families: z
      .string()
      .optional()
      .describe(
        'Leak gate: known-families JSON file (default: run.json `families_file`, else the `MEMLAB_FAMILIES_DIR` file whose app matches).',
      ),
    include_settle: z
      .boolean()
      .default(true)
      .describe(
        'Leak gate: read the settle rung named in run.json (default true).',
      ),
    timeout_ms: z
      .number()
      .int()
      .optional()
      .describe(
        'Leak gate: scan budget per rung (default scaled from its size).',
      ),
    axis: z
      .enum(['cycles', 'time', 'requests'])
      .optional()
      .describe(
        'Leak gate, with `run_dir`: what the Shape\'s rate is per. "cycles" (default); "time" = seconds (run.json `elapsed_s` per rung); "requests" = requests since the round started (run.json request windows, cumulative; `axis_path` keeps the paths containing it). An adaptive poller that slows down once idle (one record per poll) reads `unknown` per cycle and `linear` per request.',
      ),
    axis_path: z
      .string()
      .optional()
      .describe(
        'With `axis: "requests"`: count only requests whose path contains this (e.g. "/api/poll").',
      ),
  };
}

export function registerValidateFinding(server: McpServer): void {
  server.tool(
    'memlab_validate_finding',
    'Two checks before a finding is filed. (1) The LEAK GATE on the ladder: pass a population (`key` — a Key from memlab_verdict_table, a class name, a collection label, a pending-chain owner or creator; or `population: "<kind>:<key>"`; or `node_ids` from one rung; or `population: "<saved name>"`, a set saved by `save_as`: a memlab_eval_across one needs no ladder) with its ladder (`run_dir`, or `paths` / `handles` oldest first with the settle rung). It returns PASS only when the key names one population (a key that matches several, as a substring or in two kinds, returns AMBIGUOUS when any of them passes, not PASS) and the last-interval Δ > 0, the population survives settle, its Shape is `linear`, it is production-reachable after the dev cut, no known family says bounded / transient / dev-only, it has no artifact class, (for a class row) it is not an aggregate engine class, and memlab_bound_evidence finds no cleanup timer, cap or LRU shape on its example node (`numbers not captured` does not fail it, but says the capture cannot show a cap). A FAIL lists every failed check and the class to report the population as (one-time, transient, bounded, dev, flat, aggregate, artifact, unknown). Only a PASS may be written up as a "production leak" or "unbounded"; memlab_verdict_table\'s Validate column is the same gate. ' +
      '(2) The WRITE-UP check: pass the finding JSON (`finding` or `path`): `claim` ("leak", "fixed" or "not_a_leak") and `checks`, one entry per check with `status` ("measured", "unavailable", "not_applicable" or "blocked"); a measured check gives `evidence` (the tool call, run directory or snapshot) and `result`, any other status gives a `reason`. ' +
      `Every finding declares: ${Object.entries(FINDING_CHECKS)
        .map(([id, what]) => `\`${id}\` (${what})`)
        .join(
          '; ',
        )}; a "fixed" claim also declares \`fix_verdict\`, whose result must say FIX CONFIRMED. ` +
      'A "leak" or "fixed" claim needs reproduced, at_rest, retainer_path and per_cycle_rate MEASURED, and production_like measured or not applicable with a reason. An empty query result is unavailable, not a negative. ' +
      'That part returns VALID or INVALID with each problem; it checks what the write-up declares, not whether the measurements are right. Pass either part or both. ' +
      "Each call records a `finding_claim` (the claim, each check's status and what the gate measured; no evidence or reason text), which the runs app checks against the round's own records.",
    {
      finding: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('The finding as a JSON object.'),
      path: z
        .string()
        .optional()
        .describe('A JSON file holding the finding, instead of `finding`.'),
      ...gateParamsShape(),
    },
    async params => {
      try {
        const {finding, path} = params;
        const gated =
          (params.key != null && params.key.trim() !== '') ||
          (params.population != null && params.population.trim() !== '') ||
          (params.node_ids != null && params.node_ids.length > 0);
        const declared = finding != null || path != null;
        if (finding != null && path != null) {
          return errorResult('Pass at most one of `finding` or `path`.');
        }
        if (!gated && !declared) {
          return errorResult(
            'Pass a population to gate (`key`, `population` or `node_ids`, with `run_dir` or `paths`), a finding to check (`finding` or `path`), or both.',
          );
        }
        const out: string[] = [];
        let gate: Awaited<ReturnType<typeof evidenceGate>> | null = null;
        if (gated) {
          gate = await evidenceGate(params);
          out.push(...gate.lines);
        }
        let problems: string[] | null = null;
        const value: unknown = declared
          ? (finding ?? JSON.parse(fs.readFileSync(path as string, 'utf8')))
          : null;
        if (declared) {
          problems = validateFinding(value);
          const title =
            typeof (value as {title?: unknown})?.title === 'string'
              ? ` — ${(value as {title: string}).title}`
              : '';
          if (out.length > 0) out.push('');
          out.push(
            ...(problems.length === 0
              ? [
                  `## Finding check${title}`,
                  '',
                  "✅ **VALID** — every required check is declared with its evidence or reason, and the claim's required checks were measured. This checks declarations, not the numbers behind them.",
                ]
              : [
                  `## Finding check${title}`,
                  '',
                  `❌ **INVALID** — ${problems.length} problem(s):`,
                  '',
                  ...problems.map(p => `- ${p}`),
                ]),
          );
        }
        noteRecord(
          'memlab_validate_finding',
          'finding_claim',
          claimRecordData(value, problems, gate, params),
        );
        if (gate == null) return toolResult(out.join('\n'));
        return structuredResult(out.join('\n'), {
          verdict: gate.pass ? 'PASS' : gate.ambiguous ? 'AMBIGUOUS' : 'FAIL',
          rows: gate.rows.map(verdictRowJson),
          ...(problems != null
            ? {finding: problems.length === 0 ? 'VALID' : 'INVALID', problems}
            : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

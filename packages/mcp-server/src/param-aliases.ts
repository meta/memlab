/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import path from 'path';
import {z} from 'zod';
import {lookupRoundName, publishedFrom} from './round-index.js';
import {resolveRungSelectors, type RungSelector} from './rung-select.js';

/**
 * `round`, added by the guardrail to every tool that takes `run_dir` and has
 * no `round` of its own: only `memlab_round_digest` took a round name, so a
 * ladder tool on a round known by name needed its run directory spelled out.
 */
export const ROUND_PARAM = z
  .string()
  .optional()
  .describe(
    'A round by name (`r82`, or `<app>/r82` when two apps have one), looked up in the round index and read as `run_dir` (its run directory when this host has it); combines with `segment`. A name several indexed rounds share is refused. `run_dir` takes a bare round name the same way.',
  );

/** Tools that read a round through `run_dir`, declared or aliased. */
function readsRound(shape: Record<string, unknown>): boolean {
  return (
    'run_dir' in shape ||
    'run_json' in shape ||
    'paths' in shape ||
    'snapshot' in shape ||
    ('baseline' in shape && 'target' in shape)
  );
}

/**
 * The round `dir` names, as a path to compare: an index entry reads as the
 * run directory it was published from, so a round's two forms compare equal.
 */
function roundIdentity(dir: string): string {
  return path.resolve(publishedFrom(dir)?.runDir ?? dir);
}

/**
 * Read `round` (on a tool that has no `round` of its own) and a bare round
 * name in `run_dir` as the round's run directory. Returns a refusal for a
 * name the index does not resolve to one round, or for `round` and
 * `run_dir` naming two different rounds.
 */
function resolveRoundRefs(
  out: Record<string, unknown>,
  shape: Record<string, unknown>,
  notes: string[],
): {error: string} | null {
  // A tool with a `round` of its own resolves names itself.
  if ('round' in shape && shape.round !== ROUND_PARAM) return null;
  if (!readsRound(shape)) return null;
  if ('round' in out) {
    const ref = out.round;
    if (typeof ref !== 'string' || ref.trim() === '') {
      return {
        error: '`round` takes a round name (`r82`, `<app>/r82`) or a path.',
      };
    }
    const hit = lookupRoundName(ref);
    if (hit != null && 'error' in hit) {
      return {error: `\`round\`: ${hit.error}`};
    }
    const fromRound = hit?.dir ?? ref;
    delete out.round;
    if (typeof out.run_dir === 'string' && out.run_dir !== '') {
      const other = lookupRoundName(out.run_dir);
      if (other != null && 'error' in other) {
        return {error: `\`run_dir\`: ${other.error}`};
      }
      if (
        roundIdentity(other?.dir ?? out.run_dir) !== roundIdentity(fromRound)
      ) {
        return {
          error: `\`round\` (${JSON.stringify(ref)}) and \`run_dir\` (${JSON.stringify(out.run_dir)}) name two different rounds. Pass one.`,
        };
      }
    }
    out.run_dir = fromRound;
    notes.push(
      `\`round: ${JSON.stringify(ref)}\` as \`run_dir: ${fromRound}\``,
    );
    return null;
  }
  if (typeof out.run_dir === 'string' && out.run_dir !== '') {
    const ref = out.run_dir;
    const hit = lookupRoundName(ref);
    if (hit == null) return null;
    // A name the index does not know is left to the tool, which says what
    // it could not read.
    if ('error' in hit) {
      return hit.reason === 'ambiguous'
        ? {error: `\`run_dir\`: ${hit.error}`}
        : null;
    }
    out.run_dir = hit.dir;
    notes.push(`\`run_dir: ${JSON.stringify(ref)}\` as \`${hit.dir}\``);
  }
  return null;
}

/**
 * Parameter names that mean another parameter: `{alias: canonicals}`, read as
 * the first canonical name the tool declares, when it does not declare the
 * alias itself. Six calls of one sweep failed on the first three alone, and a
 * later one lost round trips to `snapshot_path` on `memlab_retainer_trace`.
 */
const PARAM_ALIASES: Record<string, string[]> = {
  path: ['file_path', 'snapshot'],
  file: ['file_path', 'snapshot'],
  snapshots: ['paths'],
  snapshot_path: ['snapshot', 'file_path'],
  snapshot_file: ['snapshot', 'file_path'],
  file_path: ['snapshot'],
  node: ['node_id'],
  nodeId: ['node_id'],
  id: ['node_id'],
  className: ['class_name'],
  runDir: ['run_dir'],
  run_dir: ['run_json'],
  expression: ['code'],
  js: ['code'],
  before: ['baseline'],
  after: ['target'],
  query: ['title'],
  app: ['workstream'],
  max_output_chars: ['max_result_bytes'],
  compact: ['summary_only'],
  n: ['sample_target'],
  sample: ['sample_target'],
  limit: ['n', 'page_size', 'top'],
  sample_order: ['sample_strategy'],
  sample_strategy: ['sample_order'],
};

/**
 * Aliases whose value changes shape on the way: one value read as a
 * one-element list (`node_id` as `node_ids`, `snapshot` as `paths`), or a
 * one-element list read as the one value a tool takes. Applied, like
 * `PARAM_ALIASES`, only when the tool declares `to` and not the alias.
 */
const SHAPE_ALIASES: Array<{from: string[]; to: string; list: boolean}> = [
  {from: ['node_id', 'node', 'nodeId', 'id'], to: 'node_ids', list: true},
  {
    from: ['seed_node_id', 'node_ids', 'node_id', 'node', 'nodeId'],
    to: 'seed_node_ids',
    list: true,
  },
  {from: ['node_ids'], to: 'node_id', list: false},
  {from: ['class_name', 'className', 'class_names'], to: 'classes', list: true},
  {
    from: [
      'snapshot',
      'file_path',
      'path',
      'file',
      'snapshot_path',
      'snapshot_file',
    ],
    to: 'paths',
    list: true,
  },
  {from: ['paths', 'snapshots'], to: 'snapshot', list: false},
];

/** Pairs read as `paths: [baseline, target]` on a tool that takes `paths`. */
const PAIR_KEYS: Array<[string, string]> = [
  ['baseline', 'target'],
  ['before', 'after'],
];

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function show(v: unknown): string {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

const baseName = (p: string) => p.replace(/^.*\//, '');

/** Rung selectors to paths, or the refusal that lists the run's rungs. */
function pickRungs(
  runDir: string,
  rungs: unknown[] | null,
): string[] | {error: string} {
  try {
    return resolveRungSelectors(runDir, rungs as RungSelector[] | null);
  } catch (e) {
    return {
      error: `\`run_dir\`: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * Read aliased parameters as the ones they mean, so one vocabulary works on
 * every tool:
 * - `round` (a round name looked up in the round index) as `run_dir`, and a
 *   bare round name in `run_dir` as that round's directory;
 * - names in `PARAM_ALIASES` and `SHAPE_ALIASES` (`before` as `baseline`,
 *   `node_id` as `node_ids: [id]`, `snapshot` as `paths: [snapshot]`);
 * - `baseline` + `target` (or `before` + `after`) as `paths: [b, t]` on a
 *   tool that takes `paths` but no `baseline`;
 * - `run_dir` (+ `rungs`) as `baseline`/`target` (default first and last),
 *   as `paths` (default every rung), or as `snapshot` (default the last
 *   rung) on a tool that takes those but no `run_dir`;
 * - `background` dropped, with a note, on a tool that has no background mode.
 *
 * Refuses only when the meaning is ambiguous: an alias and the name it means
 * given different values, or several values for a parameter that takes one.
 * Returns the rewritten arguments and what was read how, or an error message.
 */
export function translateAliases(
  args: unknown,
  shape: Record<string, unknown>,
): {args: Record<string, unknown>; notes: string[]} | {error: string} | null {
  if (args == null || typeof args !== 'object' || Array.isArray(args)) {
    return null;
  }
  const out = {...(args as Record<string, unknown>)};
  const notes: string[] = [];
  const roundRefusal = resolveRoundRefs(out, shape, notes);
  if (roundRefusal != null) return roundRefusal;
  const conflict = (alias: string, canon: string) => ({
    error: `\`${alias}\` means \`${canon}\` here, and the two were given different values (${show(out[alias])} and ${show(out[canon])}). Pass one.`,
  });
  for (const [alias, canons] of Object.entries(PARAM_ALIASES)) {
    if (!(alias in out) || alias in shape) continue;
    const canon = canons.find(c => c in shape);
    if (canon == null) continue;
    if (canon in out) {
      if (!sameValue(out[alias], out[canon])) return conflict(alias, canon);
      delete out[alias];
      continue;
    }
    out[canon] = out[alias];
    delete out[alias];
    notes.push(`\`${alias}\` as \`${canon}\``);
  }
  for (const {from, to, list} of SHAPE_ALIASES) {
    if (!(to in shape)) continue;
    for (const alias of from) {
      if (!(alias in out) || alias in shape) continue;
      const v = out[alias];
      let value: unknown;
      if (list) {
        value = Array.isArray(v) ? v : [v];
      } else if (!Array.isArray(v)) {
        value = v;
      } else if (v.length === 1) {
        value = v[0];
      } else {
        return {
          error: `\`${to}\` takes one value here, and \`${alias}\` has ${v.length}. Pass one, or call once per value.`,
        };
      }
      if (to in out) {
        if (!sameValue(value, out[to])) return conflict(alias, to);
      } else {
        out[to] = value;
        notes.push(`\`${alias}\` as \`${to}: ${show(value)}\``);
      }
      delete out[alias];
    }
  }
  if ('paths' in shape && !('baseline' in shape) && out.paths == null) {
    for (const [b, t] of PAIR_KEYS) {
      if (b in shape || t in shape) continue;
      if (typeof out[b] !== 'string' || typeof out[t] !== 'string') continue;
      out.paths = [out[b], out[t]];
      delete out[b];
      delete out[t];
      notes.push(`\`${b}\` + \`${t}\` as \`paths: [${b}, ${t}]\``);
      break;
    }
  }
  const runDirOf = () =>
    typeof out.run_dir === 'string' && !('run_dir' in shape)
      ? out.run_dir
      : null;
  const ownRungs = 'rungs' in shape;
  const rungsOf = (): unknown[] | null => {
    if (ownRungs || out.rungs == null) return null;
    return Array.isArray(out.rungs) ? out.rungs : [out.rungs];
  };
  const consumeRunDir = () => {
    delete out.run_dir;
    if (!ownRungs) delete out.rungs;
  };
  let runDir = runDirOf();
  if (
    runDir != null &&
    'baseline' in shape &&
    'target' in shape &&
    out.baseline == null &&
    out.target == null
  ) {
    const rungs = rungsOf() ?? ['first', 'last'];
    if (rungs.length !== 2) {
      return {
        error:
          '`rungs` with `run_dir` here must be two rungs, [baseline, target] (indexes, cycle counts like "c50", "first" / "last" / "settle").',
      };
    }
    const picked = pickRungs(runDir, rungs);
    if (!Array.isArray(picked)) return picked;
    const [b, t] = picked;
    if (b === t) {
      return {
        error: `\`run_dir\`: rungs ${JSON.stringify(rungs)} name the same rung twice.`,
      };
    }
    out.baseline = b;
    out.target = t;
    consumeRunDir();
    notes.push(
      `\`run_dir\` as \`baseline: ${baseName(b)}\`, \`target: ${baseName(t)}\``,
    );
  }
  runDir = runDirOf();
  if (runDir != null && 'paths' in shape && out.paths == null) {
    const rungs = rungsOf();
    const picked = pickRungs(runDir, rungs);
    if (!Array.isArray(picked)) return picked;
    out.paths = picked;
    consumeRunDir();
    notes.push(
      rungs == null
        ? `\`run_dir\` as \`paths\` (its ${picked.length} rung(s))`
        : `\`run_dir\` + \`rungs\` as \`paths: [${picked.map(baseName).join(', ')}]\``,
    );
  }
  // A tool that reads a run but has no `rungs` of its own: the picked rungs
  // are read as `paths`, which every such tool also takes.
  if (
    typeof out.run_dir === 'string' &&
    'run_dir' in shape &&
    'paths' in shape &&
    !ownRungs &&
    out.rungs != null &&
    out.paths == null
  ) {
    const picked = pickRungs(
      out.run_dir,
      Array.isArray(out.rungs) ? out.rungs : [out.rungs],
    );
    if (!Array.isArray(picked)) return picked;
    out.paths = picked;
    delete out.run_dir;
    delete out.rungs;
    notes.push(
      `\`run_dir\` + \`rungs\` as \`paths: [${picked.map(baseName).join(', ')}]\` (this tool has no \`rungs\`; without it, \`run_dir\` reads every rung)`,
    );
  }
  runDir = runDirOf();
  if (runDir != null && 'snapshot' in shape && out.snapshot == null) {
    const rungs = rungsOf() ?? ['last'];
    if (rungs.length !== 1) {
      return {
        error: `This tool reads one snapshot, and \`rungs\` names ${rungs.length}. Pass one rung (an index, a cycle count like "c50", "first" / "last" / "settle"), or call once per rung.`,
      };
    }
    const picked = pickRungs(runDir, rungs);
    if (!Array.isArray(picked)) return picked;
    const p = picked[0];
    const all = pickRungs(runDir, null);
    const at = Array.isArray(all) ? all.indexOf(p) : -1;
    out.snapshot = p;
    consumeRunDir();
    notes.push(
      `\`run_dir\` as \`snapshot: ${baseName(p)}\` (${at >= 0 && Array.isArray(all) ? `rung ${at} of ${all.length}` : 'a settle rung'}; \`rungs: [i]\` picks another)`,
    );
  }
  clampBudgets(out, shape, notes);
  if ('background' in out && !('background' in shape)) {
    if (out.background === true) {
      notes.push(
        '`background: true` as a foreground call (this tool has no background mode)',
      );
    }
    delete out.background;
  }
  return {args: out, notes};
}

/**
 * Numeric parameters whose bound is a budget (how long to wait, how many rows
 * to print), where a larger value can only mean "as many as allowed". A bound
 * that encodes meaning, such as a fraction's `max(1)`, is not one of them.
 */
const BUDGET_PARAM =
  /^(wait_ms|wait_s|limit|top|page_size|context_lines|around)$|^(max|top)_/;

/** The inclusive `.max()` of a zod number, through optional/default/nullable. */
function numberMax(raw: unknown): number | null {
  let def = (raw as {_def?: Record<string, unknown>})?._def;
  for (let i = 0; i < 6 && def != null; i++) {
    const tn = String(def.typeName ?? '');
    if (tn === 'ZodNumber') {
      const checks = Array.isArray(def.checks) ? def.checks : [];
      const max = checks.find(
        (c: {kind?: string; inclusive?: boolean}) =>
          c.kind === 'max' && c.inclusive !== false,
      ) as {value?: unknown} | undefined;
      return typeof max?.value === 'number' ? max.value : null;
    }
    if (tn !== 'ZodOptional' && tn !== 'ZodDefault' && tn !== 'ZodNullable') {
      return null;
    }
    def = (def.innerType as {_def?: Record<string, unknown>})?._def;
  }
  return null;
}

/**
 * Read a budget past its maximum as the maximum, instead of the schema
 * refusing the whole call over a number that could only mean "the most".
 */
function clampBudgets(
  out: Record<string, unknown>,
  shape: Record<string, unknown>,
  notes: string[],
): void {
  for (const [key, raw] of Object.entries(shape)) {
    const v = out[key];
    if (typeof v !== 'number' || !BUDGET_PARAM.test(key)) continue;
    const max = numberMax(raw);
    if (max == null || v <= max) continue;
    out[key] = max;
    notes.push(`\`${key}: ${v}\` as ${max} (its maximum)`);
  }
}

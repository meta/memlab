/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {indexProvenance, resolveRoundDir} from '../round-index.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import fs from 'fs';
import path from 'path';
import {
  auditManifest,
  readGateState,
  verdictReasonLines,
  withStanding,
} from './round-audit.js';
import {
  counterSeries,
  readSamples,
  sampleCountersSection,
} from '../run-samples.js';
import {readToolSidecars} from '../tool-sidecar.js';
import {devShareLineOfRound} from '../dev-modules.js';
import {isEnvironmentCaveat} from '../caveat-id.js';
import {settleNewDocumentOf} from '../run-manifest.js';
import {rungMetricsSection} from '../rung-metrics.js';
import {
  AUTO_COMPACT_NOTE,
  describedBefore,
  wasDescribed,
} from '../heap-state.js';
import {
  notRunThisSession,
  steeringFromRoutes,
  steeringLine,
  type SteeringItem,
} from '../steering.js';
import {
  callText,
  rowFromLabel,
  routesFor,
  type RouteRow,
  type SpecialistRoute,
} from '../specialist-routes.js';
import {
  errorResult,
  toolResult,
  formatNumber,
  markdownTable,
} from '../utils.js';

/**
 * The subset of a run's own record that decides whether its numbers can be
 * quoted. Deliberately duplicated rather than imported: `round-audit`'s copy is
 * the input to its adjudication, and widening that type to serve a second
 * reader would couple the two.
 */
interface RunManifest {
  run_id?: string;
  config?: {combos?: string[]; target_cycles?: number};
  totals?: {cycles?: number; ok?: number; fail?: number};
  rungs?: Array<{
    index?: number;
    path?: string;
    cycles?: number;
    post_gc_heap_mb?: number;
    isolate_restarted?: boolean;
  }>;
  steps?: Record<
    string,
    {attempted?: number; landed?: number; errors?: number; rate?: number}
  >;
  ladder_splits_after_rung?: number[];
  mutates_content_per_cycle?: string[];
  gating_verified?: Record<string, unknown>;
  caveats?: string[];
  stop_reason?: string;
  ab?: {
    patch?: {patch?: string};
    off?: {prop?: string};
  } | null;
  settle_rung?: unknown;
  environment?: {dev_build?: boolean | null};
}

/** `run.json`, whether given the file or the directory holding it. */
function resolveManifestPath(input: string): string | null {
  let p = input;
  try {
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      p = path.join(p, 'run.json');
    }
  } catch {
    return null;
  }
  return fs.existsSync(p) ? p : null;
}

/**
 * The verdict rows of an analysis file.
 *
 * `memlab_analyze_run` writes markdown for a human, and the shape that carries
 * the verdict is its per-class trend table:
 *
 *   | Class | Type | Δ count | Δ/cycle | Δ size | Adjudication |
 *
 * Parsed structurally — split on `|`, then find the column that holds an
 * adjudication — rather than by one big regex over the whole row. The first
 * version of this WAS one big regex, written against a hand-made example
 * rather than real output, and it matched nothing at all on the first genuine
 * analysis file: 48 table lines skipped, zero rows. It failed safe (it said so)
 * but it was useless, which is the same thing from the caller's side.
 */
interface MetricRow {
  metric: string;
  delta: string;
  rate: string;
  size: string;
  verdict: string;
}

/** Words `analyze_run` uses in an adjudication cell. */
const VERDICT_RE =
  /LEAK CANDIDATE|LEAK|STEP FUNCTION|LINEAR|FLAT|ARTIFACT|NOISE|SHRANK|BOUNDED|NOT A LEAK|CANDIDATE|↑|↓/i;

/** Split a markdown row into trimmed cells, dropping the empty outer pair. */
function cells(line: string): string[] {
  const parts = line.split('|').map(c => c.trim());
  if (parts.length > 0 && parts[0] === '') parts.shift();
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

function parseAnalysis(text: string): {rows: MetricRow[]; skipped: number} {
  const rows: MetricRow[] = [];
  let skipped = 0;
  let header: string[] | null = null;
  let verdictCol = -1;

  for (const line of text.split('\n')) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('|')) {
      // A blank line or prose ends the current table, so a header cannot leak
      // into the next one.
      if (trimmed === '') {
        header = null;
        verdictCol = -1;
      }
      continue;
    }
    if (/^\s*\|[\s:|-]+\|?\s*$/.test(line)) continue; // separator
    const cs = cells(line);
    if (cs.length < 2) continue;

    if (header == null) {
      header = cs.map(c => c.toLowerCase());
      verdictCol = header.findIndex(
        h => h.includes('adjudication') || h.includes('verdict'),
      );
      continue;
    }
    if (verdictCol < 0 || verdictCol >= cs.length) {
      // A table with no verdict column (the ladder, the owner breakdown) is
      // not a failure to parse — it simply is not what this reads.
      continue;
    }
    const verdict = cs[verdictCol];
    if (!VERDICT_RE.test(verdict)) {
      skipped++;
      continue;
    }
    // Column names vary between analysis sections; find each by heading rather
    // than by position, and leave a cell blank when the table does not have it.
    const at = (...names: string[]): string => {
      for (const n of names) {
        const i = header?.findIndex(h => h.includes(n)) ?? -1;
        if (i >= 0 && i < cs.length) return cs[i];
      }
      return '';
    };
    rows.push({
      metric: cs[0].replace(/^`|`$/g, ''),
      delta: at('δ count', 'count', 'delta'),
      rate: at('δ/cycle', '/cycle', 'rate'),
      size: at('δ size', 'size'),
      verdict,
    });
  }
  return {rows, skipped};
}

/**
 * The first markdown table of a tool's output, cut to `maxRows` body rows.
 * The battery writes one `<tool>.txt` per tool; the digest quotes the table
 * that carries each tool's answer instead of the prose around it.
 */
export function firstTable(text: string, maxRows: number): string[] | null {
  const out: string[] = [];
  let body = 0;
  let total = 0;
  for (const line of text.split('\n')) {
    const isRow = line.trimStart().startsWith('|');
    if (!isRow) {
      if (total > 0 && /^\s*\|[\s:|-]+\|?\s*$/.test(out[1])) break;
      // Pipes in prose (or a table with no rows) before the table: keep
      // looking.
      out.length = 0;
      body = 0;
      total = 0;
      continue;
    }
    const isSep = /^\s*\|[\s:|-]+\|?\s*$/.test(line);
    if (out.length >= 2 && !isSep) {
      total++;
      if (body >= maxRows) continue;
      body++;
    }
    out.push(line);
  }
  // A header, a separator and a data row; pipes in prose are not a table.
  if (total === 0 || !/^\s*\|[\s:|-]+\|?\s*$/.test(out[1] ?? '')) return null;
  if (total > body)
    out.push(`_…${formatNumber(total - body)} more row(s) in the full file._`);
  return out;
}

/** Where a round's battery wrote its per-tool files. */
function analysisDirs(dir: string): string[] {
  const out: string[] = [];
  for (const name of ['analysis', 'analysis-x', '.']) {
    const d = path.join(dir, name);
    try {
      if (fs.statSync(d).isDirectory()) out.push(d);
    } catch {
      // absent
    }
  }
  return out;
}

/**
 * How long `battery.partial.json` may go unchanged before its battery is taken
 * for dead. The battery rewrites it after every step, and a whole battery
 * takes 7-10 minutes; this matches the hour after which a running battery's
 * claim on its output directory lapses.
 */
export const BATTERY_STALE_MS = 60 * 60 * 1000;

/**
 * Where the round's analysis battery stands, from the markers it writes into
 * its output directory: `battery.partial.json` from its start, and
 * `battery.done.json` last. A partial marker not rewritten for
 * `BATTERY_STALE_MS` is `stale`: the battery died (a server restart runs no
 * cleanup) and nothing will write `battery.done.json`.
 */
export function batteryStateOf(
  dir: string,
  now = Date.now(),
): 'not-run' | 'started' | 'stale' | 'done' {
  let newest: number | null = null;
  for (const d of analysisDirs(dir)) {
    if (fs.existsSync(path.join(d, 'battery.done.json'))) return 'done';
    try {
      const m = fs.statSync(path.join(d, 'battery.partial.json')).mtimeMs;
      newest = Math.max(newest ?? m, m);
    } catch {
      // absent
    }
  }
  if (newest == null) return 'not-run';
  return now - newest > BATTERY_STALE_MS ? 'stale' : 'started';
}

/** The dev-only share line for a round with no battery leak report. */
function devShareMissingLine(dir: string): string {
  switch (batteryStateOf(dir)) {
    case 'started':
      return '_Dev-only share of growth: not measured yet — the analysis battery has started and has not written its leak report; call again once `battery.done.json` is written._';
    case 'stale':
      return `_Dev-only share of growth: not measured — the analysis battery started but has not updated \`battery.partial.json\` for over ${BATTERY_STALE_MS / 60_000} min, so it most likely died; run it again or call \`memlab_leak_report\`._`;
    case 'done':
      return '_Dev-only share of growth: not measured — the analysis battery finished without a leak report (that step was skipped or failed)._';
    default:
      return '_Dev-only share of growth: not measured — the analysis battery has not run on this round._';
  }
}

function readToolOutput(dir: string, tool: string): string | null {
  for (const d of analysisDirs(dir)) {
    const f = path.join(d, `${tool}.txt`);
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  }
  return null;
}

/** The per-tool sections a digest quotes, in reading order. */
const DIGEST_SECTIONS: Array<{tool: string; title: string; rows: number}> = [
  {tool: 'memlab_census', title: 'Census', rows: 15},
  {
    tool: 'memlab_react_update_queues',
    title: 'React update queues (top 5)',
    rows: 5,
  },
  {
    tool: 'memlab_collection_diff',
    title: 'Collections that grew (top 10, by bytes)',
    rows: 10,
  },
  {
    tool: 'memlab_dev_subtracted_delta',
    title: 'Growth with dev artifacts subtracted (top 10)',
    rows: 10,
  },
  {tool: 'memlab_positive_controls', title: 'Positive controls', rows: 10},
  {tool: 'memlab_settle_check', title: 'Settle verdicts (top 10)', rows: 10},
];

/** Leak-candidate classes in a round's `memlab_leak_report.txt`. */
export function leakCandidates(dir: string): string[] {
  const text = readToolOutput(dir, 'memlab_leak_report');
  if (text == null) return [];
  const out: string[] = [];
  let header: string[] | null = null;
  for (const line of text.split('\n')) {
    if (!line.trimStart().startsWith('|')) {
      if (header != null && out.length > 0) break;
      header = null;
      continue;
    }
    if (/^\s*\|[\s:|-]+\|?\s*$/.test(line)) continue;
    const cs = cells(line);
    if (header == null) {
      header = cs.map(c => c.toLowerCase());
      continue;
    }
    // Every column by its header, so a report with an extra or reordered
    // column still yields the same class+type key across rounds.
    const v = header.findIndex(h => h.includes('verdict'));
    // The exact header first; else one that ENDS in the word ("object
    // class"), so a "type count" column is never taken for the type.
    const cols = header;
    const column = (word: string) => {
      const exact = cols.indexOf(word);
      return exact >= 0
        ? exact
        : cols.findIndex(h => h.split(/\s+/).at(-1) === word);
    };
    const ci = column('class');
    const ti = column('type');
    // No guessing by position: a key from the wrong columns differs every
    // round and defeats the cross-round dedup.
    const cls = ci >= 0 ? cs[ci] : null;
    const type = ti >= 0 ? cs[ti] : null;
    if (
      cls != null &&
      type != null &&
      v >= 0 &&
      /LEAK candidate/i.test(cs[v] ?? '')
    ) {
      out.push(`${cls} (${type})`);
    }
  }
  return out;
}

export function registerRoundDigest(server: McpServer): void {
  server.tool(
    'memlab_round_digest',
    "The verdict table for a finished leak-hunt round, and nothing else. `memlab_analyze_run` writes ~30 KB of prose per round, which in practice gets grepped for verdicts rather than read — across a five-round sweep that is the single largest avoidable token cost in the analysis phase. This reads the run manifest plus any `*_analysis.txt` next to it and returns: the audit verdict and its blocking checks, the ladder shape (including whether a page reload split it), the per-metric rate/fit/verdict rows, and the round's own caveats. The full analysis stays on disk and is named in the output, so nothing is lost — it is just not paid for by default.",
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          'Path to a leak-hunt run directory, or directly to its run.json. A bare round name is looked up in the round index, as `round` is.',
        ),
      round: z
        .string()
        .optional()
        .describe(
          'A round name (`r425`, or `<app>/r425` when two apps share it) from the shared round index (`~/.memlab-mcp/rounds`, or `MEMLAB_ROUND_INDEX`), which the leak-hunt runner publishes to when a round ends. Works from any host that shares the home directory, where the run directory itself does not exist.',
        ),
      include_analysis: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Parse `*_analysis.txt` files next to the manifest for their verdict rows (default true). Set false for the manifest audit alone.',
        ),
      max_metrics: z
        .number()
        .optional()
        .default(25)
        .describe('Maximum metric rows to show (default 25).'),
      format: z
        .enum(['table', 'doc_markdown', 'json'])
        .optional()
        .default('table')
        .describe(
          '"table" (default) is the verdict table. "doc_markdown" is a short section for a team write-up: run, audit, heap and app_delta, detached DOM, leak candidates and settle from the battery output, a Next line naming the specialist calls for the leak candidates, and the interpretation left as TODO. "json" is one JSON object for a program: the audit verdict and its blocking/caveat checks, the ladder, sample counters, and every tool sidecar of the latest battery (`<out_dir>/<tool>.json`: `{tool, stem, status, verdict?, headline?, columns, rows (at most 20), rows_total, structured?}`), also as `structuredContent`. `sidecar_dir` names the directory they come from; an earlier battery\'s sidecars in another directory are not merged and are listed in `older_sidecar_dirs`.',
        ),
      compare_to: z
        .string()
        .optional()
        .describe(
          'With "doc_markdown": the previous round directory or indexed round name, for a "vs <round>" line (candidates, post-GC change, app_delta, detached DOM change).',
        ),
      compact: z
        .boolean()
        .optional()
        .describe(
          'The verdict, blocking checks, one ladder line, the metric rows and the top 5 rows of each battery table; the INFO checks, caveats and standing notes become one line each, except environment-level caveats (a condition of the whole round: an `ENV:` prefix, or worded as at every rung or throughout), which are still listed. Default: false on the first call for a round in this session, true on a repeat call (said in the output).',
        ),
    },
    async ({
      run_dir: runDirArg,
      round,
      include_analysis,
      max_metrics,
      format,
      compare_to,
      compact: compactArg,
    }) => {
      try {
        const ref = runDirArg ?? round;
        if (ref == null) {
          return errorResult('Pass `run_dir` or `round`.');
        }
        const run_dir = resolveRoundDir(ref);
        const manifestPath = resolveManifestPath(run_dir);
        if (manifestPath == null) {
          return errorResult(
            `No run.json at ${run_dir} (nor at ${path.join(run_dir, 'run.json')}).`,
          );
        }
        const manifest = JSON.parse(
          fs.readFileSync(manifestPath, 'utf8'),
        ) as RunManifest;
        const dir = path.dirname(manifestPath);

        if (format === 'json') {
          const data = roundJson(dir, manifest);
          return {
            content: [{type: 'text' as const, text: JSON.stringify(data)}],
            structuredContent: data,
          };
        }

        if (format === 'doc_markdown') {
          let prev: RoundFacts | null = null;
          if (compare_to != null) {
            const prevPath = resolveManifestPath(resolveRoundDir(compare_to));
            if (prevPath == null) {
              return errorResult(`No run.json at ${compare_to}.`);
            }
            prev = roundFacts(
              path.dirname(prevPath),
              JSON.parse(fs.readFileSync(prevPath, 'utf8')) as RunManifest,
            );
          }
          return toolResult(docMarkdown(roundFacts(dir, manifest), prev));
        }

        const audit = withStanding(
          dir,
          manifest,
          auditManifest(manifest, readGateState(dir)),
        );
        const rungs = manifest.rungs ?? [];
        const splits = manifest.ladder_splits_after_rung ?? [];
        // Only a call that leaves `compact` unset reads or marks the run, so
        // an explicit choice never changes the next call's default. It is
        // marked once the digest is built: a digest that threw was not seen.
        const compact = compactArg ?? wasDescribed('round_digest', dir);
        const markDescribed = () => {
          if (compactArg == null) describedBefore('round_digest', dir);
        };

        const provenance = compact ? null : indexProvenance(dir);
        const lines: string[] = [
          `# Round digest — ${manifest.run_id ?? path.basename(dir)}`,
          '',
          ...(compactArg == null && compact ? [AUTO_COMPACT_NOTE, ''] : []),
          ...(provenance != null ? [provenance, ''] : []),
          `**Audit verdict: ${audit.verdict}**`,
          // Inline under the verdict, never only in a table below it.
          ...verdictReasonLines(audit.checks),
          '',
          devShareLineOfRound(dir) ?? devShareMissingLine(dir),
          '',
        ];
        const reasonStatus = audit.checks.some(c => c.status === 'blocking')
          ? 'blocking'
          : 'caveat';

        // Only the checks that change what a reader may claim. An "ok" check is
        // the absence of a problem and does not need a row; the reasons above
        // are not repeated.
        const notable = audit.checks.filter(
          c =>
            c.status !== 'ok' &&
            c.status !== reasonStatus &&
            (!compact || c.status !== 'info'),
        );
        const reasons = audit.checks.filter(c => c.status === reasonStatus);
        const infos = compact
          ? audit.checks.filter(c => c.status === 'info')
          : [];
        if (notable.length > 0) {
          lines.push(
            markdownTable(
              ['Check', 'Status', 'Detail'],
              notable.map(c => [c.name, c.status.toUpperCase(), c.detail]),
            ),
            '',
          );
        } else if (infos.length === 0 && reasons.length === 0) {
          lines.push('_All audit checks passed._', '');
        }
        if (infos.length > 0) {
          lines.push(`_INFO: ${infos.map(c => c.name).join(', ')}._`, '');
        }

        const totals = manifest.totals ?? {};
        if (compact) {
          const first = rungs[0];
          const last = rungs[rungs.length - 1];
          const heap =
            first != null && last != null
              ? ` · post-GC ${(first.post_gc_heap_mb ?? 0).toFixed(1)} → ${(last.post_gc_heap_mb ?? 0).toFixed(1)} MB`
              : '';
          // ok / fail and the stop reason stay: a short or failed round is
          // read from them.
          lines.push(
            `Cycles ${formatNumber(totals.cycles ?? 0)} (ok ${formatNumber(totals.ok ?? 0)} / fail ${formatNumber(totals.fail ?? 0)}) · ${rungs.length} rung(s)${heap}` +
              (splits.length > 0
                ? ` · ⚠ ladder split after rung ${splits.join(', ')}`
                : '') +
              (manifest.stop_reason ? ` · stop: ${manifest.stop_reason}` : ''),
            '',
          );
        } else {
          lines.push(
            `Cycles ${formatNumber(totals.cycles ?? 0)} (ok ${formatNumber(totals.ok ?? 0)} / fail ${formatNumber(totals.fail ?? 0)}) · ` +
              `${rungs.length} rung(s)` +
              (splits.length > 0
                ? ` · ⚠ ladder split after rung ${splits.join(', ')} — deltas spanning a split compare two V8 isolates`
                : '') +
              (manifest.stop_reason ? ` · stop: ${manifest.stop_reason}` : ''),
            '',
          );

          if (rungs.length > 0) {
            const first = rungs[0];
            const last = rungs[rungs.length - 1];
            const delta =
              (last.post_gc_heap_mb ?? 0) - (first.post_gc_heap_mb ?? 0);
            lines.push(
              `Post-GC heap ${(first.post_gc_heap_mb ?? 0).toFixed(1)} → ${(last.post_gc_heap_mb ?? 0).toFixed(1)} MB (${delta >= 0 ? '+' : ''}${delta.toFixed(1)} MB). ` +
                'Aggregate heap is the weakest signal in a round; the per-metric rows below decide.',
              '',
            );
          }
        }

        if (include_analysis) {
          const analysisFiles = fs
            .readdirSync(dir)
            .filter(f => f.endsWith('_analysis.txt') || f === 'analysis.txt')
            .sort();
          if (analysisFiles.length === 0 && !compact) {
            lines.push(
              '_No `*_analysis.txt` beside the manifest — run `memlab_analyze_run` first for the per-metric verdicts._',
              '',
            );
          }
          for (const file of analysisFiles) {
            const {rows, skipped} = parseAnalysis(
              fs.readFileSync(path.join(dir, file), 'utf8'),
            );
            lines.push(`## ${file}`, '');
            if (rows.length === 0) {
              lines.push(
                `_No verdict rows recognised (${formatNumber(skipped)} table line(s) skipped). Read the file directly: ${path.join(dir, file)}_`,
                '',
              );
              continue;
            }
            lines.push(
              markdownTable(
                ['Metric', 'Δ count', 'Δ/cycle', 'Δ size', 'Verdict'],
                rows
                  .slice(0, max_metrics)
                  .map(r => [r.metric, r.delta, r.rate, r.size, r.verdict]),
                new Set([1, 2, 3]),
              ),
              '',
            );
            if (rows.length > max_metrics) {
              lines.push(
                `_${formatNumber(rows.length - max_metrics)} further row(s) not shown; raise \`max_metrics\`._`,
                '',
              );
            }
            // Never silent about what was not parsed: a digest that quietly
            // dropped the one row carrying the finding would be worse than no
            // digest at all.
            if (skipped > 0) {
              lines.push(
                `_${formatNumber(skipped)} table line(s) in this file were not recognised as verdict rows and are not represented above._`,
                '',
              );
            }
          }
        }

        if (include_analysis) {
          const missing: string[] = [];
          for (const sec of DIGEST_SECTIONS) {
            const text = readToolOutput(dir, sec.tool);
            const table =
              text != null
                ? firstTable(text, compact ? Math.min(5, sec.rows) : sec.rows)
                : null;
            if (table == null) {
              missing.push(sec.tool);
              continue;
            }
            const title = compact
              ? sec.title.replace(/top \d+/, 'top 5')
              : sec.title;
            lines.push(`## ${title}`, '', ...table, '');
          }
          if (missing.length > 0 && !compact) {
            lines.push(
              `_Not in this round's battery output: ${missing.map(t => `\`${t}\``).join(', ')}._`,
              '',
            );
          }
        }
        lines.push(...rungMetricsSection(dir));
        lines.push(...sampleCountersSection(dir));

        const steering = steeringLine(
          notRunThisSession(steeringItems(dir, manifest)),
        );
        const caveats = [...new Set(manifest.caveats ?? [])];
        if (compact) {
          const envCaveats = caveats.filter(isEnvironmentCaveat);
          const otherCaveats = caveats.length - envCaveats.length;
          lines.push(
            ...(envCaveats.length > 0
              ? [
                  '**Environment caveats (held for the whole round):**',
                  ...envCaveats.map(c => `- ${c}`),
                ]
              : []),
            ...(otherCaveats > 0
              ? [
                  `_${otherCaveats} ${envCaveats.length > 0 ? 'other ' : ''}round caveat(s); \`compact: false\` lists them._`,
                ]
              : []),
            `_Files: ${dir}_`,
            ...(steering != null ? ['', steering] : []),
          );
          markDescribed();
          return toolResult(lines.join('\n'));
        }
        if (caveats.length > 0) {
          lines.push(
            '## Round caveats (carry these into the write-up)',
            '',
            ...caveats.map(c => `- ${c}`),
            '',
          );
        }

        lines.push(
          `_Full analysis and manifest: ${dir}_`,
          '_This is a summary of files on disk, not a re-analysis. Run `memlab_analyze_run` to produce or refresh them._',
          ...(steering != null ? ['', steering] : []),
        );

        markDescribed();
        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

/** `memlab_round_digest({format: "json"})`: the round and its tool sidecars. */
export function roundJson(
  dir: string,
  manifest: RunManifest,
): Record<string, unknown> {
  const audit = withStanding(
    dir,
    manifest,
    auditManifest(manifest, readGateState(dir)),
  );
  const rungs = manifest.rungs ?? [];
  const {
    dir: sidecarDir,
    sidecars: tools,
    older,
  } = readToolSidecars(analysisDirs(dir));
  const checks = (status: string) =>
    audit.checks
      .filter(c => c.status === status)
      .map(c => ({name: c.name, detail: c.detail}));
  return {
    run_id: manifest.run_id ?? path.basename(dir),
    dir,
    audit: {
      verdict: audit.verdict,
      blocking: checks('blocking'),
      caveats: checks('caveat'),
    },
    cycles: manifest.totals?.cycles ?? null,
    rungs: rungs.length,
    post_gc_mb:
      rungs.length > 0
        ? {
            first: rungs[0].post_gc_heap_mb ?? null,
            last: rungs[rungs.length - 1].post_gc_heap_mb ?? null,
          }
        : null,
    ladder_splits_after_rung: manifest.ladder_splits_after_rung ?? [],
    stop_reason: manifest.stop_reason ?? null,
    sample_counters: counterSeries(readSamples(dir) ?? []),
    tools,
    sidecar_dir: sidecarDir,
    ...(older.length > 0 ? {older_sidecar_dirs: older} : {}),
    ...(tools.length === 0
      ? {
          note: 'No battery sidecars (<tool>.json) beside the manifest or in analysis/: run memlab_analysis_battery on this round first.',
        }
      : {}),
  };
}

/** PASS / FAIL / MIXED (p/f) / n/a from the controls table's rows, not its prose. */
function controlsVerdict(text: string | null): string {
  if (text == null) return '—';
  let pass = 0;
  let fail = 0;
  let na = 0;
  let unresolved = 0;
  // Data rows only, anchored on the separator: rows above a `|---|` line are
  // the header (which may name both words).
  const blocks: string[][] = [];
  let cur: string[] | null = null;
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('|')) {
      if (cur == null) {
        cur = [];
        blocks.push(cur);
      }
      cur.push(line);
    } else {
      cur = null;
    }
  }
  const SEP = /^\s*\|[\s:|-]+\|?\s*$/;
  // The first table with a verdict column only: a later summary table would
  // count its rows twice.
  for (const block of blocks) {
    // Markdown tables always carry a separator; a block of pipe lines
    // without one is prose, not a table, and contributes nothing.
    const sep = block.findIndex(l => SEP.test(l));
    if (sep < 0) continue;
    // Only the Verdict/Result column is read: PASS or FAIL in a description
    // cell is prose, not a verdict. A table without one has no verdict to
    // report (`memlab_positive_controls` always prints one).
    const header =
      sep > 0 ? cells(block[sep - 1]).map(c => c.toLowerCase()) : [];
    const vi = header.findIndex(
      h => h.includes('verdict') || h.includes('result'),
    );
    // A legend or summary table without one comes first sometimes; the
    // controls table is the first that has one.
    if (vi < 0) continue;
    for (const line of block.slice(sep + 1)) {
      const cell = cells(line)[vi] ?? '';
      // FAILED / PASSED count as the verdicts they are.
      if (/\bFAIL(?:ED|S)?\b/.test(cell)) fail++;
      else if (/\bPASS(?:ED|ES)?\b/.test(cell)) pass++;
      else if (/\bUNRESOLVED\b/.test(cell)) unresolved++;
      else if (/^n\/a\b/i.test(cell.trim())) na++;
    }
    break;
  }
  if (pass === 0 && fail === 0) {
    return unresolved > 0 ? 'UNRESOLVED' : na > 0 ? 'n/a' : '?';
  }
  if (fail === 0) return 'PASS';
  return pass === 0 ? 'FAIL' : `MIXED (${pass}/${fail})`;
}

/** The numbers a round's write-up quotes, from run.json and its battery files. */
interface RoundFacts {
  name: string;
  combos: string;
  cycles: number;
  rungs: number;
  verdict: string;
  blocking: string[];
  /** One bullet per blocking check (or caveat when none blocks). */
  reasons: string[];
  heap: [number, number] | null;
  /** First and last post-GC heap of each A/B arm, when the ladder splits. */
  armHeaps: Array<[number, number]> | null;
  appDelta: string | null;
  /** Detached DOM nodes, baseline → last rung, from the battery's dominator pass. */
  detached: {from: string; to: string; delta: string} | null;
  settle: string | null;
  candidates: string[] | null;
  /** Specialist calls for the leak candidates, filled in for this round. */
  next: string | null;
  splitAfter: number[];
  ab: string | null;
}

function appDeltaOf(dir: string, tool: string): string | null {
  const text = readToolOutput(dir, tool);
  const m = text != null ? /^\*\*app_delta:\s*([^*]+)\*\*/m.exec(text) : null;
  return m ? m[1].trim() : null;
}

/**
 * The calls this round's evidence makes applicable: the specialist route of
 * each leak candidate, the leak report itself when the round has no output
 * of it, and the growth atlas when the round has none yet.
 */
function steeringItems(dir: string, m: RunManifest): SteeringItem[] {
  const split = (m.ladder_splits_after_rung ?? []).length > 0;
  const items = steeringFromRoutes(
    candidateRoutes(dir, m, leakCandidates(dir)),
  );
  const runDir = JSON.stringify(dir);
  // A battery that is running writes its own leak report when it reaches
  // that step; a parallel call would only repeat the work. A stale one will
  // not.
  if (
    readToolOutput(dir, 'memlab_leak_report') == null &&
    !split &&
    batteryStateOf(dir) !== 'started'
  ) {
    items.push({
      tool: 'memlab_leak_report',
      text: `\`memlab_leak_report({run_dir: ${runDir}})\``,
      // Only the analysis battery writes one to the round; a leak_report
      // call (from another session or a CLI call) leaves nothing to read.
      why: 'no leak report from the analysis battery in this round; a leak_report call writes none to disk',
    });
  }
  if (!fs.existsSync(path.join(dir, 'analysis', 'growth_atlas.md')) && !split) {
    items.push({
      tool: 'memlab_growth_atlas',
      text: `\`memlab_growth_atlas({run_dir: ${runDir}})\``,
      why: 'every growing cluster with its module and finding-index verdict, in one file',
    });
  }
  return items;
}

function candidateRoutes(
  dir: string,
  m: RunManifest,
  candidates: string[] | null,
): SpecialistRoute[] {
  // A split ladder (a reload, or A/B arms) is compared within its last
  // segment, by rung paths: `run_dir` alone would need a `segment`.
  const splits = m.ladder_splits_after_rung ?? [];
  const paths = (m.rungs ?? [])
    .slice(splits.length > 0 ? Math.max(...splits) + 1 : 0)
    .map(r => r.path)
    .filter((p): p is string => typeof p === 'string');
  const rows = (candidates ?? [])
    .map(rowFromLabel)
    .filter((r): r is RouteRow => r != null);
  return routesFor(rows, {
    runDir: splits.length === 0 ? dir : undefined,
    paths,
  });
}

function nextCalls(
  dir: string,
  m: RunManifest,
  candidates: string[] | null,
): string | null {
  const routes = candidateRoutes(dir, m, candidates);
  if (routes.length === 0) return null;
  return routes
    .map(
      r =>
        `${r.calls.map(c => `\`${callText(c)}\``).join(' → ')} (${r.label.toLowerCase()})`,
    )
    .join('; ');
}

/** A sweep row's audit verdict, or why it has none. */
function sweepVerdict(dir: string, m: RunManifest): string {
  try {
    return auditManifest(m, readGateState(dir)).verdict;
  } catch {
    return 'unreadable gate_state.json';
  }
}

/**
 * The round's app_delta: one per arm when any arm's artifact budget has one
 * (an A/B round), else the single budget's.
 */
export function roundAppDelta(dir: string): string | null {
  const off = appDeltaOf(dir, 'memlab_artifact_budget.off');
  const on = appDeltaOf(dir, 'memlab_artifact_budget.on');
  const off2 = appDeltaOf(dir, 'memlab_artifact_budget.off2');
  return off != null || on != null || off2 != null
    ? `off ${off ?? 'n/a'}, on ${on ?? 'n/a'}${off2 != null ? `, off again ${off2}` : ''}`
    : appDeltaOf(dir, 'memlab_artifact_budget');
}

function roundFacts(dir: string, m: RunManifest): RoundFacts {
  const audit = withStanding(dir, m, auditManifest(m, readGateState(dir)));
  const rungs = m.rungs ?? [];
  const first = rungs[0]?.post_gc_heap_mb;
  const last = rungs[rungs.length - 1]?.post_gc_heap_mb;
  // A round that ran no A/B still records `ab: {}`.
  const ab =
    m.ab?.patch?.patch != null
      ? `patch \`${path.basename(m.ab.patch.patch)}\``
      : m.ab?.off?.prop != null
        ? `\`${m.ab.off.prop}\``
        : null;
  const appDelta = roundAppDelta(dir);
  const detachedMatch =
    /\*\*([\d,]+) detached node\(s\) at the baseline, ([\d,]+) here \(([^)]+)\)\.\*\*/.exec(
      readToolOutput(dir, 'memlab_detached_dom.dominator') ?? '',
    );
  const settleText = readToolOutput(dir, 'memlab_leak_report');
  const settle =
    settleText != null
      ? (/\*\*Settle: (\d+) class\(es\) HELD \/ (\d+) DRAINED/
          .exec(settleText)
          ?.slice(1, 3) ?? null)
      : null;
  let candidates: string[] | null = null;
  try {
    candidates =
      readToolOutput(dir, 'memlab_leak_report') != null
        ? leakCandidates(dir)
        : null;
  } catch {
    candidates = null;
  }
  return {
    name: m.run_id ?? path.basename(dir),
    combos:
      (Array.isArray(m.config?.combos) ? m.config.combos : []).join(', ') +
      (m.environment?.dev_build === false ? ' (prod-like)' : ''),
    cycles: m.totals?.cycles ?? 0,
    rungs: rungs.length,
    verdict: audit.verdict,
    blocking: audit.checks
      .filter(c => c.status === 'blocking')
      .map(c => c.name),
    reasons: verdictReasonLines(audit.checks),
    heap: first != null && last != null ? [first, last] : null,
    armHeaps: (() => {
      const cut = m.ladder_splits_after_rung?.[0];
      if (ab == null || cut == null) return null;
      const arms = [rungs.slice(0, cut + 1), rungs.slice(cut + 1)];
      const ends = arms.map(a => [
        a[0]?.post_gc_heap_mb,
        a[a.length - 1]?.post_gc_heap_mb,
      ]);
      return ends.every(([a, b]) => a != null && b != null)
        ? (ends as Array<[number, number]>)
        : null;
    })(),
    appDelta,
    detached:
      detachedMatch != null
        ? {
            from: detachedMatch[1],
            to: detachedMatch[2],
            delta: detachedMatch[3],
          }
        : null,
    settle: settle != null ? `${settle[0]} HELD / ${settle[1]} DRAINED` : null,
    candidates,
    next: nextCalls(dir, m, candidates),
    splitAfter: m.ladder_splits_after_rung ?? [],
    ab,
  };
}

/**
 * A round's section for a team write-up: the numbers filled in, and the lines
 * that need a person (what it means, what to do next) left as TODO. Writing
 * this by hand from the battery digest each round cost tokens and introduced
 * transcription errors.
 */
function docMarkdown(f: RoundFacts, prev: RoundFacts | null): string {
  const mb = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)} MB`;
  const heapDelta = (x: RoundFacts) =>
    x.heap != null ? mb(x.heap[1] - x.heap[0]) : 'n/a';
  const cand = (x: RoundFacts) =>
    x.candidates == null ? 'n/a' : String(x.candidates.length);
  const run = [
    `${formatNumber(f.cycles)} cycles, ${f.rungs} rungs`,
    ...(f.ab != null ? [`A/B ${f.ab} (segment 0 off, segment 1 on)`] : []),
    ...(f.splitAfter.length > 0
      ? [`ladder split after rung ${f.splitAfter.join(', ')}`]
      : []),
  ].join('; ');
  const lines = [
    `### ${f.name} — ${f.combos || '?'}`,
    '',
    `- **Run:** ${run}.`,
    `- **Audit:** ${f.verdict}${f.blocking.length > 0 ? ` (blocking: ${f.blocking.join(', ')})` : ''}.`,
    ...f.reasons.map(r => `  ${r}`),
    `- **Heap:** post-GC ${
      f.armHeaps != null
        ? f.armHeaps
            .map(
              ([a, b], i) =>
                `${i === 0 ? 'off' : 'on'} ${a.toFixed(1)} → ${b.toFixed(1)} MB (${mb(b - a)})`,
            )
            .join(', ')
        : f.heap != null
          ? `${f.heap[0].toFixed(1)} → ${f.heap[1].toFixed(1)} MB (${heapDelta(f)})`
          : 'n/a'
    }; app_delta ${f.appDelta ?? 'n/a (no artifact budget)'}.`,
    ...(f.detached != null
      ? [
          `- **Detached DOM:** ${f.detached.from} → ${f.detached.to} nodes (${f.detached.delta}).`,
        ]
      : []),
    `- **Leak report:** ${f.candidates == null ? 'n/a (no leak report)' : `${f.candidates.length} candidate(s)${f.candidates.length > 0 ? `: ${f.candidates.slice(0, 4).join('; ')}${f.candidates.length > 4 ? ` +${f.candidates.length - 4}` : ''}` : ''}`}${f.settle != null ? `; settle ${f.settle}` : ''}.`,
  ];
  if (prev != null) {
    lines.push(
      `- **vs ${prev.name}:** candidates ${cand(prev)} → ${cand(f)}; post-GC ${heapDelta(prev)} → ${heapDelta(f)}; app_delta ${prev.appDelta ?? 'n/a'} → ${f.appDelta ?? 'n/a'}${
        prev.detached != null || f.detached != null
          ? `; detached ${prev.detached?.delta ?? 'n/a'} → ${f.detached?.delta ?? 'n/a'}`
          : ''
      }.`,
    );
  }
  lines.push(
    '- **Reading:** TODO — what these numbers say about the surface.',
    `- **Next:** ${f.next ?? 'TODO'}`,
  );
  return lines.join('\n');
}

/**
 * The sweep's positive-control verdict, from the `positive_control.json` a
 * sweep runner writes beside its rounds: one line, or null when there is none.
 */
export function sweepPositiveControl(dirs: readonly string[]): string | null {
  for (const parent of new Set(dirs.map(d => path.dirname(path.resolve(d))))) {
    const file = path.join(parent, 'positive_control.json');
    if (!fs.existsSync(file)) continue;
    let pc: {
      status?: string;
      round?: string;
      tool?: string;
      match?: string;
      min_per_cycle?: number;
      observed_per_cycle?: number | null;
      fired_in?: {round?: string; observed_per_cycle?: number};
    };
    try {
      pc = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof pc;
    } catch {
      return `> ⚠️ ${file} is unreadable, so the sweep's positive control is unknown.`;
    }
    // A verdict needs its status and what it was judged on; anything less is
    // not a control that failed.
    if (
      (pc.status !== 'PASS' &&
        pc.status !== 'VOID' &&
        pc.status !== 'MISCONFIGURED') ||
      typeof pc.match !== 'string' ||
      typeof pc.tool !== 'string' ||
      typeof pc.round !== 'string' ||
      typeof pc.min_per_cycle !== 'number'
    ) {
      return `> ⚠️ ${file} holds no complete verdict (status, match, tool, round, min_per_cycle), so the sweep's positive control is unknown.`;
    }
    const seen =
      pc.observed_per_cycle == null
        ? 'not found'
        : `${pc.observed_per_cycle}/cycle`;
    const what = `\`${pc.match}\` in ${pc.tool} on ${pc.round}: ${seen}, needs ≥ ${pc.min_per_cycle}`;
    if (pc.status === 'MISCONFIGURED') {
      const fired = pc.fired_in;
      return `> ⚠️ **Positive control misconfigured:** it did not reproduce on its own round (${what}) but fired in ${fired?.round ?? 'another round'} at ${fired?.observed_per_cycle ?? '?'}/cycle. The pipeline sees the leak, so the sweep is not void; point the control at a combo that delivers its stimulus.`;
    }
    return pc.status === 'PASS'
      ? `**Positive control: PASS** (${what}).`
      : `> ⚠️ **SWEEP VOID: the positive control did not reproduce** (${what}). A flat round in this sweep shows nothing, because the leak it is judged against did not show either. Fix the control before reading any negative.`;
  }
  return null;
}

type StimulusEntry = {area?: unknown; stimuli?: unknown};
type StimulusMap = Record<string, StimulusEntry>;

const stimulusPairs = (m: StimulusMap | undefined): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const [combo, e] of Object.entries(m ?? {})) {
    if (typeof e?.area !== 'string' || !Array.isArray(e.stimuli)) continue;
    for (const s of e.stimuli) {
      if (typeof s !== 'string') continue;
      const key = `${e.area} × ${s}`;
      out.set(key, [...(out.get(key) ?? []), combo]);
    }
  }
  return out;
};

/**
 * Which (area, stimulus) pairs a sweep's rounds drove, from each run.json's
 * `stimuli`, and which ones the combo catalogue (`stimulus_catalog`) could
 * have driven but no round did, with the combos that would. The same leak
 * can differ 40× in rate between stimuli on one surface, so a sweep that
 * never typed on a surface it hovered has not covered it.
 */
export function stimulusCoverageLines(
  manifests: ReadonlyArray<{
    stimuli?: StimulusMap;
    stimulus_catalog?: StimulusMap;
  }>,
): string[] {
  const driven = new Set<string>();
  const available = new Map<string, Set<string>>();
  for (const m of manifests) {
    for (const key of stimulusPairs(m.stimuli).keys()) driven.add(key);
    for (const [key, combos] of stimulusPairs(m.stimulus_catalog)) {
      const set = available.get(key) ?? new Set<string>();
      for (const c of combos) set.add(c);
      available.set(key, set);
    }
  }
  if (driven.size === 0 && available.size === 0) return [];
  const missing = [...available.entries()]
    .filter(([key]) => !driven.has(key))
    .sort((a, b) => a[0].localeCompare(b[0]));
  const lines = [
    `**Stimulus coverage:** ${formatNumber(driven.size)} (area × stimulus) pair(s) driven` +
      (missing.length > 0
        ? `; ${formatNumber(missing.length)} the combos could drive and no round did:`
        : '.'),
  ];
  for (const [key, combos] of missing.slice(0, 15)) {
    lines.push(`- ${key} — ${[...combos].sort().slice(0, 3).join(', ')}`);
  }
  if (missing.length > 15) lines.push(`- … ${missing.length - 15} more`);
  return lines;
}

export function registerSweepDigest(server: McpServer): void {
  server.tool(
    'memlab_sweep_digest',
    'One row per round for a whole sweep, from the files each round left on disk (run.json plus the battery output): combo, cycles, rungs, audit verdict, heap, settle, positive controls, leak-candidate count — and, per round, the leak-candidate classes that NO EARLIER round in the list reported. That last column is what tells a sweep where it found something new. Pass the run directories oldest first, or one parent directory to scan for rounds. A `positive_control.json` beside the rounds (written by a sweep runner) heads the digest with PASS, SWEEP VOID when the control did not reproduce, or MISCONFIGURED when it did not reproduce on its own round but fired in another. Rounds that record `stimuli` (area and input per combo) add the (area × stimulus) pairs the combos could drive and no round did. When rounds record `stimuli` (area and input per combo), it ends with the (area × stimulus) pairs the combo catalogue could drive and no round did.',
    {
      run_dirs: z
        .array(z.string())
        .min(1)
        .describe(
          'Round directories in sweep order, or a single parent directory whose sub-directories holding a run.json are taken in name order.',
        ),
    },
    async ({run_dirs}) => {
      try {
        let dirs = run_dirs;
        // A single path is a parent to scan only if it is not itself a round
        // (resolved the same way each round is below).
        if (dirs.length === 1 && resolveManifestPath(dirs[0]) == null) {
          // An unreadable parent is an error, not an empty sweep.
          dirs = fs
            .readdirSync(dirs[0])
            .map(d => path.join(dirs[0], d))
            .filter(d => fs.existsSync(path.join(d, 'run.json')))
            .sort((a, b) =>
              path
                .basename(a)
                .localeCompare(path.basename(b), 'en', {numeric: true}),
            );
        }
        if (dirs.length === 0) {
          return errorResult('No round directory with a run.json found.');
        }
        const seen = new Set<string>();
        const rows: string[][] = [];
        const manifests: Array<{
          stimuli?: StimulusMap;
          stimulus_catalog?: StimulusMap;
        }> = [];
        for (const dir of dirs) {
          const mp = resolveManifestPath(dir);
          if (mp == null) {
            rows.push([
              path.basename(dir),
              '—',
              '—',
              '—',
              'no run.json',
              '—',
              '—',
              '—',
              '—',
              '—',
            ]);
            continue;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(fs.readFileSync(mp, 'utf8'));
          } catch {
            rows.push([
              path.basename(dir),
              '—',
              '—',
              '—',
              'unreadable run.json',
              '—',
              '—',
              '—',
              '—',
              '—',
            ]);
            continue;
          }
          const m = parsed as RunManifest & {
            settle_rung?: unknown;
            settle_void?: {reason?: string} | null;
            environment?: {dev_build?: boolean | null};
          };
          manifests.push(m as (typeof manifests)[number]);
          const rungs = m.rungs ?? [];
          const first = rungs[0]?.post_gc_heap_mb;
          const last = rungs[rungs.length - 1]?.post_gc_heap_mb;
          // One round's unreadable battery file costs that round's columns,
          // not the whole sweep table.
          let control = '?';
          let candidates: string[] = [];
          let candidatesNote = '';
          try {
            control = controlsVerdict(
              readToolOutput(path.dirname(mp), 'memlab_positive_controls'),
            );
          } catch {
            control = 'unreadable';
          }
          try {
            candidates = leakCandidates(path.dirname(mp));
          } catch {
            candidatesNote = 'leak report unreadable';
          }
          const fresh = candidates.filter(c => !seen.has(c));
          for (const c of candidates) seen.add(c);
          rows.push([
            path.basename(path.dirname(mp)),
            (Array.isArray(m.config?.combos) ? m.config.combos : []).join(
              ', ',
            ) + (m.environment?.dev_build === false ? ' (prod-like)' : ''),
            formatNumber(m.totals?.cycles ?? 0),
            String(rungs.length),
            sweepVerdict(path.dirname(mp), m),
            first != null && last != null
              ? `${first.toFixed(0)} → ${last.toFixed(0)} MB`
              : '—',
            m.settle_void != null
              ? 'VOID'
              : settleNewDocumentOf(m.settle_rung) != null
                ? 'new document'
                : m.settle_rung != null
                  ? 'yes'
                  : 'no',
            control,
            candidatesNote !== '' ? '?' : String(candidates.length),
            candidatesNote !== ''
              ? candidatesNote
              : fresh.length === 0
                ? '—'
                : fresh.slice(0, 4).join('; ') +
                  (fresh.length > 4 ? ` +${fresh.length - 4}` : ''),
          ]);
        }
        const control = sweepPositiveControl(dirs);
        const coverage = stimulusCoverageLines(manifests);
        return toolResult(
          [
            `# Sweep digest — ${dirs.length} round(s)`,
            '',
            ...(control != null ? [control, ''] : []),
            markdownTable(
              [
                'Round',
                'Combo',
                'Cycles',
                'Rungs',
                'Audit',
                'Post-GC heap',
                'Settle',
                'Controls',
                'Candidates',
                'New vs earlier rounds',
              ],
              rows,
            ),
            '',
            '_Candidates are `memlab_leak_report` rows whose verdict is a LEAK candidate, matched by class and type. A round that reports nothing new on a surface no earlier round drove is the signal to move to a different surface._',
            ...(coverage.length > 0 ? ['', ...coverage] : []),
          ].join('\n'),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

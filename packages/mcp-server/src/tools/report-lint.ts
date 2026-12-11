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
 * Check a written leak report against the ladder it is about, or a draft's
 * numbers against the snapshots it is about.
 *
 * A report is where a wrong verdict does its damage: a row the gate failed is
 * called "a production leak", a plateau "unbounded", a path that survives the
 * dev cut "dev-only". This reads the report's claims (a population named in
 * backticks and a classification word on the same line, or under a heading
 * that names it), recomputes each population with the leak gate on the
 * ladder, and lists every claim the numbers contradict. With one or two
 * snapshots it also checks the numeric claims (report-claims.ts).
 */

import fs from 'fs';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {
  armScanBudgetFor,
  resolveRungs,
  scaledTimeoutMs,
  withSnapshotAt,
} from '../snapshot-borrow.js';
import {structuredResult} from '../structured.js';
import {clampLabel, errorResult, formatNumber} from '../utils.js';
import {
  type CheckedClaim,
  checkNumericClaim,
  classesOf,
  extractNumericClaims,
  measureSnapshot,
  type NumericClaim,
  renderClaimCheck,
  resolveClass,
  type SnapshotFacts,
} from './report-claims.js';
import {
  computeVerdictTable,
  type VerdictRow,
  type VerdictTableInput,
} from './verdict-table.js';
import {gateOutcome} from './validate-finding.js';

export type ClaimClass =
  'leak' | 'unbounded' | 'dev-only' | 'bounded' | 'transient' | 'not-leak';

export interface ReportClaim {
  line: number;
  key: string;
  claims: ClaimClass[];
  text: string;
  /** Named without backticks (a dotted name such as `Logger.logs` in prose). */
  bare?: boolean;
}

/** Claim words, most specific first; each line can carry several. */
const CLAIM_WORDS: Array<[ClaimClass, RegExp]> = [
  [
    // A negation, up to three words, then "leak": "not a memory leak", "not
    // an unbounded leak", "nor a leak". "not only" / "no doubt" do not negate,
    // and a conjunction, a clause word or a dash ends the negated phrase: in
    // "is never removed and leaks" or "is never freed -- leaks" the negation
    // is the verb's, and the line says it leaks. A hyphenated word that starts
    // with a stop word ("a so-called leak") is a modifier, not a stop word, and
    // a dash at either end of a word ("freed-- leaks") still ends the phrase.
    'not-leak',
    /\b(?:not|no|isn'?t|aren'?t|never|nor)\s+(?:(?!(?:only|just|doubt|surprisingly|stops?|stopped|ceases?|and|or|but|so|then|thus|hence|therefore|because|since|while|until|unless|when|once|after|before|if|as|which|that|who|it|they|this|these|those|still)(?![\w-]))\w+(?:-\w+)*\s+){0,3}leak(?:s|ing)?\b/i,
  ],
  ['dev-only', /\bdev(?:elopment)?[- ]only\b|\bdev(?:tools)? artifacts?\b/i],
  [
    'unbounded',
    /\bunbounded\b|\bwithout (?:a )?bound\b|\bgrows? (?:forever|without limit)\b/i,
  ],
  ['transient', /\btransient\b|\bdrains? at settle\b|\bin-flight\b/i],
  [
    'bounded',
    /(?<!un)\bbounded\b|\bcapped\b|\bplateaus?\b|\bone-time\b|\bstep[→-]flat\b/i,
  ],
  [
    'leak',
    /\b(?:production|real|confirmed|true) (?:(?:memory|heap) )?leaks?\b|\bleaks? (?:candidate )?(?:confirmed|PASS)\b/i,
  ],
];

/**
 * A negated classification states none: "not unbounded" is not a bounded
 * claim, and "not dev-only" / "not a devtools artifact" say nothing the gate
 * checks.
 */
const NEGATED =
  /\b(?:not|no|isn'?t|aren'?t|never|nor)\s+(?:(?:an?|really|truly|actually|yet)\s+)?(?:unbounded|bounded|capped|transient|dev(?:elopment)?[- ]only|dev(?:tools)? artifacts?)\b/gi;

/**
 * Words the tools print in backticks that are verdicts, not populations: the
 * growth shapes, the gate's classes, check ids and owner kinds.
 */
const VERDICT_WORDS = new Set([
  'linear',
  'step→flat',
  'late-step',
  'drains-at-settle',
  'transient',
  'flat',
  'unknown',
  'one-time',
  'bounded',
  'dev',
  'aggregate',
  'artifact',
  'last_interval',
  'settle',
  'shape',
  'production',
  'known_family',
  'bound',
  'production-dev-shortest',
  'dev-only',
  'PASS',
  'FAIL',
  'AMBIGUOUS',
]);

/** A backtick span that names a population, not code, a tool or a verdict. */
function isPopulationKey(span: string): boolean {
  const s = span.trim();
  if (s.length < 3 || s.length > 160) return false;
  if (VERDICT_WORDS.has(s) || /^(?:PASS|FAIL|AMBIGUOUS)\b/.test(s)) {
    return false;
  }
  if (
    /^memlab_|^[\d.,\s%+→-]+$|^\/|^~\/|\.(heapsnapshot|md|json|ts|js)$/.test(s)
  )
    return false;
  if (/[(){};=]|=>|\bconst\b|\bresult\b/.test(s)) return false;
  return true;
}

function claimsOf(text: string): ClaimClass[] {
  const out: ClaimClass[] = [];
  let rest = text;
  const notLeak = CLAIM_WORDS[0][1];
  if (notLeak.test(rest)) {
    out.push('not-leak');
    rest = rest.replace(new RegExp(notLeak.source, 'gi'), ' ');
  }
  rest = rest.replace(NEGATED, ' ');
  for (const [cls, re] of CLAIM_WORDS.slice(1)) {
    if (re.test(rest)) {
      out.push(cls);
      // "not a leak" also reads "leak": drop the phrase once it is counted.
      rest = rest.replace(new RegExp(re.source, 'gi'), ' ');
    }
  }
  return out;
}

const keysOf = (line: string): string[] =>
  [...line.matchAll(/`([^`\n]+)`/g)]
    .map(m => m[1].trim())
    .filter(isPopulationKey);

/**
 * Population names written without backticks: dotted names whose owner is a
 * class-like word (`LoggerImpl.logs`, `ProfilerImpl.seen`). A report that
 * wrote "LoggerImpl.logs is an unbounded production leak" had its claims
 * all skipped. Only a name that matches a verdict row is checked.
 */
export function bareKeysOf(line: string): string[] {
  const prose = line.replace(/`[^`\n]*`/g, ' ').replace(/\S+:\/\/\S+/g, ' ');
  const out: string[] = [];
  for (const m of prose.matchAll(
    /(?<![\w$./#@-])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$#][\w$]*)+)(?![\w$/(-])/g,
  )) {
    const key = m[1].replace(/\.$/, '');
    const owner = key.split('.')[0];
    if (!/[A-Z]/.test(owner)) continue;
    if (/\.(heapsnapshot|md|json|ts|tsx|js|mjs|py|txt|html|css)$/i.test(key)) {
      continue;
    }
    if (isPopulationKey(key) && !out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * Every claim in a markdown report: per line, the populations it names in
 * backticks and the classifications it states. A line with a classification
 * and no name takes the names of the heading above it.
 */
export function parseReportClaims(markdown: string): ReportClaim[] {
  const out: ReportClaim[] = [];
  let headingKeys: string[] = [];
  // The heading's names written without backticks: a line under it that
  // takes them is checked only where a verdict row has the name, too.
  let headingBare: string[] = [];
  let inFence = false;
  markdown.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      return;
    }
    if (inFence || line === '') return;
    const ticked = keysOf(line);
    const bare = ticked.length === 0 ? bareKeysOf(line) : [];
    const keys = ticked.length > 0 ? ticked : bare;
    const isHeading = /^#{1,6}\s/.test(line);
    if (isHeading) {
      headingKeys = keys;
      headingBare = bare;
    }
    const claims = claimsOf(line.replace(/`[^`\n]*`/g, ' '));
    if (claims.length === 0) return;
    const inherited = keys.length === 0;
    const named = inherited ? headingKeys : keys;
    const bareNamed = inherited ? headingBare : bare;
    for (const key of named) {
      out.push({
        line: i + 1,
        key,
        claims,
        text: clampLabel(line, 160),
        ...(bareNamed.includes(key) ? {bare: true} : {}),
      });
    }
  });
  return out;
}

export type LintVerdict = 'ok' | 'contradiction' | 'ambiguous' | 'not-found';

export interface LintRow {
  claim: ReportClaim;
  /** The population the claim was checked against: null when none or several match. */
  row: VerdictRow | null;
  verdict: LintVerdict;
  why: string[];
}

const fmtDelta = (d: number | null): string =>
  d == null ? '?' : `${d > 0 ? '+' : ''}${formatNumber(d)}`;

/** What the ladder says about one row, in one line. */
export function recomputed(r: VerdictRow): string {
  return (
    `${r.series.map(formatNumber).join(' → ')}${r.settle != null ? ` → settle ${formatNumber(r.settle)}` : ''}` +
    ` · Shape \`${r.shape.shape}\` · last Δ ${fmtDelta(r.shape.lastDelta)}` +
    ` · owner ${r.ownerKind} · gate ${r.gate.pass ? 'PASS' : `FAIL ${r.gate.classification}`}`
  );
}

const firstReason = (r: VerdictRow): string =>
  r.gate.reasons[0] != null ? `: ${r.gate.reasons[0].detail}` : '';

/** The contradictions between one claim and its recomputed row. */
export function contradictions(claims: ClaimClass[], r: VerdictRow): string[] {
  const out: string[] = [];
  const s = r.shape;
  const prodOwner =
    r.ownerKind === 'production' || r.ownerKind === 'production-dev-shortest';
  for (const c of claims) {
    if (c === 'unbounded' && s.lastDelta != null && s.lastDelta <= 0) {
      out.push(
        `claims unbounded, but the last-interval Δ is ${fmtDelta(s.lastDelta)} (Shape \`${s.shape}\`)`,
      );
    } else if (c === 'unbounded' && s.shape !== 'linear') {
      out.push(
        `claims unbounded, but the Shape is \`${s.shape}\`, not \`linear\``,
      );
    }
    if ((c === 'leak' || c === 'unbounded') && r.ownerKind === 'dev-only') {
      out.push(
        'claims a production leak, but no path survives the dev cut (dev-only)',
      );
    } else if ((c === 'leak' || c === 'unbounded') && !r.gate.pass) {
      out.push(
        `claims ${c === 'leak' ? 'a production leak' : 'unbounded growth'}, but the leak gate FAILs \`${r.gate.classification}\`${firstReason(r)}`,
      );
    }
    if (c === 'dev-only' && prodOwner) {
      out.push(
        `claims dev-only, but a production path survives the dev cut: \`${clampLabel(r.owner, 120)}\``,
      );
    }
    if (
      (c === 'bounded' || c === 'transient' || c === 'not-leak') &&
      r.gate.pass
    ) {
      out.push(
        `claims ${c === 'not-leak' ? 'not a leak' : c}, but the leak gate PASSes (Shape \`${s.shape}\`, last-interval Δ ${fmtDelta(s.lastDelta)}${r.settle != null ? `, ${formatNumber(r.settle)} at settle` : ''})`,
      );
    } else if (
      c === 'transient' &&
      s.shape !== 'drains-at-settle' &&
      s.settleKept != null &&
      s.settleKept >= 0.5
    ) {
      out.push(
        `claims transient, but ${Math.round(s.settleKept * 100)}% of the growth is still there at settle`,
      );
    }
  }
  return [...new Set(out)];
}

const VERDICT_CELL: Record<LintVerdict, string> = {
  ok: 'OK',
  contradiction: '**CONTRADICTION**',
  ambiguous: 'AMBIGUOUS',
  'not-found': 'not on the ladder',
};

function lintTable(rows: readonly LintRow[]): string[] {
  const esc = (t: string) => t.replace(/\|/g, '\\|');
  return [
    '| Line | Population | Report says | Ladder says | Verdict | Why |',
    '| ---: | --- | --- | --- | --- | --- |',
    ...rows.map(
      r =>
        `| ${r.claim.line} | \`${esc(clampLabel(r.claim.key, 60))}\` | ${r.claim.claims.join(', ')} | ${r.row != null ? esc(recomputed(r.row)) : '—'} | ${VERDICT_CELL[r.verdict]} | ${esc(r.why.join('; ') || '—')} |`,
    ),
  ];
}

export interface ReportLintParams {
  /** The report's markdown (from `path` or `text`). */
  markdown: string;
  run_dir?: string;
  paths?: string[];
  handles?: string[];
  segment?: number;
  families?: string;
  include_settle: boolean;
  timeout_ms?: number;
}

/** Lint one report against its ladder. */
export async function lintReport(p: ReportLintParams): Promise<{
  rows: LintRow[];
  claims: number;
  labels: string[];
  settleLabel: string | null;
  /** Names written without backticks that no verdict row has: prose. */
  proseNames: string[];
}> {
  const claims = parseReportClaims(p.markdown);
  const input: VerdictTableInput = {
    run_dir: p.run_dir,
    paths: p.paths,
    handles: p.handles,
    segment: p.segment,
    families: p.families,
    include_settle: p.include_settle,
    timeout_ms: p.timeout_ms,
    top: 20,
  };
  // Every row a key matched, judged as memlab_validate_finding judges them.
  const byKey = new Map<
    string,
    {row: VerdictRow; ambiguous: string | null} | null
  >();
  let labels: string[] = [];
  let settleLabel: string | null = null;
  for (const key of new Set(claims.map(c => c.key))) {
    const t = await computeVerdictTable(input, {key});
    labels = t.labels;
    settleLabel = t.settleLabel;
    if (t.rows.length === 0) {
      byKey.set(key, null);
      continue;
    }
    const outcome = gateOutcome(t.rows, t.exactMatch === true);
    const passing = t.rows.filter(r => r.gate.pass);
    byKey.set(key, {
      row: passing[0] ?? t.rows[0],
      ambiguous: outcome.ambiguous
        ? `the key matches ${formatNumber(t.rows.length)} populations and ${formatNumber(passing.length)} PASS, so it does not say which one is meant (memlab_validate_finding reads it AMBIGUOUS): name one as memlab_verdict_table prints its Key, or gate it with \`population: "<kind>:<key>"\``
        : null,
    });
  }
  // A bare name that is no population was prose, not a claim.
  const checked = claims.filter(c => !c.bare || byKey.get(c.key) != null);
  const rows = checked.map((claim): LintRow => {
    const match = byKey.get(claim.key) ?? null;
    if (match == null) {
      return {
        claim,
        row: null,
        verdict: 'not-found',
        why: [
          'no class, collection, detached, pending, listener or update population on this ladder has this name',
        ],
      };
    }
    if (match.ambiguous != null) {
      return {
        claim,
        row: null,
        verdict: 'ambiguous',
        why: [match.ambiguous],
      };
    }
    const why = contradictions(claim.claims, match.row);
    return {
      claim,
      row: match.row,
      verdict: why.length > 0 ? 'contradiction' : 'ok',
      why,
    };
  });
  const proseNames = [
    ...new Set(
      claims.filter(c => c.bare && byKey.get(c.key) == null).map(c => c.key),
    ),
  ];
  return {rows, claims: checked.length, labels, settleLabel, proseNames};
}

/**
 * Lines that state a classification but name no population, in backticks or
 * as a dotted name: those claims were not checked. A dotted name in
 * `proseNames` (no verdict row has it) names none, on the line or in the
 * heading above it.
 */
export function unnamedClaimLines(
  markdown: string,
  proseNames: readonly string[] = [],
): number[] {
  const out: number[] = [];
  let headingNamed = false;
  let inFence = false;
  markdown.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      return;
    }
    if (inFence || line === '') return;
    const named =
      keysOf(line).length > 0 ||
      bareKeysOf(line).some(k => !proseNames.includes(k));
    if (/^#{1,6}\s/.test(line)) headingNamed = named;
    if (named || headingNamed) return;
    if (claimsOf(line.replace(/`[^`\n]*`/g, ' ')).length > 0) out.push(i + 1);
  });
  return out;
}

/**
 * The numeric claims of `markdown`, checked against one snapshot or a
 * before/after pair (paths or resident handles).
 */
export async function checkClaimsAgainstSnapshots(p: {
  markdown: string;
  file_path?: string;
  before?: string;
  after?: string;
  timeout_ms?: number;
}): Promise<{
  rows: CheckedClaim[];
  after: string;
  before: string | null;
}> {
  const refs =
    p.file_path != null && p.file_path !== ''
      ? [p.file_path]
      : [p.before as string, p.after as string];
  const {rungs} = resolveRungs(refs);
  const target = rungs[rungs.length - 1];
  const base = rungs.length > 1 ? rungs[0] : null;
  let claims: NumericClaim[] = [];
  let after: SnapshotFacts | null = null;
  armScanBudgetFor(scaledTimeoutMs(target.sizeMB, p.timeout_ms));
  await withSnapshotAt(target.localPath, s => {
    const classes = classesOf(s);
    claims = extractNumericClaims(
      p.markdown,
      n => resolveClass(n, classes.classes) != null,
    );
    after = measureSnapshot(s, target.label, classes, claims, {
      retained: true,
    });
  });
  let before: SnapshotFacts | null = null;
  if (base != null && claims.length > 0) {
    armScanBudgetFor(scaledTimeoutMs(base.sizeMB, p.timeout_ms));
    await withSnapshotAt(base.localPath, s => {
      before = measureSnapshot(s, base.label, classesOf(s), claims, {
        retained: false,
      });
    });
  }
  const a = after as SnapshotFacts | null;
  if (a == null) throw new Error(`Could not read ${target.label}.`);
  return {
    rows: claims.map(c => checkNumericClaim(c, a, before)),
    after: target.label,
    before: base?.label ?? null,
  };
}

type LadderArgs = Omit<ReportLintParams, 'markdown'>;

/** The ladder lint: each named population recomputed with the leak gate. */
async function ladderLintSection(
  params: LadderArgs,
  markdown: string,
): Promise<{text: string; data: Record<string, unknown>}> {
  const res = await lintReport({...params, markdown});
  const unnamed = unnamedClaimLines(markdown, res.proseNames);
  const unnamedNote =
    unnamed.length > 0
      ? `**${formatNumber(unnamed.length)} line(s) state a classification but name no population, so they were NOT checked** (line ${unnamed.slice(0, 12).join(', ')}${unnamed.length > 12 ? ', …' : ''}): write the population as memlab_verdict_table prints its Key, in backticks (\`Logger.logs\`).`
      : null;
  if (res.claims === 0) {
    return {
      text:
        '## Report lint: NOTHING WAS CHECKED\n\n' +
        'No claims found: no line names a population (in backticks, or a dotted name such as `Logger.logs` that a verdict row has) next to a classification ("production leak", "unbounded", "dev-only", "bounded", "transient", "not a leak"). A clean result here says nothing about the report: wrap each population name in backticks as memlab_verdict_table prints its Key and run it again.' +
        (unnamedNote != null ? `\n\n${unnamedNote}` : ''),
      data: {claims: 0, rows: [], unchecked_lines: unnamed},
    };
  }
  const bad = res.rows.filter(r => r.verdict === 'contradiction');
  const missing = res.rows.filter(r => r.verdict === 'not-found');
  const ambiguous = res.rows.filter(r => r.verdict === 'ambiguous');
  const lines = [
    `## Report lint: ${formatNumber(res.claims)} claim(s), ${formatNumber(bad.length)} contradiction(s)${ambiguous.length > 0 ? `, ${formatNumber(ambiguous.length)} ambiguous` : ''}${missing.length > 0 ? `, ${formatNumber(missing.length)} not on the ladder` : ''}`,
    '',
    `Ladder: ${res.labels.length} rungs (${res.labels[0] ?? '?'} → ${res.labels[res.labels.length - 1] ?? '?'})${res.settleLabel != null ? `, settle \`${res.settleLabel}\`` : ', no settle rung'}. Each claim is recomputed with the leak gate (memlab_validate_finding).`,
    '',
    ...lintTable(res.rows),
    ...(unnamedNote != null ? ['', unnamedNote] : []),
  ];
  if (bad.length > 0) {
    lines.push(
      '',
      `**Fix before filing:** ${bad.map(r => `line ${r.claim.line} \`${clampLabel(r.claim.key, 60)}\``).join(', ')}. Change the claim to the gate's class, or name the evidence (tool call and reading) that overturns it; \`memlab_counterevidence\` gives the strongest reason against a leak claim.`,
    );
  }
  if (ambiguous.length > 0) {
    lines.push(
      '',
      `**Name one population:** ${ambiguous.map(r => `line ${r.claim.line} \`${clampLabel(r.claim.key, 60)}\``).join(', ')} match several populations, so the claim was not checked against any one of them.`,
    );
  }
  if (missing.length > 0) {
    lines.push(
      '',
      '_Not on the ladder: the name matched no verdict row; copy the Key from memlab_verdict_table, or gate the population with memlab_validate_finding._',
    );
  }
  return {
    text: lines.join('\n'),
    data: {
      claims: res.claims,
      contradictions: bad.length,
      ambiguous: ambiguous.length,
      unchecked_lines: unnamed,
      rows: res.rows.map(r => ({
        line: r.claim.line,
        key: r.claim.key,
        claims: r.claim.claims,
        verdict: r.verdict,
        why: r.why,
        matched: r.row?.key ?? null,
        shape: r.row?.shape.shape ?? null,
        last_delta: r.row?.shape.lastDelta ?? null,
        owner_kind: r.row?.ownerKind ?? null,
        gate:
          r.row == null
            ? null
            : r.row.gate.pass
              ? 'PASS'
              : `FAIL ${r.row.gate.classification}`,
      })),
    },
  };
}

const given = (v: string | undefined): v is string => v != null && v !== '';

export function registerReportLint(server: McpServer): void {
  server.tool(
    'memlab_report_lint',
    'Check a written leak report, or a draft of findings, against the measurements before it is finalized: run it as the last step of every write-up. The report is a markdown file (`path`) or the draft inline (`text`). ' +
      'With one or two SNAPSHOTS (`file_path`, or `before` and `after`, paths or resident handles) it checks the numeric claims and returns each as confirmed, REFUTED (with the measured number) or unverifiable: the heap grew / shrank / stayed flat, by how much or "from A to B", `heap_grew=yes|no`, and a "growing leak" when the heap shrank; the heap total; a class named in backticks (or a CamelCase class name) with a byte size (self, or dominator-deduped retained when the sentence says "retains"), an object count, or a change of either; the detached-DOM total, which must be the dominator-deduped figure (a quoted per-node sum that double-counts nested subtrees is refuted as such) or node count. A change ("X grows") with one snapshot is unverifiable. Sentences and table rows are read by pattern, not free-form: retainer paths, causes, savings and what-if figures, percentages and rates are listed as not checked. ' +
      'With a LADDER (`run_dir`, or `paths` / `handles` oldest first with the settle rung) it reads each classification claim — a population named in backticks (a class, a collection key such as `Logger.logs`, as memlab_verdict_table prints it), or a dotted name such as Logger.logs written without them when a verdict row has that name, with "production leak", "unbounded", "dev-only", "bounded" / "plateau" / "one-time", "transient" or "not a leak" on the same line or under a heading that names it — recomputes that population with the leak gate, and flags every contradiction: "claims unbounded, but the last-interval Δ is 0", "claims dev-only, but a production path survives the dev cut", "claims a production leak, but the leak gate FAILs <class>", "claims bounded, but the gate PASSes". A key that matches several populations with one of them passing is AMBIGUOUS, as in memlab_validate_finding. Lines that state a classification but name no population are counted as not checked, and a report with no named claim says NOTHING WAS CHECKED. ' +
      'Pass both to run both checks. Fix every REFUTED and CONTRADICTION row (or name the evidence that overturns it) before filing.',
    {
      path: z
        .string()
        .optional()
        .describe('The markdown report to check (or pass `text`).'),
      text: z
        .string()
        .optional()
        .describe(
          'The draft findings inline, as markdown, instead of a `path`.',
        ),
      file_path: z
        .string()
        .optional()
        .describe(
          'One snapshot (path or resident handle) to check the numeric claims against. A change cannot be checked against one snapshot.',
        ),
      before: z
        .string()
        .optional()
        .describe(
          'The earlier snapshot (path or resident handle) for the numeric claims; pass with `after`.',
        ),
      after: z
        .string()
        .optional()
        .describe(
          'The later snapshot (path or resident handle) for the numeric claims; pass with `before`.',
        ),
      run_dir: z
        .string()
        .optional()
        .describe(
          'Round directory with run.json (driven rungs and settle rung).',
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Rung files or resident handles, oldest first; a file named `*settle*` is the settle rung.',
        ),
      handles: z
        .array(z.string())
        .optional()
        .describe('Resident snapshot handles, oldest first.'),
      segment: z
        .number()
        .int()
        .optional()
        .describe('The segment of a split run_dir.'),
      families: z
        .string()
        .optional()
        .describe(
          'Known-families JSON file (default: run.json `families_file`, else the `MEMLAB_FAMILIES_DIR` file whose app matches).',
        ),
      include_settle: z
        .boolean()
        .default(true)
        .describe('Read the settle rung named in run.json (default true).'),
      timeout_ms: z
        .number()
        .int()
        .optional()
        .describe(
          'Scan budget per rung or snapshot (default scaled from its size).',
        ),
    },
    async params => {
      try {
        const hasPath = given(params.path);
        const hasText = params.text != null && params.text.trim() !== '';
        if (hasPath === hasText) {
          return errorResult(
            new Error(
              hasPath
                ? 'Pass the report as `path` or as `text`, not both.'
                : 'Pass the report: `path` (a markdown file) or `text` (the draft inline).',
            ),
          );
        }
        if (hasPath && !fs.existsSync(params.path as string)) {
          return errorResult(
            new Error(`\`path\`: no such report: ${params.path}`),
          );
        }
        const markdown = hasPath
          ? fs.readFileSync(params.path as string, 'utf8')
          : (params.text as string);
        const ladder =
          given(params.run_dir) ||
          (params.paths ?? []).length + (params.handles ?? []).length > 0;
        const single = given(params.file_path);
        const pair = given(params.before) || given(params.after);
        if (single && pair) {
          return errorResult(
            new Error(
              'Pass `file_path` (one snapshot) or `before` and `after` (two), not both.',
            ),
          );
        }
        if (pair && !(given(params.before) && given(params.after))) {
          return errorResult(
            new Error(
              '`before` and `after` go together; for one snapshot pass `file_path`.',
            ),
          );
        }
        if (!ladder && !single && !pair) {
          return errorResult(
            new Error(
              'memlab_report_lint checks against snapshots or a ladder: pass `file_path` (one snapshot) or `before` and `after` for the numeric claims, and/or `run_dir` or `paths` / `handles` (oldest first, with the settle rung) for the leak classifications.',
            ),
          );
        }
        const sections: string[] = [];
        let data: Record<string, unknown> = {};
        if (single || pair) {
          const res = await checkClaimsAgainstSnapshots({
            markdown,
            file_path: params.file_path,
            before: params.before,
            after: params.after,
            timeout_ms: params.timeout_ms,
          });
          sections.push(
            renderClaimCheck(res.rows, {
              after: res.after,
              before: res.before,
            }).join('\n'),
          );
          const count = (v: string) =>
            res.rows.filter(r => r.verdict === v).length;
          data.numeric = {
            claims: res.rows.length,
            confirmed: count('confirmed'),
            refuted: count('refuted'),
            unverifiable: count('unverifiable'),
            rows: res.rows.map(r => ({
              line: r.claim.line,
              kind: r.claim.kind,
              subject: r.claim.subject,
              says: r.claim.says,
              verdict: r.verdict,
              measured: r.measured,
              why: r.why,
            })),
          };
        }
        if (ladder) {
          const {text, data: ladderData} = await ladderLintSection(
            params,
            markdown,
          );
          sections.push(text);
          data = {...ladderData, ...data};
        }
        return structuredResult(sections.join('\n\n'), data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

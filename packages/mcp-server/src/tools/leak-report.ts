/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {samplesSection} from '../run-samples.js';
import {boundEvidence, type BoundEvidence} from '../bound-evidence.js';
import {
  lockedRequestPath,
  requestSeries,
  type RequestLock,
} from '../request-locks.js';
import {
  appFamiliesFor,
  familyAnnotator,
  knownFamiliesLine,
  withKnownColumn,
} from '../app-families.js';
import {structuredResult} from '../structured.js';
import {sectionsParam, selectSections} from '../report-sections.js';
import {probeFindingLines, probeFindingsFor} from '../probe-findings.js';
import type {ProbeFinding} from '../probe-findings.js';
import {
  explainedTotals,
  familiesSection,
  familyCounts,
  loadFamilies,
  plainObjectTotals,
} from '../known-families.js';
import type {KnownFamily} from '../known-families.js';
import {
  exportsOwnerMap,
  objectShapeKey,
  ownerModuleOf,
  shapeFamiliesSection,
  topObjectShapeGrowth,
} from '../shape-families.js';
import type {ShapeOwner} from '../shape-families.js';
import {
  ladderSpanSeconds,
  resolveLadderInputs,
  describeSegmentSelection,
  segmentEachArg,
  settleNewDocumentNote,
  settleRungForSegment,
  retentionWindowCaveat,
} from '../run-manifest.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapNode} from '@memlab/core';
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {jsonFormatParam} from '../terse-output.js';
import memlabHeapAnalysis from '@memlab/heap-analysis';
const {getFullHeapFromFile} = memlabHeapAnalysis;
import {
  capReportSize,
  clampLabel,
  clampLabelTo,
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  pathsHeader,
  toolResult,
} from '../utils.js';
import {artifactLabel} from '../artifact-classes.js';
import {
  growthShape,
  ladderShape,
  lastDeltaCell,
  SHAPE_RULE,
  shapeCell,
} from '../ladder-shape.js';
import {linearFit} from './ladder-probe.js';
import {
  buildHistogram,
  computeSequenceTrends,
  COUNT_GROWER_MIN_R2,
  normalizeClassName,
  type CountGrower,
  type SequenceRow,
} from './sequence-analysis.js';
import {resolveRungs, withSnapshotAt} from '../snapshot-borrow.js';
import {classMapOf, readSidecarAsync} from '../snapshot-index.js';
import {resolveSnapshotPath} from './load-snapshot.js';
import {
  excludableFamilies,
  excludedFamilies,
  excludedSection,
  type ExcludedFamily,
} from '../excluded-families.js';
import {cachedDevReach} from './dev-artifacts.js';
import {getFirstNonFrameworkRetainer} from './detached-dom.js';
import {cohortOwners} from '../cohort-owners.js';
import type {OwnerKind} from '../cohort-owners.js';
import {
  formatProductionPath,
  DEV_SHORTEST_LABEL,
  shortestPathAvoidingDevEdges,
  shortestPathDevHop,
} from '../dev-edges.js';
import {
  DEV_ONLY_FOOTNOTE,
  devShareLine,
  devShareOf,
  GATED_FOOTNOTE,
  moduleProvenanceOf,
} from '../dev-modules.js';
import {makeProgressReporter} from '../progress.js';
import {
  noteRecord,
  recordLabel,
  recordOwnerLabel,
  isValueNamedType,
  recordPath,
  rowFingerprint,
  shortestPathItems,
} from '../session-record.js';
import {renderRoutes, routesFor} from '../specialist-routes.js';
import {
  notRunThisSession,
  steeringFromRoutes,
  steeringLine,
} from '../steering.js';
import {AUTO_COMPACT_NOTE, describedBefore} from '../heap-state.js';

// Nodes kept per candidate class for the retainer sample. Small on purpose: the
// question is "what shape of thing holds these", and a handful of instances
// answers it — walking thousands would cost more than the trend pass itself.
const MAX_SAMPLES_PER_CLASS = 8;
// Plain-object shapes listed under the `Object` row.
const SHAPE_FAMILY_ROWS = 5;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Instances per class the dev-MODULE provenance walk runs on.
 *
 * Its own budget, not shared with the retainer sample: the walk climbs up to
 * 12 path edges per node, and running it over a 300,000-member class would
 * cost more than the trend pass it annotates. Counting it against the
 * retainer window made the denominator vary per class, so the majority test
 * below compared against a number that was not the number sampled.
 */
const PROVENANCE_SAMPLES = 8;
const RETAINER_SAMPLES = 3;
/**
 * Newest instances per class the "Top retainer" vote tallies, the way
 * `memlab_cohort_owners` does. Three named a generic holder (`Object .map`)
 * where a few hundred name the collection that grew.
 */
const COHORT_SAMPLES = 200;
/** Wall clock for the whole cohort vote; a class past it votes over 3. */
const COHORT_BUDGET_MS = 15_000;

/** A bounded min-heap of the highest node ids seen, by node index. */
class NewestWindow {
  readonly ids: number[] = [];
  readonly idx: number[] = [];
  constructor(private readonly cap: number) {}
  push(id: number, index: number): void {
    const {ids, idx} = this;
    if (ids.length < this.cap) {
      ids.push(id);
      idx.push(index);
      for (let i = ids.length - 1; i > 0;) {
        const p = (i - 1) >> 1;
        if (ids[p] <= ids[i]) break;
        [ids[p], ids[i]] = [ids[i], ids[p]];
        [idx[p], idx[i]] = [idx[i], idx[p]];
        i = p;
      }
      return;
    }
    if (id <= ids[0]) return;
    ids[0] = id;
    idx[0] = index;
    for (let i = 0; ;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < ids.length && ids[l] < ids[m]) m = l;
      if (r < ids.length && ids[r] < ids[m]) m = r;
      if (m === i) break;
      [ids[m], ids[i]] = [ids[i], ids[m]];
      [idx[m], idx[i]] = [idx[i], idx[m]];
      i = m;
    }
  }
  /** Node indexes, newest first. */
  newestFirst(): number[] {
    return this.ids
      .map((id, i) => [id, this.idx[i]])
      .sort((a, b) => b[0] - a[0])
      .map(([, index]) => index);
  }
}

interface CohortVote {
  label: string;
  votes: number;
  of: number;
  kind: OwnerKind;
  populationLabel: string | null;
}

/**
 * Fields of a leak report record row that only exist with their data: the
 * owner vote over the newest instances (`cohort_owner`, its label through
 * `recordOwnerLabel`) and the per-rung instance counts (`counts`).
 */
export function recordRowExtras(
  vote: CohortVote | null,
  counts: readonly number[],
): {
  cohort_owner?: {
    label: string;
    votes: number;
    of: number;
    kind: string | null;
  };
  counts?: number[];
} {
  return {
    ...(vote != null
      ? {
          cohort_owner: {
            label: recordOwnerLabel(vote.label),
            votes: vote.votes,
            of: vote.of,
            kind: vote.kind,
          },
        }
      : {}),
    ...(counts.length > 0 ? {counts: [...counts]} : {}),
  };
}

// A class whose instances are overwhelmingly dev-root-retained is a measurement
// artifact in production terms, whatever its growth curve looks like. Matches
// the majority-not-any threshold intern_opportunities uses, for the same reason:
// a class can legitimately mix a few console-held instances with real data.
const DEV_ONLY_SHARE = 0.8;
// On a dev build, a row this dev-only is a dev-build artifact.
const DEV_ARTIFACT_SHARE = 0.95;

interface Evidence {
  total: number;
  devOnly: number;
  /**
   * Samples whose shortest path runs through a dev-only or flag-gated MODULE.
   *
   * A different check from `devOnly`, which counts instances retained through
   * a dev ROOT (a console handle, a Fast Refresh registry). A dev-only module
   * holding ordinary references passes that check completely —
   * `memlab_cache_analysis` added this test for exactly that reason, and
   * caught a 12.7 MB Map with it. That Map cost one sweep four separate
   * filings of the same browser-tools interop before anyone noticed it was not
   * the app.
   */
  devModule: number;
  gatedModule: number;
  /** How many instances the provenance walk was actually run on. */
  provSampled: number;
  devWhy: string | null;
  gatedWhy: string | null;
  // Only instances with a retainer path are sampled: the sample exists to be
  // walked upward, and a node with no path edge yields "(unknown)" every time.
  samples: IHeapNode[];
  // The newest traceable instances, kept as a min-heap-ish sorted window of the
  // highest node ids. V8 assigns heap-snapshot node ids monotonically as objects
  // are allocated, so the highest ids in a class ARE its most recently created
  // instances — which is the cohort the ladder's growth is made of. See
  // `growthSamples` below for why this, and not `samples`, drives the retainer
  // column.
  newest: IHeapNode[];
  /** The COHORT_SAMPLES newest traceable instances, for the owner vote. */
  cohort: NewestWindow;
  /** The cohort's owner vote, or null when the time budget ran out first. */
  cohortVote: CohortVote | null;
  // Largest traceable instance — what the follow-up retainer_trace should
  // target. `anyExample` is the fallback when nothing in the class is
  // traceable, so the report still names a node instead of nothing.
  example: IHeapNode | null;
  exampleRetained: number;
  anyExample: IHeapNode | null;
}

// Deliberately NOT a sum of retainedSize across the class: retained sizes
// overlap wherever instances nest, so summing them reports figures larger than
// the heap (measured: 5.9 GB of `Object` in a 200 MB heap). Net self-size delta
// across the ladder is additive and is the growth the report is about anyway.
/**
 * The class name to PRINT.
 *
 * Clamped, because for a `string`-typed row the class name IS the string's
 * content. Measured: one round of this tool wrote a 42,682,152-byte file
 * against a 6,440-byte median across the same 20-round sweep, entirely from
 * multi-megabyte string names reaching the parts of the report that did not
 * truncate.
 */
const DISPLAY_NAME_MAX = 60;

function displayName(row: {name: string; type: string}): string {
  return row.name.length > 0
    ? clampLabel(row.name, DISPLAY_NAME_MAX)
    : `(unnamed ${row.type})`;
}

/**
 * `displayName` for PROSE, where a class name is interpolated into a sentence.
 *
 * The table truncates its own cells; the suggestion trailers did not, and for a
 * string-typed row the "class name" IS the string's content. A single measured
 * `**Next:**` line carried a whole multi-line `Error: [ProxyState] …` value
 * including three full bundle URLs with query strings — several hundred tokens
 * of payload inside a line whose only job is to name the next tool to run. The
 * newline collapse matters as much as the length cap: an embedded newline also
 * breaks out of the markdown bullet it was sitting in.
 */
const PROSE_NAME_MAX = 60;

/**
 * Past this, a class name is not inlined into a copy-paste tool call at all.
 * A CLIPPED name still reads as pasteable and matches nothing.
 */
const PASTEABLE_NAME_MAX = 200;

/** Past this, a non-value class name in `structuredContent.rows` is clipped. */
const ROW_CLASS_MAX = 2000;

/**
 * A row's class in `structuredContent.rows`: as the table names it, but
 * whole. A value-named row (a string's content) is clipped at
 * `PASTEABLE_NAME_MAX`, any other past `ROW_CLASS_MAX`.
 */
export function rowClassName(row: {name: string; type: string}): string {
  if (row.name === '') return `(unnamed ${row.type})`;
  if (isValueNamedType(row.type)) {
    return clampLabel(row.name, PASTEABLE_NAME_MAX);
  }
  return row.name.length <= ROW_CLASS_MAX
    ? row.name
    : clampLabelTo(row.name, ROW_CLASS_MAX);
}

/** Rows of the "Count growth (all sizes)" section. */
export const COUNT_GROWTH_ROWS = 30;

/**
 * Classes whose COUNT grows linearly and that the size-ranked table above does
 * not list. A small-object leak (a few dozen bytes per instance) never ranks by
 * net bytes and can sit below the count floor, so this section has neither.
 */
export function countGrowthLines(
  growers: readonly CountGrower[],
  listed: ReadonlySet<string>,
  perCycle: boolean,
  includeArtifacts: boolean,
): string[] {
  const rows = growers.filter(
    g => !listed.has(g.key) && (includeArtifacts || g.artifact == null),
  );
  if (rows.length === 0) return [];
  const shown = rows.slice(0, COUNT_GROWTH_ROWS);
  const unit = perCycle ? 'cycle' : 'rung';
  return [
    '',
    '### Count growth (all sizes)',
    '',
    `_Classes not listed above whose instance count rises on a least-squares line (r² ≥ ${COUNT_GROWER_MIN_R2}, ≥ 1 per ${unit}, 3+ rungs), steepest first, with no count or byte floor: a leak of small objects ranks nowhere by bytes._`,
    '',
    markdownTable(
      ['Class', 'Count per rung', `Slope/${unit}`, 'r²', 'Net bytes'],
      shown.map(g => [
        `${displayName(g)} (${g.type})`,
        g.counts.map(c => formatNumber(c)).join(' · '),
        `+${g.slope.toFixed(2)}`,
        g.r2.toFixed(3),
        `${g.netSize >= 0 ? '+' : '−'}${formatBytes(Math.abs(g.netSize))}`,
      ]),
      new Set([2, 3, 4]),
    ),
    ...(rows.length > shown.length
      ? [
          '',
          `_… ${rows.length - shown.length} more linear count grower(s) not shown._`,
        ]
      : []),
  ];
}

/** Candidates the structured result names an example node of, strongest first. */
const TRACE_TARGETS_MAX = 5;

/** A leak candidate's largest traceable instance in the report's final rung. */
export interface TraceTarget {
  class: string;
  type: string;
  node_id: number;
  /** The rung file `node_id` belongs to. */
  snapshot: string;
}

/**
 * `HTMLDocument → InternalNode → [10] → … → <node>` when a native node's
 * shortest path reaches it from the document only through native nodes and
 * unnamed (slot) edges: Blink-internal state such as a loader's stream, with
 * no JS object a fix could change. Null for any path with a JS owner on it.
 */
export function documentSlotChain(node: IHeapNode): string | null {
  if (node.type !== 'native') return null;
  const hops: string[] = [];
  const seen = new Set<number>([node.id]);
  let cur: IHeapNode = node;
  for (let i = 0; i < 64 && cur.hasPathEdge; i++) {
    const edge = cur.pathEdge;
    if (edge == null) return null;
    const from: IHeapNode = edge.fromNode;
    if (seen.has(from.id)) return null;
    seen.add(from.id);
    const name = String(edge.name_or_index);
    const slot = /^\d+$/.test(name) || edge.type === 'element';
    if (!slot && edge.type !== 'internal' && edge.type !== 'hidden') {
      return null;
    }
    const via = slot ? `[${name}]` : `.${name}`;
    hops.unshift(
      cur === node
        ? `${via} ${clampLabel(node.name, 40)}`
        : `${clampLabel(cur.name, 24)}${via}`,
    );
    if (from.type === 'native' && /^HTMLDocument\b/.test(from.name)) {
      if (hops.length < 2) return null;
      const shown =
        hops.length > 4 ? [...hops.slice(0, 2), '…', ...hops.slice(-1)] : hops;
      return `HTMLDocument → ${shown.join(' → ')}`;
    }
    if (from.type !== 'native') return null;
    cur = from;
  }
  return null;
}

/**
 * The note over the document-slot rows. Only one instance's shortest path is
 * read, so it says that, not that nothing in JS holds the population.
 * `count` is every such row; `listed` is how many are shown under it.
 */
export function documentSlotNote(count: number, listed = count): string {
  return `⚠ **${count} growing native population(s) whose sampled instance's shortest path runs only through the document's internal slots** (no JS object on that path${listed < count ? `; the first ${listed} are listed` : ''}): likely Blink loader or stream state that a request left behind. Longer paths are not checked, so run \`memlab_retainer_trace\` on the node before concluding no JS object holds it; if none does, tie it to requests with a network trace of the round.`;
}

const keptInCompact = (l: string): boolean =>
  /^(#|\||\*\*|⚠|> ⚠)/.test(l.trim()) ||
  // A labelled verdict, `Verdict: **LEAK**`.
  /^[A-Z][\w ]{0,40}: \*\*/.test(l.trim()) ||
  // A finding bullet carries a bold value; an explanatory one does not.
  (/^- /.test(l.trim()) && l.includes('**')) ||
  l.trim() === '';

/**
 * The compact report's lines: headings, tables, verdicts and finding bullets.
 * A heading goes when nothing but headings is left in its section, up to the
 * next heading at its level or above, and a line that introduces a list it
 * lost says where the list is, instead of ending in a colon.
 */
export function compactReportLines(src: readonly string[]): string[] {
  const keep = src.map(keptInCompact);
  const level = (l: string): number =>
    /^(#{1,6}) /.exec(l.trim())?.[1].length ?? 0;
  const blockAfter = (from: number): number[] => {
    const out: number[] = [];
    for (let k = from; k < src.length && src[k].trim() !== ''; k++) {
      out.push(k);
    }
    return out;
  };
  const sectionKeepsContent = (i: number): boolean => {
    const own = level(src[i]);
    for (let k = i + 1; k < src.length; k++) {
      const h = level(src[k]);
      if (h > 0 && h <= own) return false;
      if (h === 0 && keep[k] && src[k].trim() !== '') return true;
    }
    return false;
  };
  const out: string[] = [];
  for (let i = 0; i < src.length; i++) {
    if (!keep[i]) continue;
    const line = src[i];
    if (level(line) > 0) {
      if (!sectionKeepsContent(i)) continue;
    } else if (/:\s*$/.test(line)) {
      const block = blockAfter(i + 1);
      if (block.length > 0 && !block.some(k => keep[k])) {
        out.push(line.replace(/:\s*$/, ' (`compact: false` lists them).'));
        continue;
      }
    }
    out.push(line);
  }
  return out;
}

/** `rows` with the ones `kinds` calls a leak candidate first, stably. */
export function candidatesFirst<T extends {key: string}>(
  rows: T[],
  kinds: ReadonlyMap<string, string>,
): T[] {
  return rows.sort(
    (a, b) =>
      Number(kinds.get(b.key) === 'leak_candidate') -
      Number(kinds.get(a.key) === 'leak_candidate'),
  );
}

/**
 * A row's class name as a tool argument: the raw name, quoted; for a name too
 * long to inline, or none at all (an unnamed array), a placeholder that says
 * where to read it, since `""` matches nothing.
 */
export function classNameArg(
  row: {name: string; type: string},
  exampleId: number,
): string {
  const raw = row.name;
  if (raw !== '' && raw.length <= PASTEABLE_NAME_MAX)
    return JSON.stringify(raw);
  return raw === ''
    ? `"<${proseName(row)} has no class name to pass; name the population from memlab_get_node({node_id: ${exampleId}})>"`
    : `"<the ${formatNumber(raw.length)}-char class name — too long to inline; read it with memlab_get_node({node_id: ${exampleId}})>"`;
}

function proseName(row: {name: string; type: string}): string {
  const flat = displayName(row).replace(/\s+/g, ' ').trim();
  return flat.length > PROSE_NAME_MAX
    ? `${flat.slice(0, PROSE_NAME_MAX - 1)}…`
    : flat;
}

/**
 * The idle control round sitting next to this one, if a sweep left one there.
 *
 * A sweep drives an idle control round once and names it for what it is
 * (`r239-idle`, `idle-control`, …). Finding it automatically is the difference
 * between the floor being subtracted on every round and it being subtracted on
 * the rounds someone remembered — measured, that was none of twenty.
 *
 * Deliberately conservative: only a SIBLING directory, only one whose name
 * contains "idle" and that has a run.json, and only once its round has
 * finished. More than one such directory, finished or not, is refused rather
 * than guessed, since picking the wrong control silently changes every rate
 * in the table.
 */
export function findIdleSibling(runDir: string): string | null {
  const self = path.resolve(runDir.replace(/\/$/, ''));
  const parent = path.dirname(self);
  if (parent === self) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(parent);
  } catch {
    return null;
  }
  // A TOKEN, not a substring, and a directory. `/idle/i` also matches
  // `idle-notes`, and a single such sibling holding a run.json would silently
  // become the floor every row is ranked against — the exact corruption the
  // docstring above warns about.
  const hits = entries
    .filter(e => /(^|[-_.])idle([-_.]|$)/i.test(e))
    .map(e => path.join(parent, e))
    .filter(p => {
      if (p === self) return false;
      try {
        return (
          fs.statSync(p).isDirectory() &&
          fs.existsSync(path.join(p, 'run.json'))
        );
      } catch {
        return false;
      }
    });
  return hits.length === 1 && roundFinished(hits[0]) ? hits[0] : null;
}

/**
 * The round wrote its `round.done` marker and did not fail. A round still
 * running has a run.json but no marker yet, and its floor covers only the
 * cycles it has driven so far.
 */
function roundFinished(dir: string): boolean {
  try {
    const done = JSON.parse(
      fs.readFileSync(path.join(dir, 'round.done'), 'utf8'),
    ) as {status?: unknown};
    return done?.status !== 'FAILED';
  } catch {
    return false;
  }
}

/** run.json `environment.dev_build` of a round directory, when it says. */
function devBuildOf(runDir: string): boolean | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'))
      ?.environment?.dev_build;
    return typeof v === 'boolean' ? v : null;
  } catch {
    return null;
  }
}

/**
 * A warning when the idle control ran another build than the round: a
 * prod-like control has none of a dev build's polling (hot reload, DEV-only
 * requests) or dev-only populations, so it is no floor for them; a dev
 * control's floor holds them, so it is too high for a prod-like round.
 */
export function controlBuildMismatch(
  runDir: string,
  controlDir: string,
): string | null {
  const round = devBuildOf(runDir);
  const control = devBuildOf(controlDir);
  if (round == null || control == null || round === control) return null;
  const name = (b: boolean) => (b ? 'a dev build' : 'a prod-like build');
  return (
    `⚠ The idle control \`${path.basename(controlDir.replace(/\/$/, ''))}\` ran ${name(control)} and this round ${name(round)}, ` +
    (round
      ? 'so what only the dev build does has no floor in it, and rates above the control overstate this round. '
      : "so its floor includes the dev build's own polling, and rates above the control understate this round: a leak below that floor is hidden. ") +
    'Drive an idle control on the same build.'
  );
}

const EXTERNAL_STRING_KEY = 'native::system / ExternalStringData';

const SCRIPT_PREFIX = 'system / Script';

function isScript(node: IHeapNode): boolean {
  return node.name.startsWith(SCRIPT_PREFIX);
}

/** A script's URL or name: V8 names the node `system / Script / <name>`. */
function scriptName(script: IHeapNode): string | null {
  const name = script.name.slice(SCRIPT_PREFIX.length).replace(/^ \/ /, '');
  return name !== '' ? name : null;
}

/** The script whose source `data` (an ExternalStringData) is, if any. */
function scriptOfSourceData(data: IHeapNode): IHeapNode | null {
  for (const holder of data.referrers) {
    const str = holder.fromNode;
    if (!str.type.includes('string')) continue;
    for (const e of str.referrers) {
      if (isScript(e.fromNode) && String(e.name_or_index) === 'source') {
        return e.fromNode;
      }
    }
  }
  return null;
}

/** External string bytes in the final rung, and how much is script source. */
interface ExternalStrings {
  bytes: number;
  scriptBytes: number;
  /** The newest script sources: [script name, bytes], highest id first. */
  newestScripts: Array<{id: number; name: string; bytes: number}>;
  /**
   * Script name -> the Script nodes whose source is one of these external
   * strings. Two of them is the bundle's source held twice; two Script nodes
   * of one name that share a source (V8 bookkeeping) are not.
   */
  sourceScripts: Map<string, Set<number>>;
}

function noteExternalString(acc: ExternalStrings, node: IHeapNode): void {
  acc.bytes += node.self_size;
  const script = scriptOfSourceData(node);
  if (script == null) return;
  acc.scriptBytes += node.self_size;
  const name = scriptName(script) ?? `@${script.id}`;
  const ids = acc.sourceScripts.get(name) ?? new Set<number>();
  ids.add(script.id);
  acc.sourceScripts.set(name, ids);
  acc.newestScripts.push({id: node.id, name, bytes: node.self_size});
  acc.newestScripts.sort((a, b) => b.id - a.id);
  if (acc.newestScripts.length > 3) acc.newestScripts.pop();
}

/**
 * Verdict kinds whose hint says the row is not a leak: the closing "Next"
 * call skips them, or it sends the reader to trace a row the table disowned.
 */
const DISOWNED_KINDS = new Set([
  'code_loaded',
  'drained',
  'absent_at_settle',
  'idle_floor',
  'below_idle_floor',
  'dev_artifact',
  'dev_only',
]);

/**
 * The verdict for ExternalStringData growth that is mostly script source:
 * code loaded the first time a surface opened, not a leak, unless one script
 * name is loaded more than once (the same bundle twice). Null when script
 * source is under 80% of the class's bytes.
 */
function codeLoaded(acc: ExternalStrings): string | null {
  if (acc.bytes === 0 || acc.scriptBytes < 0.8 * acc.bytes) return null;
  const dup = [...acc.sourceScripts]
    .map(([name, ids]): [string, number] => [name, ids.size])
    .find(([, count]) => count > 1);
  // A bundle URL's query (`?…&sourcemaps=1`) is the same on every script;
  // its path's last segment is what tells them apart.
  const short = (n: string) => {
    const tail = n.split('?')[0].split('/').filter(Boolean).pop() ?? n;
    return tail.length > 40 ? '…' + tail.slice(-39) : tail;
  };
  if (dup != null) {
    return `📦 code loaded, but ${short(dup[0])} is loaded ${dup[1]} times — bundle DUPLICATION`;
  }
  return (
    `📦 CODE LOADED — ${Math.round((100 * acc.scriptBytes) / acc.bytes)}% of its bytes are script source` +
    ` (newest: ${[...new Set(acc.newestScripts.map(x => short(x.name)))].join(', ')}), not a leak`
  );
}

/**
 * The row's `retainer_path` for its record: the shortest path from a GC root
 * to one of the class's newest instances, the node the report sends a
 * follow-up retainer trace to. Records only when there is a path.
 */
function retainerPathField(node: IHeapNode | null): {
  retainer_path?: unknown;
  retainer_path_elided?: number;
} {
  if (node == null || !node.hasPathEdge) return {};
  const {path: hops, elided} = recordPath(shortestPathItems(node));
  return {
    retainer_path: hops,
    ...(elided > 0 ? {retainer_path_elided: elided} : {}),
  };
}

function modalRetainer(nodes: readonly IHeapNode[]): {
  label: string;
  votes: number;
  of: number;
} {
  const counts = new Map<string, number>();
  let considered = 0;
  for (const node of nodes.slice(0, RETAINER_SAMPLES)) {
    considered++;
    const label = getFirstNonFrameworkRetainer(node);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  let best = '(unknown)';
  let bestCount = 0;
  for (const [label, c] of counts) {
    if (c > bestCount) {
      best = label;
      bestCount = c;
    }
  }
  return {label: best, votes: bestCount, of: considered};
}

/**
 * The retainer to report for a GROWING class.
 *
 * This used to vote over instances sampled from the class's whole final
 * population, which answers the wrong question: it reports whoever holds the
 * MOST instances, not whoever holds the NEW ones. Those differ exactly when a
 * large static collection coexists with a small accumulating one — which is the
 * common case, and the case the report exists to diagnose.
 *
 * Measured failure this fixes: across three separate rounds the `Set` class was
 * growing by ~2,000 instances and the column named `CometStyleXSheet
 * .externalRules`, a collection that a per-rung trend pass shows is FLAT at
 * 9,356 entries at every rung. It contributed none of the growth; it was simply
 * the largest static Set population in the heap, so it won every vote. A reader
 * who trusts the column chases a collection that is not moving.
 *
 * The growth cohort is approximated by node id: V8 assigns heap-snapshot ids
 * monotonically as objects are allocated, so the highest-id instances of a class
 * are its newest. That is a heuristic — ids are not a timestamp and a class can
 * churn — so when the two cohorts disagree the report says so rather than
 * silently preferring one.
 */
function growthRetainer(ev: Evidence): {
  label: string;
  votes: number;
  of: number;
  populationLabel: string | null;
  kind?: OwnerKind;
} {
  if (ev.cohortVote != null) return ev.cohortVote;
  const growth = modalRetainer(ev.newest);
  const population = modalRetainer(ev.samples);
  return {
    ...growth,
    populationLabel:
      growth.label !== population.label && population.label !== '(unknown)'
        ? population.label
        : null,
  };
}

/**
 * Ratios that land on a whole number, and what they mean.
 *
 * Turning a delta into a mechanism is usually one division. The breakthrough on
 * one investigation was noticing that a population grew by 19 rows per cycle on
 * an account with exactly 19 chats: the leaked unit was one whole chat list, so
 * the cost scaled with the USER'S data rather than with elapsed time — a
 * different severity and a different fix from "grows over time". That division
 * was done by eye, and only because someone happened to know the chat count.
 *
 * `tolerance` is an ABSOLUTE distance from the nearest integer, and has to be:
 * scaling it by the ratio makes every large ratio trivially "integer", which is
 * the difference between a signal and noise dressed as one. Measured against a
 * real 3-rung ladder with a 2%-of-ratio tolerance, EVERY candidate row reported
 * a clean whole number — `16,825 / 50 = 336.5` was announced as "337 per cycle"
 * because 0.5 is comfortably inside 2% of 337. With an absolute 0.02 the same
 * row is correctly rejected and only a ratio that really does land on an
 * integer survives.
 */
/**
 * Whether a growing row may be read as "a whole number per unit of content".
 * Not when the class is held mostly through dev/automation roots or reached
 * through a dev-only module (`dev`), nor when more of its instances are held
 * only through dev roots than the ratio's 2% tolerance absorbs (`partly-dev`):
 * the dev-only count is the last rung's, not the growth's, so subtracting it
 * produced ratios of its own on a real round. On a dev build, Fast Refresh
 * bookkeeping grew by exactly one per rendered message.
 */
/**
 * The whole-number-per-unit section: the ratio rows, else (content given by
 * the caller or read from the run alike) what was left out, so an empty
 * section never hides an exclusion.
 */
export function contentRatioLines(
  hits: readonly string[],
  leftOutLine: string | null,
): string[] {
  if (hits.length === 0) return leftOutLine != null ? ['', leftOutLine] : [];
  return [
    '',
    '### Growth that lands on a whole number per unit of content',
    '',
    ...hits,
    ...(leftOutLine != null ? ['', leftOutLine] : []),
    '',
    '_A clean integer ratio names the leaked UNIT, which a total cannot. It also changes the severity: ' +
      'a population that scales with the content the user already has grows with their data, not merely ' +
      'with how long they keep the tab open. Confirm by re-driving against an account with a different ' +
      'content count — the ratio should hold and the absolute number should not._',
  ];
}

/**
 * The end of the "content counts" line: a clean result is claimed only for
 * the classes the ratios tested, not for those left out of them.
 */
export function contentCountsEnd(hits: number, leftOut: number): string {
  if (hits > 0) return '._';
  return leftOut > 0
    ? '; no growing class outside those left out below grew by a whole number per unit of them._'
    : '; no growing class grew by a whole number per unit of them._';
}

export function contentRatioExclusion(
  netCount: number,
  ev: {total: number; devOnly: number} | undefined,
  devRootsFound: boolean,
  /** The row's verdict is "reached only through a dev-only module". */
  devModuleDriven = false,
): 'dev' | 'partly-dev' | null {
  if (devModuleDriven) return 'dev';
  if (ev == null || !devRootsFound) return null;
  const devShare = ev.total > 0 ? ev.devOnly / ev.total : 0;
  if (devShare >= DEV_ONLY_SHARE) return 'dev';
  if (ev.devOnly > Math.max(0, netCount) * 0.02) return 'partly-dev';
  return null;
}

export function integerRatios(
  netCount: number,
  content: Record<string, number>,
  tolerance = 0.02,
): Array<{key: string; per: number}> {
  const out: Array<{key: string; per: number}> = [];
  for (const [key, count] of Object.entries(content)) {
    if (!Number.isFinite(count) || count <= 0) continue;
    const ratio = netCount / count;
    if (ratio < 1) continue;
    const nearest = Math.round(ratio);
    if (nearest >= 1 && Math.abs(ratio - nearest) <= tolerance) {
      out.push({key, per: nearest});
    }
  }
  return out;
}

/**
 * Growing rows that move together by one unit: each member's net delta is a
 * whole multiple of the base row's, and so is every per-step delta.
 *
 * One leaked object graph shows up as several rows: a detached `<div>`, the
 * listener that holds it and the closure scope that holds the listener each
 * grow by one per leak. Read separately they look like three findings.
 *
 * `tolerance` is absolute on the net ratio, for the reason `integerRatios`
 * gives. A small base makes every row a multiple of it, so `minUnit` drops
 * rows that grew by less than that across the ladder. A base must also grow
 * on two steps: rows that all jumped once at first mount and then stayed flat
 * match each other trivially and are not a leak.
 */
export function growthUnits<R extends {counts: number[]; netCount: number}>(
  rows: ReadonlyArray<R>,
  {minUnit = 10, maxMultiple = 20, tolerance = 0.02} = {},
): Array<{base: R; members: Array<{row: R; multiple: number}>}> {
  const eligible = rows
    .filter(r => r.netCount >= minUnit)
    .sort((a, b) => a.netCount - b.netCount);
  const steps = (eligible[0]?.counts.length ?? 1) - 1;
  const taken = new Set<R>();
  const out: Array<{base: R; members: Array<{row: R; multiple: number}>}> = [];
  for (const base of eligible) {
    if (taken.has(base) || growingSteps(base) < Math.min(2, steps)) continue;
    const members = [{row: base, multiple: 1}];
    for (const r of eligible) {
      if (r === base || taken.has(r) || r.netCount < base.netCount) continue;
      const ratio = r.netCount / base.netCount;
      const k = Math.round(ratio);
      if (k > maxMultiple || Math.abs(ratio - k) > tolerance) continue;
      if (stepsScale(base.counts, r.counts, k)) {
        members.push({row: r, multiple: k});
      }
    }
    if (members.length < 2) continue;
    for (const m of members) taken.add(m.row);
    out.push({base, members});
  }
  return out;
}

function growingSteps(row: {counts: number[]; netCount: number}): number {
  const floor = Math.max(1, 0.05 * row.netCount);
  let n = 0;
  for (let i = 1; i < row.counts.length; i++) {
    if (row.counts[i] - row.counts[i - 1] >= floor) n++;
  }
  return n;
}

function stepsScale(base: number[], other: number[], k: number): boolean {
  if (base.length !== other.length) return false;
  for (let i = 1; i < base.length; i++) {
    const want = k * (base[i] - base[i - 1]);
    const got = other[i] - other[i - 1];
    if (Math.abs(got - want) > Math.max(2, 0.1 * Math.abs(want))) return false;
  }
  return true;
}

/** Per-cycle (or per-rung) rate of the first and the last ladder step. */
function stepRates(
  counts: number[],
  axis: number[] | null,
): {first: number; last: number} | null {
  if (counts.length < 3) return null;
  const x = (i: number) => axis?.[i] ?? i;
  const n = counts.length - 1;
  const first = (counts[1] - counts[0]) / Math.max(x(1) - x(0), 1e-9);
  const last = (counts[n] - counts[n - 1]) / Math.max(x(n) - x(n - 1), 1e-9);
  return {first, last};
}

/**
 * The last step added under 20% of what the first did, and the steps between
 * were not a steady post-mount rate: STEP+LINEAR also has a small last step,
 * and it is a leak.
 */
function saturates(counts: number[], axis: number[] | null): boolean {
  const r = stepRates(counts, axis);
  if (
    r == null ||
    r.first <= 0 ||
    r.last >= 0.2 * r.first ||
    ladderShape(counts, axis) === 'STEP+LINEAR'
  ) {
    return false;
  }
  // Warm-up slows at EVERY step. A steady rate that only drops on the last
  // step is a leak whose final rung happened to be quiet, not saturation.
  const x = (i: number) => axis?.[i] ?? i;
  const rates = counts
    .slice(1)
    .map((c, i) => (c - counts[i]) / Math.max(x(i + 1) - x(i), 1e-9));
  return rates.every((v, i) => i === 0 || v < 0.8 * rates[i - 1]);
}

/**
 * Nearly all of the growth in one step, and the rest of the ladder adding less
 * than `minGrowth`: a one-time allocation (first mount, a lazy chunk, a cache
 * filled once), not a rate. The SATURATING rule misses it whenever the big
 * step is not the first or a later step is a little larger than the one before
 * it: one production-like round reported three such classes as LEAK
 * candidates, with +1/+104/+3, +290/+3/+9 and +167/+23/+7 per step.
 */
export function oneTimeStep(
  counts: number[],
  minGrowth: number,
): {step: number; share: number; rest: number} | null {
  if (counts.length < 3) return null;
  const net = counts[counts.length - 1] - counts[0];
  if (net <= 0) return null;
  let step = 1;
  for (let i = 2; i < counts.length; i++) {
    if (counts[i] - counts[i - 1] > counts[step] - counts[step - 1]) step = i;
  }
  const jump = counts[step] - counts[step - 1];
  const rest = net - jump;
  return jump >= 0.8 * net && rest < minGrowth
    ? {step, share: jump / net, rest}
    : null;
}

function lastStepShare(counts: number[], axis: number[] | null): string {
  const r = stepRates(counts, axis);
  return r == null || r.first <= 0
    ? '?'
    : Math.round((100 * r.last) / r.first).toString();
}

/**
 * ` (STEP+LINEAR, post-step +x/cycle)` when the first rung-to-rung jump is a
 * mount and the rest grows linearly: the post-step slope is the leak rate, and
 * the overall Δ/cycle overstates it.
 */
function postStepNote(counts: number[], axis: number[] | null): string {
  if (counts.length < 4 || ladderShape(counts, axis) !== 'STEP+LINEAR') {
    return '';
  }
  const xs = counts.map((_, i) => axis?.[i] ?? i).slice(1);
  const fit = linearFit(xs, counts.slice(1));
  return ` (STEP+LINEAR, post-step ${fit.slope >= 0 ? '+' : ''}${fit.slope.toFixed(2)}/${axis != null ? 'cycle' : 'rung'})`;
}

export function registerLeakReport(server: McpServer): void {
  server.tool(
    'memlab_leak_report',
    'One-call leak triage across an ORDERED ladder of >=2 heap snapshots: runs the growth-trend pass, then gathers per-class EVIDENCE from the final snapshot and returns a single table — class, per-rung counts, Δ and Δ/cycle, how much of it is dev/automation-retained, the dominant retainer, and a verdict hint. ' +
      'Exists because the trend pass alone cannot tell a leak from an artifact: every hunt then ran memlab_dev_artifacts and a retainer trace by hand on each grower and joined the three outputs mentally, which is the step that gets skipped right before something is reported as a production leak. Composes memlab_sequence_analysis with memlab_dev_artifacts and a retainer sample; costs one extra snapshot load (the last rung) on top of the ladder pass. ' +
      "When `run_dir` names a round that captured a SETTLE rung, every row also carries how much of its growth survived idle + GC, and a class that DRAINS is labelled backlog rather than a leak candidate — without that column the default table is mostly backlog (measured: one sweep's settle rungs retired 92,452 objects and 26.3 MB the ladder had called leaks). A round with no settle rung is stamped UNSETTLED. " +
      'The verdict column is a HINT, not a conclusion — confirm a candidate with memlab_retainer_trace on the example node before calling it a leak. ' +
      'Rows whose growth is equal, or a whole multiple, at every step are grouped as one unit under the table: a detached subtree, its listener and its scope usually grow together, and one trace covers the group. ' +
      "The retainer column votes over the class's NEWEST instances (highest node ids = the growth cohort), NOT over its whole population: voting over the population names whoever holds the most instances, which is a large STATIC collection whenever one exists and is not what grew. Rows where the two disagree are listed under the table. Paths may be local, manifold:// URLs, or bare filenames.",
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's output directory (the one holding run.json and snapshots/). PREFERRED over `paths`: the rung paths and the exact cycles driven are read from run.json, so the per-cycle axis is measured rather than assumed. Rungs are placed on a schedule, so a real ladder is unevenly spaced (e.g. 0/200/375/450).",
        ),
      segment: segmentEachArg(),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Ordered list of >=2 snapshot paths (oldest first): local absolute paths, manifold:// URLs, or bare snapshot filenames. A single ["ladder:<name>"] entry expands to a ladder saved with memlab_ladder. Ignored when `run_dir` is given.',
        ),
      // Accepts a total OR a per-rung axis. memlab_ladder_probe, which is the
      // tool called immediately before or after this one on the same ladder,
      // spells the per-rung form `cycles_per_rung` and also accepts `cycles`,
      // so passing `[0, 1000, 2000, 3000]` here is the natural mistake and used
      // to hard-fail with "Expected number, received array".
      cycles: z
        .union([z.number(), z.array(z.number())])
        .optional()
        .describe(
          'Interaction cycles driven between the FIRST and LAST snapshot. When provided, a "Δ/cycle" column is reported — a per-cycle rate is what says whether growth scales with interaction, which a total cannot. An ARRAY is also accepted and read as the per-rung cumulative axis (e.g. [0, 1000, 2000, 3000]), same as `cycles_per_rung` elsewhere. Prefer `run_dir`, which reads the exact axis from run.json.',
        ),
      content: z
        .record(z.number())
        .optional()
        .describe(
          'Counts of the CONTENT the driven surface contains — e.g. {"chats": 19, "messages": 40}. Read from run.json `environment.content` when `run_dir` is given and this is not. When given, each grower\'s net delta is also divided by these, and any ratio landing on a whole number is called out. This is what turns a number into a mechanism: a class growing by exactly one unit per chat is leaking a whole chat list per cycle, and scales with the user\'s data rather than with time.',
        ),
      limit: z
        .number()
        .optional()
        .default(10)
        .describe(
          'Maximum number of growing classes to gather evidence for (default 10).',
        ),
      min_growth_count: z
        .number()
        .optional()
        .default(50)
        .describe(
          'Only consider classes whose net instance-count growth is at least this (default 50).',
        ),
      monotonic_only: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Only consider classes that grew at EVERY step (default false: grew-net classes are included and flagged as noisy).',
        ),
      families: z
        .string()
        .optional()
        .describe(
          'Path to a known-families JSON file (`{"families": [{id, label, shapes: [[prop, ...]], status?, finding?, retainer?}]}`). Each family is counted per rung from the rung sidecars (plain objects having all the props of one of its shapes, so it matches on minified builds and loads no graph), and the report opens with a "Known families" table and how many new plain objects they leave unexplained. A family with `kind` ("dev_only" or "bounded_window") and a `locator` (a stable key such as `Profiler.seen`, the form `helpers.stableKey` prints) is subtracted instead: what its root retains comes out of every rung before rates are computed, and the report says how much. Defaults to run.json `families_file` when `run_dir` is given, else to the `MEMLAB_FAMILIES_DIR` file whose `app.match.global` regex matches a rung\'s global object name. Families with `keys` (regexes) and a `verdict` add a `Known family` column (`known: <label>, <verdict>`) to the rows they match.',
        ),
      include_artifacts: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Include classes that are known measurement artifacts (CDP inspector retention, V8 JIT warmup, Blink a11y caches, captured Error stacks). Default false: they are counted in a one-line summary instead of consuming evidence slots, since none of them is an app leak.',
        ),
      baseline_run_dir: z
        .string()
        .optional()
        .describe(
          'An IDLE control round — the same app, driven by nothing. Its per-class per-cycle rate becomes a FLOOR: each row gets an "Above idle floor?" column and the table is ranked by EXCESS over idle rather than by absolute rate. Measured on one app, `system / Map` +2.83/cyc, `Array` +2.08, `system / Context / scope` +2.06, `(object elements)` +1.40 and `(enum cache)` +0.94 grow with ZERO interaction, and every driven round then listed those same classes as leak candidates. Only the first and last rung of the control are read (2 loads).',
        ),
      auto_baseline: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'With no explicit `baseline_run_dir`, look for a sibling run directory of `run_dir` whose name contains "idle" and whose round has finished (its `round.done` marker, not FAILED), and use it as the control. A sweep names its idle round that way by convention, so the floor is subtracted without anyone remembering to ask. Set false to disable the search.',
        ),
      compact: z
        .boolean()
        .optional()
        .describe(
          'Headings, tables and bold verdict lines only — every explanatory paragraph and bullet dropped. Default: false on the first report for a run (or set of rungs) in this session, true on a repeat call (said in the output).',
        ),
      include_settle: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'When `run_dir` names a round that captured a settle rung, read it and add a `settled` column: how many instances of each growing class survived idle + GC. A class that DRAINS is in-flight backlog, not a leak, and its verdict hint is downgraded accordingly. Measured across one sweep, the settle rung retired 92,452 objects and 26.3 MB that the ladder alone reported as leaks. Costs one extra rung load; set false to skip it.',
        ),
      max_file_size_mb: z
        .number()
        .optional()
        .describe(
          'Per-file size ceiling in MB, matching memlab_load_snapshot / memlab_sequence_analysis defaults. Snapshots are loaded one at a time and dropped before the next.',
        ),
      sections: sectionsParam(),
      format: jsonFormatParam,
    },
    async (
      {
        run_dir,
        segment,
        paths,
        cycles,
        content,
        limit,
        min_growth_count,
        monotonic_only,
        include_artifacts,
        families,
        baseline_run_dir,
        auto_baseline,
        include_settle,
        compact,
        max_file_size_mb,
        format,
        sections,
      },
      extra,
    ) => {
      // JSON output is for a program, which wants every section.
      const cut = (text: string): string =>
        format === 'json' ? text : selectSections(text, sections);
      try {
        // Read the ladder + cycle axis from run.json when given; see
        // ../run-manifest.ts for why an assumed-even axis is unsafe.
        const cyclesArray = Array.isArray(cycles) ? cycles : undefined;
        const cyclesTotal = Array.isArray(cycles)
          ? cycles.length > 1
            ? cycles[cycles.length - 1] - cycles[0]
            : undefined
          : cycles;
        const inputs = resolveLadderInputs({
          run_dir,
          segment,
          paths,
          cycles: cyclesTotal,
          cycles_per_rung: cyclesArray,
        });
        paths = inputs.paths;
        cycles = inputs.cycles;
        // A round that stopped on a RUNAWAY has one rung and an early
        // snapshot; its samples are the finding, so report them rather than
        // refusing for want of a ladder.
        if (run_dir != null && paths.length < 2) {
          const between = samplesSection(
            run_dir,
            inputs.manifest?.runaway ?? null,
          );
          if (between != null) {
            return toolResult(
              [
                `## Leak report (${paths.length} rung)`,
                '',
                'Too few rungs for a ladder. The samples taken between rungs are below. After a RUNAWAY, load the early `runaway_t<sec>.heapsnapshot` in the run directory with `memlab_load_snapshot`.',
                '',
                ...between,
              ].join('\n'),
            );
          }
        }
        const ladderAxis = inputs.cyclesPerRung ?? null;
        // The runner measures the account it drove; asking the caller to
        // copy those counts back in meant they were almost never passed.
        const contentFromRun =
          content == null && inputs.manifest?.content != null;
        if (contentFromRun) content = inputs.manifest?.content ?? undefined;
        const ladderSpanS =
          inputs.spanSeconds ?? ladderSpanSeconds(inputs.manifest);
        // A bare ladder has no run.json: detect the app from its rungs.
        const detected =
          families == null && inputs.manifest?.familiesFile == null
            ? await appFamiliesFor({paths})
            : null;
        const familiesFile =
          families ?? inputs.manifest?.familiesFile ?? detected?.file ?? null;
        let knownFamilies: KnownFamily[] = [];
        let familiesError: string | null = null;
        if (familiesFile != null) {
          try {
            knownFamilies = loadFamilies(familiesFile);
          } catch (err: unknown) {
            familiesError = err instanceof Error ? err.message : String(err);
          }
        }
        const excludable = excludableFamilies(knownFamilies);
        const excluded: ExcludedFamily[][] = [];
        const progress = makeProgressReporter(extra, 'leak_report');
        const settleToPrewarm =
          include_settle !== false && inputs.manifest != null
            ? settleRungForSegment(
                inputs.manifest,
                inputs.segment,
                inputs.segmentCount,
              ).path
            : null;
        const {steps, rows, cachedRungs, countGrowers} =
          await computeSequenceTrends(paths, {
            xs: ladderAxis,
            alsoPrewarm:
              settleToPrewarm != null && fs.existsSync(settleToPrewarm)
                ? [settleToPrewarm]
                : [],
            minGrowthCount: min_growth_count,
            monotonicOnly: monotonic_only,
            maxFileSizeMB: max_file_size_mb,
            toolName: 'memlab_leak_report',
            progress,
            adjust:
              excludable.length > 0
                ? async rungs => {
                    for (const [i, st] of rungs.entries()) {
                      progress.phase(
                        i + 1,
                        rungs.length,
                        `subtracting registered families: ${st.label}`,
                      );
                      const ex = await withSnapshotAt(st.localPath, snap =>
                        excludedFamilies(
                          snap,
                          excludable,
                          node =>
                            `${node.type}::${normalizeClassName(node.name)}`,
                        ),
                      );
                      excluded.push(ex);
                      for (const fam of ex) {
                        st.totalSize -= fam.bytes;
                        st.nodeCount -= fam.nodes;
                        for (const [k, c] of fam.byClass) {
                          const h = st.hist.get(k);
                          if (h == null) continue;
                          h.count = Math.max(0, h.count - c.count);
                          h.selfSize = Math.max(0, h.selfSize - c.selfSize);
                        }
                      }
                    }
                  }
                : undefined,
          });

        const n = steps.length;
        const artifactRows = rows.filter(r => r.artifact != null);
        const candidates: SequenceRow[] = (
          include_artifacts ? rows : rows.filter(r => r.artifact == null)
        ).slice(0, limit);

        const heapNet = steps[n - 1].totalSize - steps[0].totalSize;
        // Where the dev-share headline goes once it is known: under the
        // heap line, above everything else.
        const DEV_SHARE_AT = 3;
        const lines: string[] = [
          `## Leak report (${n} snapshots)`,
          '',
          `Heap self-size ${heapNet >= 0 ? 'grew' : 'shrank'} by ${formatBytes(Math.abs(heapNet))} across the ladder (${formatNumber(steps[0].nodeCount)} → ${formatNumber(steps[n - 1].nodeCount)} nodes).`,
          '',
        ];
        const segmentNote = describeSegmentSelection(
          inputs.segment,
          inputs.manifest,
        );
        if (segmentNote != null) lines.push(segmentNote, '');
        const between =
          run_dir != null
            ? samplesSection(run_dir, inputs.manifest?.runaway ?? null)
            : null;
        if (between != null) lines.push(...between);
        if (excluded.length > 0) {
          lines.push(
            ...excludedSection(
              excluded,
              steps.map(st => st.label),
            ),
          );
        }
        if (familiesError != null) {
          lines.push(
            `> ⚠️ Known families not read from ${familiesFile}: ${familiesError}`,
            '',
          );
        }
        const shapeFamilies = knownFamilies.filter(f => f.shapes.length > 0);
        if (familiesFile != null && shapeFamilies.length > 0) {
          try {
            const rungPaths = steps.map(st => st.localPath);
            const rows = await familyCounts(rungPaths, shapeFamilies);
            if (rows.length > 0) {
              lines.push(
                ...familiesSection(
                  familiesFile,
                  rows,
                  await plainObjectTotals(rungPaths),
                  typeof cycles === 'number' ? cycles : undefined,
                  await explainedTotals(rungPaths, shapeFamilies),
                ),
              );
            }
          } catch (err: unknown) {
            lines.push(
              `> ⚠️ Known families not read from ${familiesFile}: ${err instanceof Error ? err.message : String(err)}`,
              '',
            );
          }
        }
        // What a probe (`memlab_react_update_queues`) found growing on these
        // same rungs: populations no class row can name.
        const probeFound: ProbeFinding[] =
          probeFindingsFor(
            steps.map(st => st.localPath),
            run_dir,
          ) ?? [];
        lines.push(...probeFindingLines(probeFound, ladderAxis != null));
        const probeRecord = probeFound.map(f => ({
          kind: f.kind,
          fingerprint: f.fingerprint,
          keys: Object.fromEntries(
            Object.entries(f.keys).map(([k, v]) => [
              k,
              recordLabel(v, 'object'),
            ]),
          ),
          counts: f.counts,
          slope: f.slope,
          r2: f.r2,
          retained_bytes: f.retained_bytes,
        }));
        if (n === 2) {
          lines.push(
            '> ⚠️ **Only 2 snapshots: "↑ every step" is monotonic by construction** and cannot separate a real trend from a single GC-band sample. Capture at least a third rung before treating anything here as a leak.',
            '',
          );
        }

        if (candidates.length === 0) {
          noteRecord('memlab_leak_report', 'leak_report', {
            rungs: steps.length,
            cycles: typeof cycles === 'number' ? cycles : null,
            min_growth_count,
            settle: null,
            idle_floor: null,
            leak_candidates: 0,
            rows: [],
            probe_findings: probeRecord,
          });
          lines.push(
            `No non-artifact class grew by >= ${formatNumber(min_growth_count)} instances across the ladder — no unbounded-growth signal to report.`,
          );
          if (artifactRows.length > 0) {
            lines.push(
              '',
              `> 🧹 ${formatNumber(artifactRows.length)} growing class(es) were known measurement artifacts (pass \`include_artifacts: true\` to see them).`,
            );
          }
          lines.push(
            ...countGrowthLines(
              countGrowers,
              new Set(),
              ladderAxis != null,
              include_artifacts,
            ),
          );
          lines.splice(DEV_SHARE_AT, 0, '', devShareLine([], false));
          return structuredResult(
            capReportSize(cut(lines.join('\n'))),
            {
              trace_targets: [],
              probe_findings: probeFound,
              dev_growth: {...devShareOf([]), measured: false},
              rows: [],
            },
            {snapshot: null, header: pathsHeader(steps.map(s => s.label))},
          );
        }

        // Evidence pass. The trend loop drops each graph before loading the
        // next, so the final rung is re-opened here — one extra load, and the
        // only way to ask retention questions about the classes the trend pass
        // just identified.
        const objectRow = candidates.find(c => c.key === 'object::Object');
        // The shapes table is optional: a failure anywhere in it leaves a note
        // in its place, never a failed report.
        let shapeNote: string | null = null;
        let shapeRows: Awaited<ReturnType<typeof topObjectShapeGrowth>> = [];
        if (objectRow != null) {
          try {
            shapeRows = await topObjectShapeGrowth(
              steps.map(st => st.localPath),
              SHAPE_FAMILY_ROWS,
            );
          } catch (err: unknown) {
            shapeNote = errorText(err);
          }
        }
        const shapeNewest = new Map<string, IHeapNode[]>(
          shapeRows.map(r => [r.key, []]),
        );
        const snapshot = await getFullHeapFromFile(steps[n - 1].localPath);
        const externalStrings: ExternalStrings = {
          bytes: 0,
          scriptBytes: 0,
          newestScripts: [],
          sourceScripts: new Map(),
        };
        const {reached} = cachedDevReach(snapshot);

        const evidence = new Map<string, Evidence>();
        let traceTargets: TraceTarget[] = [];
        for (const c of candidates) {
          evidence.set(c.key, {
            total: 0,
            devOnly: 0,
            devModule: 0,
            gatedModule: 0,
            provSampled: 0,
            devWhy: null,
            gatedWhy: null,
            samples: [],
            newest: [],
            cohort: new NewestWindow(COHORT_SAMPLES),
            cohortVote: null,
            example: null,
            exampleRetained: -1,
            anyExample: null,
          });
        }
        snapshot.nodes.forEach(node => {
          if (node.id <= 3) return;
          // Must key exactly as buildHistogram does, normalization included, or
          // per-instance Context/scope classes never match their trend row.
          const ev = evidence.get(
            `${node.type}::${normalizeClassName(node.name)}`,
          );
          if (node.name === 'system / ExternalStringData') {
            noteExternalString(externalStrings, node);
          }
          if (
            shapeNewest.size > 0 &&
            node.name === 'Object' &&
            node.type === 'object' &&
            node.hasPathEdge
          ) {
            try {
              const newest = shapeNewest.get(objectShapeKey(node));
              if (newest != null) {
                newest.push(node);
                newest.sort((a, b) => b.id - a.id);
                if (newest.length > MAX_SAMPLES_PER_CLASS) newest.pop();
              }
            } catch (err: unknown) {
              shapeNote = errorText(err);
              shapeNewest.clear();
            }
          }
          if (!ev) return;
          ev.total++;
          if (reached != null && reached[node.nodeIndex] === 0) ev.devOnly++;
          if (ev.anyExample == null) ev.anyExample = node;
          if (!node.hasPathEdge) return;
          if (ev.samples.length < MAX_SAMPLES_PER_CLASS) ev.samples.push(node);
          ev.cohort.push(node.id, node.nodeIndex);
          // Keep the highest-id traceable instances — the class's newest, i.e.
          // the cohort the ladder's growth is made of. Insertion into a window
          // this small (8) is cheaper than sorting the class at the end.
          if (
            ev.newest.length < MAX_SAMPLES_PER_CLASS ||
            node.id > ev.newest[ev.newest.length - 1].id
          ) {
            let i = ev.newest.length;
            while (i > 0 && ev.newest[i - 1].id < node.id) i--;
            ev.newest.splice(i, 0, node);
            if (ev.newest.length > MAX_SAMPLES_PER_CLASS) ev.newest.pop();
          }
          if (node.retainedSize > ev.exampleRetained) {
            ev.exampleRetained = node.retainedSize;
            ev.example = node;
          }
        });
        // Provenance over the NEWEST instances, once the window is final.
        //
        // Doing it inside the walk sampled the first N nodes in traversal
        // order — the OLDEST of the class — while the retainer column
        // deliberately votes on the highest-id (newest) window. A class
        // mixing old dev-held instances with newly leaking ones was then
        // classified from the wrong half, in either direction. Both columns
        // now describe the same cohort.
        for (const ev of evidence.values()) {
          for (const node of ev.newest.slice(0, PROVENANCE_SAMPLES)) {
            ev.provSampled++;
            const prov = moduleProvenanceOf(node);
            // One reason PER CATEGORY. A single shared field took whichever
            // non-prod hit came first, so a class mixing both could render
            // "dev-only MODULE (<a gated reason>)" — the verdict from the
            // majority, the explanation from the minority.
            if (prov.prodReachable === 'no') {
              ev.devModule++;
              ev.devWhy = ev.devWhy ?? prov.why ?? prov.module;
            } else if (prov.prodReachable === 'gated') {
              ev.gatedModule++;
              ev.gatedWhy = ev.gatedWhy ?? prov.why ?? prov.module;
            }
          }
        }

        // The biggest traceable instance is the most informative one to walk, so
        // put it at the head of every retainer sample.
        for (const ev of evidence.values()) {
          if (ev.example != null) {
            ev.samples = [
              ev.example,
              ...ev.samples.filter(s => s.id !== (ev.example as IHeapNode).id),
            ];
          }
        }

        // The "Top retainer" vote: owners of the newest cohort, in rank order
        // so the rows a reader acts on are voted first, bounded in time.
        const cohortDeadline = Date.now() + COHORT_BUDGET_MS;
        let cohortFallbacks = 0;
        for (const c of candidates) {
          const ev = evidence.get(c.key);
          if (ev == null || ev.cohort.ids.length === 0) continue;
          if (Date.now() > cohortDeadline) {
            cohortFallbacks++;
            continue;
          }
          const nodes = ev.cohort
            .newestFirst()
            .map(i => snapshot.nodes.get(i))
            .filter((x): x is IHeapNode => x != null);
          const growth = cohortOwners(snapshot, nodes, {
            top: 1,
            reached,
            deadline: cohortDeadline,
          });
          const best = growth.rows[0];
          if (best == null || growth.timedOut) {
            cohortFallbacks++;
            continue;
          }
          const population = cohortOwners(snapshot, ev.samples, {top: 1})
            .rows[0];
          ev.cohortVote = {
            label: best.label,
            votes: best.count,
            of: growth.sampled,
            kind: best.kind,
            populationLabel:
              population != null &&
              population.label !== best.label &&
              ev.samples.length >= 3
                ? population.label
                : null,
          };
        }

        // The settle rung, when the round captured one.
        //
        // Without it every grower reads as a leak. Measured across one 20-round
        // sweep, the classes this column retires were 92,452 objects and
        // 26.3 MB — `WebLoomCore.completingTraces` went 26.3 MB / 148-of-149
        // terminal to ZERO, `{event,timestamp}` 53,029 to 1. A round that
        // skips this is not a round with one missing tool; it is a round whose
        // leak list is mostly backlog.
        // Existence-checked, in either form. A manifest can name a settle
        // rung that was later pruned or never finished writing, and reading
        // the path without checking turns that into an UNSETTLED banner on
        // a round that has no settle evidence at all — while `settleError`
        // suppresses every leak-candidate hint below it.
        const segmentSettle =
          inputs.manifest != null
            ? settleRungForSegment(
                inputs.manifest,
                inputs.segment,
                inputs.segmentCount,
              )
            : {path: null, note: null};
        const namedSettlePath =
          include_settle !== false ? segmentSettle.path : null;
        // The table below is not part of a section printed above it.
        if (lines.some(l => l.startsWith('### '))) {
          lines.push('### Growing classes', '');
        }
        if (include_settle !== false && segmentSettle.note != null) {
          lines.push(`> ⚠️ **Settle:** ${segmentSettle.note}`, '');
        }
        const settlePath =
          namedSettlePath != null && fs.existsSync(namedSettlePath)
            ? namedSettlePath
            : null;
        const settleMissing = namedSettlePath != null && settlePath == null;
        // A settle rung taken on a new document is another heap: nothing
        // about reclaim can be read from it, so it is not loaded.
        const settleNewDoc =
          settlePath != null &&
          inputs.manifest?.settleNewDocument != null &&
          namedSettlePath === inputs.manifest.settleRungPath
            ? inputs.manifest.settleNewDocument
            : null;
        let settledCounts: Map<string, number> | null = null;
        let settleError: string | null = null;
        if (settlePath != null && settleNewDoc == null) {
          try {
            // Through `resolveRungs`, not straight to `withSnapshotAt`: a
            // settle rung compressed by `memlab_prune_run` only resolves via
            // the snapshot-path resolver, and reading it directly reported a
            // pruned round as having no settle rung at all.
            const {rungs: settleRungs} = resolveRungs(
              [settlePath],
              max_file_size_mb,
            );
            // `resolveRungs` can return an empty list — a settle rung over
            // `max_file_size_mb` is the realistic case, and rungs here run
            // 358-526 MB. Indexing [0] then threw a TypeError that surfaced
            // as an opaque `settleError` instead of a sentence naming the
            // cap.
            if (settleRungs.length === 0) {
              throw new Error(
                `the settle rung at ${settlePath} did not resolve (commonly over \`max_file_size_mb\`)`,
              );
            }
            // Its sidecar, when the rungs' parallel prewarm built one, holds
            // the same per-class counts without a parse.
            const settleSidecar = await readSidecarAsync(
              resolveSnapshotPath(settlePath).sidecarBase,
            );
            settledCounts =
              settleSidecar != null
                ? new Map(
                    [...classMapOf(settleSidecar)].map(([k, v]) => [
                      k,
                      v.count,
                    ]),
                  )
                : await withSnapshotAt(settleRungs[0].localPath, snap => {
                    const {hist} = buildHistogram(snap);
                    const out = new Map<string, number>();
                    for (const [k, v] of hist) out.set(k, v.count);
                    return out;
                  });
          } catch (e) {
            settleError = e instanceof Error ? e.message : String(e);
          }
        }
        /**
         * How much of a class's GROWTH survived idle + GC.
         *
         * Scored against the growth, not the total: a class with a large
         * standing population that was never part of the burst would otherwise
         * always read as "held".
         */
        const settleVerdict = (
          r: SequenceRow,
        ): {idle: number; kept: number | null; present: boolean} | null => {
          if (settledCounts == null) return null;
          const present = settledCounts.has(r.key);
          const idle = settledCounts.get(r.key) ?? 0;
          const base = r.counts[0];
          const grew = r.counts[r.counts.length - 1] - base;
          // CLAMPED to [0, 1]. The raw ratio is unbounded in both directions:
          // a settle-rung population larger than the ladder's growth renders
          // "400% held", and one below the baseline renders a negative that
          // then reads as drained for the wrong reason. Neither is a fraction
          // of the growth, which is what the column claims to be.
          // `grew <= 0` used to mean "fully held" unconditionally, which
          // says a class that ENDED at or below its baseline held all of a
          // growth it never had. There is nothing to score there; the caller
          // learns more from the absence of a number than from a 100%.
          if (grew <= 0) return {idle, kept: null, present};
          return {
            idle,
            kept: Math.max(0, Math.min(1, (idle - base) / grew)),
            present,
          };
        };
        const DRAIN_THRESHOLD = 0.1;

        // The IDLE floor.
        //
        // An idle control round establishes what this app allocates with no
        // interaction at all — on one app `system / Map` +2.83/cycle, `Array`
        // +2.08, `system / Context / scope` +2.06, `(object elements)` +1.40,
        // `(enum cache)` +0.94. Every driven round then listed those same
        // classes as `↑ every step — LEAK candidate`, and they were filtered
        // by eye, twenty times.
        const idleDir =
          baseline_run_dir ??
          (auto_baseline !== false && run_dir != null
            ? findIdleSibling(run_dir)
            : null);
        let idleRate: Map<string, number> | null = null;
        let idleLabel: string | null = null;
        let idleError: string | null = null;
        if (idleDir != null) {
          try {
            const control = resolveLadderInputs({run_dir: idleDir});
            const controlCycles =
              control.cycles != null && control.cycles > 0
                ? control.cycles
                : null;
            if (controlCycles == null) {
              throw new Error(
                'the control round records no cycle count, so it has no rate',
              );
            }
            // FIRST and LAST rung only. The floor is a rate, and two points
            // give one; loading a whole second ladder to refine a subtraction
            // would cost more than the report it is annotating.
            //
            // Two DISTINCT points. A one-rung control indexes the same path at
            // both ends, which compares a snapshot to itself: every delta is
            // 0, so the floor is 0 everywhere and the report says "idle floor
            // subtracted" having subtracted nothing. A floor that silently
            // reads 0 is worse than no floor — it certifies every grower.
            if (control.paths.length < 2) {
              throw new Error(
                `the control round has ${control.paths.length} rung(s); a rate needs two`,
              );
            }
            const ends = [
              control.paths[0],
              control.paths[control.paths.length - 1],
            ];
            const {rows: controlRows} = await computeSequenceTrends(ends, {
              minGrowthCount: 1,
              maxFileSizeMB: max_file_size_mb,
              toolName: 'memlab_leak_report (idle floor)',
            });
            idleRate = new Map(
              controlRows.map(r => [r.key, r.netCount / controlCycles]),
            );
            idleLabel = `${idleDir.replace(/\/$/, '').replace(/^.*\//, '')} (${formatNumber(controlCycles)} cycles)`;
          } catch (e) {
            idleError = e instanceof Error ? e.message : String(e);
          }
        }

        const perCycle = cycles != null && cycles > 0;
        const showDevOnly = reached != null;
        const MIN_PROVENANCE_SAMPLE = 3;
        const isDevModuleOnly = (e: Evidence): boolean =>
          e.provSampled >= MIN_PROVENANCE_SAMPLE &&
          e.devModule + e.gatedModule >= DEV_ONLY_SHARE * e.provSampled;
        const devShareRows = candidates.map(r => {
          const ev = evidence.get(r.key);
          return {
            netBytes: r.netSize,
            devShare:
              showDevOnly && ev != null && ev.total > 0
                ? ev.devOnly / ev.total
                : null,
            nonProdModule: ev != null && isDevModuleOnly(ev),
          };
        });
        const devGrowth = {
          ...devShareOf(devShareRows),
          measured: showDevOnly,
        };
        lines.splice(
          DEV_SHARE_AT,
          0,
          '',
          devShareLine(devShareRows, showDevOnly, limit),
        );
        // Only when something was actually flagged: an all-`—` column on every
        // report is the cost of a check that usually finds nothing.
        // The same rule the VERDICT uses, not "any sample hit at all". A
        // lone 1-of-8 hit is below the share and the minimum sample, so it
        // produces no verdict and no banner — but it still forced the
        // column onto every row of every report, which is the all-`—`
        // column this condition exists to avoid.
        const showDevModule = [...evidence.values()].some(isDevModuleOnly);
        const showSettled = settledCounts != null || settleNewDoc != null;
        const showIdleFloor = idleRate != null && perCycle;
        /** This class's per-cycle rate minus the idle control's. */
        const excessOverIdle = (r: SequenceRow): number | null => {
          if (!showIdleFloor || cycles == null) return null;
          return r.netCount / (cycles as number) - (idleRate?.get(r.key) ?? 0);
        };
        // Ranked by EXCESS, so the rows at the top are the ones the driving
        // caused. Absolute rate puts the idle floor first on every round.
        if (showIdleFloor) {
          candidates.sort(
            (a, b) => (excessOverIdle(b) ?? 0) - (excessOverIdle(a) ?? 0),
          );
        }
        const headers = [
          'Class',
          'Type',
          ...steps.map((_, i) => `#${i + 1}`),
          'Δ count',
          ...(perCycle ? ['Δ/cycle'] : []),
          'Δ size',
          ...(showDevOnly ? ['Dev-only'] : []),
          ...(showSettled ? ['Settled'] : []),
          ...(showDevModule ? ['Dev module'] : []),
          ...(showIdleFloor ? ['Above idle floor?'] : []),
          'Last-interval Δ',
          'Shape',
          'Top retainer (newest instances)',
          'Verdict hint',
        ];
        const rightCols = new Set<number>();
        for (let i = 2; i < headers.length - 3; i++) rightCols.add(i);

        let leakCandidates = 0;
        let saturatingClasses = 0;
        let oneTimeClasses = 0;
        // Grew at every step but not at a steady rate (a step then flat, a
        // late step): the shared ladder shape says it is not a rate.
        let notLinearClasses = 0;
        let devOnlyClasses = 0;
        let drainedClasses = 0;
        let heldClasses = 0;
        /** HELD rows that are also leak candidates. See the tally below. */
        let heldCandidates = 0;
        // Rows the settle histogram does not mention at all. For one class
        // that is an ordinary full drain; for most of them it means the
        // settle rung is short — truncated, or written before the app
        // finished — and every "drained" verdict below rests on it.
        let absentFromSettle = 0;
        let settleRows = 0;
        let idleFloorClasses = 0;
        let devModuleClasses = 0;
        /** Of those, how many were driven by each category — the banner differs. */
        let devOnlyDriven = 0;
        let gatedDriven = 0;
        // Rows where the newest instances and the population at large are held
        // by different things. That disagreement is the signal a static
        // collection is masking the accumulating one, so it is reported rather
        // than resolved silently.
        const retainerSplits: string[] = [];
        // Candidate rows whose newest instance's shortest path is a DEV path.
        // The column above names that path's retainer; this names production's.
        const productionPaths: string[] = [];
        const MAX_PRODUCTION_PATHS = 10;
        // Growing native rows the document holds only through its internal
        // slots: no JS owner, so nothing in the heap names the request.
        const documentSlotRows: string[] = [];
        let documentSlotCount = 0;
        const MAX_DOCUMENT_SLOT_ROWS = 10;
        // Rows whose growth is a fixed multiple of one request path's count
        // at every rung, grouped by the path.
        const reqSeries =
          run_dir != null ? requestSeries(run_dir, inputs.paths) : null;
        const requestLocks = new Map<
          string,
          {lock: RequestLock; rows: Array<{label: string; perRequest: number}>}
        >();
        const recordRows: Array<Record<string, unknown>> = [];
        // The heap name of each record row: `recordLabel` hashes value-named
        // types, cuts long names and leaves an unnamed class empty.
        const rowNames: Array<{name: string; type: string}> = [];
        const annotator = familyAnnotator(
          familiesFile != null && knownFamilies.length > 0
            ? {
                file: familiesFile,
                app: detected?.app ?? null,
                families: knownFamilies,
              }
            : null,
        );
        const knownNotes: Array<string | null> = [];
        // A dev build's dev-only rows are filed as findings by fingerprint;
        // the record says so, so every round of a finding can be checked.
        const devBuild = run_dir != null ? devBuildOf(run_dir) : null;
        // `memlab_bound_evidence` on the newest instance of a row that grew
        // at every step: a cap, an LRU shape or a per-entry expiry on the
        // collection holding it. Read once per row.
        let boundedClasses = 0;
        const boundRead = new Map<Evidence, BoundEvidence | null>();
        const boundOfRow = (ev: Evidence): BoundEvidence | null => {
          if (boundRead.has(ev)) return boundRead.get(ev) ?? null;
          const probe = ev.newest[0] ?? ev.example;
          let b: BoundEvidence | null = null;
          if (probe != null) {
            try {
              const read = boundEvidence(snapshot, probe);
              if (/^bounded/.test(read.verdict)) b = read;
            } catch {
              // A bound that cannot be read is not a bound.
            }
          }
          boundRead.set(ev, b);
          return b;
        };
        // Each row's verdict kind, so the closing "Next" call never names a
        // row its own table called "not a leak".
        const rowKinds = new Map<string, string>();
        const tableRows = candidates.map(r => {
          const ev = evidence.get(r.key) as Evidence;
          const devShare = ev.total > 0 ? ev.devOnly / ev.total : 0;
          const isDevOnly = showDevOnly && devShare >= DEV_ONLY_SHARE;
          if (isDevOnly) devOnlyClasses++;

          const settle = settleVerdict(r);
          const shape = growthShape(r.counts, {
            cycles: ladderAxis,
            settle: settle != null ? settle.idle : null,
          });
          // At least 80% NON-PRODUCTION — dev-only and flag-gated together.
          //
          // Counting only `devModule` let a class that is 8/8 GATED fall
          // through to `LEAK candidate` while the table beside it printed
          // `0/8 (+8 gated)`, which is the report contradicting itself. The
          // two carry different remedies but the same fact here: this is not
          // what a production user runs.
          //
          // 80%, and the same threshold the dev-ROOT column uses: a class can
          // legitimately mix a few devtools-held instances with real data. On
          // a small sample that is strict — 3 of 3 at `provSampled = 3` — so
          // it is stated as a share rather than described as a majority.
          const provSampled = ev.provSampled;
          // A MINIMUM sample, and unknowns count against the share.
          //
          // `provSampled` counts every instance walked, including the ones
          // `moduleProvenanceOf` could not attribute within its hop budget —
          // and those are already in the denominator, so they correctly
          // dilute rather than inflate. What was missing is a floor: at
          // provSampled = 1 a single hit is 100%, so one traceable instance
          // behind a devtools module suppressed the whole class as
          // non-production. Three is the smallest sample where the 80% share
          // means anything.
          const devModuleOnly = isDevModuleOnly(ev);
          // A TIE goes to gated, not dev-only. The two remedies are
          // opposite — dev-only says "must not be filed", gated says "real
          // leak, fix it" — so an even 4-dev / 4-gated split reported with
          // `>=` told the reader to drop a finding half the evidence says
          // to keep. Between two wrong answers, the one that keeps a real
          // leak on the list is the recoverable one.
          if (devModuleOnly) {
            devModuleClasses++;
            if (ev.devModule > ev.gatedModule) devOnlyDriven++;
            else gatedDriven++;
          }
          const excess = excessOverIdle(r);
          // "At the floor" means the driving added nothing this class was not
          // doing anyway. A 5% margin, because the two rounds are different
          // captures of the same app and an exact tie never happens.
          // The band is |excess| against the ABSOLUTE rate. Against the
          // signed rate it inverts for a shrinking class — a negative
          // tolerance no |excess| can be under — so such a row escapes both
          // floor bands and is re-published as a leak candidate.
          //
          // |excess|, not excess. The one-sided test is true for every row
          // whose excess is at most 5% of its rate — which includes rows
          // growing FAR SLOWER than idle (a large negative excess). Those
          // were labelled "at the idle floor — grows without interaction",
          // which is not what that verdict means, and were dropped from the
          // leak count on the strength of it.
          const atIdleFloor =
            excess != null &&
            cycles != null &&
            Math.abs(excess) <=
              0.05 * Math.abs(r.netCount / (cycles as number));
          // Outside the band on the LOW side: idle alone produces more of
          // this class than the driven round did. Without its own branch that
          // row falls through to `monotonic-up` and is published as a LEAK
          // candidate, which is the opposite of what the control showed.
          // `>= 0`, not `> 0`. A class with net zero and a positive idle
          // rate has an |excess| band of exactly 0 — nothing can sit inside
          // it — so it escaped `atIdleFloor` too and fell through to LEAK
          // candidate, while the control says idle alone produces MORE of it
          // than the driven round did.
          const belowIdleFloor =
            excess != null && !atIdleFloor && excess < 0 && r.netCount >= 0;
          if (atIdleFloor || belowIdleFloor) idleFloorClasses++;
          const drained =
            settle != null &&
            settle.kept != null &&
            settle.kept <= DRAIN_THRESHOLD &&
            r.netCount > 0;
          // HELD is settle evidence — "this did not come back" — and a NOISY
          // grower holds just as well as a monotonic one, so the split scores
          // every grower the settle rung could speak to.
          // `devModuleOnly` excluded too. The verdict chain drops those
          // rows before the candidate branch, so they could be counted as
          // HELD while never being counted as candidates — and the line
          // "of the N HELD, X are candidates — the rest grew net but not
          // at every step" then explained them with a reason that is not
          // theirs. Scored rows are now exactly the rows candidacy is
          // decided among.
          const scoredHeld =
            settle != null &&
            r.artifact == null &&
            !isDevOnly &&
            !devModuleOnly &&
            !drained;
          if (
            settle != null &&
            r.artifact == null &&
            !isDevOnly &&
            !devModuleOnly
          ) {
            settleRows++;
            if (!settle.present) absentFromSettle++;
            if (drained) drainedClasses++;
            else heldClasses++;
          }

          let verdict: string;
          let kind: string;
          if (r.artifact != null) {
            verdict = artifactLabel(r.artifact);
            kind = 'artifact';
          } else if (
            isDevOnly &&
            devBuild === true &&
            devShare >= DEV_ARTIFACT_SHARE
          ) {
            verdict = `🛠 dev-build artifact (${(devShare * 100).toFixed(0)}% held only through dev roots on a dev build) — replicate on a production-like build before filing`;
            kind = 'dev_artifact';
          } else if (isDevOnly) {
            verdict = '🛠 dev/automation-retained (not production)';
            kind = 'dev_only';
          } else if (devModuleOnly) {
            kind =
              ev.devModule >= ev.gatedModule ? 'dev_module' : 'gated_module';
            verdict =
              ev.devModule >= ev.gatedModule
                ? `🛠 dev-only MODULE (${ev.devWhy ?? 'not production'})`
                : `🛠 flag-gated MODULE (${ev.gatedWhy ?? 'off in production'})`;
          } else if (
            r.key === EXTERNAL_STRING_KEY &&
            codeLoaded(externalStrings) != null
          ) {
            verdict = codeLoaded(externalStrings) as string;
            kind = 'code_loaded';
          } else if (drained && settle != null && !settle.present) {
            // Absent from the settle histogram is still a drain — nothing of
            // the class survived — but it is a drain measured by ABSENCE,
            // and absence is also what a truncated settle rung produces.
            // Same classification, different word, so the reader can see
            // which evidence the verdict rests on. The round-level check
            // below catches the case where most rows read this way.
            verdict = '💧 absent from the settle rung — nothing survived';
            kind = 'absent_at_settle';
          } else if (drained) {
            // A grower that drains is in-flight work. It must NOT carry the
            // "LEAK candidate" hint, which is the line that gets quoted.
            verdict = '💧 drained by settle — backlog, NOT a leak';
            kind = 'drained';
          } else if (atIdleFloor) {
            verdict = '⏸ at the idle floor — grows without interaction';
            kind = 'idle_floor';
          } else if (belowIdleFloor) {
            verdict = '⏸ BELOW the idle floor — idle alone produces more';
            kind = 'below_idle_floor';
          } else if (
            r.trend === 'monotonic-up' &&
            oneTimeStep(r.counts, min_growth_count) != null
          ) {
            const once = oneTimeStep(r.counts, min_growth_count) as {
              step: number;
              share: number;
              rest: number;
            };
            oneTimeClasses++;
            kind = 'one_time';
            verdict = `↑ but ONE-TIME — ${Math.round(once.share * 100)}% of the growth in step ${once.step}, the other steps added ${formatNumber(once.rest)}; not a rate`;
          } else if (
            r.trend === 'monotonic-up' &&
            saturates(r.counts, ladderAxis)
          ) {
            // Grew at every rung, but the last step adds a fifth of what the
            // first did: warm-up (preloading, first-open loads) or a cache
            // filling toward a bound, which went flat on longer ladders.
            saturatingClasses++;
            kind = 'saturating';
            verdict = `↑ every step but SATURATING — last step at ${lastStepShare(r.counts, ladderAxis)}% of the first; extend the ladder before filing`;
          } else if (r.trend === 'monotonic-up' && !shape.leakCandidate) {
            // Never fell is not a rate: 327 → 427 → 427 → 427 never fell
            // either. Only the shared `linear` shape is a candidate.
            notLinearClasses++;
            kind = 'not_linear';
            verdict = `↑ every step but ${shape.shape} (last-interval Δ ${lastDeltaCell(shape)}) — not a leak candidate`;
          } else if (
            r.trend === 'monotonic-up' &&
            settledCounts != null &&
            boundOfRow(ev) != null
          ) {
            // A ring buffer, an LRU or a capped cache grows until it is
            // full: a candidate only once it grows past what bounds it.
            const bound = boundOfRow(ev) as BoundEvidence;
            boundedClasses++;
            kind = 'bounded';
            verdict = `📏 bounded by design — ${bound.summary}; a leak only if it grows past that`;
          } else if (r.trend === 'monotonic-up') {
            // "LEAK candidate" is the line that gets quoted out of this
            // table, so it must not appear when the evidence that would
            // separate a leak from backlog was never read. The round-level
            // UNSETTLED banner below is not enough: nobody quotes the banner.
            verdict =
              settleNewDoc != null
                ? '↑ every step — UNSETTLED, the settle rung is a new document (not comparable)'
                : settleError != null || settleMissing
                  ? '↑ every step — UNSETTLED, the settle rung could not be read'
                  : settledCounts == null
                    ? `↑ every step${postStepNote(r.counts, ladderAxis)} — UNSETTLED, no settle rung was read`
                    : `↑ every step${postStepNote(r.counts, ladderAxis)} AND survived settle — LEAK candidate`;
            kind = settledCounts == null ? 'unsettled' : 'leak_candidate';
            if (settledCounts != null) {
              leakCandidates++;
              // Counted HERE, in the branch that already survived every
              // exclusion above it, rather than re-testing the trend beside
              // the HELD tally. Restating the conditions in two places is
              // how the two numbers drift: a later exclusion added to this
              // chain — a dev-only module, an idle-floor row — would be
              // missed by the copy and the headline would claim more
              // candidates than the footer counts.
              if (scoredHeld) heldCandidates++;
            }
          } else {
            verdict = 'grew net (noisy)';
            kind = 'noisy';
          }
          rowKinds.set(r.key, kind);
          rowNames.push({name: r.name, type: r.type});
          recordRows.push({
            class: recordLabel(r.name, r.type),
            type: r.type,
            net_count: r.netCount,
            per_cycle: perCycle ? r.netCount / (cycles as number) : null,
            net_size: r.netSize,
            shape: shape.shape,
            last_interval_delta: shape.lastDelta,
            verdict: kind,
            ...(showDevOnly && ev.total > 0
              ? {dev_share: Math.round(devShare * 1000) / 1000}
              : {}),
            ...(devBuild != null ? {dev_build: devBuild} : {}),
            ...recordRowExtras(ev.cohortVote, r.counts),
            settled:
              settle == null
                ? null
                : !settle.present
                  ? 'absent'
                  : drained
                    ? 'drained'
                    : 'held',
            above_idle_floor: showIdleFloor
              ? !(atIdleFloor || belowIdleFloor)
              : null,
            ...retainerPathField(ev.newest[0] ?? ev.example),
          });
          const lock =
            reqSeries != null && r.artifact == null
              ? lockedRequestPath(r.counts, reqSeries)
              : null;
          if (lock != null) {
            const group = requestLocks.get(lock.path) ?? {lock, rows: []};
            group.rows.push({
              label: displayName(r),
              perRequest: lock.perRequest,
            });
            requestLocks.set(lock.path, group);
            recordRows[recordRows.length - 1].request_lock = {
              path: lock.path,
              per_request: lock.perRequest,
            };
          }
          // The class name only: the top retainer is a vote over a sample,
          // and a family it names does not describe the whole class.
          const knownCell = annotator?.note(r.name) ?? null;
          knownNotes.push(knownCell);
          if (knownCell != null) {
            recordRows[recordRows.length - 1].known_family = knownCell;
          }

          const label = displayName(r);
          const probe = ev.newest[0] ?? ev.example;
          if (probe != null && r.type === 'native' && r.netCount > 0) {
            const chain = documentSlotChain(probe);
            if (chain != null) {
              documentSlotCount++;
              if (documentSlotRows.length < MAX_DOCUMENT_SLOT_ROWS) {
                documentSlotRows.push(`\`${label}\` (@${probe.id}): ${chain}`);
              }
            }
          }
          if (
            probe != null &&
            productionPaths.length < MAX_PRODUCTION_PATHS &&
            r.artifact == null &&
            !isDevOnly &&
            !devModuleOnly &&
            r.netCount > 0
          ) {
            const hop = shortestPathDevHop(snapshot, probe);
            if (hop != null) {
              const prod = shortestPathAvoidingDevEdges(snapshot, probe);
              productionPaths.push(
                `\`${label}\` (@${probe.id}, shortest path via \`.${hop.edgeName}\`, ${hop.reason}): ` +
                  (prod.kind === 'found'
                    ? `${DEV_SHORTEST_LABEL}: ${formatProductionPath(prod.steps, 8)}`
                    : prod.kind === 'none'
                      ? '**no production path — this instance is DEV-ONLY**'
                      : 'undecided (analysis budget ran out)'),
              );
            }
          }
          return [
            label.length > 34 ? label.slice(0, 31) + '…' : label,
            r.type,
            ...r.counts.map(c => formatNumber(c)),
            `+${formatNumber(r.netCount)}`,
            ...(perCycle ? [(r.netCount / (cycles as number)).toFixed(2)] : []),
            `${r.netSize >= 0 ? '+' : ''}${formatBytes(r.netSize)}`,
            ...(showDevOnly
              ? [
                  ev.total === 0
                    ? '—'
                    : ev.devOnly === 0
                      ? '—'
                      : `${(devShare * 100).toFixed(0)}%`,
                ]
              : []),
            ...(showSettled && settle != null
              ? [
                  `${formatNumber(settle.idle)} (${
                    drained
                      ? 'drained'
                      : settle.kept == null
                        ? 'nothing grew'
                        : `${(settle.kept * 100).toFixed(0)}% held`
                  })`,
                ]
              : showSettled
                ? [settleNewDoc != null ? 'not comparable' : '—']
                : []),
            ...(showDevModule
              ? [
                  // The NON-PROD share, which is what the verdict is
                  // derived from. Printing `devModule/provSampled` put a
                  // numerator that excludes gated over a denominator that
                  // includes it, so a fully gated class read `0/8 (+8
                  // gated)` — 0% — beside a non-production verdict.
                  provSampled === 0
                    ? '—'
                    : `${ev.devModule + ev.gatedModule}/${provSampled}${
                        ev.gatedModule > 0
                          ? ` (${ev.devModule} dev + ${ev.gatedModule} gated)`
                          : ''
                      }`,
                ]
              : []),
            ...(showIdleFloor
              ? [
                  excess == null
                    ? '—'
                    : `${excess >= 0 ? '+' : ''}${excess.toFixed(2)}/cyc (idle +${(idleRate?.get(r.key) ?? 0).toFixed(2)})`,
                ]
              : []),
            lastDeltaCell(shape),
            shapeCell(shape, settle != null),
            (() => {
              const g = growthRetainer(ev);
              if (g.populationLabel != null) {
                retainerSplits.push(
                  `\`${label}\`: newest → \`${clampLabel(g.label, 60)}\`, population at large → \`${clampLabel(g.populationLabel, 60)}\``,
                );
              }
              const mark =
                g.kind === 'harness'
                  ? '⚙ harness '
                  : g.kind === 'dev'
                    ? 'dev-only '
                    : '';
              const votes = g.of > 1 ? ` (${g.votes}/${g.of})` : '';
              const name =
                g.label.length > 44 - votes.length - mark.length
                  ? g.label.slice(0, 41 - votes.length - mark.length) + '…'
                  : g.label;
              return `${mark}${name}${votes}`;
            })(),
            verdict,
          ];
        });
        const known = withKnownColumn(headers, tableRows, knownNotes);
        lines.push(markdownTable(known.headers, known.rows, rightCols));
        if (annotator != null && known.matched > 0) {
          lines.push('', knownFamiliesLine(annotator, known.matched));
        }
        noteRecord('memlab_leak_report', 'leak_report', {
          rungs: steps.length,
          cycles: perCycle ? cycles : null,
          min_growth_count,
          settle: settledCounts != null,
          idle_floor: showIdleFloor,
          leak_candidates: leakCandidates,
          rows: recordRows,
          probe_findings: probeRecord,
        });
        if (shapeRows.length > 0 && shapeNote == null) {
          try {
            const exportsOwner = exportsOwnerMap(snapshot);
            const owners = new Map<string, ShapeOwner>();
            for (const [key, nodes] of shapeNewest) {
              const votes = new Map<string, number>();
              for (const node of nodes) {
                const m = ownerModuleOf(snapshot, node, exportsOwner);
                if (m != null) votes.set(m, (votes.get(m) ?? 0) + 1);
              }
              const best = [...votes].sort((a, b) => b[1] - a[1])[0];
              owners.set(key, {
                module: best?.[0] ?? null,
                votes: best?.[1] ?? 0,
                of: nodes.length,
              });
            }
            lines.push(
              '',
              ...shapeFamiliesSection(
                shapeRows,
                owners,
                knownFamilies,
                typeof cycles === 'number' ? cycles : undefined,
                objectRow != null ? objectRow.netCount : null,
              ),
            );
          } catch (err: unknown) {
            shapeNote = errorText(err);
          }
        }
        if (shapeNote != null) {
          lines.push('', `> ⚠️ Plain-object shapes not shown: ${shapeNote}`);
        }

        if (devModuleClasses > 0) {
          // Branched by CATEGORY, because the two remedies are opposite.
          // "They do not exist in a production build and must not be filed"
          // is true of a dev-only module and false of a flag-gated one — a
          // gated row IS production code behind a gate that is off, so the
          // leak is real and worth fixing. A gated-only report was printing
          // the dev-only banner and the dev-only footnote, telling the
          // reader to drop a finding they should have kept, and
          // `GATED_FOOTNOTE` was never emitted at all.
          if (devOnlyDriven > 0) {
            lines.push(
              '',
              `⚠ **${formatNumber(devOnlyDriven)} class(es) are reached only through a dev-only MODULE.** ` +
                'They do not exist in a production build and must not be filed. ' +
                'One sweep filed the same browser-tools interop population four separate times.',
              '',
              DEV_ONLY_FOOTNOTE,
            );
          }
          if (gatedDriven > 0) {
            lines.push(
              '',
              `⚠ **${formatNumber(gatedDriven)} class(es) are reached only through a FLAG-GATED module.** ` +
                'That code ships — the leak is real and worth fixing — but it runs behind a gate that is off for ' +
                'approximately all production traffic, so these bytes are not what a production user carries. ' +
                "Check the gate's pass rate before quoting the number as production impact.",
              '',
              GATED_FOOTNOTE,
            );
          }
        }

        lines.push(
          ...countGrowthLines(
            countGrowers,
            new Set(candidates.map(c => c.key)),
            ladderAxis != null,
            include_artifacts,
          ),
        );

        if (cachedRungs.length > 0) {
          lines.push(
            '',
            `_${cachedRungs.length} of ${n} rung(s) were answered from a sidecar index (\`<snapshot>.memlab-index.json\`) instead of being re-parsed. The class table is unfiltered, so the numbers are the same either way. Force a re-parse with \`MEMLAB_NO_INDEX_CACHE=1\`._`,
          );
        }

        if (showIdleFloor) {
          lines.push(
            '',
            `**Idle floor subtracted** against \`${idleLabel}\`: ${formatNumber(idleFloorClasses)} class(es) sit at or below the floor.`,
            ...(run_dir != null && idleDir != null
              ? [controlBuildMismatch(run_dir, idleDir)].filter(
                  (m): m is string => m != null,
                )
              : []),
            '',
            // A note of its own, so a session prints it once.
            '_Rows are ranked by EXCESS over the idle control, not by absolute rate. A class at or below the floor ' +
              'grows at least as fast with no interaction at all, so the driving did not cause it._',
          );
        } else if (idleError != null) {
          lines.push(
            '',
            `> ⚠️ The idle control at \`${idleDir}\` could not be read (${idleError}), so the rates below are absolute and include whatever this app allocates while doing nothing.`,
          );
        } else if (idleRate != null && !perCycle) {
          lines.push(
            '',
            '> ⚠️ An idle control was found but the cycle axis of THIS round is unknown, so there is no per-cycle rate to subtract it from. Pass `run_dir` or `cycles`.',
          );
        }

        // The settle line goes IMMEDIATELY under the table, in the fixed
        // "N HELD / M DRAINED" shape the digest lifts.
        if (settleNewDoc != null) {
          lines.push(
            '',
            `**Settle: not comparable** — the ${settleNewDocumentNote(settleNewDoc)}. No class is HELD or DRAINED, and no row is a leak candidate on settle evidence; re-drive the round so its settle rung is taken on the page the ladder drove.`,
          );
        } else if (showSettled) {
          lines.push(
            '',
            `**Settle: ${formatNumber(heldClasses)} class(es) HELD / ${formatNumber(drainedClasses)} DRAINED** ` +
              // Counted over the rows listed, so a call with another
              // `limit` (the battery passes 14) gives other numbers.
              `of the ${formatNumber(candidates.length)} grower(s) listed (\`limit: ${limit}\`), ` +
              `against \`${(settlePath as string).replace(/^.*\//, '')}\`. ` +
              // One-directional, and with the candidate count beside it.
              // "Only the HELD rows are candidates" reads as "every HELD row
              // is a candidate", which is a different and false claim: HELD
              // scores the settle evidence over every grower, candidacy also
              // needs the trend. The two numbers disagreed on real output —
              // 6 HELD against 5 candidates on one measured round — and this
              // whole line is what the battery digest lifts.
              `No DRAINED row is a candidate; of the ${formatNumber(heldClasses)} HELD, ` +
              `**${formatNumber(heldCandidates)}** are candidates — the rest grew net but not at every step. ` +
              'Read the per-class detail with `memlab_settle_check`.',
            '',
            // Its own note, so a session (and a sweep's digests) print it once.
            '_A DRAINED class returned to baseline after idle + GC: it was in-flight work, and reporting it as a leak ' +
              'is the single most common false positive this tool produces. A HELD class is not a leak on that alone: ' +
              'candidacy also needs the trend._',
          );
          // A class the settle histogram never mentions scores 0 and reads as
          // fully drained. One of those is ordinary. Most of them is a short
          // settle rung, and then every DRAINED verdict above is an artifact
          // of the file rather than a measurement of the app.
          if (settleRows >= 5 && absentFromSettle > settleRows / 2) {
            lines.push(
              '',
              `> ⚠️ **The settle rung may be short.** ${formatNumber(absentFromSettle)} of ${formatNumber(settleRows)} scored classes appear nowhere in it, ` +
                'which scores each of them as fully drained. That many at once is more consistent with a truncated capture than with the app releasing all of them. ' +
                'Check the rung opens and has a plausible node count before trusting the DRAINED rows.',
            );
          }
        } else if (settleMissing) {
          lines.push(
            '',
            `> ⚠️ **UNSETTLED — the settle rung is missing from disk.** The round records one at \`${namedSettlePath as string}\`, but the file is not there (pruned, or the capture was interrupted). Every row above is a grower of unknown kind. The round does not need re-driving if the file can be restored.`,
          );
        } else if (settleError != null) {
          lines.push(
            '',
            `> ⚠️ **UNSETTLED** — the round names a settle rung but it could not be read (${settleError}), so every row above is a grower of unknown kind. Nothing here separates retention from backlog.`,
          );
        } else if (include_settle !== false && inputs.manifest != null) {
          lines.push(
            '',
            '> ⚠️ **UNSETTLED — this round captured no settle rung**, so nothing below distinguishes a leak from ' +
              'in-flight backlog. A burst of activity legitimately inflates promise chains, scheduler queues and ' +
              'request buffers, and every one of those grows monotonically. Re-drive with the runner default ' +
              '(`--settle-minutes 7`) before recording any row here as a finding.',
          );
        }

        if (content != null && Object.keys(content).length > 0) {
          const hits: string[] = [];
          const leftOut = {dev: 0, 'partly-dev': 0};
          for (const r of candidates) {
            if (r.artifact != null) continue;
            const ev = evidence.get(r.key);
            const why = contentRatioExclusion(
              r.netCount,
              ev,
              showDevOnly,
              ev != null &&
                isDevModuleOnly(ev) &&
                ev.devModule > ev.gatedModule,
            );
            if (why != null) {
              leftOut[why]++;
              continue;
            }
            for (const {key, per} of integerRatios(r.netCount, content)) {
              hits.push(
                `- \`${proseName(r)}\` grew by **${formatNumber(per)} per ${key}** ` +
                  `(${formatNumber(r.netCount)} / ${formatNumber(content[key])}).`,
              );
            }
          }
          const devLeftOut = leftOut.dev + leftOut['partly-dev'];
          if (contentFromRun) {
            lines.push(
              '',
              `_Content counts from run.json \`environment.content\`: ${Object.entries(
                content,
              )
                .map(([k, n]) => `${k} ${formatNumber(n)}`)
                .join(
                  ', ',
                )}${inputs.manifest?.viewport ? ` (viewport ${inputs.manifest.viewport})` : ''}` +
                contentCountsEnd(hits.length, devLeftOut),
            );
          }
          const leftOutLine =
            devLeftOut > 0
              ? `_Ratios leave out ${[
                  leftOut.dev > 0
                    ? `${formatNumber(leftOut.dev)} growing class(es) held by dev/automation (≥${DEV_ONLY_SHARE * 100}% of instances only through dev roots, or reached through a dev-only module)`
                    : '',
                  leftOut['partly-dev'] > 0
                    ? `${formatNumber(leftOut['partly-dev'])} growing class(es) with more instances held only through dev roots than the ratio's 2% tolerance`
                    : '',
                ]
                  .filter(x => x !== '')
                  .join('; ')}._`
              : null;
          lines.push(...contentRatioLines(hits, leftOutLine));
        }

        const units = growthUnits(candidates.filter(r => r.artifact == null));
        if (units.length > 0) {
          lines.push('', '### Rows that grew by the same unit', '');
          for (const {base, members} of units) {
            const unit = perCycle
              ? `${formatNumber(Math.round((base.netCount / (cycles as number)) * 100) / 100)} per cycle`
              : `${formatNumber(base.netCount)} across the ladder`;
            lines.push(
              `- **${members.length} rows, one unit of ${unit}:** ` +
                members
                  .map(
                    m =>
                      `\`${proseName(m.row)}\` ×${m.multiple} (+${formatNumber(m.row.netCount)})`,
                  )
                  .join(', ') +
                '.',
            );
          }
          lines.push(
            '',
            '_Rows that grow by the same amount, or a whole multiple of it, at every step usually belong to one leaked ' +
              'object graph: a detached subtree, the listener holding it and the scope holding the listener each grow ' +
              'once per leak. Trace the row with the clearest retainer first; a fix there should flatten the rest of ' +
              'its group. A match is a lead, not proof: confirm the rows share a retainer._',
          );
        }

        // A LEAK-candidate verdict is the one most often read as "unbounded".
        // Over a ladder shorter than the app's retention window it is equally
        // consistent with a bounded working set — the exact reading that was
        // published and retracted. `ladder_probe` says this; this tool did not.
        if (leakCandidates > 0) {
          lines.push('', retentionWindowCaveat(ladderSpanS));
        }

        lines.push(
          '',
          `_"Top retainer" tallies the owners of the class's ${COHORT_SAMPLES} NEWEST instances (highest node ids — V8 allocates ids monotonically, so those are the growth cohort) by the owner's shortest-path label, as \`memlab_cohort_owners\` does (call it for the full owner table); "⚙ harness" / "dev-only" marks an owner a production page does not have. ` +
            (cohortFallbacks > 0
              ? `${cohortFallbacks} class(es) past the ${COHORT_BUDGET_MS / 1000}s vote budget fell back to the first retainer of ${RETAINER_SAMPLES} instances. `
              : '') +
            'It is not a vote over the whole population. ' +
            'Voting over the population reports whoever holds the MOST instances, which is a large static collection whenever one exists, and is not what grew. ' +
            'It is a small sample of a heuristic cohort — confirm with `memlab_collection_trend` on the named collection before acting, since a retainer that is itself flat across the ladder contributed none of the growth._',
        );
        if (productionPaths.length > 0) {
          lines.push(
            '',
            `⚠ **${productionPaths.length} growing class(es) whose shortest path is a DEV path** (React DEV / Fast Refresh / devtools). ` +
              'The retainer column names that path; a production build retains them through the path below instead — fix THAT holder, or replicate on a prod-like build:',
            ...productionPaths.map(s => `- ${s}`),
          );
        }
        const lockGroups = [...requestLocks.values()].sort(
          (a, b) => b.rows.length - a.rows.length,
        );
        if (lockGroups.length > 0) {
          lines.push(
            '',
            `🔗 **${lockGroups.reduce((n, g) => n + g.rows.length, 0)} row(s) grow in lockstep with one request path** (at every interval, the growth is the same multiple of that path's requests, from run.json's request windows). The rows of one path are likely one per-request cause: trace one of them and report the group as one finding.`,
            ...lockGroups.map(
              g =>
                `- \`${clampLabel(g.lock.path, 80)}\` (+${formatNumber(g.lock.requests)} requests): ${g.rows
                  .map(r => `\`${clampLabel(r.label, 40)}\` ×${r.perRequest}`)
                  .join(', ')}`,
            ),
          );
        }
        if (documentSlotRows.length > 0) {
          lines.push(
            '',
            documentSlotNote(documentSlotCount, documentSlotRows.length),
            ...documentSlotRows.map(s => `- ${s}`),
          );
        }

        if (retainerSplits.length > 0) {
          lines.push(
            '',
            `⚠ **${retainerSplits.length} class(es) where the newest instances and the bulk population have DIFFERENT retainers.** ` +
              'That is the signature of a static collection sitting alongside an accumulating one; the newest-instance retainer is the one that grew:',
            ...retainerSplits.map(s => `- ${s}`),
          );
        }

        lines.push(
          '',
          `**${formatNumber(leakCandidates)} leak candidate(s)** of ${formatNumber(candidates.length)} growing class(es) examined` +
            (devModuleClasses > 0
              ? `; ${formatNumber(devModuleClasses)} ruled out as reached only through a non-production MODULE`
              : '') +
            (devOnlyClasses > 0
              ? `; ${formatNumber(devOnlyClasses)} ruled out as dev/automation-retained`
              : '') +
            (artifactRows.length > 0 && !include_artifacts
              ? `; ${formatNumber(artifactRows.length)} known measurement artifact(s) not shown (\`include_artifacts: true\`)`
              : '') +
            (saturatingClasses > 0
              ? `; ${formatNumber(saturatingClasses)} grew every step but SATURATING (the last step under 20% of the first: warm-up or a filling cache — \`memlab_rate_model\` and a longer ladder decide)`
              : '') +
            (oneTimeClasses > 0
              ? `; ${formatNumber(oneTimeClasses)} ONE-TIME (at least 80% of the growth in a single step, and the other steps together under \`min_growth_count\`)`
              : '') +
            (notLinearClasses > 0
              ? `; ${formatNumber(notLinearClasses)} grew every step but their Shape is not \`linear\` (a step then flat, a late step, or too few rungs to tell)`
              : '') +
            (boundedClasses > 0
              ? `; ${formatNumber(boundedClasses)} BOUNDED BY DESIGN (the collection holding the newest instance has a cap, an LRU shape or a per-entry expiry: \`memlab_bound_evidence\`; a leak only once it grows past that)`
              : '') +
            '.',
          '',
          SHAPE_RULE,
        );

        if (!showDevOnly) {
          lines.push(
            '',
            '_No dev/automation roots were found in the final snapshot, so the dev-only column is omitted — nothing here is being attributed to the inspector._',
          );
        }

        // Data, not an onboarding hint: printed even with suggestions off,
        // since the battery loads that way and this is the routing it lacks.
        const routes = routesFor(
          [
            ...candidates
              .filter(r => r.artifact == null)
              .map(r => {
                const ev = evidence.get(r.key);
                return {
                  name: r.name,
                  type: r.type,
                  netCount: r.netCount,
                  perCycle: perCycle ? r.netCount / (cycles as number) : null,
                  exampleId: (ev?.example ?? ev?.anyExample)?.id,
                };
              }),
            ...shapeRows.map(r => ({
              name: 'Object',
              type: 'object',
              props: r.props,
              netCount: r.delta,
              perCycle: perCycle ? r.delta / (cycles as number) : null,
            })),
          ],
          {
            runDir:
              run_dir != null && inputs.segmentCount <= 1 ? run_dir : undefined,
            paths: inputs.paths,
          },
        );
        if (routes.length > 0) {
          lines.push(
            '',
            '**Specialist next calls** (a tool built for each growing family, arguments filled in):',
            ...renderRoutes(routes),
          );
        }

        // Point at the single next call for the strongest candidate rather than
        // a menu: the failure mode this tool exists to fix is a plausible
        // grower being reported without anyone tracing it.
        // NOT a row the table just disowned. This filtered artifacts only,
        // so a report whose top row reads "dev-only MODULE — must not be
        // filed" still closed by telling the reader to retainer-trace it.
        const traceable = candidates.filter(r => {
          const e = evidence.get(r.key);
          if (e == null || e.example == null) return false;
          if (r.artifact != null || r.trend !== 'monotonic-up') return false;
          if (isDevModuleOnly(e)) return false;
          if (DISOWNED_KINDS.has(rowKinds.get(r.key) ?? '')) return false;
          const devShare = e.total > 0 ? e.devOnly / e.total : 0;
          return !(showDevOnly && devShare >= DEV_ONLY_SHARE);
        });
        // Rows the table calls a LEAK candidate first: the Next step pointed
        // at a larger row the same table had just said was not one.
        candidatesFirst(traceable, rowKinds);
        const strongest = traceable.at(0);
        // For a program that traces them, e.g. the analysis battery's
        // `trace_top` steps. The ids are only valid in `snapshot`.
        traceTargets = traceable.slice(0, TRACE_TARGETS_MAX).map(r => ({
          class:
            r.name === ''
              ? proseName(r)
              : clampLabel(r.name, PASTEABLE_NAME_MAX),
          type: r.type,
          node_id: (evidence.get(r.key)?.example as IHeapNode).id,
          snapshot: steps[n - 1].localPath,
        }));
        if (strongest) {
          const ev = evidence.get(strongest.key) as Evidence;
          const example = ev.example as IHeapNode;
          // The argument values below want the RAW class name, not
          // proseName(): that one collapses whitespace, truncates with an
          // ellipsis and substitutes "(unnamed <type>)" for an empty name, all
          // of which are right for prose and produce a class name that matches
          // nothing when pasted into a tool call.
          //
          // But "raw" is unbounded — for a string-typed row it is the string's
          // value, and this line interpolates it TWICE. A 4 MB name therefore
          // added 8 MB to the report. Past the cap the literal is dropped
          // entirely rather than silently clipped: a clipped class name reads
          // as pasteable and matches nothing, which is the worse failure.
          const nameArg = classNameArg(strongest, example.id);
          lines.push(
            '',
            `**Next:** confirm the top candidate before reporting it — \`memlab_retainer_trace({node_id: ${example.id}})\` on the largest traceable \`${proseName(strongest)}\` instance in the final rung, then \`memlab_dominator_chain\` on whatever owns it. Counts alone cannot distinguish a leak from a cache that grew and will be evicted.`,
            '',
            // Two tools that answer the questions a finding always ends on,
            // and that a multi-round sweep otherwise never reaches because
            // nothing in the flow names them.
            `Then, before it costs another round: \`memlab_finding_index({action: "check", retainer_path: "<the path the trace printed>", growing_classes: [${nameArg}]})\` says whether a previous round already found — or already FIXED — this exact path, and \`memlab_what_if({class_name: ${nameArg}})\` sizes what freeing the population would actually reclaim. "Is this new?" and "how much is it worth?" are the two questions a filing needs, and a retainer trace answers neither.`,
          );
        }

        if (format !== 'json') {
          const steering = steeringLine(
            notRunThisSession([
              ...steeringFromRoutes(routes),
              // As round_digest: not when the round already has an atlas.
              ...(run_dir != null &&
              inputs.segmentCount <= 1 &&
              !fs.existsSync(path.join(run_dir, 'analysis', 'growth_atlas.md'))
                ? [
                    {
                      tool: 'memlab_growth_atlas',
                      text: `\`memlab_growth_atlas({run_dir: ${JSON.stringify(run_dir)}})\``,
                      why: 'every growing cluster with its module and finding-index verdict, in one file',
                    },
                  ]
                : []),
            ]),
          );
          if (steering != null) lines.push('', steering);
        }

        // Only a call that leaves `compact` unset reads or marks the run, so
        // an explicit choice (the battery's) never changes the next default.
        // JSON output is for a program, which wants every row.
        const isCompact =
          compact ??
          (format !== 'json' &&
            describedBefore(
              'leak_report',
              run_dir != null && run_dir !== '' ? run_dir : paths.join('\n'),
            ));
        // Named sections are cut from the full report, not the compact one.
        const pickSections =
          format !== 'json' &&
          sections != null &&
          sections.length > 0 &&
          !sections.includes('all');
        const kept = pickSections
          ? cut(lines.join('\n'))
          : isCompact
            ? compactReportLines(lines.join('\n').split('\n'))
                .join('\n')
                .replace(/\n{3,}/g, '\n\n')
            : lines.join('\n');
        return structuredResult(
          capReportSize(
            compact == null && isCompact && !pickSections
              ? `${AUTO_COMPACT_NOTE}\n\n${kept}`
              : kept,
          ),
          {
            trace_targets: traceTargets,
            probe_findings: probeFound,
            dev_growth: devGrowth,
            // The table clips long class names; these are whole.
            rows: recordRows.map((r, i) => ({
              class: rowClassName(rowNames[i]),
              record_class: r.class,
              type: r.type,
              fingerprint: rowFingerprint(String(r.class), String(r.type)),
              verdict: r.verdict,
              net_count: r.net_count,
              per_cycle: r.per_cycle,
              net_size: r.net_size,
              shape: r.shape,
              settled: r.settled,
            })),
          },
          {snapshot: null, header: pathsHeader(steps.map(s => s.label))},
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

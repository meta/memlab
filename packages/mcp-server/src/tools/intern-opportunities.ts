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
import type {IHeapEdge, IHeapNode, IHeapSnapshot} from '@memlab/core';
import {z} from 'zod';
import {
  getSnapshot,
  getSnapshotMetadata,
  getSessionConfig,
} from '../heap-state.js';
import {withAnonymizedBanner} from '../anonymized-snapshot.js';
import {
  formatBytes,
  formatNumber,
  markdownTable,
  errorResult,
  toolResult,
} from '../utils.js';
import {cachedDevReach} from './dev-artifacts.js';
import {
  dominatorMeet,
  incomingLabel,
  namedHolderPath,
} from '../holder-label.js';
import {pathLabelWithSource} from '../path-source-label.js';
import {withSnapshotAt} from '../snapshot-borrow.js';
import {fileSizeRefusal, resolveSnapshotPath} from './load-snapshot.js';
import fs from 'fs';
import {isPendingPromise} from '../promise-chains.js';
import {buildStringIndex} from '../string-index.js';
import {
  SNAPSHOT_STRING_LIMIT,
  identityKeyCut,
  identityKeyText,
} from '../string-identity.js';
import {
  classifyNonProductionString,
  isHarnessToolManifestShape,
} from '../artifact-classes.js';

// V8 splits a single logical object's storage across several internal backing
// structures: a `system / PropertyArray` (named props once the object grows past
// the inline slot count), `(object properties)` / `(object elements)` arrays, and
// `(sliced string)` views. A string reached through ANY of these is still held by
// ONE logical object via ONE assignment site — interning the property at the parse
// boundary collapses it (Feedback round 5 §1/§2). Only a referrer that is a
// genuinely INDEPENDENT user structure (a real Array element, or a property on a
// different logical object) keeps the per-row instance alive after interning and
// therefore makes the savings non-capturable. This predicate identifies the
// former so it is NOT mistaken for the latter.
function isOwnStorageReferrer(ref: IHeapEdge): boolean {
  // Hidden/internal edges are V8 wiring of the object's own representation
  // (this covers the "(object properties) (internal)", "(object elements)
  // (internal)", "(sliced string) (internal)", and "Object (internal)" buckets
  // the feedback flagged as ambiguous — all of them are own-storage).
  if (ref.type === 'hidden' || ref.type === 'internal') return true;
  const fromName = ref.fromNode.name || '';
  return (
    fromName === 'system / PropertyArray' ||
    fromName === 'system / SlicedString' ||
    fromName.startsWith('(object properties)') ||
    fromName.startsWith('(object elements)') ||
    fromName.startsWith('(sliced string)')
  );
}

/**
 * Copies per value from which an over-cap group is worth an uncapped intern
 * pool for its field: a 36 KB value repeated 26× is, a 180 KB one at 4× is
 * not (keep one copy and reference it).
 */
const OVER_CAP_POOL_DUP = 8;

function isPoolableOverCap(g: {
  overCap: {unique: number; copies: number};
}): boolean {
  return (
    g.overCap.unique > 0 &&
    g.overCap.copies / g.overCap.unique >= OVER_CAP_POOL_DUP
  );
}

/**
 * One line per over-cap group: its over-cap values' copies per value and the
 * fix that fits.
 */
function overCapHint(g: InternGroup): string {
  const {unique, copies, size} = g.overCap;
  const dup = unique > 0 ? copies / unique : 0;
  const avg = copies > 0 ? size / copies : 0;
  const shape =
    g.parentShape.length > 50
      ? g.parentShape.slice(0, 47) + '…}'
      : g.parentShape;
  const head = `\`${groupLabel(g)}\` on \`${shape}\`: ${formatNumber(unique)} over-cap value(s) × ~${dup >= 10 ? Math.round(dup) : dup.toFixed(1)} copies each, ~${formatBytes(Math.round(avg))} per copy, ${formatBytes(g.savingsOverCap)} over the cap`;
  return isPoolableOverCap(g)
    ? `${head} — an uncapped intern pool for this one field (no length cap) collapses it.`
    : `${head} — not an intern-pool target: keep one copy and store a reference or a hash of it, or dedupe where the value is produced.`;
}

/** Cross-load groups whose copy layout is read (two dominator walks each). */
const LAYOUT_GROUPS = 5;

/**
 * Copies of each value kept per group, for reading where they sit and
 * whether they are in flight (at least IN_FLIGHT_SAMPLES).
 */
const GROUP_COPY_SAMPLES = 3;

// The canonical parse-boundary intern fix caps at 128 chars (the skill's
// recommended cap: interning very long, low-cardinality strings costs a large
// unique-set retention for little collapse). So the "within-load capturable"
// figure double-counts value that a COMPLIANT fix would skip. Splitting savings
// at this length lets the headline report cappable (what the 128-char fix
// reclaims) separately from over-cap (needs an uncapped pool or a different fix)
// so the reported number matches what the recommended fix actually reclaims
// (sweep feedback §3).
const CANONICAL_CAP_CHARS = 128;

/** The "property" of a list held by a property: every index is one field. */
const ANY_INDEX = '[*]';

interface IndexSpan {
  min: number;
  max: number;
}

function widenSpan(span: IndexSpan | null, i: number): IndexSpan | null {
  if (!Number.isFinite(i)) return span;
  return span == null
    ? {min: i, max: i}
    : {min: Math.min(span.min, i), max: Math.max(span.max, i)};
}

function mergeSpans(
  a: IndexSpan | null,
  b: IndexSpan | null,
): IndexSpan | null {
  if (a == null) return b;
  if (b == null) return a;
  return {min: Math.min(a.min, b.min), max: Math.max(a.max, b.max)};
}

/** `.name` for a property, `[3]` for a column, `[0..8]` for one list. */
function groupLabel(g: {
  propertyName: string;
  arrayElement?: boolean;
  indexSpan?: IndexSpan | null;
}): string {
  return g.arrayElement ? elementLabel(g) : `.${g.propertyName}`;
}

/** `[3]` for a column, `[0..8]` for the indexes of one list. */
function elementLabel(g: {
  propertyName: string;
  indexSpan?: IndexSpan | null;
}): string {
  if (g.propertyName !== ANY_INDEX || g.indexSpan == null) {
    return g.propertyName;
  }
  const {min, max} = g.indexSpan;
  return min === max ? `[${min}]` : `[${min}..${max}]`;
}

/**
 * Label the array (and, one level up, its owner) that holds a duplicated
 * array-element string, so columnar / rows-as-arrays duplication groups by a
 * meaningful owner shape (e.g. `Query._rows[]`, `Array[][] (columnar rows)`)
 * instead of a bare `Object`. Walks a bounded set of referrers with the
 * non-materializing iterator (never the O(N) `.referrers` getter). Also says
 * whether the array is held by a named property or variable
 * (`Run.job_ids[]`): a list whose indexes are one field, not columns.
 */
function arrayOwner(arrayNode: IHeapNode): {
  label: string;
  namedList: boolean;
} {
  const refs: IHeapEdge[] = [];
  arrayNode.forEachReferrer(ref => {
    refs.push(ref);
    if (refs.length >= 8) return {stop: true};
  });
  for (const ref of refs) {
    const fromName = ref.fromNode.name || '';
    if (ref.type === 'property' || ref.type === 'context') {
      const owner = fromName && fromName !== 'Object' ? fromName : 'Object';
      return {
        label: `${owner}.${String(ref.name_or_index)}[]`,
        namedList: true,
      };
    }
    if (ref.type === 'element') {
      // An array held as an element of another array = matrix / columnar rows.
      const owner = fromName && fromName !== 'Object' ? fromName : 'Array';
      return {label: `${owner}[][] (columnar rows)`, namedList: false};
    }
    if (
      (ref.type === 'hidden' || ref.type === 'internal') &&
      fromName &&
      fromName !== 'Object'
    ) {
      return {label: `${fromName}[]`, namedList: false};
    }
  }
  return {
    label:
      arrayNode.name && arrayNode.name !== 'Object'
        ? `${arrayNode.name}[]`
        : 'Array[]',
    namedList: false,
  };
}

interface InternGroup {
  propertyName: string;
  parentShape: string;
  parentShapeProps: string[];
  uniqueStrings: number;
  totalCopies: number;
  totalSize: number;
  savingsIfInterned: number;
  // savingsIfInterned split by string length at the canonical 128-char cap:
  // `savingsCappable` is what the recommended ≤128-char intern pool reclaims;
  // `savingsOverCap` is held in longer strings the cap skips (sweep feedback §3).
  savingsCappable: number;
  savingsOverCap: number;
  // The over-cap (>128-char) values alone: how many, their copies and bytes.
  // Their copies per value decide the over-cap fix, not the group's, whose
  // short values can be copied far more often.
  overCap: {unique: number; copies: number; size: number};
  topStrings: Array<{value: string; count: number; size: number}>;
  // Sampled copies of the top value held through this group (property ×
  // shape); the same value held by other groups is not among them.
  topCopyIds: number[];
  // The two copies whose holders tell a double buffer from sibling records:
  // those of the largest value held exactly twice through this group, else
  // the top value's. A value repeated within each generation can put its
  // first two copies in the same one.
  layoutCopyIds: number[];
  exampleParentId: number;
  // True when the duplicated strings are held as ARRAY ELEMENTS (columnar /
  // rows-as-arrays — e.g. a mysql2/Drizzle rowsAsArray result buffer) rather than
  // named object properties. Grouped by column index × array-owner shape and
  // folded into the within-load headline, since interning at the array-
  // construction (parse) site collapses them (sweep feedback §2).
  arrayElement?: boolean;
  // For a list held by a property (`[*]`): the lowest and highest index
  // sampled, all of them one group.
  indexSpan?: IndexSpan | null;
  // True when the group shows the partial-interning signature (each string
  // duplicated a consistent ~N×) — its savings are CROSS-load and cannot be
  // captured by a per-load/per-request intern pool (Feedback round 3 §1c).
  crossLoad?: boolean;
  // True when the duplicated instances are ALSO retained by an INDEPENDENT
  // structure (e.g. a raw array / matrix held by a different object). Interning
  // at this property reclaims ~nothing — the other referrer keeps every per-row
  // instance alive — so the shared source must be deduped or dropped instead
  // (Feedback round 4 §1: retention-aware savings). A string reached only via
  // the SAME object's own V8 backing store (PropertyArray / object-elements /
  // sliced-string) is NOT co-retained — interning still collapses it
  // (Feedback round 5 §1/§2; see isOwnStorageReferrer).
  coRetained?: boolean;
  coRetainedVia?: string;
  // True when the group is high-cardinality with few repeats (copies ÷ unique
  // below ~3) AND its strings are long on average (> ~128 bytes): a per-load
  // intern pool would have to retain a large unique set for a small collapse, so
  // the reported "savings" overstate the real win and the field should usually
  // be skipped. Bucketed OUT of the within-load headline (Feedback round 7 §1).
  lowRoi?: boolean;
  // True when the holding property/shape is framework- or infra-owned (HTTP
  // request headers, cookies, auth tokens, Next.js URL/cache context) rather
  // than application data — out of scope for an app-level parse-boundary intern
  // pool, so bucketed OUT of the within-load headline (Feedback round 7 §2).
  frameworkOwned?: boolean;
  // True when the group's strings are retained ONLY via dev/automation
  // roots — most often the attached inspector's console holding dev-build
  // log records. Interning those reclaims nothing in a real session, so
  // they are bucketed OUT of the within-load headline. Without this, a
  // measured run reported 16.4 MB "capturable" that was entirely
  // console-retained log strings; the real figure was 65.6 KB.
  devOnly?: boolean;
  // True when the duplicated content belongs to the MEASUREMENT HARNESS — the
  // CDP/devtools bridge injected into the page to drive the session — rather
  // than to the application. Detected either from the string content
  // (classifyNonProductionString) or from the parent shape being the bridge's tool
  // manifest (isHarnessToolManifestShape). None of it ships, so interning it
  // reclaims nothing in production: bucketed OUT of the within-load headline.
  // On a measured WA Web round the injected bundle was the single largest
  // "opportunity" here at 14.7 MB.
  harness?: boolean;
  harnessWhat?: string;
  // True when the copies' holders are dominated by pending async work (a
  // suspended async function or generator, a pending promise or its
  // reaction): a transient working set, gone when the work ends. Named by
  // the async frame in `inFlightVia`.
  inFlight?: boolean;
  inFlightVia?: string;
}

// --- Headline-accuracy heuristics (Feedback round 7) ----------------------
// Both operate purely on a group's already-aggregated counts / extracted shape
// props — no heap traversal — so they are O(groups), not O(nodes).

// Low-ROI: strings barely repeat (copies ÷ unique below the floor) AND are long
// on average. Interning needs a pool holding the whole unique set for a small
// collapse — high memory cost, low payoff (e.g. a ~141-char value at 2.2×).
const LOW_ROI_DUP_FLOOR = 3;
const LOW_ROI_AVG_BYTES = 128;
function isLowRoiGroup(
  uniqueStrings: number,
  totalCopies: number,
  totalSize: number,
): boolean {
  if (uniqueStrings <= 0 || totalCopies <= 0) return false;
  const dupFactor = totalCopies / uniqueStrings;
  const avgBytes = totalSize / totalCopies;
  return dupFactor < LOW_ROI_DUP_FLOOR && avgBytes > LOW_ROI_AVG_BYTES;
}

// Report a `(concatenated string)` (rope) buildup — string accumulation, not
// value duplication, which interning cannot help — once this many such nodes are
// present. Shared by the empty-results path and the main results header so the
// two call sites cannot drift out of sync.
const CONCAT_STRING_BUILDUP_FLOOR = 1_000_000;

// Framework/infra-owned: request headers, cookies, auth tokens, and Next.js
// URL/cache context. Matched by property name and by tell-tale property names in
// the parent shape.
// NOTE: deliberately excludes the generic single-word `via` — though HTTP `Via`
// is a real header, `via` is a plausible application property name and an exact
// match would misclassify app data as framework-owned. Real `Via` headers are
// still caught by the `x-`/`sec-` prefixes and the parent-shape header-bag check.
// The `.+_oauth_token` / `.+-access-token` alternatives intentionally match any
// non-empty prefix: a property name ending in those suffixes is auth-token data
// regardless of prefix. `.+` (not `.*`) keeps bare `_oauth_token` /
// `-access-token` from matching.
const FRAMEWORK_PROP_RE =
  /^(cookie|set-cookie|user-agent|accept-language|accept-encoding|referer|referrer|x-[a-z0-9-]+|sec-[a-z0-9-]+|proxied_to_master|.+_oauth_token|.+-access-token)$/i;
const FRAMEWORK_SHAPE_NAME_RE = /^(URLContext|IncomingMessage|ServerResponse)$/;
const FRAMEWORK_SHAPE_PROPS = new Set([
  'cookie',
  'user-agent',
  'accept-language',
  'x-fb-validated-client-cert',
  'proxied_to_master',
  'intern_oauth_token',
]);
function isFrameworkOwned(
  propertyName: string,
  parentShape: string,
  parentShapeProps: string[],
): boolean {
  if (FRAMEWORK_PROP_RE.test(propertyName)) return true;
  if (FRAMEWORK_SHAPE_NAME_RE.test(parentShape)) return true;
  // Next.js incremental-cache / route context shape.
  if (
    parentShapeProps.includes('defaultLocale') &&
    parentShapeProps.includes('incrementalCache')
  ) {
    return true;
  }
  // A request-header bag: two or more header-ish props in the same shape.
  // Deliberately heuristic, with two accepted trade-offs (kept conservative
  // rather than tightened, since tuning needs real heap data):
  //  • False negative: `parentShapeProps` is the upstream sample, capped at 12
  //    entries and pre-sorted alphabetically, so an anonymous header bag whose
  //    12 alphabetically-first props are not header-ish slips through. The
  //    common named shapes are still caught by FRAMEWORK_SHAPE_NAME_RE above.
  //  • False positive: an app object that genuinely models ≥2 of these
  //    HTTP-specific names (e.g. `cookie` + `user-agent`) is misclassified. The
  //    names are HTTP-specific enough that this is rare; `>= 2` (not `>= 1`)
  //    guards the most likely single-field collisions.
  let headerish = 0;
  for (const p of parentShapeProps) {
    if (FRAMEWORK_SHAPE_PROPS.has(p)) headerish++;
  }
  return headerish >= 2;
}

/** Async frames whose dominance makes what they hold in-flight work. */
const ASYNC_FRAME =
  /^(Generator|AsyncGenerator|AsyncGeneratorRequest|AsyncFunctionAwaitClosure|system \/ PromiseReaction)$/;

/**
 * The pending async frame that dominates `node`, if one does: then `node`
 * is reachable only through that work (a suspended async function or
 * generator, a pending promise), and is freed when it ends.
 */
export function inFlightFrame(node: IHeapNode, maxHops = 80): IHeapNode | null {
  let cur: IHeapNode | null = node;
  for (let i = 0; cur != null && cur.id > 3 && i < maxHops; i++) {
    if (
      (cur.type === 'object' || cur.type === 'hidden') &&
      (ASYNC_FRAME.test(cur.name) || isPendingPromise(cur))
    ) {
      return cur;
    }
    const next: IHeapNode | null = cur.dominatorNode ?? null;
    if (next == null || next.id === cur.id) break;
    cur = next;
  }
  return null;
}

/** Copies of a group sampled for the in-flight check. */
const IN_FLIGHT_SAMPLES = 3;

/**
 * Where the copies of one duplicated value sit, read from two of them:
 * `datasets` when their dominator chains meet above two holders that each
 * retain a large share of the group (two generations of one dataset, a
 * double buffer); `fields` when they meet at one record that holds them under
 * two of its own named fields (a raw and a parsed form of one record);
 * `records` when they meet above two other small holders (the same value
 * copied into sibling records of one collection, a structural duplication
 * that a retention fix does not touch).
 */
export interface CopyLayout {
  kind: 'datasets' | 'fields' | 'records';
  /** The owning root: where the two copies' dominator chains meet. */
  root: string;
  /** How each side hangs off it (`.stale`, `["run-5"]`), when named. */
  sides: [string | null, string | null];
}

/** A side retaining this share of the group's bytes is a whole dataset. */
const DATASET_SHARE = 0.25;

/**
 * A record has a few named fields; an object with more is read as a
 * dictionary of records keyed by name, whose entries are sibling records.
 */
const RECORD_FIELDS_MAX = 32;

const COLLECTION_NAME = /^(Array|Map|Set|WeakMap|WeakSet|system \/ .*)$/;

/** The field of `meet` that holds `side` directly, or null. */
function ownField(meet: IHeapNode, side: IHeapNode): string | null {
  const e = side.pathEdge ?? null;
  if (e == null || e.type !== 'property' || e.fromNode.id !== meet.id) {
    return null;
  }
  return String(e.name_or_index);
}

/** Whether `meet` reads as one record rather than a collection of them. */
function isRecord(meet: IHeapNode): boolean {
  if (meet.type !== 'object' || COLLECTION_NAME.test(meet.name)) return false;
  let fields = 0;
  for (const e of meet.references) {
    if (e.type === 'property' && e.name_or_index !== '__proto__') fields++;
  }
  return fields <= RECORD_FIELDS_MAX;
}

export function copyLayout(
  snapshot: IHeapSnapshot,
  copyIds: readonly number[],
  groupBytes: number,
): CopyLayout | null {
  const copies: IHeapNode[] = [];
  for (const id of copyIds) {
    const n = snapshot.getNodeById(id);
    if (n != null) copies.push(n);
    if (copies.length === 2) break;
  }
  if (copies.length < 2) return null;
  const met = dominatorMeet(copies[0], copies[1]);
  if (met == null) return null;
  const [a, b] = met.sides;
  const floor = groupBytes * DATASET_SHARE;
  const fieldA = ownField(met.meet, a);
  const fieldB = ownField(met.meet, b);
  const kind =
    a.retainedSize >= floor && b.retainedSize >= floor
      ? 'datasets'
      : fieldA != null &&
          fieldB != null &&
          fieldA !== fieldB &&
          isRecord(met.meet)
        ? 'fields'
        : 'records';
  return {
    kind,
    root: `${pathLabelWithSource(snapshot, met.meet)} (@${met.meet.id} ${met.meet.name || met.meet.type})`,
    sides: [incomingLabel(a), incomingLabel(b)],
  };
}

function sidesText(l: CopyLayout): string {
  const named = l.sides.filter((x): x is string => x != null);
  return named.length === 2 ? ` (\`${named[0]}\` and \`${named[1]}\`)` : '';
}

/** One clause for a verdict line: where a group's copies sit. */
export function layoutClause(l: CopyLayout): string {
  if (l.kind === 'datasets') {
    return `the copies of a sample value sit in two datasets${sidesText(l)} under ${l.root}`;
  }
  if (l.kind === 'fields') {
    return `the copies of a sample value sit in two fields${sidesText(l)} of one record, ${l.root}: the record keeps the value twice, typically as a raw and a parsed form. Keep one copy (store only the parsed form, or drop the raw field once it is parsed); no intern pool, shared or per request, replaces that`;
  }
  return `the copies of a sample value sit in sibling records${sidesText(l)} of one collection, ${l.root}: each record holds its own copy, which is structural duplication, not two generations`;
}

/**
 * The fix sentence of a structural (~2×, not double-buffer) verdict, after
 * its layout clause; a `fields` clause already names its fix.
 */
function structuralFix(l: CopyLayout): string {
  return l.kind === 'fields'
    ? ''
    : ' Fix it where the records are built: intern the values at construction, or share one list between the records.';
}

/**
 * The layout a structural verdict leads with (the kind holding more of the
 * ~2× bytes) and the text after its layout clause: its fix, and when the
 * other kind holds bytes too, those bytes with their own fix, so `records`
 * bytes always get the records fix even when a `fields` group leads.
 */
export function structuralVerdictParts(
  parts: ReadonlyArray<{layout: CopyLayout; savings: number}>,
): {lead: CopyLayout; tail: string} | null {
  const bytes = (kind: CopyLayout['kind']) =>
    parts
      .filter(p => p.layout.kind === kind)
      .reduce((sum, p) => sum + p.savings, 0);
  const records = bytes('records');
  const fields = bytes('fields');
  const leadKind = records >= fields ? 'records' : 'fields';
  const lead = parts.find(p => p.layout.kind === leadKind)?.layout;
  if (lead == null) return null;
  let tail = structuralFix(lead);
  if (leadKind === 'records' && fields > 0) {
    tail += ` Another ${formatBytes(fields)} sits in two fields of one record: keep one copy of each value there.`;
  } else if (leadKind === 'fields' && records > 0) {
    tail += ` Another ${formatBytes(records)} sits in sibling records of one collection.${structuralFix({...lead, kind: 'records'})}`;
  }
  return {lead, tail};
}

type ToolReply = ReturnType<typeof toolResult>;

/** The parameters the per-snapshot run takes. */
interface InternArgs {
  limit: number;
  min_copies: number;
  min_savings: number;
  summary_only: boolean;
}

/** The largest object by retained size, with where it hangs. */
function topRetainer(snapshot: IHeapSnapshot): string {
  let best: IHeapNode | null = null;
  snapshot.nodes.forEach(n => {
    if (n.id <= 3 || (n.type !== 'object' && n.type !== 'closure')) return;
    if (best == null || n.retainedSize > best.retainedSize) best = n;
  });
  const b = best as IHeapNode | null;
  if (b == null) return '—';
  const held = namedHolderPath(b);
  return `@${b.id} ${b.name || b.type} ${formatBytes(b.retainedSize)}${held != null ? `, via ${held}` : ''}`;
}

/**
 * A summary report's verdict for one `daily_sweep` cell: its first sentence,
 * shortened at a word boundary. A cut at a fixed width can stop inside a
 * number, so "Includes 3.0 MB" read as "Includes 3.".
 */
export function sweepVerdict(text: string, max = 110): string {
  const line = /^Verdict: (.*)$/m.exec(text)?.[1]?.replace(/\*\*/g, '');
  if (line == null) return '—';
  // A period after an abbreviation (`e.g.`, `vs.`) does not end the sentence.
  const first = line.split(
    /(?<=\.)(?<!\b(?:[Ee]\.g|[Ii]\.e|vs|etc|cf|approx|incl)\.)\s+(?=[A-Z])/,
  )[0];
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:—-]+$/, '')}…`;
}

/** One row per snapshot of `daily_sweep`, read from each summary report. */
async function dailySweep(
  args: InternArgs & {daily_sweep?: string[]},
  run: (a: InternArgs) => Promise<ToolReply>,
): Promise<ToolReply> {
  const rows: string[][] = [];
  // Every file is resolved and size-checked before any is parsed: an
  // oversized one late in the list is refused at once, not after the loads
  // before it, and never parsed past the per-file limit a load would apply.
  const plan = (args.daily_sweep ?? []).map(file => {
    try {
      const {localPath, fetchedFrom} = resolveSnapshotPath(file);
      if (!fs.existsSync(localPath)) return {file, row: 'MISSING'};
      const sizeMB = fs.statSync(localPath).size / (1024 * 1024);
      const refusal = fileSizeRefusal(
        file,
        localPath,
        sizeMB,
        undefined,
        fetchedFrom != null,
      );
      return refusal != null
        ? {
            file,
            row: `refused: ${refusal.slice(0, 160)} (load it first with memlab_load_snapshot; a loaded file is read without the limit)`,
          }
        : {file, local: localPath};
    } catch (err) {
      return {
        file,
        row: `error: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`,
      };
    }
  });
  for (const p of plan) {
    const file = p.file;
    if (p.local == null) {
      rows.push([file, p.row ?? 'MISSING', '—', '—', '—', '—']);
      continue;
    }
    const local = p.local;
    try {
      const row = await withSnapshotAt(local, async snapshot => {
        const r = (await run({...args, summary_only: true})) as unknown as {
          content?: Array<{text?: string}>;
          isError?: boolean;
        };
        const text = (r.content ?? []).map(c => c.text ?? '').join('\n');
        if (r.isError === true) {
          return [file, `error: ${text.slice(0, 120)}`, '—', '—', '—', '—'];
        }
        const verdict = sweepVerdict(text);
        const within =
          /Within-load \([^)]*\): ([\d.,]+ [KMG]?B)/.exec(text)?.[1] ?? '0 B';
        const cappable = /≤128-char cappable \([^)]*\): ([\d.,]+ [KMG]?B)/.exec(
          text,
        )?.[1];
        const top = text
          .split('\n')
          .find(l => /^\| [.[]/.test(l))
          ?.split('|')
          .map(c => c.trim())
          .filter(Boolean);
        return [
          file,
          cappable != null ? `${within} (${cappable} cappable)` : within,
          verdict,
          top != null ? `${top[0]} on ${top[1]} (${top[7] ?? '?'})` : '—',
          topRetainer(snapshot),
          `${formatNumber(snapshot.nodes.length)} nodes`,
        ];
      });
      rows.push(row);
    } catch (err) {
      rows.push([
        file,
        `error: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`,
        '—',
        '—',
        '—',
        '—',
      ]);
    }
  }
  return toolResult(
    [
      `# String interning daily sweep (${formatNumber(rows.length)} snapshot(s))`,
      '',
      markdownTable(
        [
          'Snapshot',
          'Within-load',
          'Verdict',
          'Top group (savings)',
          'Largest retainer',
          'Size',
        ],
        rows,
      ),
      '',
      "_Each row is that snapshot's `summary_only` report; run the tool on one snapshot for its groups._",
    ].join('\n'),
  );
}

export function registerInternOpportunities(server: McpServer): void {
  server.tool(
    'memlab_intern_opportunities',
    'Identify string interning opportunities by grouping duplicated strings by the property name and parent object shape that holds them. Shows total savings per (property × shape) combination — the key metric for deciding where to add a string interning pool. Also surfaces ARRAY-ELEMENT / columnar duplication (strings held as elements of a rowsAsArray / string[][] result buffer — a common Nest mysql2/Drizzle shape) as first-class groups keyed by column index and array-owner shape (a list held by a property, such as `Run.job_ids[]`, is one group over all its indexes, shown as `[0..8]`), folded into the within-load headline; these are marked with a filled square and fixed by interning at the array-construction/parse site. The within-load figure is split at the canonical 128-char intern cap into cappable (<=128 chars, what the recommended fix reclaims) vs over-cap (longer strings the cap skips), so the headline matches what a compliant fix actually reclaims. Replaces the manual workflow of: duplicated_strings → retainer_summary → codebase grep. ' +
      'For each cross-load group it reads where two copies of a value it holds twice (else of its top value) sit, two datasets (a double buffer), two fields of one record (a raw and a parsed form: keep one copy) or sibling records of one collection (structural duplication), and names the owning root, so the ~2× retention-bug verdict is given only for the former. ' +
      'Retention-aware: flags groups whose duplicated instances are ALSO held by another structure (e.g. a raw array/matrix) as "co-retained" — interning the property there reclaims ~0, so the savings are reported separately and you must dedupe the shared source instead. ' +
      'The headline "within-load capturable" figure also excludes framework/infra-owned strings (HTTP headers, cookies, auth tokens, Next.js URL/cache context), in-flight groups held only through pending async work (a suspended async function or generator, a pending promise: a transient working set), measurement-harness content (the CDP/devtools bridge injected to drive the session — an injected bundle can be the single largest "opportunity" in a driven snapshot while reclaiming nothing in production), and low-ROI groups (high-cardinality + long strings, where the intern pool costs more than it saves), reporting each in its own bucket; and it flags concatenated-string (rope) buildup, which is accumulation rather than duplication and cannot be interned. ' +
      '⚠ Full-heap scan (builds string-duplication groups) — slow and memory-heavy on very large heaps (millions of nodes); raise min_copies / min_savings to bound it.',
    {
      limit: z
        .number()
        .optional()
        .default(15)
        .describe('Maximum number of intern groups to return (default 15)'),
      min_copies: z
        .number()
        .optional()
        .default(100)
        .describe(
          'Minimum total copies across all strings in a group (default 100)',
        ),
      min_savings: z
        .number()
        .optional()
        .default(102400)
        .describe(
          'Minimum savings in bytes to include a group (default 100 KB)',
        ),
      summary_only: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Triage mode: return only the headline savings split (within-load / co-retained / cross-load, the over-cap part split by copies per value), a one-line verdict, the ranked group table, one fix line per over-cap group and where the cross-load copies sit — dropping the per-group top-strings, the "How to fix" block, and "Next steps". Ideal for screening many snapshots without flooding context.',
        ),
      daily_sweep: z
        .array(z.string())
        .min(1)
        .max(20)
        .optional()
        .describe(
          'Screen several snapshots in one call: local paths, remote URLs or bare snapshot filenames. Each is loaded in turn (a full load, released after unless already resident) and gets one row: within-load and cappable bytes, the verdict, the top group, and the largest retainer with its Map key or holder. Loads are sequential, so for large captures run it with memlab_start_job.',
        ),
    },
    async function internHandler({
      limit,
      min_copies,
      min_savings,
      summary_only,
      daily_sweep,
    }): Promise<ToolReply> {
      if (daily_sweep != null) {
        return dailySweep(
          {limit, min_copies, min_savings, summary_only, daily_sweep},
          a => internHandler({...a, daily_sweep: undefined}),
        );
      }
      try {
        const snapshot = getSnapshot();
        const meta = getSnapshotMetadata();
        const totalSize = meta?.totalSize ?? 0;

        // Step 1: per-value string duplication index.
        //
        // Shared with memlab_duplicated_strings and cached per snapshot, so the
        // two tools (routinely run back to back) walk the string nodes once
        // between them rather than once each. The dev-root reachability pass is
        // requested here because only this tool needs it: strings retained ONLY
        // through a dev/automation root — overwhelmingly the attached
        // inspector's console holding dev-build log records — cannot be
        // reclaimed by an intern pool in production, and counting them inflates
        // the headline saving.
        //
        // `(concatenated string)` (cons/rope) nodes are counted by the same
        // index: a heap dominated by them is string ACCUMULATION (repeated `+=`
        // / join into a long-lived buffer), NOT value duplication, and
        // interning cannot help. Flagging the pattern beats reporting a tiny
        // interning win against it. (Feedback round 7 §4.)
        const {reached: productionReachable} = cachedDevReach(snapshot);
        const isDevOnlyNode = (node: IHeapNode): boolean =>
          productionReachable != null &&
          productionReachable[node.nodeIndex] === 0;

        const stringIndex = buildStringIndex(snapshot, {
          withDevOnly: true,
          isDevOnlyNode,
        });
        const stringMap = stringIndex.byValue;
        const concatStringCount = stringIndex.concatStringCount;
        const concatStringSize = stringIndex.concatStringSize;

        // Step 2: For duplicated strings, sample referrers to get property × shape
        const groupMap = new Map<
          string,
          {
            propertyName: string;
            parentShapeProps: string[];
            parentShapeKey: string;
            strings: Map<
              string,
              {count: number; size: number; copyIds: number[]}
            >;
            totalCopies: number;
            totalSize: number;
            // Copies whose string nodes are retained only via dev/automation
            // roots, extrapolated from the same sample as totalCopies.
            devOnlyCopies: number;
            exampleParentId: number;
            groupSamples: number;
            coRetainedSamples: number;
            coRetainedVia?: string;
            arrayElement: boolean;
            indexSpan: IndexSpan | null;
          }
        >();

        for (const [value, stats] of stringMap) {
          if (stats.count < 2) continue;

          // Sample referrers to determine which (property, shape) groups hold this string
          const groupDist = new Map<
            string,
            {
              sampledCount: number;
              copyIds: number[];
              propName: string;
              parentProps: string[];
              shapeKey: string;
              parentId: number;
              sampleRetained: number;
              // How many sampled instances of this string are ALSO referenced
              // by a structure other than the grouping parent (co-retention).
              coRetainedCount: number;
              coRetainedVia?: string;
              arrayElement: boolean;
              indexSpan: IndexSpan | null;
            }
          >();
          let samplesProcessed = 0;

          for (const nodeId of stats.exampleIds) {
            const node = snapshot.getNodeById(nodeId);
            if (!node) continue;

            // Gather a bounded set of this instance's referrers once, so we can
            // both (a) pick the primary property/context referrer for grouping
            // and (b) detect co-retention: if the exact same string instance is
            // also held by an INDEPENDENT structure (e.g. a raw array/matrix
            // cell on a different object), interning at the property assignment
            // site frees ~nothing because the other referrer keeps the per-row
            // instance alive. This is the difference between a fix that reclaims
            // the bytes and one that reclaims ~0 (Feedback round 4 §1:
            // retention-aware savings).
            // Collect up to 8 referrers via the streaming iterator, NOT the
            // `node.referrers` getter: that getter materializes a JS array of
            // ALL incoming edges on every access, so a string referenced N times
            // (common low-cardinality values are referenced 1000s of times) pays
            // O(N) per sample. forEachReferrer stops after 8 without building the
            // full array.
            const refs: IHeapEdge[] = [];
            node.forEachReferrer(ref => {
              refs.push(ref);
              if (refs.length >= 8) return {stop: true};
            });

            // Primary referrer = first property/context edge (assignment site).
            // If there is none, fall back to an array-element referrer so strings
            // held as ARRAY ELEMENTS (columnar / rows-as-arrays — a very common
            // Nest shape: mysql2/Drizzle rowsAsArray SELECT buffers) become a
            // first-class group instead of being silently dropped. Previously the
            // biggest single win of a sweep could hide because it was columnar
            // (sweep feedback §2).
            let primary: IHeapEdge | null = null;
            for (const ref of refs) {
              if (ref.type === 'property' || ref.type === 'context') {
                primary = ref;
                break;
              }
            }
            let isArrayElement = false;
            if (!primary) {
              for (const ref of refs) {
                if (ref.type === 'element') {
                  primary = ref;
                  isArrayElement = true;
                  break;
                }
              }
            }
            if (!primary) continue;
            const parent = primary.fromNode;

            // Co-retained ONLY if a referrer comes from a genuinely independent
            // structure. A referrer that is the same object's own V8 backing
            // store (PropertyArray / object-elements / sliced-string, or any
            // hidden/internal edge) still collapses under interning, so it must
            // NOT be counted as co-retention — counting it was discounting the
            // biggest real wins by ~2× (Feedback round 5 §1/§2).
            let coRetainedVia: string | undefined;
            for (const ref of refs) {
              if (ref.fromNode.id === parent.id) continue;
              if (isOwnStorageReferrer(ref)) continue;
              const fromName = ref.fromNode.name || 'Object';
              if (ref.type === 'element') {
                coRetainedVia =
                  (fromName === 'Object' || fromName === ''
                    ? 'Array'
                    : fromName) + '[] (array element)';
              } else if (ref.type === 'property' || ref.type === 'context') {
                coRetainedVia = `${fromName}.${String(ref.name_or_index)}`;
              } else {
                coRetainedVia = `${fromName} (${ref.type})`;
              }
              break;
            }

            // Fingerprint the parent shape from up to 12 property names.
            // CRITICAL: never touch `parent.references` — that getter
            // materializes a JS array of ALL outgoing edges on every access, so
            // on a giant parent (a map/config object, or one with a huge backing
            // store) it is O(edge_count) PER SAMPLE PER duplicated string and
            // wedges the tool (observed: avg 185k, max 504k edges, ~390k of
            // ~978k samples on one real heap). `edge_count` is O(1): skip shape
            // detection for oversized parents (they are not the row-shaped
            // objects we intern — grouping them by node name is enough), and for
            // the rest use the non-materializing `forEachReference` iterator with
            // an absolute visit cap as a backstop.
            const parentProps: string[] = [];
            let shapeKey: string;
            let namedList = false;
            if (isArrayElement) {
              // Arrays carry element edges, not a property shape — label by the
              // array's owner (one level up) so columnar rows group by owner.
              ({label: shapeKey, namedList} = arrayOwner(parent));
            } else {
              const PARENT_EDGE_GUARD = 1024;
              const PARENT_SCAN_CAP = 256;
              if (parent.edge_count <= PARENT_EDGE_GUARD) {
                let scanned = 0;
                parent.forEachReference(edge => {
                  if (++scanned > PARENT_SCAN_CAP) return {stop: true};
                  if (edge.type === 'property') {
                    parentProps.push(String(edge.name_or_index));
                    if (parentProps.length >= 12) return {stop: true};
                  }
                });
              }
              parentProps.sort();
              shapeKey =
                parent.name !== 'Object'
                  ? parent.name
                  : parentProps.length > 0
                    ? `{${parentProps.join(',')}}`
                    : 'Object';
            }

            // For array elements, key the "property" by the column index so a
            // fixed column across rows groups together (e.g. `[3]`). A list
            // held by a property (`Run.job_ids[]`) has no columns: its
            // indexes are one field, so they are one group (`[*]`) instead of
            // one row per index.
            const elementIndex = isArrayElement
              ? Number(primary.name_or_index)
              : NaN;
            const propName = isArrayElement
              ? namedList
                ? ANY_INDEX
                : `[${String(primary.name_or_index)}]`
              : String(primary.name_or_index);
            const groupKey = `${propName}::${shapeKey}`;
            const dist = groupDist.get(groupKey);
            if (dist) {
              dist.sampledCount++;
              if (dist.copyIds.length < GROUP_COPY_SAMPLES) {
                dist.copyIds.push(nodeId);
              }
              dist.sampleRetained += node.retainedSize;
              dist.indexSpan = widenSpan(dist.indexSpan, elementIndex);
              if (coRetainedVia) {
                dist.coRetainedCount++;
                if (!dist.coRetainedVia) dist.coRetainedVia = coRetainedVia;
              }
            } else {
              groupDist.set(groupKey, {
                sampledCount: 1,
                copyIds: [nodeId],
                propName,
                parentProps,
                shapeKey,
                parentId: parent.id,
                sampleRetained: node.retainedSize,
                coRetainedCount: coRetainedVia ? 1 : 0,
                coRetainedVia,
                arrayElement: isArrayElement,
                indexSpan: widenSpan(null, elementIndex),
              });
            }
            samplesProcessed++;
          }

          if (samplesProcessed === 0) continue;

          // Extrapolate true counts from sample using stats.count
          for (const [groupKey, dist] of groupDist) {
            const scaleFactor = stats.count / samplesProcessed;
            const trueCount = Math.round(dist.sampledCount * scaleFactor);
            const trueSize =
              stats.totalSize * (dist.sampledCount / samplesProcessed);
            const devOnlyShare =
              stats.count > 0 ? stats.devOnlyCount / stats.count : 0;
            const trueDevOnly = trueCount * devOnlyShare;

            const existing = groupMap.get(groupKey);
            if (existing) {
              const strEntry = existing.strings.get(value);
              if (strEntry) {
                strEntry.count += trueCount;
                strEntry.size += trueSize;
              } else {
                existing.strings.set(value, {
                  count: trueCount,
                  size: trueSize,
                  copyIds: dist.copyIds,
                });
              }
              existing.totalCopies += trueCount;
              existing.totalSize += trueSize;
              existing.devOnlyCopies += trueDevOnly;
              existing.groupSamples += dist.sampledCount;
              existing.coRetainedSamples += dist.coRetainedCount;
              if (!existing.coRetainedVia && dist.coRetainedVia) {
                existing.coRetainedVia = dist.coRetainedVia;
              }
              // OR the flag across samples rather than trusting the first: if a
              // key is ever reached from both an element and a non-element
              // referrer (e.g. a property literally named `[N]`), the group is
              // still treated as columnar so the label/marker/totals stay
              // consistent.
              existing.arrayElement =
                existing.arrayElement || dist.arrayElement;
              existing.indexSpan = mergeSpans(
                existing.indexSpan,
                dist.indexSpan,
              );
            } else {
              groupMap.set(groupKey, {
                propertyName: dist.propName,
                parentShapeProps: dist.parentProps,
                parentShapeKey: dist.shapeKey,
                strings: new Map([
                  [
                    value,
                    {count: trueCount, size: trueSize, copyIds: dist.copyIds},
                  ],
                ]),
                totalCopies: trueCount,
                totalSize: trueSize,
                devOnlyCopies: trueDevOnly,
                exampleParentId: dist.parentId,
                groupSamples: dist.sampledCount,
                coRetainedSamples: dist.coRetainedCount,
                coRetainedVia: dist.coRetainedVia,
                arrayElement: dist.arrayElement,
                indexSpan: dist.indexSpan,
              });
            }
          }
        }

        // Step 3: Compute savings and filter
        const groups: InternGroup[] = [];
        for (const g of groupMap.values()) {
          if (g.totalCopies < min_copies) continue;

          let savingsIfInterned = 0;
          let savingsCappable = 0;
          let savingsOverCap = 0;
          // Savings attributable to harness-injected string CONTENT. Compared
          // against savingsIfInterned below rather than tripping on the first
          // match, so one stray bridge string in an otherwise-app group does
          // not relabel the whole group.
          let savingsHarness = 0;
          let harnessWhat: string | undefined;
          const topStrings: Array<{
            value: string;
            count: number;
            size: number;
          }> = [];
          let pair: {size: number; copyIds: number[]} | null = null;
          const overCap = {unique: 0, copies: 0, size: 0};

          for (const [value, strStats] of g.strings) {
            if (value.length > CANONICAL_CAP_CHARS) {
              overCap.unique++;
              overCap.copies += strStats.count;
              overCap.size += strStats.size;
            }
            if (
              strStats.count === 2 &&
              strStats.copyIds.length === 2 &&
              (pair == null || strStats.size > pair.size)
            ) {
              pair = strStats;
            }
            if (strStats.count > 1) {
              const perCopy = strStats.size / strStats.count;
              const s = (strStats.count - 1) * perCopy;
              savingsIfInterned += s;
              // A ≤128-char value is what the canonical intern fix would cap and
              // reclaim; longer values are skipped by that cap (feedback §3).
              if (value.length <= CANONICAL_CAP_CHARS) savingsCappable += s;
              else savingsOverCap += s;
              const nonProd = classifyNonProductionString(value);
              if (nonProd != null) {
                savingsHarness += s;
                if (!harnessWhat) {
                  harnessWhat =
                    nonProd.kind === 'dev-build'
                      ? `${nonProd.what} — DEV build only, absent in production`
                      : nonProd.what;
                }
              }
            }
            topStrings.push({
              value,
              count: strStats.count,
              size: strStats.size,
            });
          }

          if (savingsIfInterned < min_savings) continue;

          topStrings.sort((a, b) => b.size - a.size);

          // Co-retained when the majority of sampled instances are also held by
          // another structure — interning the property alone reclaims ~0.
          const coRetained =
            g.coRetainedSamples > 0 &&
            g.coRetainedSamples >= g.groupSamples * 0.5;

          // Harness by CONTENT (majority of the group's savings sits in
          // bridge-injected strings) or by SHAPE (the parent is one of the
          // bridge's tool-manifest entries, whose long `.description` strings a
          // per-load pool would happily "save"). The shape test is what catches
          // the manifest — its descriptions are ordinary English and no content
          // signature can distinguish them from app copy.
          const harnessShape = isHarnessToolManifestShape(g.parentShapeProps);
          const harness =
            harnessShape ||
            (savingsIfInterned > 0 &&
              savingsHarness >= savingsIfInterned * 0.5);

          groups.push({
            propertyName: g.propertyName,
            parentShape: g.parentShapeKey,
            parentShapeProps: g.parentShapeProps,
            uniqueStrings: g.strings.size,
            totalCopies: g.totalCopies,
            totalSize: g.totalSize,
            savingsIfInterned,
            savingsCappable,
            savingsOverCap,
            overCap,
            topStrings: topStrings.slice(0, 3),
            topCopyIds:
              topStrings.length > 0
                ? (g.strings.get(topStrings[0].value)?.copyIds ?? [])
                : [],
            layoutCopyIds:
              pair?.copyIds ??
              (topStrings.length > 0
                ? (g.strings.get(topStrings[0].value)?.copyIds ?? [])
                : []),
            exampleParentId: g.exampleParentId,
            arrayElement: g.arrayElement,
            indexSpan: g.indexSpan,
            coRetained,
            coRetainedVia: coRetained ? g.coRetainedVia : undefined,
            lowRoi: isLowRoiGroup(g.strings.size, g.totalCopies, g.totalSize),
            frameworkOwned: isFrameworkOwned(
              g.propertyName,
              g.parentShapeKey,
              g.parentShapeProps,
            ),
            // Majority-dev-only rather than any-dev-only: a group can legitimately
            // mix a few console-held copies with real app data, and only a group
            // that is essentially all inspector-held should leave the headline.
            devOnly:
              g.totalCopies > 0 && g.devOnlyCopies / g.totalCopies >= 0.8,
            harness,
            harnessWhat: harness
              ? (harnessWhat ??
                'automation/devtools bridge tool manifest (.description strings)')
              : undefined,
          });
        }

        groups.sort((a, b) => b.savingsIfInterned - a.savingsIfInterned);
        const shown = groups.slice(0, limit);

        // In flight: most sampled copies of the group's top value, held
        // through this group, are held only through pending async work. A
        // dominator walk per copy.
        for (const g of shown) {
          const ids = g.topCopyIds.slice(0, IN_FLIGHT_SAMPLES);
          let hits = 0;
          let via: IHeapNode | null = null;
          for (const id of ids) {
            const n = snapshot.getNodeById(id);
            const f = n != null ? inFlightFrame(n) : null;
            if (f != null) {
              hits++;
              via ??= f;
            }
          }
          if (ids.length > 0 && hits * 2 > ids.length && via != null) {
            g.inFlight = true;
            g.inFlightVia = `${via.name} @${via.id}`;
          }
        }

        if (shown.length === 0) {
          // The property×shape grouping above only sees strings held as named
          // OBJECT PROPERTIES. Strings held as ARRAY ELEMENTS (columnar /
          // rows-as-arrays — e.g. a DB driver's string[][] result buffer) never
          // form a property group, so a heap can show millions of duplicated
          // cells yet report zero opportunities here. Cross-check the already-
          // built stringMap (in-memory Map iteration — no extra heap traversal)
          // and surface the heaviest duplicates so the user isn't dead-ended.
          const arrayDupes: Array<{
            value: string;
            count: number;
            savings: number;
          }> = [];
          for (const [value, s] of stringMap) {
            if (s.count < min_copies) continue;
            const savings = (s.totalSize * (s.count - 1)) / s.count;
            if (savings < min_savings) continue;
            arrayDupes.push({value, count: s.count, savings});
          }
          arrayDupes.sort((a, b) => b.savings - a.savings);

          let msg = `No significant interning opportunities found (min ${formatNumber(min_copies)} copies, min ${formatBytes(min_savings)} savings). Try lowering thresholds. If the heap is instead dominated by a few large strings/objects (not many small duplicates), interning won't help — use memlab_largest_objects or memlab_sliced_strings to investigate blob retention.`;
          if (concatStringCount > CONCAT_STRING_BUILDUP_FLOOR) {
            msg += `\n\n⚠ Concatenated-string buildup: ${formatNumber(concatStringCount)} \`(concatenated string)\` nodes (~${formatBytes(concatStringSize)} self-size). This is string ACCUMULATION (repeated \`+=\` / join into a long-lived buffer), NOT value duplication — interning cannot help. Investigate with memlab_largest_objects / memlab_sliced_strings and trace the retaining structure.`;
          }
          if (arrayDupes.length > 0) {
            const totalDup = arrayDupes.reduce((a, d) => a + d.savings, 0);
            const top = arrayDupes
              .slice(0, 5)
              .map(
                d =>
                  `  • ${JSON.stringify(
                    d.value.length > 40 ? d.value.slice(0, 40) + '…' : d.value,
                  )} ×${formatNumber(d.count)} (~${formatBytes(d.savings)})`,
              )
              .join('\n');
            msg += `\n\n⚠ However, ${formatNumber(
              arrayDupes.length,
            )} value(s) are heavily duplicated (~${formatBytes(
              totalDup,
            )} total) but were NOT surfaced as property groups above. This is expected when they are held as ARRAY ELEMENTS / columnar rows (e.g. a string[][] query-result buffer) rather than object properties — but it can also happen when their property groups fell below the min_copies / min_savings thresholds. If they are array elements, interning at the array-construction (parse) site collapses them; if they are properties, lower the thresholds to surface the group. Top:\n${top}\nUse memlab_search_strings to locate where each is built and confirm how it is held.`;
          }
          return toolResult(withAnonymizedBanner(snapshot, msg));
        }

        // Detect partial interning patterns (Feedback #3) and, while we're here,
        // mark which groups' savings are CROSS-load (not capturable by a per-load
        // intern pool) so the headline can split the two (Feedback round 3 §1c).
        const partialInternAlerts: string[] = [];
        for (const g of shown) {
          if (g.uniqueStrings < 10) continue;
          const counts = g.topStrings.map(s => s.count);
          if (counts.length < 2) continue;

          const median = counts.sort((a, b) => a - b)[
            Math.floor(counts.length / 2)
          ];
          if (median < 2 || median > 20) continue;

          const consistent = counts.every(
            c => c >= median * 0.5 && c <= median * 2,
          );
          if (!consistent) continue;

          g.crossLoad = true;
          const perPoolSavings = g.savingsIfInterned;
          partialInternAlerts.push(
            `⚠️ **\`${groupLabel(g)}\` on \`${g.parentShape.length > 50 ? g.parentShape.slice(0, 47) + '…}' : g.parentShape}\`:** ` +
              `${formatNumber(g.uniqueStrings)} unique strings each duplicated ~${median}× — ` +
              `suggests **${median} independent intern pools** instead of one shared pool. ` +
              `Consolidating into a single shared pool would save ~${formatBytes(perPoolSavings)}.`,
          );
        }

        // Split savings into mutually-exclusive buckets (Feedback round 4 §1 —
        // retention-aware — extended in round 7):
        //  • co-retained — the duplicated instances are ALSO held by another
        //    structure, so interning the property reclaims ~0; the shared
        //    source must be deduped/dropped. Reported separately so the figure
        //    is not mistaken for an easy per-property win.
        //  • within-load — capturable by a per-load/per-request intern pool.
        //  • cross-load — needs a shared/module-scope pool (Feedback round 3 §1c).
        //  • framework — header/cookie/token/Next.js-context strings; not app
        //    data, so an app-level intern pool should not target them
        //    (Feedback round 7 §2).
        //  • low-ROI — high-cardinality + long strings whose pool cost dwarfs the
        //    collapse; usually skip (Feedback round 7 §1).
        // Each group lands in exactly one bucket (precedence below) so the
        // headline within-load figure reflects only realistic app-data wins.
        // Framework/infra-owned is checked FIRST: "this is not application data"
        // is the most fundamental classification and the most actionable label
        // for the reader (skip it — it isn't yours), so a framework string is
        // always surfaced as framework even when it is ALSO co-retained or
        // duplicated across loads — HTTP request headers are duplicated across
        // requests by nature, so a header would otherwise be miscounted as
        // cross-load and the framework bucket under-counted. The remaining order
        // is retention-then-ROI; every non-`within` bucket is excluded from the
        // within-load headline regardless of which one a group lands in.
        const bucketOf = (
          g: InternGroup,
        ):
          | 'harness'
          | 'devOnly'
          | 'inFlight'
          | 'framework'
          | 'coRetained'
          | 'crossLoad'
          | 'lowRoi'
          | 'within' => {
          // Checked before everything else: harness content is not the
          // application's memory at all — it is the rig injected to observe it —
          // so no other classification of it is meaningful.
          if (g.harness) return 'harness';
          // Retention through a dev root means interning reclaims nothing in
          // production, whatever the property is named.
          if (g.devOnly) return 'devOnly';
          // Held only by pending async work: gone when it ends.
          if (g.inFlight) return 'inFlight';
          if (g.frameworkOwned) return 'framework';
          if (g.coRetained) return 'coRetained';
          if (g.crossLoad) return 'crossLoad';
          if (g.lowRoi) return 'lowRoi';
          return 'within';
        };
        const sumBucket = (bucket: string): number =>
          shown
            .filter(g => bucketOf(g) === bucket)
            .reduce((sum, g) => sum + g.savingsIfInterned, 0);
        const coRetainedSavings = sumBucket('coRetained');
        const crossLoadSavings = sumBucket('crossLoad');
        const frameworkSavings = sumBucket('framework');
        const devOnlySavings = sumBucket('devOnly');
        const lowRoiSavings = sumBucket('lowRoi');
        const harnessSavings = sumBucket('harness');
        const inFlightSavings = sumBucket('inFlight');
        const withinLoadSavings = sumBucket('within');

        // Within the capturable bucket, split by the canonical 128-char cap so the
        // headline reports what a COMPLIANT fix reclaims, not the raw total that
        // includes over-cap strings the fix skips (feedback §3). Also surface how
        // much of the capturable win is columnar / array-element duplication so it
        // is no longer buried (feedback §2).
        const withinGroups = shown.filter(g => bucketOf(g) === 'within');
        const withinCappable = withinGroups.reduce(
          (s, g) => s + g.savingsCappable,
          0,
        );
        const withinOverCap = withinGroups.reduce(
          (s, g) => s + g.savingsOverCap,
          0,
        );
        // Use the cappable portion (not the full savings) so this figure always
        // fits inside the withinCappable headline — otherwise a columnar group
        // with long strings could report "includes N of columnar" where N
        // exceeds the leading cappable number, which reads as a contradiction.
        const withinArrayElementCappable = withinGroups
          .filter(g => g.arrayElement)
          .reduce((s, g) => s + g.savingsCappable, 0);
        const totalSavings =
          withinLoadSavings +
          crossLoadSavings +
          coRetainedSavings +
          frameworkSavings +
          devOnlySavings +
          lowRoiSavings +
          harnessSavings +
          inFlightSavings;
        const pctOf = (n: number): string =>
          totalSize > 0
            ? ` (${((n / totalSize) * 100).toFixed(1)}% of heap)`
            : '';
        const pctOfHeap = pctOf(totalSavings);

        // Duplication factor (copies ÷ unique) per group — the single best
        // "is this cross-load?" signal: a value held ~N× by N same-shape objects
        // each from a different call/load won't collapse under a per-request pool
        // (Feedback round 5 §3). Reported as a column so the agent can eyeball it.
        const fmtDup = (copies: number, unique: number): string => {
          if (unique <= 0) return '-';
          const f = copies / unique;
          return f >= 10 ? `${Math.round(f)}×` : `${f.toFixed(1)}×`;
        };

        const headers = [
          'Property',
          'Parent Shape',
          'Unique Strings',
          'Total Copies',
          'Dup ×',
          'Avg len',
          'Total Size',
          'Savings',
          '% Heap',
          'Example Parent',
        ];
        const rightCols = new Set([2, 3, 4, 5, 6, 7, 8]);
        const rows = shown.map(g => {
          const shape =
            g.parentShape.length > 40
              ? g.parentShape.slice(0, 37) + '…}'
              : g.parentShape;
          const pct =
            totalSize > 0
              ? ((g.savingsIfInterned / totalSize) * 100).toFixed(1) + '%'
              : '-';
          const avgLen =
            g.totalCopies > 0
              ? formatBytes(Math.round(g.totalSize / g.totalCopies))
              : '-';
          // Array-element groups already read as `[3]`; a leading dot would
          // produce a malformed label, so only prefix `.` for named properties.
          const label = groupLabel(g);
          return [
            `${label}${g.arrayElement ? ' ▦' : ''}${g.coRetained ? ' ⚠' : ''}${g.crossLoad ? ' ⤫' : ''}${g.devOnly ? ' 🛠' : ''}${g.inFlight ? ' ⏳' : ''}${g.harness ? ' 🧪' : ''}${g.frameworkOwned ? ' ▤' : ''}${g.lowRoi ? ' ▽' : ''}`,
            shape,
            formatNumber(g.uniqueStrings),
            formatNumber(g.totalCopies),
            fmtDup(g.totalCopies, g.uniqueStrings),
            avgLen,
            formatBytes(g.totalSize),
            formatBytes(g.savingsIfInterned),
            pct,
            `@${g.exampleParentId}`,
          ];
        });

        // Retention/concurrency-bug signature (Feedback round 6 §4): a heap
        // dominated by CROSS-load groups whose copies ÷ unique ≈ 2.0 is two full
        // copies of the same dataset resident at once (a stale+fresh
        // double-buffer / setInterval retention), NOT a value duplicated within a
        // single parse. A per-request intern pool cannot collapse it — the fix is
        // to stop the double retention at the source. Detect it purely from the
        // already-computed group counts (no extra heap traversal) so the verdict
        // can call it out explicitly instead of leaving the agent to infer it.
        const isExactlyTwoX = (g: InternGroup): boolean => {
          if (g.uniqueStrings <= 0) return false;
          const f = g.totalCopies / g.uniqueStrings;
          return f >= 1.8 && f <= 2.2;
        };
        // Measure cross-load duplication from the raw `crossLoad` flag, NOT the
        // post-precedence bucket. Framework-owned strings are reclassified out of
        // the `crossLoad` bucket, but a stale+fresh double-buffer of e.g. HTTP
        // headers is a real retention/concurrency bug regardless of who owns the
        // data — and the verdict for it is explicitly "NOT interning". Gating on
        // the bucket sum would let the detector silently stop firing once 2×
        // framework groups leave the `crossLoad` bucket.
        const crossLoadDupSavings = shown
          .filter(g => g.crossLoad && !g.coRetained && !g.inFlight)
          .reduce((sum, g) => sum + g.savingsIfInterned, 0);
        // Where two copies of a value in each cross-load group sit: a ~2×
        // group whose copies are sibling records of one collection is one
        // structural duplication, not a stale+fresh double buffer, and must
        // not be called a retention bug. Two dominator walks per group.
        const layouts = new Map<InternGroup, CopyLayout>();
        // The first groups with the raw flag (the retention check reads
        // them), and the first in the crossLoad bucket (the structural
        // verdict reads only those), so neither starves the other.
        const flagged = shown.filter(
          x => x.crossLoad && !x.coRetained && !x.inFlight,
        );
        for (const g of new Set([
          ...flagged.slice(0, LAYOUT_GROUPS),
          ...flagged
            .filter(x => bucketOf(x) === 'crossLoad')
            .slice(0, LAYOUT_GROUPS),
        ])) {
          const l = copyLayout(snapshot, g.layoutCopyIds, g.totalSize);
          if (l != null) layouts.set(g, l);
        }
        const twoXCrossLoadSavings = shown
          .filter(
            g =>
              g.crossLoad &&
              !g.coRetained &&
              !g.inFlight &&
              isExactlyTwoX(g) &&
              layouts.get(g)?.kind !== 'records' &&
              layouts.get(g)?.kind !== 'fields',
          )
          .reduce((sum, g) => sum + g.savingsIfInterned, 0);
        const topCrossLoad = shown.find(g => layouts.has(g));
        const topLayout =
          topCrossLoad != null ? layouts.get(topCrossLoad) : undefined;
        const structuralGroups = shown.filter(
          g =>
            bucketOf(g) === 'crossLoad' &&
            isExactlyTwoX(g) &&
            (layouts.get(g)?.kind === 'records' ||
              layouts.get(g)?.kind === 'fields'),
        );
        const structuralTwoX = structuralGroups.reduce(
          (sum, g) => sum + g.savingsIfInterned,
          0,
        );
        const structural = structuralVerdictParts(
          structuralGroups.flatMap(g => {
            const layout = layouts.get(g);
            return layout != null
              ? [{layout, savings: g.savingsIfInterned}]
              : [];
          }),
        );
        const retentionBugSuspected =
          crossLoadDupSavings > 0 &&
          crossLoadDupSavings >= withinLoadSavings &&
          crossLoadDupSavings >= coRetainedSavings &&
          twoXCrossLoadSavings >= crossLoadDupSavings * 0.5;

        // One-line verdict (Feedback round 5 §9): which bucket dominates decides
        // the fix shape, so lead with it before the detail. A suspected
        // retention/concurrency bug is checked FIRST — it is a real memory bug
        // (NOT an interning win) and is framework-independent, so it must surface
        // even when the 2× duplication is framework-owned and bucketed out of
        // `crossLoad`.
        // Every "mostly <bucket>" branch gates on the bucket being ≥ ALL other
        // buckets (including framework/low-ROI), so the headline always names the
        // bucket that actually dominates the heap. Without the framework/low-ROI
        // comparison the cascade is asymmetric: a second-largest co-retained or
        // cross-load bucket would be reported as the headline even when
        // framework/low-ROI dominate (e.g. framework=100MB, crossLoad=10MB). The
        // retention-bug branch is exempt — it is a correctness flag, not a
        // "biggest bucket" claim, so it leads regardless of magnitude.
        let verdict: string;
        if (retentionBugSuspected) {
          const twoXLayout = shown
            .filter(g => g.crossLoad && !g.coRetained && isExactlyTwoX(g))
            .map(g => layouts.get(g))
            .find(l => l?.kind === 'datasets');
          verdict = `Verdict: ⚠ likely **retention/concurrency bug** (NOT interning) — ${formatBytes(twoXCrossLoadSavings)} of cross-load duplication at ~2.0× (copies ÷ unique), i.e. two copies of the same dataset held at once (stale+fresh double-buffer / setInterval)${twoXLayout != null ? `: ${layoutClause(twoXLayout)}` : ''}. A per-request intern pool will NOT help; fix the double retention at the source.`;
        } else if (
          structuralTwoX > 0 &&
          structural != null &&
          crossLoadSavings >= withinLoadSavings &&
          crossLoadSavings >= coRetainedSavings &&
          crossLoadSavings >= frameworkSavings &&
          crossLoadSavings >= lowRoiSavings &&
          crossLoadSavings >= harnessSavings &&
          crossLoadSavings >= inFlightSavings
        ) {
          verdict = `Verdict: mostly **cross-load** (${formatBytes(crossLoadSavings)}), ${formatBytes(structuralTwoX)} of it at ~2.0× but NOT a double buffer — ${layoutClause(structural.lead)}.${structural.tail}`;
        } else if (
          coRetainedSavings >= withinLoadSavings &&
          coRetainedSavings >= crossLoadSavings &&
          coRetainedSavings >= frameworkSavings &&
          coRetainedSavings >= lowRoiSavings &&
          coRetainedSavings >= harnessSavings &&
          coRetainedSavings >= inFlightSavings &&
          coRetainedSavings > 0
        ) {
          verdict = `Verdict: mostly **co-retained** (${formatBytes(coRetainedSavings)}) — interning the property won't help; dedupe at the shared source.`;
        } else if (
          crossLoadSavings >= withinLoadSavings &&
          crossLoadSavings >= frameworkSavings &&
          crossLoadSavings >= lowRoiSavings &&
          crossLoadSavings >= harnessSavings &&
          crossLoadSavings >= inFlightSavings &&
          crossLoadSavings > 0
        ) {
          verdict = `Verdict: mostly **cross-load** (${formatBytes(crossLoadSavings)}) — a per-request pool won't collapse it; needs a shared/module-scope pool or a retention fix.${topLayout != null && topCrossLoad != null ? ` Top group \`${groupLabel(topCrossLoad)}\`: ${layoutClause(topLayout)}.` : ''}`;
        } else if (
          withinLoadSavings > 0 &&
          withinLoadSavings >= frameworkSavings &&
          withinLoadSavings >= lowRoiSavings &&
          withinLoadSavings >= harnessSavings &&
          withinLoadSavings >= inFlightSavings
        ) {
          // Lead with the ≤128-char cappable figure — the amount the canonical
          // intern fix actually reclaims — not the raw within-load total that also
          // counts over-cap strings the fix skips (feedback §3).
          const capNote =
            withinOverCap > 0
              ? ` (+${formatBytes(withinOverCap)} in >${CANONICAL_CAP_CHARS}-char strings the 128-char cap skips — needs an uncapped pool or a different fix)`
              : '';
          const columnarNote =
            withinArrayElementCappable > 0
              ? ` Includes ${formatBytes(withinArrayElementCappable)} of columnar / array-element (rowsAsArray) duplication — intern at the array-construction/parse site.`
              : '';
          verdict = `Verdict: **${formatBytes(withinCappable)} cappable** by the canonical ≤${CANONICAL_CAP_CHARS}-char per-load/per-request intern pool at the parse boundary${capNote}.${columnarNote}`;
        } else if (
          frameworkSavings + lowRoiSavings + harnessSavings + inFlightSavings >
          0
        ) {
          // Framework/low-ROI/harness dominate (each ≥ the within-load figure).
          // Lead with them so a small capturable remainder isn't mistaken for the
          // headline, but still name that remainder when nonzero so it isn't
          // hidden.
          const parts: string[] = [];
          if (harnessSavings > 0) {
            parts.push(
              'measurement-harness content (the injected automation/devtools bridge — not application memory)',
            );
          }
          if (inFlightSavings > 0) {
            parts.push(
              'in-flight (held only by pending async work — transient, gone when it ends)',
            );
          }
          if (frameworkSavings > 0) {
            parts.push('framework/infra-owned (headers/cookies/tokens)');
          }
          if (lowRoiSavings > 0) {
            parts.push('low-ROI (high-cardinality, long strings)');
          }
          const remainder =
            withinLoadSavings > 0
              ? ` (only ${formatBytes(withinLoadSavings)} is app-capturable by a per-load pool)`
              : '';
          verdict = `Verdict: largely no app-actionable interning${remainder} — the bulk is ${parts.join(' and ')}, which a per-load app intern pool should not target.`;
        } else {
          verdict =
            'Verdict: no clearly-capturable interning savings — if the heap is dominated by a few large strings/objects, use memlab_largest_objects or memlab_sliced_strings to investigate blob retention.';
        }

        const headerLines: string[] = [
          `# String Interning Opportunities`,
          '',
          verdict,
          '',
          `**Total duplication across top ${shown.length} groups: ${formatBytes(totalSavings)}${pctOfHeap}**`,
          `- **Within-load (capturable by a per-load/per-request intern pool): ${formatBytes(withinLoadSavings)}${pctOf(withinLoadSavings)}**`,
        ];
        // Split the within-load figure at the canonical 128-char cap so the
        // reported number matches what the recommended fix actually reclaims
        // (feedback §3). Only shown when there's over-cap value to distinguish —
        // otherwise the whole within-load figure is already cappable.
        if (withinOverCap > 0) {
          headerLines.push(
            `  - ≤${CANONICAL_CAP_CHARS}-char cappable (what the canonical 128-char intern fix reclaims): ${formatBytes(withinCappable)}`,
            `  - >${CANONICAL_CAP_CHARS}-char over-cap (skipped by the 128-char cap — needs an uncapped pool or a different fix): ${formatBytes(withinOverCap)}`,
          );
          // Split by copies per value: a long value repeated many times is
          // worth an uncapped pool for its field; one repeated a few times
          // is not, and wants a reference or a dedupe at its producer.
          const overCapBy = (pooled: boolean) =>
            withinGroups.filter(
              g => g.savingsOverCap > 0 && isPoolableOverCap(g) === pooled,
            );
          for (const pooled of [true, false]) {
            const gs = overCapBy(pooled);
            if (gs.length === 0) continue;
            const bytes = gs.reduce((n, g) => n + g.savingsOverCap, 0);
            headerLines.push(
              pooled
                ? `    - ≥${OVER_CAP_POOL_DUP}× copies per value (an uncapped pool for the field collapses it): ${formatBytes(bytes)} in ${formatNumber(gs.length)} group(s)`
                : `    - <${OVER_CAP_POOL_DUP}× copies per value (large values copied a few times: keep one copy and store a reference or hash, or dedupe where they are produced): ${formatBytes(bytes)} in ${formatNumber(gs.length)} group(s)`,
            );
          }
        }
        if (withinArrayElementCappable > 0) {
          headerLines.push(
            `  - ▦ of which columnar / array-element (rowsAsArray) duplication (cappable): ${formatBytes(withinArrayElementCappable)} — intern at the array-construction/parse site`,
          );
        }
        if (coRetainedSavings > 0) {
          headerLines.push(
            `- **⚠ Co-retained (interning the property reclaims ~0 — these instances are ALSO held by an independent structure, e.g. a raw array/matrix on another object; dedupe at that shared source or drop it): ${formatBytes(coRetainedSavings)}${pctOf(coRetainedSavings)}**`,
          );
        }
        if (crossLoadSavings > 0) {
          headerLines.push(
            `- **⤫ Cross-load (NOT capturable by a per-request pool — needs a shared/module-scope pool or a retention/concurrency fix): ${formatBytes(crossLoadSavings)}${pctOf(crossLoadSavings)}**`,
          );
        }
        if (frameworkSavings > 0) {
          headerLines.push(
            `- **▤ Framework/infra-owned (HTTP headers, cookies, auth tokens, Next.js URL/cache context — not app data; out of scope for an app-level intern pool): ${formatBytes(frameworkSavings)}${pctOf(frameworkSavings)}**`,
          );
        }
        if (devOnlySavings > 0) {
          headerLines.push(
            `- **🛠 Dev/automation-retained (held only via the attached inspector's console or another dev root — reclaims NOTHING in production; do not chase): ${formatBytes(devOnlySavings)}${pctOf(devOnlySavings)}**`,
          );
        }
        if (inFlightSavings > 0) {
          const vias = [
            ...new Set(
              shown
                .filter(g => bucketOf(g) === 'inFlight' && g.inFlightVia)
                .map(g => g.inFlightVia as string),
            ),
          ].slice(0, 3);
          headerLines.push(
            `- **⏳ In-flight (held only by pending async work — ${vias.join(', ')}; a transient working set, freed when that work ends; skip it): ${formatBytes(inFlightSavings)}${pctOf(inFlightSavings)}**`,
          );
        }
        if (harnessSavings > 0) {
          const whats = [
            ...new Set(
              shown
                .filter(g => g.harness && g.harnessWhat)
                .map(g => g.harnessWhat as string),
            ),
          ];
          headerLines.push(
            `- **🧪 Measurement-harness content (${whats.join('; ')}) — the CDP/devtools bridge injected into the page to drive this session, NOT application memory; interning it reclaims nothing in production: ${formatBytes(harnessSavings)}${pctOf(harnessSavings)}**`,
          );
        }
        if (lowRoiSavings > 0) {
          headerLines.push(
            `- **▽ Low-ROI (high-cardinality, few repeats + long strings — a per-load pool retains a large unique set for a small collapse; usually skip): ${formatBytes(lowRoiSavings)}${pctOf(lowRoiSavings)}**`,
          );
        }
        if (concatStringCount > CONCAT_STRING_BUILDUP_FLOOR) {
          headerLines.push(
            '',
            `⚠ **Concatenated-string buildup:** ${formatNumber(concatStringCount)} \`(concatenated string)\` nodes (~${formatBytes(concatStringSize)} self-size) — a rope/accumulation pattern (repeated \`+=\` / join into a long-lived buffer), NOT value duplication. Interning cannot help; investigate with \`memlab_largest_objects\` / \`memlab_sliced_strings\` and trace the retainer.`,
          );
        }
        const coRetainedGroups = shown.filter(g => g.coRetained);
        const hasArrayElement = shown.some(g => g.arrayElement);
        const lines = [
          ...headerLines,
          '',
          markdownTable(headers, rows, rightCols),
          '',
        ];
        if (
          coRetainedGroups.length > 0 ||
          crossLoadSavings > 0 ||
          frameworkSavings > 0 ||
          devOnlySavings > 0 ||
          inFlightSavings > 0 ||
          harnessSavings > 0 ||
          lowRoiSavings > 0 ||
          hasArrayElement
        ) {
          lines.push(
            "▦ = array element (columnar / rowsAsArray — intern at the parse site; `[i..j]` = every index of one list held by a property, one group); ⚠ = co-retained (interning won't reclaim); ⤫ = cross-load (high Dup ×, needs shared pool); ▤ = framework/infra-owned (not app data); 🛠 = dev/automation-retained (inspector console — reclaims nothing in production); ⏳ = in-flight (held only by pending async work — transient); 🧪 = measurement-harness content (injected automation/devtools bridge — not app memory); ▽ = low-ROI (high-cardinality + long; usually skip).",
            '',
          );
        }

        const overCapGroups = withinGroups.filter(
          g => g.savingsOverCap > g.savingsCappable,
        );
        if (overCapGroups.length > 0) {
          lines.push(
            `**Over-cap groups** (mostly strings longer than ${CANONICAL_CAP_CHARS} chars, which the canonical pool skips):`,
            '',
            ...overCapGroups.map(g => `- ${overCapHint(g)}`),
            '',
          );
        }

        if (layouts.size > 0) {
          lines.push(
            '**Where the cross-load copies sit** (two copies of a value each group holds twice, else of its top value):',
            '',
          );
          for (const [g, l] of layouts) {
            lines.push(
              `- \`${groupLabel(g)}\` on \`${g.parentShape.length > 50 ? g.parentShape.slice(0, 47) + '…}' : g.parentShape}\` (${fmtDup(g.totalCopies, g.uniqueStrings)}): ${layoutClause(l)}.`,
            );
          }
          lines.push('');
        }

        // Triage mode: stop after the headline split + ranked table. Drops the
        // per-group string lists, partial-interning detail, and the fix recipe
        // — pure waste when screening many snapshots (Feedback round 5 §9).
        if (summary_only) {
          if (coRetainedGroups.length > 0) {
            lines.push(
              '## ⚠ Co-retained — interning the property will NOT reclaim these',
              '',
            );
          }
          for (const g of coRetainedGroups) {
            const shape =
              g.parentShape.length > 50
                ? g.parentShape.slice(0, 47) + '…}'
                : g.parentShape;
            lines.push(
              `- ⚠ \`${groupLabel(g)}\` on \`${shape}\` — ${formatBytes(g.savingsIfInterned)} co-retained via **${g.coRetainedVia ?? 'another structure'}**`,
            );
          }
          return toolResult(withAnonymizedBanner(snapshot, lines.join('\n')));
        }

        // Co-retained groups: interning the property frees ~0 (Feedback round 4 §1).
        if (coRetainedGroups.length > 0) {
          lines.push(
            '## ⚠ Co-retained — interning the property will NOT reclaim these',
            '',
            'Each duplicated value below is also referenced by another structure, so deduping it at the property assignment site frees ~nothing — the other referrer keeps every per-row instance alive. Dedupe at the **shared source** instead (e.g. intern the raw array/matrix cells at ingestion, or drop that structure once parsed). Confirm with `memlab_get_referrers` on an example instance.',
            '',
          );
          for (const g of coRetainedGroups) {
            const shape =
              g.parentShape.length > 50
                ? g.parentShape.slice(0, 47) + '…}'
                : g.parentShape;
            lines.push(
              `- \`${groupLabel(g)}\` on \`${shape}\` — ${formatBytes(g.savingsIfInterned)}; each instance also retained via **${g.coRetainedVia ?? 'another structure'}**`,
            );
          }
          lines.push('');
        }

        // Show top strings for the top 5 groups
        for (const g of shown.slice(0, 5)) {
          lines.push(
            `### \`${groupLabel(g)}\` on \`${g.parentShape.length > 60 ? g.parentShape.slice(0, 57) + '…}' : g.parentShape}\` — ${formatBytes(g.savingsIfInterned)} savings`,
          );
          for (const s of g.topStrings) {
            const text = identityKeyText(s.value);
            const val = text.length > 60 ? text.slice(0, 60) + '…' : text;
            const cut = identityKeyCut(s.value);
            lines.push(
              `- "${val}" × ${formatNumber(s.count)} copies (${formatBytes(s.size)})${cut != null ? ` — ~${formatNumber(cut.fullLength)} chars, cut at ${formatNumber(SNAPSHOT_STRING_LIMIT)} by the snapshot: copies match on length and first ${formatNumber(SNAPSHOT_STRING_LIMIT)} chars only` : ''}`,
            );
          }
          lines.push('');
        }

        if (partialInternAlerts.length > 0) {
          lines.push(
            '## Partial Interning Detected',
            '',
            'Strings that are partially deduplicated — interned within each dataset/call but duplicated across them:',
            '',
            ...partialInternAlerts,
            '',
            '_This typically happens when `internStrings()` or a dedup function creates a new Map per call instead of sharing one across datasets. Fix: lift the intern pool to module scope or pass it as a parameter._',
            '',
          );
        }

        // The fix recipe + next steps are "suggestions"; honor the session-level
        // suppress flag so a long sweep doesn't repeat the same boilerplate on
        // every snapshot (Feedback round 5 §9a).
        if (!getSessionConfig().suppressSuggestions) {
          lines.push(
            '---',
            '',
            '**How to fix:** Add a string interning pool at the JSON.parse / API response boundary:',
            '```js',
            'const internPool = new Map();',
            'function intern(s) { let v = internPool.get(s); if (!v) { internPool.set(s, s); v = s; } return v; }',
            '// Apply to the property during ingestion:',
            '// obj.propertyName = intern(obj.propertyName);',
            '```',
            '',
            '**Next steps:**',
            `- Inspect example parent: \`memlab_object_shape(${shown[0].exampleParentId})\``,
            // find_by_shape needs a property-shape fingerprint; array-element
            // (columnar) top groups have none (parentShapeProps is empty), so the
            // recipe would render an unactionable `properties []`. Emit it only for
            // a named-property top group — the columnar case is covered by the
            // array-element step below.
            ...(!shown[0].arrayElement && shown[0].parentShapeProps.length > 0
              ? [
                  `- Find all instances: \`memlab_find_by_shape\` with properties ${JSON.stringify(shown[0].parentShapeProps.slice(0, 5))}`,
                ]
              : []),
            '- Search codebase for the constructor/factory that creates these objects',
            ...(hasArrayElement
              ? [
                  '- For ▦ array-element (columnar / rowsAsArray) groups: the strings are cells of a result buffer, not object properties. Intern each cell where the rows are built (the DB driver’s rowsAsArray mapping or the parse loop) — e.g. `row[col] = intern(row[col])` per duplicated column — not at a property assignment site.',
                ]
              : []),
            ...(coRetainedGroups.length > 0
              ? [
                  '- For ⚠ co-retained groups: run `memlab_get_referrers` on an example instance to find the shared owner, then dedupe at that source (the property-level pool above will not help).',
                ]
              : []),
          );
        }

        return toolResult(withAnonymizedBanner(snapshot, lines.join('\n')));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

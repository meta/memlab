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
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {fixStatusLinesFor, isDiffId} from '../fix-status.js';
import {servedRevisionOf} from '../run-manifest.js';
import {familiesDirs} from '../known-families.js';
import {getRegisteredTool} from '../tool-registry.js';
import {
  formatNumber,
  markdownTable,
  errorResult,
  toolResult,
} from '../utils.js';
import {noteRecord, recordLabel} from '../session-record.js';
import {FUZZY_MIN_LENGTH, searchScore, searchTokens} from '../text-search.js';

/**
 * A cross-round index of leak findings, keyed by a normalized retainer-path
 * signature.
 *
 * The problem this solves is the most expensive one a hunt hits: rounds
 * re-discover leaks that are already known or already fixed. One measured round
 * produced three findings — a listener accumulation, a completion-map grower and
 * a module-registry grower — all three of which were known, two already fixed
 * behind gates, and the first only visible because the gated fixes were not
 * enabled. That is an entire round spent re-deriving history.
 *
 * Why a retainer-path signature rather than the class name: the class that grows
 * is rarely distinctive (`Object`, `Array`, `(object properties)` are the top
 * growers in almost every heap), while the PATH that retains it is. Node ids,
 * array indices and per-instance scope ids differ per capture, so they are
 * stripped; what remains — the ordered edge names and class names — is stable
 * across captures of the same leak and different between different leaks.
 *
 * Deliberately local (a JSON file), not a service: the index is only useful if
 * it is written by default on every round, and anything requiring a backend
 * would not be. It is seeded from prior runs' manifests.
 */

/**
 * Where the index lives, most specific wins.
 *
 * The default is a per-machine home directory, and that default is the reason
 * the tool has already produced a wrong verdict: an index with no history
 * answers `check` with **NEW** for a finding that is fully documented and
 * already has a fix diff. A home-dir file cannot be shared, does not survive a
 * host change, and is empty on every new devserver — so the failure recurs for
 * every operator rather than once.
 *
 * `MEMLAB_FINDINGS_INDEX` therefore points at a checked-in, shared file, and
 * `workstream` scopes several of them side by side. The home-dir path is kept as
 * the fallback so nothing that already works breaks.
 */
/** A `.json` suffix in any case means the override names a FILE, not a dir. */
function isJsonPath(p: string): boolean {
  return /\.json$/i.test(p);
}

/**
 * A workstream becomes part of a FILENAME, so it must not be able to be a path.
 *
 * `findings.${workstream}.json` with a workstream of `../../x` escapes the
 * index directory, and the index is written with mkdir -p — so an unsanitised
 * name turns "which findings file do I read" into an arbitrary JSON write.
 */
function safeWorkstream(ws: string): string {
  const cleaned = ws.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '');
  return cleaned === '' ? 'default' : cleaned;
}

export function resolveIndexPath(workstream?: string): string {
  const override = process.env.MEMLAB_FINDINGS_INDEX;
  if (override != null && override !== '') {
    if (workstream == null || workstream === '') {
      // A DIRECTORY override has to resolve to a file inside it, not to the
      // directory. Returning the directory made the unscoped index unreadable
      // (so every check answered NEW against a freshly seeded in-memory index)
      // AND put sibling-index discovery in the wrong parent, so the scoped
      // index sitting right there was never mentioned.
      return isJsonPath(override)
        ? override
        : path.join(override, 'findings.json');
    }
    // Treat the override as a directory when a workstream is named, so one
    // shared location can hold several workstreams without collision.
    const ws = safeWorkstream(workstream);
    return isJsonPath(override)
      ? override.replace(/\.json$/i, `.${ws}.json`)
      : path.join(override, `findings.${ws}.json`);
  }
  const base = path.join(process.env.HOME ?? '/tmp', '.memlab-mcp');
  return path.join(
    base,
    workstream != null && workstream !== ''
      ? `findings.${safeWorkstream(workstream)}.json`
      : 'findings.json',
  );
}

interface Finding {
  fingerprint: string;
  signature: string;
  growing_classes: string[];
  first_seen_round: string;
  last_seen_round: string;
  // `candidate`: seen and worth tracking, not yet replicated.
  status: 'new' | 'known' | 'fixed' | 'retracted' | 'artifact' | 'candidate';
  fixed_behind?: string;
  /**
   * Diffs that carry the fix, as D-numbers.
   *
   * Separate from the free-text `fixed_behind` because that field has been
   * carrying load-bearing structure as prose — "D1 stacked on D2, BOTH required",
   * "effective only if <other gate> is also on". A reader has to parse a sentence
   * to learn which diffs to check, and a tool cannot reconcile it at all.
   */
  fixed_by_diffs?: string[];
  /**
   * Commit hashes that carry the fix, for a fix that has no diff id yet (a
   * local commit) or lives in a repository without one.
   */
  fixed_by_commits?: string[];
  /** A link or id of the write-up that explains the finding and its fix. */
  explainer?: string;
  /**
   * Whether a real before/after A/B confirmed the fix, rather than reasoning:
   * `true`, or the A/B itself (`{round, metric, off, on}`), so the number that
   * proved it is kept next to the claim.
   */
  verified_by_ab?: AbVerdict;
  /**
   * Whether the gate named in `fixed_behind` is actually SERVING the fix.
   *
   * A fix recorded as "fixed behind <gate>" reads as done, and `check` said so
   * for a gate whose experiment had expired three weeks earlier and whose code
   * branch had since been deleted. The result was two successive wrong
   * recommendations ("re-allocate and A/B it", then "the mechanism is gone").
   * A fix is only a fix while its gate is allocated AND its code still exists.
   */
  gate_state?: 'allocated' | 'expired' | 'deallocated' | 'code_removed';
  /** When `gate_state` was last confirmed, so a stale answer can be spotted. */
  gate_checked_on?: string;
  /**
   * What the fix did once it shipped: "effective" (memory moved the way the
   * A/B said it would), "no_effect" (it shipped and did not), or "pending".
   * Absent means nobody recorded it; `stale` lists those fixes.
   */
  fix_outcome?: FixOutcome;
  /** When `fix_outcome` was last set or confirmed, e.g. "2026-11-06". */
  fix_outcome_on?: string;
  /** Why a finding was withdrawn; required in practice for `retracted`. */
  retraction_reason?: string;
  /** Short human name for the finding, e.g. "chat-list contextMenuOpened queue". */
  title?: string;
  note?: string;
  /**
   * The population exists only in a development build (dev-only code, a
   * dev-only cache). Separate from `status: "artifact"`, which says the
   * population is the harness's: a dev-only finding can still be a real leak
   * in dev, and the next round needs to know a production build will not show
   * it.
   */
  dev_only?: boolean;
  seen_count: number;
  /** Absent for a retainer-path finding; otherwise `keys` is its identity. */
  kind?: FindingKind;
  keys?: Record<string, string>;
  /** A retainer path seen for a structured finding; not part of its identity. */
  example_path?: string;
  /** Rounds that re-confirmed this finding (`action: "reconfirm"`), oldest first. */
  sightings?: Array<{round: string; rate?: string; note?: string}>;
}

const AB_EVIDENCE = z.object({
  round: z.string(),
  metric: z.string(),
  off: z.union([z.number(), z.string()]),
  on: z.union([z.number(), z.string()]),
});
const AB_VERDICT = z.union([z.boolean(), AB_EVIDENCE]);
type AbVerdict = z.infer<typeof AB_VERDICT>;

const COMMIT_HASH_RE = /^[0-9a-f]{7,40}$/;
const COMMIT_HASHES = z.array(
  z
    .string()
    .regex(COMMIT_HASH_RE, 'a commit hash is 7 to 40 lowercase hex characters'),
);

function abVerified(v: AbVerdict | undefined): boolean {
  return v != null && v !== false;
}

/** "A/B verified", with the measurement when one was recorded. */
function abLabel(v: AbVerdict | undefined): string {
  return typeof v === 'object'
    ? `A/B verified: ${v.round}, ${v.metric} ${v.off} → ${v.on}`
    : 'A/B verified';
}

const FIX_OUTCOMES = ['effective', 'no_effect', 'pending'] as const;
type FixOutcome = (typeof FIX_OUTCOMES)[number];

/** A fixed finding with no settled outcome is listed by `stale` after this many days. */
const STALE_AFTER_DAYS = 60;

/**
 * Populations a retainer path does not identify well. An update queue is a
 * component, hook and setter; a temp collection is a class and the probe that
 * counts it. Their paths differ run to run while the population is the same.
 */
const FINDING_KINDS = [
  'retainer-path',
  'update-queue',
  'collection',
  'probe',
  'optimization',
] as const;
type FindingKind = (typeof FINDING_KINDS)[number];

/**
 * `kind` names what identifies a finding, and two values callers reach for
 * are not kinds at all; say where they go instead of listing the enum.
 */
const NOT_A_KIND: Readonly<Record<string, string>> = {
  artifact: 'is a `status`, not a `kind`: pass `status: "artifact"`',
  dev_only: 'is a flag, not a `kind`: pass `dev_only: true`',
  'dev-only': 'is a flag, not a `kind`: pass `dev_only: true`',
};

/** `search` lists findings containing at least this fraction of the query's words. */
const SEARCH_MIN_SCORE = 0.5;
const SEARCH_MAX_ROWS = 20;

const kindErrorMap: z.ZodErrorMap = (issue, ctx) => {
  const received =
    issue.code === 'invalid_enum_value' ? String(issue.received) : '';
  // Own keys only: `toString` or `constructor` is not a hint.
  const hint = Object.prototype.hasOwnProperty.call(NOT_A_KIND, received)
    ? NOT_A_KIND[received]
    : null;
  return {message: hint != null ? `"${received}" ${hint}` : ctx.defaultError};
};

/** Per kind, the keys it needs: one key from each group. */
const KIND_KEYS: Record<Exclude<FindingKind, 'retainer-path'>, string[][]> = {
  'update-queue': [['component'], ['hook_ordinal', 'setter']],
  collection: [['class']],
  probe: [['probe']],
  // Not a leak: memory a fix can give back at a steady size (a sparse cache,
  // a pre-sized buffer, duplicated strings). `property` and `module` narrow it.
  optimization: [['owner'], ['waste_kind']],
};

interface CoverMeta {
  served_revision?: string;
  preset_hash?: string;
  covered_at: string;
}

interface FindingIndex {
  version: number;
  findings: Record<string, Finding>;
  combos_driven: Record<string, string[]>;
  cover_meta?: Record<string, CoverMeta>;
}

/**
 * Accept BOTH shapes an index file can legitimately have on disk.
 *
 * `findings` is keyed by fingerprint everywhere in this module, but `export`
 * writes a plain ARRAY — and the message it prints tells the operator to point
 * `MEMLAB_FINDINGS_INDEX` at that very file. Loading it back as an array made
 * every `index.findings[fingerprint]` lookup miss, so `check` answered NEW for
 * findings that were in the file, which is the exact silent failure this tool
 * exists to prevent. `hasAppHistory` did not catch it either: `Object.values`
 * of a non-empty array is non-empty, so the "index is empty" warning stayed
 * quiet. Re-keying on load fixes the exported file and any hand-written array.
 */
function normalizeFindings(
  findings: FindingIndex['findings'] | Finding[] | undefined,
): Record<string, Finding> {
  if (findings == null) return {};
  if (!Array.isArray(findings)) return findings;
  const keyed: Record<string, Finding> = {};
  for (const f of findings) {
    // Prefer a recomputed fingerprint over the stored one: a hand-edited row
    // can carry a `fingerprint` that no longer matches its own signature and
    // classes, and the lookup key is what has to be right.
    //
    // Normalized first, exactly as `importFindings` and `check` do. An
    // exported row is already normalized, so this is a no-op there — but the
    // hand-written array this function exists to accept can hold a RAW
    // retainer path, and keying that verbatim produces a fingerprint `check`
    // never computes, which is the same silent miss in a new place.
    const signature =
      f?.signature != null ? normalizeRetainerPath(f.signature) : null;
    const key =
      signature != null
        ? fingerprintOf(signature, f.growing_classes ?? [])
        : f?.fingerprint;
    if (key == null || key === '') continue;
    keyed[key] = {
      ...f,
      fingerprint: key,
      ...(signature != null ? {signature} : {}),
    };
  }
  return keyed;
}

function loadIndex(indexPath: string, workstream?: string): FindingIndex {
  return layerSeedFindings(readIndexFile(indexPath), workstream);
}

/**
 * The seed findings shipped next to the families files: `findings.<ws>.json`
 * in each `MEMLAB_FAMILIES_DIR` directory, or every `findings.*.json` there for
 * an unscoped read.
 */
function seedFindingFiles(workstream?: string): string[] {
  const ws =
    workstream != null && workstream !== '' ? safeWorkstream(workstream) : null;
  return familiesDirs().flatMap(dir => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return [];
    }
    return names
      .filter(n =>
        ws != null
          ? n === `findings.${ws}.json`
          : /^findings\..+\.json$/.test(n),
      )
      .map(n => path.join(dir, n));
  });
}

/** Per loaded index: the seed entries layered in, as they read when layered. */
const layeredSeeds = new WeakMap<FindingIndex, Map<string, string>>();

/**
 * Per loaded index: the authoritative seed row that decided each entry, as
 * `check` names it: its file, and its own note, which names the record the
 * row was written from (the index's own note is kept as the entry's).
 */
const decidedBySeed = new WeakMap<
  FindingIndex,
  Map<string, {from: string; note: string | null}>
>();

/** The `Decided by` line of `check` for an entry an authoritative row set. */
function decidedByLine(
  decided: {from: string; note: string | null} | undefined,
  entryNote: string | undefined,
): string {
  if (decided == null) return '';
  // A row's note already shown as the entry's own is not repeated.
  const note =
    decided.note != null && decided.note !== entryNote
      ? `: ${decided.note}`
      : '';
  return `- Decided by the authoritative seed ${decided.from}${note}`;
}

/**
 * Lay the seed findings UNDER the index that was read: a seed answers `check`
 * and `list` where the index has no entry of that fingerprint, an index entry
 * otherwise wins, and `saveIndex` writes a seed entry back only once a call has
 * changed it. Pointing `MEMLAB_FINDINGS_INDEX` at a personal file therefore
 * no longer hides what the seeds know.
 *
 * A seed file with `"authoritative": true` (one written from a team's shared
 * record of its findings) also sets the status, title and fix fields of an
 * index entry it shares a fingerprint with, so a finding fixed or retracted
 * there reads that way here even after the index has recorded it. A fix field
 * the authoritative row leaves out is cleared, so a reopened finding loses
 * its old gate. Sightings, rounds and counts stay the index's own. The next
 * save keeps the change.
 */
function layerSeedFindings(
  index: FindingIndex,
  workstream?: string,
): FindingIndex {
  const files = seedFindingFiles(workstream);
  if (files.length === 0) return index;
  const seeds: FindingIndex = {version: 1, findings: {}, combos_driven: {}};
  // The last authoritative row of each fingerprint, as written.
  const authoritative = new Map<string, ImportedFinding>();
  const labels = new Map<string, {from: string; note: string | null}>();
  for (const file of files) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      const rows = Array.isArray(parsed)
        ? parsed
        : ((parsed as {findings?: unknown[]})?.findings ?? []);
      if (!Array.isArray(rows)) continue;
      const valid = rows.flatMap(row => {
        const r = IMPORTED_FINDING_SCHEMA.safeParse(row);
        return r.success ? [r.data] : [];
      });
      importFindings(seeds, valid);
      if ((parsed as {authoritative?: unknown})?.authoritative === true) {
        for (const row of valid) {
          const id = identityOf(row);
          if ('problem' in id) continue;
          const fp = fingerprintOf(id.signature, row.growing_classes ?? []);
          authoritative.set(fp, row);
          const source = (parsed as {source?: unknown})?.source;
          labels.set(fp, {
            from: `\`${path.basename(file)}\`${typeof source === 'string' && source !== '' ? ` (${source})` : ''}`,
            note: row.note ?? row.notes ?? null,
          });
        }
      }
    } catch {
      // An unreadable seed must not block the index it sits under.
    }
  }
  const added = new Map<string, string>();
  for (const [fp, seeded] of Object.entries(seeds.findings)) {
    const existing = index.findings[fp];
    const row = authoritative.get(fp);
    // An authoritative row's fix fields are what is decided now: one it
    // leaves out is cleared, not filled from an older seed or entry. An empty
    // title says nothing, so it never blanks one.
    const decided = (base: Finding): Finding =>
      row == null
        ? base
        : {
            ...base,
            status: storableStatus(row.status ?? base.status),
            title:
              row.title != null && row.title !== '' ? row.title : base.title,
            fixed_behind: row.fixed_behind,
            fixed_by_diffs: row.fixed_by_diffs,
          };
    if (existing == null) {
      const f = decided(seeded);
      index.findings[fp] = f;
      added.set(fp, JSON.stringify(f));
      continue;
    }
    if (row != null) index.findings[fp] = decided(existing);
  }
  if (added.size > 0) layeredSeeds.set(index, added);
  if (labels.size > 0) decidedBySeed.set(index, labels);
  return index;
}

function readIndexFile(indexPath: string): FindingIndex {
  try {
    if (fs.existsSync(indexPath)) {
      const parsed: unknown = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (parsed != null && typeof parsed === 'object') {
        const idx = parsed as Partial<FindingIndex>;
        return {
          version: idx.version ?? 1,
          findings: normalizeFindings(idx.findings),
          combos_driven: idx.combos_driven ?? {},
          ...(idx.cover_meta != null ? {cover_meta: idx.cover_meta} : {}),
        };
      }
    }
  } catch {
    // A corrupt index must not block a hunt — but it must not be silently
    // erased either: returning empty here means the next `record` overwrites
    // the file wholesale and every prior fingerprint is gone, which defeats the
    // one thing this tool exists to do. Preserve it for recovery first.
    try {
      if (fs.existsSync(indexPath)) {
        fs.renameSync(indexPath, `${indexPath}.corrupt`);
      }
    } catch {
      // Best effort; a failed rename must not block the hunt either.
    }
  }
  // A brand-new index is seeded with the artifact families rather than left
  // empty, so the very first `check` can answer KNOWN for a population that is
  // documented and is not app memory. Seeding on CREATION (not on every load)
  // means a caller who deliberately removes one keeps it removed.
  const fresh: FindingIndex = {version: 1, findings: {}, combos_driven: {}};
  importFindings(fresh, builtinSeedFindings());
  return fresh;
}

function saveIndex(indexPath: string, idx: FindingIndex): void {
  fs.mkdirSync(path.dirname(indexPath), {recursive: true});
  const seeds = layeredSeeds.get(idx);
  const out =
    seeds == null
      ? idx
      : {
          ...idx,
          findings: Object.fromEntries(
            Object.entries(idx.findings).filter(
              ([fp, f]) => seeds.get(fp) !== JSON.stringify(f),
            ),
          ),
        };
  fs.writeFileSync(indexPath, JSON.stringify(out, null, 2));
}

/**
 * Findings accepted by `action: "import"`.
 *
 * Loose on purpose: the source is a hand-maintained team document or a previous
 * round's notes, and rejecting a row for a missing optional field would mean the
 * bootstrap does not happen at all — which is the status quo this fixes.
 */
const IMPORTED_FINDING_SCHEMA = z.object({
  retainer_path: z.string().optional(),
  signature: z.string().optional(),
  growing_classes: z.array(z.string()).optional(),
  round: z.string().optional(),
  status: z
    .enum([
      'new',
      'known',
      'fixed',
      'retracted',
      'artifact',
      'candidate',
      'lead',
    ])
    .optional(),
  gate_state: z
    .enum(['allocated', 'expired', 'deallocated', 'code_removed'])
    .optional(),
  gate_checked_on: z.string().optional(),
  fix_outcome: z.enum(FIX_OUTCOMES).optional(),
  fix_outcome_on: z.string().optional(),
  fixed_behind: z.string().optional(),
  fixed_by_diffs: z.array(z.string()).optional(),
  fixed_by_commits: COMMIT_HASHES.optional(),
  explainer: z.string().optional(),
  verified_by_ab: AB_VERDICT.optional(),
  retraction_reason: z.string().optional(),
  title: z.string().optional(),
  note: z.string().optional(),
  // Accepted as an alias so the same JSON object works in `import` and
  // `record`; a team doc that writes `notes` lost them silently before.
  notes: z.string().optional(),
  dev_only: z.boolean().optional(),
  kind: z.enum(FINDING_KINDS, {errorMap: kindErrorMap}).optional(),
  keys: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  example_path: z.string().optional(),
  first_seen_round: z.string().optional(),
  last_seen_round: z.string().optional(),
});

type ImportedFinding = z.infer<typeof IMPORTED_FINDING_SCHEMA>;

export function importFindings(
  index: FindingIndex,
  incoming: ImportedFinding[],
): {imported: number; updated: number; skipped: string[]} {
  let imported = 0;
  let updated = 0;
  const skipped: string[] = [];

  incoming.forEach((raw, i) => {
    // Bulk seeding is the easiest way to pollute a shared index, because
    // nobody reads 40 entries before importing them. Skip the bad one and
    // name it; importing the other 39 is the useful outcome.
    // A `signature` is already normalized by definition; normalizing again is a
    // no-op on well-formed input and repairs a hand-written one.
    const id = identityOf(raw);
    if ('problem' in id) {
      skipped.push(`entry ${i}: ${id.problem}`);
      return;
    }
    const {signature} = id;
    const classes = raw.growing_classes ?? [];
    const fingerprint = fingerprintOf(signature, classes);
    const existing = index.findings[fingerprint];
    // An exported row carries its rounds as first/last_seen_round.
    const round = raw.round ?? raw.last_seen_round ?? 'imported';
    index.findings[fingerprint] = {
      fingerprint,
      signature,
      growing_classes: classes,
      first_seen_round:
        existing?.first_seen_round ?? raw.first_seen_round ?? round,
      last_seen_round: round,
      // `new` is a check VERDICT, not a state a finding can be stored in —
      // an entry that exists in the index is by definition not new, and
      // storing it read back as KNOWN anyway. Normalised on the way in so
      // what is written is what is reported.
      status: storableStatus(raw.status ?? existing?.status),
      fixed_behind: raw.fixed_behind ?? existing?.fixed_behind,
      fixed_by_diffs: raw.fixed_by_diffs ?? existing?.fixed_by_diffs,
      fixed_by_commits: raw.fixed_by_commits ?? existing?.fixed_by_commits,
      explainer: raw.explainer ?? existing?.explainer,
      verified_by_ab: raw.verified_by_ab ?? existing?.verified_by_ab,
      gate_state: raw.gate_state ?? existing?.gate_state,
      gate_checked_on: raw.gate_checked_on ?? existing?.gate_checked_on,
      fix_outcome: raw.fix_outcome ?? existing?.fix_outcome,
      fix_outcome_on: raw.fix_outcome_on ?? existing?.fix_outcome_on,
      retraction_reason: raw.retraction_reason ?? existing?.retraction_reason,
      title: raw.title ?? existing?.title,
      note: raw.note ?? raw.notes ?? existing?.note,
      dev_only: raw.dev_only ?? existing?.dev_only,
      // An import is history, not a sighting: it must not inflate seen_count
      // for a finding this operator has never actually observed.
      seen_count: existing?.seen_count ?? 1,
      ...identityFields(id, existing),
    };
    if (existing) updated++;
    else imported++;
  });

  return {imported, updated, skipped};
}

/**
 * Normalize a retainer path into a signature that is stable across captures.
 *
 * Strips exactly the things that differ per capture and nothing else:
 *  - `@12345` node ids, including the ` @…`-suffixed Context/scope names;
 *  - numeric array indices (`[47]`, `.47`), which depend on insertion order;
 *  - hex/long digit runs inside names (ids embedded in keys, e.g. a chat id).
 */
export function normalizeRetainerPath(raw: string): string {
  return (
    raw
      .replace(/@\d+/g, '@')
      .replace(/\[\d+\]/g, '[i]')
      // Broad lookahead: retainer paths carry trailing `)`, `]`, `>` and the
      // separator inserted below, so a `\\s|$|\\.`-only lookahead leaves `.47)` /
      // `.47>` unnormalized and feeds per-capture noise into the fingerprint.
      .replace(/\.\d+(?=[^\w]|$)/g, '.i')
      .replace(/\b\d{4,}\b/g, 'N')
      .replace(/\s*(-->|--|→|->)\s*/g, ' > ')
      // `-->` would otherwise match `--` and `->` in turn, doubling the separator.
      .replace(/(?: > )+/g, ' > ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * The longest retainer path worth fingerprinting.
 *
 * A real path printed by `memlab_retainer_trace` is a few hundred characters.
 * Past this it is not a path.
 */
const RETAINER_PATH_MAX = 400;

/**
 * Why this string cannot be a retainer path, or null if it can.
 *
 * The index is SHARED — other rounds `check` against it — so a bad entry is
 * not a local mistake, it is permanent pollution: the fingerprint is a hash of
 * the signature, so the entry cannot be addressed by re-deriving the path, and
 * removing it meant hand-editing JSON. Measured: a `retainer_path` that had
 * accidentally captured a literal `</retainer_path> <parameter name=…>`
 * fragment from the surrounding tool call was accepted, embedded verbatim, and
 * fingerprinted.
 *
 * Refusing costs one retry. Accepting costs every later round a phantom entry.
 */
export function retainerPathProblem(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return 'it is empty';
  if (/[\n\r]/.test(raw)) {
    return 'it contains a newline — a retainer path is one line, so this is almost always two values that got concatenated';
  }
  if (trimmed.length > RETAINER_PATH_MAX) {
    return `it is ${formatNumber(trimmed.length)} characters, over the ${formatNumber(RETAINER_PATH_MAX)}-character limit — a real path printed by memlab_retainer_trace is a few hundred at most, so this is carrying something other than a path`;
  }
  // Tool-call and XML framing. This is what leaks in when an argument is
  // assembled by hand from a transcript.
  const fragment = trimmed.match(
    /<\/?(?:retainer_path|parameter|invoke|function_calls|antml:[a-z_]+)\b[^>]*>/i,
  );
  if (fragment != null) {
    return `it contains the tool-call fragment \`${fragment[0]}\` — the argument captured its own markup`;
  }
  return null;
}

export function fingerprintOf(signature: string, classes: string[]): string {
  const material = `${signature}||${[...classes].sort().join(',')}`;
  return crypto.createHash('sha1').update(material).digest('hex').slice(0, 12);
}

interface IdentityInput {
  retainer_path?: string;
  signature?: string;
  example_path?: string;
  kind?: FindingKind;
  keys?: Record<string, string | number>;
}

interface ResolvedIdentity {
  signature: string;
  kind?: FindingKind;
  keys?: Record<string, string>;
  example_path?: string;
}

type Identity = ResolvedIdentity | {problem: string};

/**
 * The signature a finding is keyed by: its structured keys for a kind other
 * than `retainer-path`, else its normalized retainer path. A structured
 * signature is passed through `normalizeRetainerPath` too, so normalizing a
 * stored signature again on load leaves it unchanged.
 */
export function identityOf(input: IdentityInput): Identity {
  const kind = input.kind ?? 'retainer-path';
  if (kind === 'retainer-path') {
    const source = input.retainer_path ?? input.signature;
    if (source == null || source === '') {
      return {problem: 'neither retainer_path nor signature'};
    }
    const problem = retainerPathProblem(source);
    if (problem != null) return {problem: `not a retainer path — ${problem}`};
    return {signature: normalizeRetainerPath(source)};
  }
  const keys: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.keys ?? {})) {
    const text = String(v).trim();
    if (text !== '') keys[k] = text;
  }
  const missing = KIND_KEYS[kind].filter(group =>
    group.every(k => keys[k] == null),
  );
  if (missing.length > 0) {
    return {
      problem: `kind "${kind}" needs keys ${KIND_KEYS[kind].map(g => g.join(' or ')).join(' and ')}; missing ${missing.map(g => g.join(' or ')).join(', ')}`,
    };
  }
  const raw = `${kind}: ${Object.keys(keys)
    .sort()
    // Encoded, so a space or `=` inside a value cannot make two key sets
    // read as one.
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(keys[k])}`)
    .join(' ')}`;
  const problem = retainerPathProblem(raw);
  if (problem != null) return {problem: `bad keys — ${problem}`};
  const example = input.retainer_path ?? input.example_path;
  return {
    signature: normalizeRetainerPath(raw),
    kind,
    keys,
    ...(example != null &&
    example !== '' &&
    retainerPathProblem(example) == null
      ? {example_path: example.trim()}
      : {}),
  };
}

/**
 * Artifact families every hunt re-derives, seeded into a fresh index.
 *
 * An empty index answers NEW to everything — including populations that are
 * documented, well understood, and not app memory at all. That makes the first
 * `check` of a workstream actively misleading rather than merely unhelpful, and
 * hand-seeding never happens because it is a step nobody is prompted to take.
 *
 * These entries are deliberately the GENERIC, tool-detectable families (the
 * same taxonomy `artifact-classes.ts` classifies, plus the two dev-build
 * registries `dev_artifacts` detects). They are marked `known` rather than
 * `fixed`: they are not defects to be fixed, they are populations a hunt must
 * subtract. Anything app-specific belongs in a real `action: "import"`.
 */
/**
 * The status an entry can actually be STORED with.
 *
 * `new` is a verdict `check` returns, not a state: anything present in the
 * index has been seen before. Both write schemas accepted it, and it then read
 * back as KNOWN — the index reporting something other than what was written.
 */
function storableStatus(s?: Finding['status'] | 'lead'): Finding['status'] {
  if (s === 'lead') return 'candidate';
  return s == null || s === 'new' ? 'known' : s;
}

interface RecordInput {
  identity: ResolvedIdentity;
  growing_classes: string[];
  round?: string;
  status?: Finding['status'] | 'lead';
  fixed_behind?: string;
  gate_state?: Finding['gate_state'];
  gate_checked_on?: string;
  fix_outcome?: FixOutcome;
  fix_outcome_on?: string;
  fixed_by_diffs?: string[];
  fixed_by_commits?: string[];
  explainer?: string;
  verified_by_ab?: AbVerdict;
  retraction_reason?: string;
  title?: string;
  note?: string;
  dev_only?: boolean;
}

interface RecordOutcome {
  finding: Finding;
  requested: Finding['status'] | undefined;
}

/** The structured-identity fields of an entry, keeping an earlier example path. */
function identityFields(
  id: ResolvedIdentity,
  existing: Finding | undefined,
): Pick<Finding, 'kind' | 'keys' | 'example_path'> {
  if (id.kind == null) return {};
  const example = id.example_path ?? existing?.example_path;
  return {
    kind: id.kind,
    keys: id.keys,
    ...(example != null ? {example_path: example} : {}),
  };
}

/** One sighting: add or update the entry and count it. Does not save. */
function recordFinding(index: FindingIndex, r: RecordInput): RecordOutcome {
  const {signature} = r.identity;
  const fingerprint = fingerprintOf(signature, r.growing_classes);
  const existing = index.findings[fingerprint];
  const roundId = r.round ?? 'unknown';
  index.findings[fingerprint] = {
    fingerprint,
    signature,
    growing_classes: r.growing_classes,
    first_seen_round: existing?.first_seen_round ?? roundId,
    last_seen_round: roundId,
    status: storableStatus(r.status ?? 'known'),
    fixed_behind: r.fixed_behind ?? existing?.fixed_behind,
    gate_state: r.gate_state ?? existing?.gate_state,
    gate_checked_on: r.gate_checked_on ?? existing?.gate_checked_on,
    fix_outcome: r.fix_outcome ?? existing?.fix_outcome,
    fix_outcome_on: r.fix_outcome_on ?? existing?.fix_outcome_on,
    fixed_by_diffs: r.fixed_by_diffs ?? existing?.fixed_by_diffs,
    fixed_by_commits: r.fixed_by_commits ?? existing?.fixed_by_commits,
    explainer: r.explainer ?? existing?.explainer,
    verified_by_ab: r.verified_by_ab ?? existing?.verified_by_ab,
    retraction_reason: r.retraction_reason ?? existing?.retraction_reason,
    title: r.title ?? existing?.title,
    note: r.note ?? existing?.note,
    dev_only: r.dev_only ?? existing?.dev_only,
    seen_count: (existing?.seen_count ?? 0) + 1,
    ...identityFields(r.identity, existing),
  };
  return {
    finding: index.findings[fingerprint],
    requested: r.status === 'lead' ? 'candidate' : r.status,
  };
}

/**
 * The confirmation line for one recorded finding.
 *
 * Echoes the status the caller ASKED for. `new` is stored as `known` (see
 * `storableStatus`), and printing "as **known**" in reply to `status: "new"`
 * read as the tool ignoring the argument.
 */
function describeRecorded({finding: f, requested}: RecordOutcome): string {
  const extras: string[] = [];
  const fixRefs = fixReferences(f);
  if (fixRefs.length > 0) extras.push(`fixed by ${fixRefs.join(', ')}`);
  if (abVerified(f.verified_by_ab)) extras.push(abLabel(f.verified_by_ab));
  if (f.explainer != null) extras.push(`explainer ${f.explainer}`);
  if (f.dev_only === true) extras.push('dev-only');
  if (f.fix_outcome != null) {
    extras.push(
      `outcome ${f.fix_outcome}${f.fix_outcome_on != null ? ` (${f.fix_outcome_on})` : ''}`,
    );
  }
  if (f.retraction_reason != null) {
    extras.push(`retracted: ${f.retraction_reason}`);
  }
  const statusText =
    requested === 'new'
      ? `**new** (first seen ${f.first_seen_round}; stored as \`known\` so the next \`check\` recognizes it)`
      : `**${f.status}**`;
  const missingReason =
    requested === 'retracted' && f.retraction_reason == null;
  return (
    `Recorded \`${f.fingerprint}\`${f.title ? ` (${f.title})` : ''} as ${statusText}` +
    `${f.fixed_behind ? ` (behind \`${f.fixed_behind}\`)` : ''}` +
    `${extras.length > 0 ? ` — ${extras.join('; ')}` : ''} for round ${f.last_seen_round}. ` +
    `Signature: \`${f.signature}\`.` +
    (requested === 'fixed' ? fixWarnings(f) : '') +
    (missingReason
      ? '\n\n⚠️ Retracted with no `retraction_reason`. The point of the retracted state is to stop ' +
        'the next round re-deriving the finding; without the reason it cannot.'
      : '')
  );
}

/** The diffs and commits recorded as carrying the fix. */
function fixReferences(f: Finding): string[] {
  return [...(f.fixed_by_diffs ?? []), ...(f.fixed_by_commits ?? [])];
}

/**
 * Warnings for an entry stored as fixed, checked against the MERGED record,
 * which may inherit a gate, diffs or an A/B from an earlier recording.
 */
function fixWarnings(f: Finding): string {
  // No gate and nothing that carries the fix: a claim with nothing behind it.
  const thinFix = f.fixed_behind == null && fixReferences(f).length === 0;
  return (
    (thinFix
      ? '\n\n⚠️ Recorded as fixed with no gate, diff or commit. A later `check` will say ' +
        'KNOWN-AND-FIXED and stop a hunt, with no way to confirm the fix is actually live — ' +
        'add `fixed_behind`, `fixed_by_diffs` and/or `fixed_by_commits`.'
      : '') +
    (!abVerified(f.verified_by_ab)
      ? '\n\n⚠️ Fixed without `verified_by_ab` — a claim, not a result. Run the before/after ' +
        'A/B and record it (`{round, metric, off, on}`) with `amend`.'
      : '')
  );
}

export function builtinSeedFindings(): ImportedFinding[] {
  const seed = (
    signature: string,
    growing_classes: string[],
    note: string,
  ): ImportedFinding => ({
    signature,
    growing_classes,
    round: 'builtin',
    // Every builtin seed is a measurement artifact — JIT warmup, CDP
    // bookkeeping, a11y caches, Fast Refresh registries, the automation
    // bridge. Seeding them as `known` meant the strongest thing the index can
    // say ("stop, this is not app memory") was never actually said by the
    // families it was written for; a check answered KNOWN, which only means
    // someone has seen it before.
    status: 'artifact',
    note,
  });
  return [
    seed(
      'V8 JIT/compile warmup structures',
      [
        'Code',
        'BytecodeArray',
        'FeedbackVector',
        'ScopeInfo',
        'InstructionStream',
      ],
      'Exercising new code paths during a hunt JIT-compiles them, so this family climbs every step without being an app leak. Not a finding.',
    ),
    seed(
      'Blink accessibility cache inflated by automation',
      ['AXObjectCacheImpl', 'AXNodeObject', 'AXDirtyObject'],
      'CDP-driven automation builds the a11y tree. These co-retain detached DOM, so retainer traces can route through them and mislead.',
    ),
    seed(
      'CDP inspector network log',
      ['NetworkResourcesData', 'XHRReplayData', 'PerformanceResourceTiming'],
      'Every request made while CDP is attached is retained by the DevToolsSession for the session. A dev build that polls grows this forever. Not app memory.',
    ),
    seed(
      'CDP inspector performance timeline',
      ['PerformanceLongTaskTiming', 'PerformanceScriptTiming', 'LayoutShift'],
      'Accumulates because something is observing it, not because the app leaks.',
    ),
    seed(
      'CDP inspector console retention',
      ['ConsoleMessage'],
      'Console-retained memory scales with how much the app logs, not with what it holds. A dev build logging per cycle produces a clean linear "leak" that does not exist in production.',
    ),
    seed(
      'Captured Error stacks (React DEV owner stacks)',
      ['StackFrameInfo', 'ErrorStackData'],
      'Usually React DEV `_debugStack` or dev-build logging capturing a stack per record. Dev-build only, but a production build can legitimately grow these — check before dismissing.',
    ),
    seed(
      'React Fast Refresh registries (dev-only)',
      ['allFamiliesByID', 'allFamiliesByType', 'allSignaturesByType'],
      'Dev-only hot-reload bookkeeping. The backing tables are large and sparse and V8 never shrinks an EphemeronHashTable, so they present as a big anonymous array at the top of a leak report.',
    ),
    seed(
      'Automation/tool bridge bundle',
      ['(concatenated string)', '(string)'],
      'The browser-automation bridge is re-evaluated per call and its source is retained per copy. Presents as many megabytes of duplicated script text that no production user ever loads.',
    ),
  ];
}

/**
 * Known entries that share a growing class with the candidate.
 *
 * The fingerprint is an EXACT match on signature + class set, which is right for
 * "have we filed this before" and useless for "is this population a known
 * artifact". Measured against a freshly-seeded index: a realistic check —
 * retainer path `(GC roots) > (Global handles) > Object.allSignaturesByType`,
 * growing class `allSignaturesByType` — returned NEW, even though the React Fast
 * Refresh registry entry naming that exact class was sitting in the index. A
 * caller has to reproduce the seeded signature string verbatim to get a hit,
 * which nobody will ever do, so without this the seeding is decorative.
 *
 * Reported ALONGSIDE the NEW verdict rather than replacing it: a class overlap
 * is a lead, not an identification, and silently converting NEW to KNOWN on one
 * shared class name would suppress real findings.
 */
export function relatedByClass(
  index: FindingIndex,
  classes: readonly string[],
  excludeFingerprint: string,
): Finding[] {
  if (classes.length === 0) return [];
  const wanted = new Set(classes);
  return Object.values(index.findings)
    .filter(f => f.fingerprint !== excludeFingerprint)
    .map(f => ({
      f,
      shared: f.growing_classes.filter(c => wanted.has(c)),
    }))
    .filter(x => x.shared.length > 0)
    .sort((a, b) => b.shared.length - a.shared.length)
    .slice(0, 5)
    .map(x => x.f);
}

/**
 * Does the index hold anything beyond the generic built-in artifact families?
 *
 * `loadIndex` seeds a fresh index with those families, so a plain
 * `Object.keys(findings).length === 0` is never true and every "is this index
 * usable" guard built on it silently never fires. The question that actually
 * matters is whether the index carries history for THIS app; built-in entries
 * are stamped `first_seen_round: 'builtin'` and say nothing about it.
 */
export function hasAppHistory(index: {
  findings: Record<string, {first_seen_round: string}>;
}): boolean {
  return Object.values(index.findings).some(
    f => f.first_seen_round !== 'builtin',
  );
}

/**
 * Fingerprint a candidate and look it up, for callers that are not the
 * `memlab_finding_index` tool itself.
 *
 * Exists because the index only prevents re-discovery if somebody remembers to
 * consult it, and in practice nobody does: a measured session produced three
 * findings that were all already fixed behind gates, and never called `check`
 * once. The tools that actually surface findings — `auto_investigate`,
 * `leak_report` — now annotate inline instead of relying on that recall.
 *
 * Returns `indexEmpty` so the caller can say the verdict means nothing rather
 * than printing a confident NEW from an index that has never been seeded.
 */
export type FindingLookup = {
  verdict:
    | 'NEW'
    | 'KNOWN'
    | 'KNOWN-AND-FIXED'
    | 'ARTIFACT'
    | 'RETRACTED'
    | 'CANDIDATE';
  fixedBehind?: string;
  /** The diffs and commits recorded as carrying the fix. */
  fixedBy?: string[];
  explainer?: string;
  /** Set when the hit is `fixed` and its gate is known not to be serving. */
  gateState?: 'allocated' | 'expired' | 'deallocated' | 'code_removed';
  gateCheckedOn?: string;
  note?: string;
  round?: string;
  related: string[];
  indexEmpty: boolean;
  indexPath: string;
};

/**
 * The index, read once, for callers that look up many candidates in a row.
 *
 * `lookupFinding` reads and parses the index file on every call, which is
 * fine for a one-off check and wasteful inside a report loop that annotates
 * every finding — that turns one read into N reads of the same file.
 */
export type LoadedFindingIndex = {
  index: FindingIndex;
  indexPath: string;
};

/**
 * The workstream the last `import` / `record` in this server session used.
 *
 * `import` writes a workstream-scoped file (findings.<ws>.json) while a later
 * `check` with no `workstream` reads the UNSCOPED one — so a freshly seeded
 * index still answered "NEW, and by the way this index is empty" to everything.
 * Measured: 18 findings imported, next `check` read an 8-entry default index and
 * printed the empty-index banner. Remembering the last scope makes the common
 * seed-then-check sequence work without the caller repeating it.
 */
/**
 * Process-global, which is safe ONLY because this server speaks stdio to one
 * client. If it is ever given a multi-client transport, this has to move onto
 * a per-session object — two hunts with different workstreams would otherwise
 * overwrite each other's remembered scope and read the wrong index.
 */
let lastWorkstream: string | undefined;

export function stickyWorkstream(ws?: string): string | undefined {
  return ws != null && ws !== '' ? ws : lastWorkstream;
}

export function loadFindingIndex(workstream?: string): LoadedFindingIndex {
  // The remembered scope is applied HERE, not only in the tool handler. This
  // is the read path every inline annotation goes through (`memlab_leak_report`,
  // `memlab_auto_investigate`), and leaving it unscoped meant a bare `check`
  // read the seeded workstream index while an annotation for the same
  // candidate read the empty unscoped one — two different verdicts for one
  // population, in the same session.
  const indexPath = resolveIndexPath(stickyWorkstream(workstream));
  return {
    index: loadIndex(indexPath, stickyWorkstream(workstream)),
    indexPath,
  };
}

export function lookupFinding(
  retainerPath: string,
  classes: readonly string[],
  workstream?: string,
): FindingLookup {
  return lookupFindingIn(loadFindingIndex(workstream), retainerPath, classes);
}

export function lookupFindingIn(
  loaded: LoadedFindingIndex,
  retainerPath: string,
  classes: readonly string[],
): FindingLookup {
  const {index, indexPath} = loaded;
  const signature = normalizeRetainerPath(retainerPath);
  const classList = [...classes];
  const fingerprint = fingerprintOf(signature, classList);
  const hit = index.findings[fingerprint];
  const indexEmpty = !hasAppHistory(index);
  if (hit) {
    return {
      // `retracted` is mapped here, not only in the `check` renderer. Inline
      // annotations (`memlab_leak_report`, `memlab_auto_investigate`) go
      // through this function, and showing a withdrawn finding as KNOWN loses
      // the one instruction that matters — that a previous round investigated
      // it and took it back.
      verdict:
        hit.status === 'artifact'
          ? 'ARTIFACT'
          : hit.status === 'retracted'
            ? 'RETRACTED'
            : hit.status === 'fixed'
              ? 'KNOWN-AND-FIXED'
              : hit.status === 'candidate'
                ? 'CANDIDATE'
                : 'KNOWN',
      fixedBehind: hit.fixed_behind,
      fixedBy: fixReferences(hit),
      explainer: hit.explainer,
      gateState: hit.gate_state,
      gateCheckedOn: hit.gate_checked_on,
      note: hit.note,
      round: hit.first_seen_round,
      related: [],
      indexEmpty,
      indexPath,
    };
  }
  return {
    verdict: 'NEW',
    related: relatedByClass(index, classList, fingerprint).map(
      f =>
        `${f.growing_classes.join(', ')}${f.fixed_behind ? ` (fixed behind ${f.fixed_behind})` : ''}`,
    ),
    indexEmpty,
    indexPath,
  };
}

/**
 * The sentence a KNOWN-AND-FIXED verdict needs when its gate is not serving.
 *
 * "Fixed behind <gate>" reads as done. It is only true while the gate is
 * allocated and the code behind it still exists — and a recorded fix whose
 * experiment had expired and whose branch had been deleted produced two
 * successive wrong recommendations before anyone checked.
 */
function renderGateWarning(l: FindingLookup): string {
  // Rendered for ANY status, not just `fixed`. A gate state recorded against
  // a `known` or `artifact` finding was stored and then never shown, so the
  // field silently did nothing for three of the five statuses that accept it.
  if (l.gateState == null || l.gateState === 'allocated') return '';
  const when = l.gateCheckedOn != null ? ` (checked ${l.gateCheckedOn})` : '';
  const what =
    l.gateState === 'code_removed'
      ? 'its code branch has been REMOVED from the tree, so re-enabling the gate does nothing'
      : `its gate is recorded as ${l.gateState.toUpperCase()}, so the fix is NOT serving`;
  // The date belongs on every branch: gate state is a fact with an expiry, and
  // "code_removed" is the one a reader is most likely to act on without
  // re-checking. Omitting it here disagreed with the `check` rendering, which
  // did print it.
  return ` — ⚠️ ${what}${when}. Verify before planning an A/B against it.`;
}

/** One-line renderer for an inline verdict badge. */
export function renderFindingVerdict(l: FindingLookup): string {
  // ARTIFACT is deliberately its own verdict rather than a flavour of KNOWN.
  // It is the single most important thing the index can say — "this population
  // is not app memory at all" ends the investigation, where KNOWN only means
  // "someone has seen this before". Folding the two together forced artifact
  // seeds to be imported as `known` with the word ARTIFACT in the title, so the
  // distinction survived only in prose a tool could not read.
  if (l.verdict === 'ARTIFACT') {
    return (
      `\`ARTIFACT — not production memory\`${l.round ? ` (recorded ${l.round})` : ''}${l.note ? `: ${l.note}` : ''}` +
      renderGateWarning(l)
    );
  }
  if (l.verdict === 'RETRACTED') {
    return (
      `\`RETRACTED — investigated and WITHDRAWN\`${l.round ? ` (${l.round})` : ''}${l.note ? `: ${l.note}` : ''}` +
      renderGateWarning(l)
    );
  }
  if (l.verdict === 'KNOWN-AND-FIXED') {
    return (
      `\`KNOWN-AND-FIXED\`${l.fixedBehind ? ` — fixed behind \`${l.fixedBehind}\`; confirm the gate is ON in this capture before treating it as a finding` : ''}` +
      `${l.fixedBy != null && l.fixedBy.length > 0 ? ` (fix: ${l.fixedBy.join(', ')})` : ''}` +
      `${l.explainer != null ? ` (explainer: ${l.explainer})` : ''}` +
      renderGateWarning(l)
    );
  }
  if (l.verdict === 'CANDIDATE') {
    return (
      `\`CANDIDATE — an earlier lead, NOT replicated\`${l.round ? ` (${l.round})` : ''}${l.note ? `: ${l.note}` : ''}` +
      renderGateWarning(l)
    );
  }
  if (l.verdict === 'KNOWN') {
    return (
      `\`KNOWN\`${l.round ? ` — first seen ${l.round}` : ''}${l.note ? `: ${l.note}` : ''}` +
      renderGateWarning(l)
    );
  }
  const related =
    l.related.length > 0
      ? ` (but shares a growing class with: ${l.related.slice(0, 2).join('; ')} — a lead, not an identification)`
      : '';
  return `\`NEW\`${related}`;
}

/**
 * Other workstream indexes sitting next to the one that was just read.
 *
 * The failure this prevents: `import` writes `findings.<ws>.json` while a later
 * `check` with no `workstream` reads the unscoped `findings.json`, so a freshly
 * seeded index still answers "NEW, and this index is empty". Session
 * stickiness fixes the common sequence, but it cannot survive a server restart
 * — and the operator has no way to tell the two indexes apart from the output.
 * Naming the neighbours turns a misleading verdict into an obvious one.
 */
function siblingWorkstreamIndexes(
  indexPath: string,
): Array<{workstream: string; count: number; path: string}> {
  try {
    const dir = path.dirname(indexPath);
    const self = path.basename(indexPath);
    return fs
      .readdirSync(dir)
      .filter(f => f !== self && /^findings\..+\.json$/i.test(f))
      .map(f => {
        const full = path.join(dir, f);
        let count = 0;
        try {
          const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as {
            findings?:
              | Record<string, {first_seen_round?: string}>
              | Array<{first_seen_round?: string}>;
          };
          const found = raw.findings;
          const entries = Array.isArray(found)
            ? found
            : Object.values(found ?? {});
          // APP history only. Every index is created pre-seeded with the
          // builtin artifact families, so counting raw entries advertised a
          // never-used neighbour as "8 finding(s)" and sent the operator to a
          // second empty index — the same misleading verdict this hint exists
          // to prevent, one file over.
          count = entries.filter(e => e?.first_seen_round !== 'builtin').length;
        } catch {
          // An unreadable neighbour is not worth failing a check over.
        }
        return {
          workstream: f.replace(/^findings\./i, '').replace(/\.json$/i, ''),
          count,
          path: full,
        };
      })
      .filter(e => e.count > 0);
  } catch {
    return [];
  }
}

/**
 * The banner to print once per report when the index cannot support a verdict.
 */
export function findingIndexEmptyBanner(indexPath: string): string {
  return (
    `> ⚠️ **The findings index at \`${indexPath}\` has no findings for this app (only the built-in artifact families), so every \`NEW\` below means "not in an empty list" and carries no information.** ` +
    'Seed it with `memlab_finding_index({action: "import"})` before trusting any verdict here. ' +
    'An unseeded index is how a round spends itself re-deriving a finding that was already filed and already fixed.'
  );
}

/** JSON with object keys sorted at every level, for hashing. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value != null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map(k => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * What `cover` can read from a round's run.json: the round name, the combos,
 * the last served revision, and a hash of the in-page gating values, so two
 * rounds that drove the same combos under different gating are told apart.
 * A round that verified no gating at all (an empty `gating_verified`) has
 * nothing to hash: its preset hash is `none`, the same for every such round.
 */
/** The preset hash of a round that verified no in-page gating. */
const NO_GATING_HASH = 'none';

export function coverFromRun(runDir: string): {
  round: string;
  combos: string[];
  served_revision?: string;
  preset_hash?: string;
} {
  const file = path.join(runDir, 'run.json');
  if (!fs.existsSync(file)) throw new Error(`No run.json in ${runDir}.`);
  let run: {
    config?: {combos?: unknown};
    served_revisions?: Array<{rev?: unknown}> | null;
    gating_verified?: Record<string, unknown> | null;
  };
  try {
    run = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(
      `run.json in ${runDir} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const combos = Array.isArray(run.config?.combos)
    ? run.config.combos.filter((c): c is string => typeof c === 'string')
    : [];
  const revs = (run.served_revisions ?? [])
    .map(servedRevisionOf)
    .filter((r): r is string => r != null);
  const gating = run.gating_verified ?? {};
  const names = Object.keys(gating).sort();
  const recordedEmpty =
    run.gating_verified != null &&
    typeof run.gating_verified === 'object' &&
    names.length === 0;
  return {
    round: path.basename(path.resolve(runDir)),
    combos,
    ...(revs.length > 0 ? {served_revision: revs[revs.length - 1]} : {}),
    ...(names.length > 0
      ? {
          preset_hash: crypto
            .createHash('sha1')
            .update(stableJson(names.map(n => [n, gating[n]])))
            .digest('hex')
            .slice(0, 12),
        }
      : recordedEmpty
        ? {preset_hash: NO_GATING_HASH}
        : {}),
  };
}

/**
 * A served revision as stored (a runner may record "<hash> <commit title>"):
 * `short` is the first 12 characters of a leading 7–40 character hex hash
 * with at least one letter, else the first 24 characters; `title` is the rest
 * after a hash, if any.
 */
export function shortRev(rev: string): {
  short: string;
  title: string;
  /** What tells two revisions apart: the whole hash, or the whole text. */
  key: string;
} {
  // The hash must end at a space or the end, and digits alone are a date or
  // a number: `20261125-build-001` and `20261125 build-001` are names.
  const m = /^\s*((?=[0-9]*[a-f])[0-9a-f]{7,40})(?=\s|$)\s*(.*)$/s.exec(rev);
  if (m != null) {
    return {
      short: m[1].slice(0, 12),
      title: m[2].replace(/\s+/g, ' ').trim(),
      key: m[1],
    };
  }
  const t = rev.trim();
  // Head and tail: revisions named by date and build differ at the end.
  return {
    short: t.length > 24 ? `${t.slice(0, 12)}…${t.slice(-11)}` : t,
    title: '',
    key: t,
  };
}

/**
 * The combo coverage lines of `list`: one per round, with the revision and
 * preset hash printed only where they change from the round above, and a
 * legend that gives each revision's title once (cut at 60 characters).
 */
export function coverageLines(
  rounds: ReadonlyArray<[string, readonly string[], CoverMeta | undefined]>,
): {lines: string[]; legend: string | null} {
  const titles = new Map<string, string>();
  // The first round says "not recorded" too once any round records one:
  // nothing is above it to inherit from.
  const anyRev = rounds.some(([, , m]) => m?.served_revision != null);
  const anyPreset = rounds.some(([, , m]) => m?.preset_hash != null);
  let prevRev: string | undefined;
  let prevPreset: string | undefined;
  let omitted = false;
  const lines = rounds.map(([r, combos, meta], i) => {
    const rev =
      meta?.served_revision != null ? shortRev(meta.served_revision) : null;
    if (rev != null && rev.title !== '' && !titles.has(rev.short)) {
      titles.set(
        rev.short,
        rev.title.length > 60 ? rev.title.slice(0, 59) + '…' : rev.title,
      );
    }
    const preset = meta?.preset_hash;
    const extra: string[] = [];
    if (i === 0 || rev?.key !== prevRev) {
      if (rev != null) extra.push(`rev \`${rev.short}\``);
      else if (i > 0 || anyRev) extra.push('rev not recorded');
    } else if (rev != null) {
      omitted = true;
    }
    if (i === 0 || preset !== prevPreset) {
      if (preset != null) extra.push(`preset \`${preset}\``);
      else if (i > 0 || anyPreset) extra.push('preset not recorded');
    } else if (preset != null) {
      omitted = true;
    }
    prevRev = rev?.key;
    prevPreset = preset;
    return `${r}: ${combos.join(', ')}${extra.length > 0 ? ` (${extra.join(', ')})` : ''}`;
  });
  const legend = [
    titles.size > 0
      ? `Revisions: ${[...titles].map(([h, t]) => `\`${h}\` = ${t}`).join('; ')}`.replace(
          /(?<!…)$/,
          '.',
        )
      : null,
    omitted ? 'A round without a rev or preset has the one above it.' : null,
  ].filter((x): x is string => x != null);
  return {lines, legend: legend.length > 0 ? legend.join(' ') : null};
}

/**
 * The workstream a round's findings belong to, from its run.json:
 * `findings_workstream` as the runner recorded it, else the `app` when an index
 * of that name already exists. Undefined when neither applies.
 */
export function workstreamFromRun(runDir: string): string | undefined {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
    ) as {findings_workstream?: unknown; app?: unknown};
    if (
      typeof raw.findings_workstream === 'string' &&
      raw.findings_workstream !== ''
    ) {
      return raw.findings_workstream;
    }
    if (typeof raw.app === 'string' && raw.app !== '') {
      return fs.existsSync(resolveIndexPath(raw.app)) ? raw.app : undefined;
    }
  } catch {
    // No readable run.json: nothing to infer from.
  }
  return undefined;
}

const GENERIC_PATH_TOKENS = new Set([
  'object',
  'array',
  'context',
  'map',
  'set',
  'table',
  'system',
  'elements',
  'properties',
  'window',
]);

/** Identifier-like words in the last `n` hops of a signature. */
function tailTokens(signature: string, n = 3): Set<string> {
  const hops = signature.split(' > ');
  const out = new Set<string>();
  for (const hop of hops.slice(-n)) {
    for (const w of hop.toLowerCase().match(/[a-z_$][\w$<>:]{2,}/g) ?? []) {
      if (!GENERIC_PATH_TOKENS.has(w)) out.add(w);
    }
  }
  return out;
}

/**
 * Entries that are probably this finding under a different fingerprint.
 *
 * The fingerprint hashes the signature AND the class set, so one finding seen
 * again with one class fewer, or with one edge renamed, gets a new id: a
 * re-sighting of a known Blink leak was filed as a second entry and its
 * recorded fix was never shown. Matching is on the path's last three hops,
 * where a leak's identity lives; the head is the root route and varies.
 */
export function possibleSameFinding(
  index: FindingIndex,
  signature: string,
  classes: readonly string[],
  excludeFingerprint: string,
): Array<{f: Finding; why: string}> {
  const mine = tailTokens(signature);
  const wanted = new Set(classes);
  const out: Array<{f: Finding; why: string; score: number}> = [];
  for (const f of Object.values(index.findings)) {
    if (f.fingerprint === excludeFingerprint) continue;
    if (f.first_seen_round === 'builtin') continue;
    const sharedClasses = f.growing_classes.filter(c => wanted.has(c));
    if (f.signature === signature) {
      out.push({f, why: 'same retainer path, different class set', score: 100});
      continue;
    }
    const theirs = tailTokens(f.signature);
    const shared = [...mine].filter(t => theirs.has(t));
    if (
      shared.length >= 2 ||
      (shared.length >= 1 && sharedClasses.length > 0)
    ) {
      out.push({
        f,
        why: `path tail shares ${shared.map(t => `\`${t}\``).join(', ')}${sharedClasses.length > 0 ? ` and class ${sharedClasses.map(c => `\`${c}\``).join(', ')}` : ''}`,
        score: shared.length * 2 + sharedClasses.length,
      });
    }
  }
  return out
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({f, why}) => ({f, why}));
}

/**
 * The live status of each diff a finding names as its fix, when the operator
 * configured a lookup (`MEMLAB_FIX_STATUS_CMD`, see `fix-status.ts`).
 *
 * A finding recorded with a fix reads as handled, and one round spent its
 * investigation re-deriving a leak whose fix was still an unlanded draft.
 */
async function fixStatusLines(findings: readonly Finding[]): Promise<string[]> {
  // Each diff is looked up once.
  // Malformed entries are dropped before the cap, so they take no slot.
  const diffs = [
    ...new Set(
      findings.flatMap(f =>
        (f.fixed_by_diffs ?? []).filter(isDiffId).slice(0, 4),
      ),
    ),
  ].slice(0, MAX_FIX_LOOKUPS);
  return fixStatusLinesFor(diffs);
}

const MAX_FIX_LOOKUPS = 8;

/**
 * `batch`: each item validated and run through the registered tool exactly as
 * a single call would be, then reported as one line. A round's bookkeeping
 * was a dozen calls, each echoing a full verdict and fix-status block.
 */
async function runFindingBatch(
  batch: ReadonlyArray<Record<string, unknown>>,
  defaults: {workstream?: string; run_dir?: string},
  extra: unknown,
): Promise<ReturnType<typeof toolResult>> {
  const entry = getRegisteredTool('memlab_finding_index');
  if (entry == null) {
    return errorResult(new Error('memlab_finding_index is not registered'));
  }
  const shape = z.object(entry.shape as z.ZodRawShape);
  const lines: string[] = [];
  let failed = 0;
  for (const [i, item] of batch.entries()) {
    if ('batch' in item || item.action === 'batch') {
      failed++;
      lines.push(`${i + 1}. ✗ a batch item cannot hold a batch`);
      continue;
    }
    const parsed = shape.safeParse({
      ...(defaults.workstream != null ? {workstream: defaults.workstream} : {}),
      ...(defaults.run_dir != null ? {run_dir: defaults.run_dir} : {}),
      ...item,
    });
    if (!parsed.success) {
      failed++;
      lines.push(
        `${i + 1}. ✗ invalid: ${parsed.error.issues.map(x => `${x.path.join('.')}: ${x.message}`).join('; ')}`,
      );
      continue;
    }
    let out: {
      content?: Array<{type: string; text?: string}>;
      isError?: boolean;
    };
    try {
      out = (await entry.handler(parsed.data, extra)) as typeof out;
    } catch (err) {
      // One item's throw must not drop the lines already gathered.
      failed++;
      lines.push(
        `${i + 1}. ✗ ${err instanceof Error ? err.message : String(err)}`.slice(
          0,
          260,
        ),
      );
      continue;
    }
    const text = (out.content ?? [])
      .map(c => (c.type === 'text' ? (c.text ?? '') : ''))
      .join('\n');
    if (out.isError === true) failed++;
    const head =
      text
        .split('\n')
        .map(l => l.trim())
        .find(l => l !== '' && !l.startsWith('>')) ?? '(no output)';
    const fix = text
      .split('\n')
      .filter(l => l.startsWith('- Fix status of '))
      .map(l => l.slice(2));
    lines.push(
      `${i + 1}. ${out.isError === true ? '✗ ' : ''}${head.replace(/^#+\s*/, '').slice(0, 220)}` +
        (fix.length > 0 ? ` — ${fix.join('; ')}` : ''),
    );
  }
  return toolResult(
    [
      `## finding_index batch: ${batch.length} action(s)${failed > 0 ? `, ${failed} failed` : ''}`,
      '',
      ...lines,
    ].join('\n'),
    null,
  );
}

export function registerFindingIndex(server: McpServer): void {
  server.tool(
    'memlab_finding_index',
    'Fingerprint a leak finding by its retainer path and check it against findings from previous rounds, so a hunt does not spend itself re-discovering a known or already-fixed leak. ' +
      'This is the highest-cost failure a leak hunt has: a measured round produced three findings that were all already known — two already fixed behind gates — which is an entire round spent re-deriving history. Class names cannot detect that (`Object` and `Array` top every heap); the retainer PATH can, so the fingerprint is a normalized path signature with node ids, array indices and per-capture scope ids stripped. ' +
      'Actions: "check" fingerprints a candidate and reports NEW / KNOWN / KNOWN-AND-FIXED / RETRACTED / ARTIFACT; a RETRACTED finding is one a previous round investigated and WITHDREW (a measurement error, a structural population mistaken for a rate) — re-deriving one costs the same round as re-deriving a fixed leak and is harder to notice, because the population really is present. ARTIFACT is the stronger statement and its own verdict: the population is real and reproducible but is NOT app memory (an automation bridge, a DevTools hook, a dev-only registry), so it must be excluded from any total rather than re-investigated; "record" adds it; "import" bootstraps history in bulk from a team doc or a JSON file; "list" prints the index; "cover" records which combos a round drove, so the "do not repeat covered combos" rule stops depending on someone remembering.\n\n' +
      'IMPORTANT: a verdict of NEW is only as good as the index behind it. A newly-created index is pre-seeded with the generic ARTIFACT families (JIT warmup, CDP network/perf/console retention, a11y caches, React Fast Refresh registries, captured Error stacks, the automation bridge bundle), so the first `check` can already answer KNOWN for a population that is documented and is not app memory — but it knows nothing about YOUR app. Seed that with `action: "import"` before trusting the first `check` of a workstream. Set `MEMLAB_FINDINGS_INDEX` to a checked-in path to share the index across hosts and operators instead of keeping it in a per-machine home directory.',
    {
      action: z
        .enum([
          'check',
          'record',
          'list',
          'cover',
          'import',
          'export',
          'amend',
          'delete',
          'reconfirm',
          'stale',
          'batch',
          'search',
        ])
        .describe(
          '"check" (fingerprint + look up, no write), "record" (add/update), "amend" (edit an EXISTING entry in place, without counting a sighting), "delete" (remove an entry), "import" (bulk-seed history), "export" (write the whole index to a file so it can be checked in), "list", "search" (free-text `query` over title, note, signature, key values, growing classes and retraction reason, ranked; takes the `list` filters), "cover" (log combos driven in a round). `amend` and `delete` address an entry by `fingerprint` — which is how a bad entry is repaired, since a wrong signature cannot be re-derived from a path. "reconfirm" adds a sighting (`round`, optional `rate` and `note`) to an EXISTING entry by `fingerprint`: the way to attach a re-sighting whose path or class set came out slightly different, instead of minting a second entry for the same finding. "stale" lists FIXED findings whose outcome was never settled: no `fix_outcome` (or "pending") and nothing confirmed in the last `max_age_days` (default 60), or a gate that is no longer serving. Those are the fixes that may never have shipped, or were removed after shipping. "batch" runs the calls in `batch` and returns one line each.',
        ),
      retainer_path: z
        .string()
        .optional()
        .describe(
          "The finding's retainer path, as printed by memlab_retainer_summary / memlab_retainer_trace. Required for check and record unless `kind` + `keys` identify the finding (then it is stored as an example only). VALIDATED: one line, at most 400 characters, no tool-call/XML markup — the index is shared, and a malformed path is fingerprinted into it permanently.",
        ),
      kind: z
        .enum(FINDING_KINDS, {errorMap: kindErrorMap})
        .optional()
        .describe(
          'What identifies the finding (default "retainer-path"). For populations whose path changes run to run, key by `keys` instead: "update-queue" needs `component` and `hook_ordinal` or `setter`; "collection" needs `class` (add `probe` for the probe that counts it); "probe" needs `probe` (add `set`); "optimization" (memory a fix gives back at a steady size, not a leak) needs `owner` and `waste_kind`, e.g. {owner: "QPLLoomProviderInst._markerStartTimes", waste_kind: "sparse-elements", module: "WebLoom"}. Works with check, record, import, amend and delete.',
        ),
      keys: z
        .record(z.string(), z.union([z.string(), z.number()]))
        .optional()
        .describe(
          'With a structured `kind`: its identifying keys, e.g. {component: "ChatList", hook_ordinal: 3, setter: "setContextMenuOpened"}. Key order does not matter.',
        ),
      fingerprint: z
        .string()
        .optional()
        .describe(
          'The 12-hex-character fingerprint of an existing entry, as printed by `check`, `record` and `list`. Addresses an entry for `amend` / `delete` without re-deriving its path — which is the only way to reach an entry whose recorded signature is wrong.',
        ),
      growing_classes: z
        .array(z.string())
        .optional()
        .default([])
        .describe(
          'Classes that grew across the ladder for this finding. Folded into the fingerprint so the same path holding a different class set is a different finding.',
        ),
      round: z
        .string()
        .optional()
        .describe(
          'Round identifier (e.g. "r59"), recorded as first/last seen. With `list`: only findings first or last seen in this round. Defaults to the `run_dir` directory name when that is given.',
        ),
      since_round: z
        .string()
        .optional()
        .describe(
          'With `list`: only findings last seen in this round or a later one, compared numerically ("r9" < "r10").',
        ),
      rate: z
        .string()
        .optional()
        .describe(
          'For action "reconfirm": the rate this round measured, e.g. "+19.00/cycle", stored with the sighting.',
        ),
      status: z
        // NO `.default('known')`. `record` applies that default itself; a
        // schema-level default is indistinguishable from an explicit
        // `status: "known"` inside the handler, so `amend` — which must touch
        // only the fields it was given — would silently reset every amended
        // entry to `known`.
        .enum([
          'new',
          'known',
          'fixed',
          'retracted',
          'artifact',
          'candidate',
          'lead',
        ])
        .optional()
        .describe(
          'Status to record; defaults to "known" for `record`, and leaves the existing value alone for `amend`. With `list`: only findings stored with this status ("new" lists "known", "lead" lists "candidate"). Use "fixed" together with `fixed_behind`, `fixed_by_diffs` or `fixed_by_commits`, and `verified_by_ab` (a fix without it is answered with a warning). Use "retracted" with `retraction_reason` for a finding that was investigated and WITHDRAWN — a measurement error, a structural population mistaken for a rate. Use "artifact" for a population that is REAL and reproducible but is not the app: a devtools bridge, a dev-only cache, a Fast Refresh record. The two are different instructions to the next round — "do not trust this number" versus "this number is right and belongs to the harness" — and collapsing them into "retracted" is how an artifact gets re-investigated as a candidate leak. Use "candidate" (alias "lead") for a lead seen but NOT yet replicated: `check` reports it as CANDIDATE, so the next round replicates it rather than either re-discovering it or treating it as established.',
        ),
      fixed_behind: z
        .string()
        .optional()
        .describe('Gate/ABProp the fix sits behind, if it is fixed.'),
      fixed_by_diffs: z
        .array(z.string())
        .optional()
        .describe(
          'D-numbers carrying the fix, e.g. ["D123", "D124"]. Structured because `fixed_behind` has been carrying this as prose ("D1 stacked on D2, BOTH required"), which a reader has to parse and a tool cannot reconcile.',
        ),
      fixed_by_commits: COMMIT_HASHES.optional().describe(
        'Commit hashes carrying the fix (7 to 40 lowercase hex characters), e.g. ["247ce858a201"]: a local commit before it has a diff id, or a repository without diffs.',
      ),
      explainer: z
        .string()
        .optional()
        .describe(
          'A link or id of the write-up that explains the finding and its fix; `check` and `record` print it.',
        ),
      gate_state: z
        .enum(['allocated', 'expired', 'deallocated', 'code_removed'])
        .optional()
        .describe(
          'Whether the gate in `fixed_behind` is actually SERVING the fix. "Fixed behind <gate>" reads as done, but it is only true while the gate is allocated AND its code still exists — a recorded fix whose experiment had expired and whose branch had since been deleted produced two successive wrong recommendations before anyone checked. `check` warns loudly on anything but "allocated".',
        ),
      gate_checked_on: z
        .string()
        .optional()
        .describe(
          'When `gate_state` was last confirmed (e.g. "2026-09-23"), so a stale answer can be spotted rather than trusted.',
        ),
      fix_outcome: z
        .enum(FIX_OUTCOMES)
        .optional()
        .describe(
          'What the fix did once it shipped: "effective" (memory moved the way the A/B said it would), "no_effect" (it shipped and did not; record why in `note`), or "pending". Set it with `amend` when the outcome is known.',
        ),
      fix_outcome_on: z
        .string()
        .optional()
        .describe(
          'When `fix_outcome` was set or last confirmed, e.g. "2026-11-06".',
        ),
      max_age_days: z
        .number()
        .optional()
        .describe(
          `For action "stale": days without a confirmed outcome before a fixed finding is listed (default ${STALE_AFTER_DAYS}).`,
        ),
      verified_by_ab: AB_VERDICT.optional().describe(
        'True when a real before/after A/B confirmed the fix rather than reasoning about it, or the A/B itself: {round, metric, off, on}, e.g. {round: "r377", metric: "react_update_records/cycle", off: 95.3, on: 2.99}. A fix recorded without this is a claim, not a result.',
      ),
      retraction_reason: z
        .string()
        .optional()
        .describe(
          'Why the finding was withdrawn. Required in practice for status "retracted" — a retraction with no reason cannot stop the next round re-deriving it.',
        ),
      title: z
        .string()
        .optional()
        .describe(
          'Short human name for the finding, shown by `check` and `list`. With `list` or `search`: only findings whose title, signature or note contains this (case-insensitive).',
        ),
      query: z
        .string()
        .optional()
        .describe(
          `For action "search": words to look for in each finding's title, note, signature, key values, growing classes and retraction reason. A finding scores the fraction of the words it contains (a word of ${FUZZY_MIN_LENGTH}+ characters also matches one edit away, so a typo still finds it; a word under 3 characters matches whole words only); those scoring at least half are listed, best first, up to 20. With \`list\`: the same as \`title\` (with both, both apply).`,
        ),
      dev_only: z
        .boolean()
        .optional()
        .describe(
          'The population exists only in a development build (dev-only code or cache), so a production build will not show it. Set with record, amend or import; with `list` / `search`: only findings with this value. Different from `status: "artifact"` (the population belongs to the harness, not the app).',
        ),
      note: z
        .string()
        .optional()
        .describe('Free-text note stored with the finding.'),
      notes: z.string().optional().describe('Alias of `note`.'),
      combos: z
        .array(z.string())
        .optional()
        .default([])
        .describe(
          'For action "cover": combo names driven in this round. Default with `run_dir`: run.json `config.combos`.',
        ),
      served_revision: z
        .string()
        .optional()
        .describe(
          'For action "cover": the revision the app was served from. Default with `run_dir`: the last of run.json `served_revisions`.',
        ),
      preset_hash: z
        .string()
        .optional()
        .describe(
          'For action "cover": identifies the gating the round ran with. Default with `run_dir`: a hash of run.json `gating_verified`.',
        ),
      run_dir: z
        .string()
        .optional()
        .describe(
          'A leak-hunt round. For any action it fills `round` (the directory name) and, when `workstream` is not given, the workstream from run.json (`findings_workstream`, else an existing index named after run.json `app`). For "cover" it also fills `combos`, `served_revision` and `preset_hash`.',
        ),
      workstream: z
        .string()
        .optional()
        .describe(
          'Scopes the index file, so one shared location can hold several hunts side by side (e.g. "wa-web"). Omit to use the unscoped index.',
        ),
      to: z
        .string()
        .optional()
        .describe(
          'For action "export": the file to write the index to. Point it at a checked-in path and set MEMLAB_FINDINGS_INDEX to the same path.',
        ),
      from: z
        .string()
        .optional()
        .describe(
          'For action "import": path to a JSON file holding either an array of findings or {findings: [...]}. Each entry needs retainer_path (or signature) and may carry growing_classes, round, status, fixed_behind, note.',
        ),
      findings: z
        .array(IMPORTED_FINDING_SCHEMA)
        .optional()
        .describe(
          'For action "import": findings passed inline, for seeding straight from a team doc without writing a file first. For action "record": a batch, each entry recorded as a sighting exactly as a single `record` would be (top-level `round`, `status`, `fixed_behind`, `fixed_by_diffs`, `fixed_by_commits`, `verified_by_ab`, `gate_state`, `gate_checked_on`, `fix_outcome`, `fix_outcome_on` and `retraction_reason` apply to entries without their own; `title` and `note` are per entry). Both accept the same fields: retainer_path|signature, growing_classes, round, status, title, note|notes, fixed_behind, fixed_by_diffs, fixed_by_commits, explainer, verified_by_ab, gate_state, gate_checked_on, fix_outcome, fix_outcome_on, retraction_reason.',
        ),
      batch: z
        .array(z.record(z.unknown()))
        .optional()
        .describe(
          'For action "batch": several actions in ONE call. Each item is the arguments of one call (`{action, fingerprint, round, rate, note, …}`); top-level `workstream` and `run_dir` apply to items without their own. Returns one compact line per item (its verdict heading and any fix status) instead of each full report.',
        ),
    },
    async (
      {
        action,
        retainer_path,
        kind,
        keys,
        fingerprint: fingerprintArg,
        growing_classes,
        round,
        since_round,
        status,
        fixed_behind,
        fixed_by_diffs,
        fixed_by_commits,
        explainer,
        verified_by_ab,
        gate_state,
        gate_checked_on,
        fix_outcome,
        fix_outcome_on,
        max_age_days,
        retraction_reason,
        title,
        query,
        dev_only,
        note,
        notes,
        combos,
        served_revision,
        preset_hash,
        run_dir,
        workstream: workstreamArg,
        rate,
        from,
        to,
        findings,
        batch,
      },
      extra,
    ) => {
      if (batch != null && batch.length > 0) {
        return runFindingBatch(
          batch,
          {workstream: workstreamArg, run_dir},
          extra,
        );
      }
      try {
        // A WRITE never inherits a remembered scope. Convenience for a bare
        // `check` is worth a remembered scope; silently filing a finding into
        // whichever index a previous call happened to touch is not — the
        // finding lands somewhere the caller did not name and the next round
        // does not find it. Reads may inherit; writes use what was passed.
        // From the round when the caller did not name one: a `check` that
        // read the unscoped index answered NEW for a finding filed under the
        // app's workstream, and a `record` minted a duplicate there.
        const inferred =
          (workstreamArg == null || workstreamArg === '') &&
          run_dir != null &&
          run_dir !== ''
            ? workstreamFromRun(run_dir)
            : undefined;
        const workstream = inferred ?? workstreamArg;
        if (
          (round == null || round === '') &&
          run_dir != null &&
          run_dir !== '' &&
          action !== 'cover' &&
          action !== 'list' &&
          action !== 'search'
        ) {
          round = path.basename(run_dir.replace(/\/+$/, ''));
        }
        const isWrite =
          action === 'import' ||
          action === 'record' ||
          action === 'cover' ||
          action === 'amend' ||
          action === 'delete' ||
          action === 'reconfirm';
        const effectiveWorkstream = isWrite
          ? workstream
          : stickyWorkstream(workstream);
        const priorWorkstream = lastWorkstream;
        // Remembered from ANY call that names one, including `check`. Updating
        // it only on writes meant a bare check after an explicit check reverted
        // to an older scope.
        if (workstream != null && workstream !== '') {
          lastWorkstream = workstream;
        } else if (isWrite) {
          // A bare WRITE goes to the unscoped index, so the remembered scope
          // has to go with it. Leaving it set sent the next bare `check` to a
          // different file than the import that had just run — the import
          // appeared to have done nothing.
          lastWorkstream = undefined;
        }
        const indexPath = resolveIndexPath(effectiveWorkstream);
        const index = loadIndex(indexPath, effectiveWorkstream);
        // Printed on EVERY action. The index a call actually read is the one
        // fact needed to tell "this candidate is new" from "I read the wrong
        // file", and it used to appear only in the empty-index banner.
        const indexPathLine = `_Index: \`${indexPath}\`${
          effectiveWorkstream != null && effectiveWorkstream !== ''
            ? ` (workstream \`${effectiveWorkstream}\`${inferred != null ? ", from the round's run.json" : workstream == null || workstream === '' ? ', remembered from an earlier call in this session' : ''})`
            : isWrite && priorWorkstream != null && priorWorkstream !== ''
              ? ` (unscoped). ⚠ The previous call used workstream \`${priorWorkstream}\`, and its rounds read \`findings.${priorWorkstream}.json\`, so they will NOT see this write; pass \`run_dir\` or \`workstream: "${priorWorkstream}"\` to file it there`
              : ' (unscoped)'
        }._`;

        // Appended to EVERY action, not just `check`. The path is the one
        // signal that separates "this candidate really is new" from "I read
        // the wrong file", and a write benefits from it most — an import that
        // landed in a neighbouring index looks identical to one that worked.
        const result = (text: string): ReturnType<typeof toolResult> =>
          // It reads no snapshot, so its reply names none.
          toolResult(
            text.includes(indexPathLine) ? text : `${text}\n\n${indexPathLine}`,
            null,
          );

        if (action === 'export') {
          // The round trip `import` always implied. A previous sweep recorded
          // that it had "checked in" its seeded index, but the file exists in
          // neither the repo nor the plugin — because there was no way to get
          // the index back OUT. Without this the index is per-machine by
          // construction, and the next host starts empty and answers NEW to
          // everything.
          // `index` is already loaded from `indexPath` above; re-reading and
          // re-parsing the same file gave two copies that could only drift.
          const idx = index;
          // Deliberately NOT `to ?? from`. `from` is the import SOURCE, so a
          // call that passed only `from` — e.g. the checked-in seed file it
          // just imported — overwrote that file with the current export, and
          // if the live index held fewer findings the checked-in history was
          // lost. The error below already says export needs `to`.
          const dest = to;
          if (dest == null || dest === '') {
            return errorResult(
              'export needs `to` (the path to write). Point it at a checked-in ' +
                'file and set MEMLAB_FINDINGS_INDEX to the same path so the next ' +
                'session inherits it.',
            );
          }
          const dir = path.dirname(dest);
          if (dir !== '' && !fs.existsSync(dir)) {
            fs.mkdirSync(dir, {recursive: true});
          }
          const payload = {
            workstream: effectiveWorkstream ?? null,
            exported_at: new Date().toISOString(),
            findings: Object.values(idx.findings ?? {}),
            combos_driven: idx.combos_driven ?? {},
            ...(idx.cover_meta != null ? {cover_meta: idx.cover_meta} : {}),
          };
          fs.writeFileSync(
            dest,
            JSON.stringify(payload, null, 2) + '\n',
            'utf8',
          );
          const n = payload.findings.length;
          // `n === 0` is unreachable in the common case — `loadIndex` seeds a
          // brand-new index with `builtinSeedFindings()`, so a host that never
          // recorded anything still exports a non-empty file. `hasAppHistory`
          // is the distinction that was actually wanted: generic artifact seeds
          // and no app history at all.
          return result(
            `Exported **${n}** finding(s)${
              workstream != null ? ` for workstream \`${workstream}\`` : ''
            } to \`${dest}\`.\n\n` +
              (!hasAppHistory(idx)
                ? '_This index holds only the built-in artifact seeds — no finding from ' +
                  'an actual round. Record or `import` some history first, or a `check` ' +
                  'against this file will answer NEW to everything real._'
                : '_Check this file in and point `MEMLAB_FINDINGS_INDEX` at it, so the ' +
                  'next host and the next operator inherit the history instead of ' +
                  'starting from zero._'),
          );
        }

        if (action === 'import') {
          const incoming: ImportedFinding[] = [...(findings ?? [])];
          const fileErrors: string[] = [];
          let combosImported = 0;
          if (from != null && from !== '') {
            if (!fs.existsSync(from)) {
              return errorResult(`import source not found: ${from}`);
            }
            const parsed: unknown = JSON.parse(fs.readFileSync(from, 'utf8'));
            // `export` takes care to write `combos_driven`, but import used to
            // read only `findings`, so the round trip dropped the driven-combo
            // coverage every time.
            const incomingCombos = Array.isArray(parsed)
              ? null
              : ((parsed as {combos_driven?: Record<string, unknown>})
                  ?.combos_driven ?? null);
            if (incomingCombos != null) {
              for (const [round, combos] of Object.entries(incomingCombos)) {
                if (!Array.isArray(combos)) continue;
                const existing = index.combos_driven[round] ?? [];
                const merged = [
                  ...new Set([
                    ...existing,
                    ...combos.filter((c): c is string => typeof c === 'string'),
                  ]),
                ];
                if (merged.length !== existing.length) combosImported++;
                // Skip empty merges so `import` never creates a bare, content-
                // free `combos_driven[round]`. Such an entry does not bump
                // `combosImported`, so with no findings the early-return below
                // would drop it before `saveIndex` ran — leaving the in-memory
                // index and the persisted file disagreeing over a key that
                // carries nothing anyway.
                if (merged.length > 0) index.combos_driven[round] = merged;
              }
            }
            const incomingMeta = Array.isArray(parsed)
              ? null
              : ((parsed as {cover_meta?: Record<string, CoverMeta>})
                  ?.cover_meta ?? null);
            if (incomingMeta != null && typeof incomingMeta === 'object') {
              // Per round and per field: what this index already records
              // wins, and the import fills what it lacks.
              const merged = {...index.cover_meta};
              for (const [r, meta] of Object.entries(incomingMeta)) {
                merged[r] = {...meta, ...merged[r]};
              }
              index.cover_meta = merged;
            }
            const fromFile = Array.isArray(parsed)
              ? parsed
              : ((parsed as {findings?: unknown[]})?.findings ?? null);
            if (!Array.isArray(fromFile)) {
              return errorResult(
                `${from} must hold a JSON array of findings, or an object with a "findings" array.`,
              );
            }
            // Validate each row with the SAME schema the inline `findings`
            // argument gets. A bare `as ImportedFinding[]` here let a row whose
            // `growing_classes` is a string reach `fingerprintOf`, which sorts
            // and joins it — producing a fingerprint no real `check` can ever
            // match, and silently defeating the seeding this action exists for.
            // A malformed row is reported as skipped, never cast through.
            fromFile.forEach((row, i) => {
              const parsedRow = IMPORTED_FINDING_SCHEMA.safeParse(row);
              if (parsedRow.success) {
                incoming.push(parsedRow.data);
              } else {
                fileErrors.push(
                  `${from} entry ${i}: ${parsedRow.error.issues
                    .map(
                      issue =>
                        `${issue.path.join('.') || '(root)'} ${issue.message}`,
                    )
                    .join('; ')}`,
                );
              }
            });
          }
          const gaveSource =
            (findings != null && findings.length > 0) ||
            (from != null && from !== '');
          if (!gaveSource) {
            return errorResult(
              'action "import" needs `findings` (inline) or `from` (a JSON file path).',
            );
          }
          // A source that was read and held nothing NEW is a no-op, not a
          // missing argument. Reporting it as the latter sent the operator
          // looking for an argument they had in fact passed.
          if (incoming.length === 0 && combosImported === 0) {
            return result(
              `Nothing to import: ${
                from != null && from !== ''
                  ? `\`${from}\` was read but yielded no usable finding, and its driven-combo coverage was already recorded`
                  : 'the `findings` array was empty'
              }. The index still holds ${formatNumber(
                Object.keys(index.findings).length,
              )} finding(s).` +
                (fileErrors.length > 0
                  ? `\n\nSkipped ${fileErrors.length}:\n${fileErrors
                      .map(s => `- ${s}`)
                      .join('\n')}`
                  : ''),
            );
          }
          const {imported, updated, skipped} = importFindings(index, incoming);
          skipped.unshift(...fileErrors);
          saveIndex(indexPath, index);
          return result(
            [
              `Imported **${imported} new** and updated **${updated}** finding(s) into \`${indexPath}\`; ` +
                `the index now holds ${formatNumber(Object.keys(index.findings).length)}.` +
                (combosImported > 0
                  ? ` Also merged driven-combo coverage for ${combosImported} round(s).`
                  : ''),
              skipped.length > 0
                ? `\nSkipped ${skipped.length}:\n${skipped.map(s => `- ${s}`).join('\n')}`
                : '',
              '\n`check` verdicts of NEW are now meaningful for anything this history covers. ' +
                'Imported entries carry `seen_count: 1` — they are history, not sightings by this operator.',
            ]
              .filter(Boolean)
              .join('\n'),
          );
        }

        if (action === 'stale') {
          const maxAge = max_age_days ?? STALE_AFTER_DAYS;
          const now = Date.now();
          // A fix recorded on an entry still stored as known or candidate:
          // the next `check` tells the round to investigate a fixed leak.
          const unmarked = Object.values(index.findings).filter(
            f =>
              (f.status === 'known' || f.status === 'candidate') &&
              fixReferences(f).length > 0,
          );
          const rows = Object.values(index.findings)
            .filter(
              f =>
                f.status === 'fixed' &&
                f.fix_outcome !== 'effective' &&
                f.fix_outcome !== 'no_effect',
            )
            .map(f => {
              const dates = [f.fix_outcome_on, f.gate_checked_on]
                .map(d => (d != null ? Date.parse(d) : NaN))
                .filter(Number.isFinite);
              const age =
                dates.length > 0
                  ? Math.floor((now - Math.max(...dates)) / 86400000)
                  : null;
              const gateDown =
                f.gate_state != null && f.gate_state !== 'allocated';
              const why = [
                gateDown ? `gate ${f.gate_state}` : null,
                age == null
                  ? 'never confirmed'
                  : age > maxAge
                    ? `last confirmed ${age} days ago`
                    : null,
              ].filter((x): x is string => x != null);
              return {f, age, why};
            })
            .filter(r => r.why.length > 0)
            .sort((a, b) => (b.age ?? Infinity) - (a.age ?? Infinity));
          rows.unshift(
            ...unmarked.map(f => ({
              f,
              age: null,
              why: [`fix recorded but status ${f.status}`],
            })),
          );
          if (rows.length === 0) {
            return result(
              `No fixed finding in \`${indexPath}\` is waiting on an outcome for more than ${maxAge} days, and every recorded gate is serving.`,
            );
          }
          return result(
            [
              `## Fixes with no settled outcome — ${rows.length}`,
              '',
              markdownTable(
                ['Fingerprint', 'Finding', 'Fix', 'Outcome', 'Why listed'],
                rows.slice(0, 40).map(({f, why}) => [
                  f.fingerprint,
                  (f.title ?? f.signature).slice(0, 60),
                  [f.fixed_behind, ...fixReferences(f)]
                    .filter((x): x is string => x != null)
                    .join(', ')
                    .slice(0, 60) || '—',
                  f.fix_outcome ?? 'not recorded',
                  why.join('; '),
                ]),
              ),
              '',
              'For each: check whether the fix shipped and whether memory moved, then `amend` with `fix_outcome` ("effective" or "no_effect") and `fix_outcome_on`. A gate that is no longer serving means the fix is not live, whatever its status says.' +
                (unmarked.length > 0
                  ? ' An entry whose fix is recorded but whose status is not `fixed` reads as an open finding to the next `check`: once the fix is verified, `amend` it with `status: "fixed"` and `verified_by_ab`.'
                  : ''),
            ].join('\n'),
          );
        }

        if (action === 'list' || action === 'search') {
          const searching = action === 'search';
          const queryText = query ?? title;
          const queryTokens = searching ? searchTokens(queryText ?? '') : [];
          if (searching && queryTokens.length === 0) {
            return errorResult(
              'action "search" needs a `query`: the words to look for in titles, notes and signatures.',
            );
          }
          const all = Object.values(index.findings);
          if (!hasAppHistory(index)) {
            const ws =
              effectiveWorkstream != null && effectiveWorkstream !== ''
                ? safeWorkstream(effectiveWorkstream)
                : null;
            const wsName = ws ?? '<workstream>';
            return result(
              `The findings index at \`${indexPath}\` is **empty**, so every \`check\` in this ` +
                'session will answer NEW — including for findings that are already documented ' +
                'and already fixed. Seed it first with `action: "import"` from the workstream\'s ' +
                'history, then record findings as you confirm them (`action: "record"`).\n\n' +
                'The leak-hunt skill ships checked-in seeds, one per workstream, so this usually ' +
                'does not need writing by hand' +
                (ws == null
                  ? ' (pass the `workstream` this hunt belongs to)'
                  : '') +
                ':\n\n' +
                `    memlab_finding_index({action: "import", workstream: "${wsName}",\n` +
                `      from: "<plugin>/skills/leak-hunt/references/findings.${wsName}.json"})\n\n` +
                'Point `MEMLAB_FINDINGS_INDEX` at a checked-in path afterwards so the next host ' +
                'and the next operator inherit the index instead of starting empty again.',
            );
          }
          // `fixed_behind` is free text and in practice holds a sentence or
          // three — which gate, which diffs, what else has to be on. Printed in
          // full it sets the column width for the whole table and pushes every
          // other column off the readable area; one observed index rendered a
          // 300-character status cell next to a 12-character fingerprint. The
          // detail is worth keeping, so it moves below the table rather than
          // being dropped.
          // A hard cap on the RENDERED cell, wrapper included. Budgeting only
          // the text inside `fixed (…)` left a ~70-character cell, which still
          // set the table width — the thing the cap exists to stop.
          const STATUS_CELL_MAX = 48;
          // Free text also means a `|` or a newline, either of which splits the
          // row and silently rewrites the table around it. Truncation bounds the
          // WIDTH; this bounds the cell to one table cell.
          const cellSafe = (text: string): string =>
            text.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
          const SEE_BELOW = '… — see below';
          /**
           * The status cell for one finding, plus the detail line it displaced.
           *
           * Returns the detail rather than pushing it, so building the rows has
           * no side effect on an accumulator declared elsewhere — the row
           * pipeline can be reordered or filtered without silently changing
           * what appears under the table.
           */
          const statusCell = (
            f: Finding,
          ): {cell: string; detail: string | null} => {
            if (f.status !== 'fixed') return {cell: f.status, detail: null};
            const behind = cellSafe(f.fixed_behind ?? '?');
            const full = `fixed (${behind})`;
            if (full.length <= STATUS_CELL_MAX)
              return {cell: full, detail: null};
            const room = STATUS_CELL_MAX - 'fixed ()'.length - SEE_BELOW.length;
            return {
              cell: `fixed (${behind.slice(0, Math.max(room, 0))}${SEE_BELOW})`,
              detail: `- \`${f.fingerprint}\` fixed behind: ${behind}`,
            };
          };
          // `title` filters a search too when `query` gives the words; on
          // `list`, `query` is the title filter (with `title`, both apply).
          const needles = (
            searching
              ? [query != null ? title : undefined]
              : [title ?? query, title != null ? query : undefined]
          ).filter((x): x is string => x != null && x !== '');
          const scores = new Map<string, number>();
          const scoreOf = (f: Finding): number => {
            // Key values only: a key name (`owner`, `class`) is in every
            // finding of its kind and would match them all, and a kind's
            // signature is just `kind: name=value …`.
            const structured = (f.kind ?? 'retainer-path') !== 'retainer-path';
            const score = searchScore(queryTokens, [
              f.title,
              f.note,
              structured ? undefined : f.signature,
              ...Object.values(f.keys ?? {}).map(v => String(v)),
              ...f.growing_classes,
              f.retraction_reason,
            ]);
            scores.set(f.fingerprint, score);
            return score;
          };
          const matching = all.filter(
            f =>
              (round == null ||
                f.first_seen_round === round ||
                f.last_seen_round === round) &&
              (kind == null || (f.kind ?? 'retainer-path') === kind) &&
              (status == null || f.status === storableStatus(status)) &&
              // A legacy or imported record can lack `last_seen_round`, and a
              // built-in artifact family was seen in no round; neither can be
              // shown to be at or after one.
              (since_round == null ||
                (f.last_seen_round !== 'builtin' &&
                  (f.last_seen_round ?? '').localeCompare(
                    since_round,
                    undefined,
                    {
                      numeric: true,
                    },
                  ) >= 0)) &&
              (dev_only == null || (f.dev_only === true) === dev_only) &&
              needles.every(n =>
                [f.title, f.signature, f.note].some(
                  t => t?.toLowerCase().includes(n.toLowerCase()) === true,
                ),
              ) &&
              (!searching || scoreOf(f) >= SEARCH_MIN_SCORE),
          );
          const filters = [
            round != null ? `round \`${round}\`` : null,
            kind != null ? `kind \`${kind}\`` : null,
            status != null ? `status \`${storableStatus(status)}\`` : null,
            since_round != null
              ? `last seen at or after \`${since_round}\``
              : null,
            dev_only != null ? `dev_only ${dev_only}` : null,
            searching ? `query "${queryText}"` : null,
            ...needles.map(n => `title contains "${n}"`),
          ].filter((x): x is string => x != null);
          // Sort by round id rather than trusting object insertion order: a
          // re-recorded round moves in the object and "the last 8" silently
          // stops meaning the most recent ones.
          const {lines: covered, legend: coverLegend} = coverageLines(
            Object.entries(index.combos_driven)
              .sort((a, b) =>
                a[0].localeCompare(b[0], undefined, {numeric: true}),
              )
              .filter(([r]) => round == null || r === round)
              .slice(-8)
              .map(([r, c]) => [r, c, index.cover_meta?.[r]]),
          );
          if (filters.length > 0 && matching.length === 0) {
            return result(
              `No finding matches ${filters.join(', ')} among the ${formatNumber(all.length)} in \`${indexPath}\`.` +
                (covered.length > 0
                  ? `\n\nCombo coverage: ${covered.join('; ')}.` +
                    (coverLegend != null ? ` ${coverLegend}` : '')
                  : ''),
            );
          }
          const scoreFor = (f: Finding): number =>
            scores.get(f.fingerprint) ?? 0;
          const listed = matching
            .sort(
              (a, b) =>
                (searching ? scoreFor(b) - scoreFor(a) : 0) ||
                b.seen_count - a.seen_count,
            )
            .slice(0, searching ? SEARCH_MAX_ROWS : 40)
            .map(f => ({finding: f, status: statusCell(f)}));
          const fixedDetails = listed
            .map(r => r.status.detail)
            .filter((d): d is string => d != null);
          const rows = listed.map(({finding: f, status}) => [
            ...(searching ? [`${Math.round(scoreFor(f) * 100)}%`] : []),
            f.fingerprint,
            f.dev_only === true ? `${status.cell} (dev-only)` : status.cell,
            f.growing_classes.slice(0, 3).join(', ') || '—',
            `${f.first_seen_round}${f.last_seen_round !== f.first_seen_round ? `→${f.last_seen_round}` : ''}`,
            String(f.seen_count),
            (() => {
              const label = f.title != null ? cellSafe(f.title) : f.signature;
              return label.length > 60 ? label.slice(0, 57) + '…' : label;
            })(),
          ]);
          return result(
            [
              filters.length > 0
                ? `## Findings index — ${formatNumber(matching.length)} of ${formatNumber(all.length)} match ${filters.join(', ')} — \`${indexPath}\``
                : `## Findings index (${formatNumber(all.length)}) — \`${indexPath}\``,
              '',
              ...(listed.length < matching.length
                ? [
                    `_Showing the ${formatNumber(listed.length)} ${searching ? 'best-matching' : 'most-seen'} of ${formatNumber(matching.length)}; narrow with \`round\`, \`since_round\`, \`status\`, \`title\` or \`kind\`._`,
                    '',
                  ]
                : []),
              markdownTable(
                [
                  ...(searching ? ['Score'] : []),
                  'Fingerprint',
                  'Status',
                  'Classes',
                  'Rounds',
                  'Seen',
                  'Title / signature',
                ],
                rows,
                new Set(searching ? [0, 5] : [4]),
              ),
              // Each block contributes its heading only when it has rows;
              // pushing an empty string unconditionally leaves a stray blank
              // line between the table and whatever follows.
              ...(fixedDetails.length > 0
                ? ['\n### Fix details (truncated above)\n', ...fixedDetails]
                : []),
              ...(covered.length > 0
                ? [
                    '\n### Combo coverage by round\n',
                    ...covered.map(c => `- ${c}`),
                    ...(coverLegend != null ? ['', coverLegend] : []),
                  ]
                : []),
            ].join('\n'),
          );
        }

        if (action === 'cover') {
          const fromRun =
            run_dir != null && run_dir !== '' ? coverFromRun(run_dir) : null;
          const coverRound = round ?? fromRun?.round;
          if (!coverRound) {
            return errorResult('action "cover" requires a round or run_dir.');
          }
          const driven = combos.length > 0 ? combos : (fromRun?.combos ?? []);
          // A re-cover without a revision or preset hash keeps the round's earlier ones.
          const prev = index.cover_meta?.[coverRound];
          const meta: CoverMeta = {
            served_revision:
              served_revision ??
              fromRun?.served_revision ??
              prev?.served_revision,
            preset_hash:
              preset_hash ?? fromRun?.preset_hash ?? prev?.preset_hash,
            covered_at: new Date().toISOString(),
          };
          index.combos_driven[coverRound] = driven;
          index.cover_meta = {...index.cover_meta, [coverRound]: meta};
          saveIndex(indexPath, index);
          return result(
            `Recorded ${driven.length} combo(s) driven in ${coverRound}: ${driven.join(', ') || '(none)'}. ` +
              `Served revision: ${meta.served_revision != null ? `\`${shortRev(meta.served_revision).short}\`` : 'not recorded'}; ` +
              `preset hash: ${meta.preset_hash === NO_GATING_HASH ? 'none (the round verified no in-page gating, so there is none to hash)' : meta.preset_hash != null ? `\`${meta.preset_hash}\`` : 'not recorded'}.` +
              (meta.served_revision == null || meta.preset_hash == null
                ? meta.preset_hash == null
                  ? ' Without both, a later round cannot tell whether these combos were driven against the same code and gating.'
                  : ' Without it, a later round cannot tell whether these combos were driven against the same code.'
                : ''),
          );
        }

        // `amend` and `delete` address an EXISTING entry, so they take a
        // fingerprint. That is deliberate and not merely convenient: the entry
        // that most needs removing is one whose signature is wrong, and a
        // wrong signature cannot be re-derived from a path.
        if (
          action === 'amend' ||
          action === 'delete' ||
          action === 'reconfirm'
        ) {
          let target = fingerprintArg;
          let resolvedBySignature = false;
          if (target == null || target === '') {
            if (!retainer_path && kind == null) {
              return errorResult(
                `action "${action}" needs a \`fingerprint\` (printed by check/record/list), a \`retainer_path\` or \`kind\` + \`keys\` to derive one from.`,
              );
            }
            const id = identityOf({retainer_path, kind, keys});
            if ('problem' in id) {
              return errorResult(
                `Cannot derive a fingerprint: ${id.problem}.\n\nPass the \`fingerprint\` instead — \`memlab_finding_index({action: "list"})\` prints one per entry, and it is the only way to reach an entry whose recorded signature is itself malformed.`,
              );
            }
            const {signature} = id;
            target = fingerprintOf(signature, growing_classes);
            if (index.findings[target] == null) {
              // The fingerprint folds in `growing_classes`, which defaults to
              // `[]`. An entry recorded WITH classes was keyed with them, so
              // addressing it by path alone derives a different fingerprint
              // and misses — "No finding" for an entry that is plainly there.
              // Fall back to the signature, which is what the caller actually
              // named. Ambiguity is refused rather than guessed: two entries
              // can share a path and differ only by class set.
              const bySignature = Object.values(index.findings).filter(
                f => f.signature === signature,
              );
              if (bySignature.length === 1) {
                target = bySignature[0].fingerprint;
                // `growing_classes` was DERIVATION input on this path, not an
                // amendment. The caller passed a path and (usually) no
                // classes; applying that empty default as a field would wipe
                // the entry's real class list and then re-key it — losing
                // data the caller never mentioned, in a shared index.
                resolvedBySignature = true;
              } else if (bySignature.length > 1) {
                return errorResult(
                  `${formatNumber(bySignature.length)} findings share that retainer path and differ only by \`growing_classes\`: ` +
                    bySignature
                      .map(
                        f =>
                          `\`${f.fingerprint}\` [${f.growing_classes.join(', ') || 'no classes'}]`,
                      )
                      .join(', ') +
                    '. Pass the `fingerprint` of the one you mean.',
                );
              }
            }
          }
          const entry = index.findings[target];
          if (entry == null) {
            return errorResult(
              `No finding with fingerprint \`${target}\` in \`${indexPath}\`. \`action: "list"\` prints the ${formatNumber(Object.keys(index.findings).length)} entry/entries this index holds.`,
            );
          }
          if (action === 'reconfirm') {
            if (round == null || round === '') {
              return errorResult(
                'action "reconfirm" needs the `round` that saw it again (or a `run_dir`).',
              );
            }
            entry.seen_count++;
            entry.last_seen_round = round;
            entry.sightings = [
              ...(entry.sightings ?? []),
              {
                round,
                ...(rate != null && rate !== '' ? {rate} : {}),
                ...((note ?? notes) != null ? {note: note ?? notes} : {}),
              },
            ];
            saveIndex(indexPath, index);
            const reconfirmStatus = await fixStatusLines([entry]);
            return result(
              [
                `Re-confirmed \`${target}\` in ${round}${rate ? ` at ${rate}` : ''} — **${entry.status}**, \`${entry.signature}\`, first seen ${entry.first_seen_round}, now seen ${formatNumber(entry.seen_count)}×.`,
                ...reconfirmStatus,
              ].join('\n'),
            );
          }
          if (action === 'delete') {
            delete index.findings[target];
            saveIndex(indexPath, index);
            return result(
              `Deleted \`${target}\` — was **${entry.status}**, signature \`${entry.signature}\`, first seen ${entry.first_seen_round}. The index now holds ${formatNumber(Object.keys(index.findings).length)} finding(s).`,
            );
          }
          // amend: edit in place. seen_count is NOT bumped — an amendment is a
          // correction, not a sighting, and inflating the count is how a
          // repeatedly-corrected entry comes to look well-evidenced.
          const before = {...entry};
          const changed: string[] = [];
          const set = <K extends keyof typeof entry>(
            key: K,
            value: (typeof entry)[K] | undefined,
          ): void => {
            if (value === undefined) return;
            if (JSON.stringify(entry[key]) === JSON.stringify(value)) return;
            entry[key] = value;
            changed.push(String(key));
          };
          set(
            'status',
            status === undefined ? undefined : storableStatus(status),
          );
          set(
            'growing_classes',
            !resolvedBySignature && growing_classes.length > 0
              ? growing_classes
              : undefined,
          );
          set('fixed_behind', fixed_behind);
          set('fixed_by_diffs', fixed_by_diffs);
          set('fixed_by_commits', fixed_by_commits);
          set('explainer', explainer);
          set('verified_by_ab', verified_by_ab);
          set('gate_state', gate_state);
          set('gate_checked_on', gate_checked_on);
          set('fix_outcome', fix_outcome);
          set('fix_outcome_on', fix_outcome_on);
          set('retraction_reason', retraction_reason);
          set('title', title);
          set('note', note);
          set('dev_only', dev_only);
          set('last_seen_round', round);
          if (changed.length === 0) {
            return result(
              `Nothing to amend on \`${target}\` — every field given already holds that value. Current state: **${entry.status}**, signature \`${entry.signature}\`.`,
            );
          }
          // `growing_classes` participates in the fingerprint, so amending it
          // without re-keying leaves the entry stored under a hash that can
          // no longer be derived from its own contents: the next `check` for
          // the same finding computes the NEW fingerprint, misses, and
          // reports NEW. Re-key, and report the move — a fingerprint that
          // silently changes is worse than one that changes loudly.
          let movedTo: string | null = null;
          const rekeyed = fingerprintOf(entry.signature, entry.growing_classes);
          if (rekeyed !== target) {
            // The destination key can already be taken — amending one finding
            // into the shape of another is exactly how two entries collide.
            // Writing through it would delete a finding nobody asked to touch,
            // in a file shared across a whole hunt. Refuse; the amendment has
            // not been saved, so `target` is still intact.
            const occupant = index.findings[rekeyed];
            if (occupant != null) {
              return errorResult(
                `amending \`${target}\` this way re-keys it to \`${rekeyed}\`, which is already held by a different finding (**${occupant.status}**, signature \`${occupant.signature}\`). Nothing was changed. These two are the same finding by fingerprint — merge them by hand, or amend \`${rekeyed}\` instead and delete \`${target}\`.`,
              );
            }
            delete index.findings[target];
            entry.fingerprint = rekeyed;
            index.findings[rekeyed] = entry;
            movedTo = rekeyed;
          }
          saveIndex(indexPath, index);
          return result(
            `Amended \`${target}\`: ${changed.join(', ')}. Now **${entry.status}**${entry.fixed_behind ? ` (behind \`${entry.fixed_behind}\`)` : ''}, seen ${entry.seen_count}× (unchanged — an amendment is not a sighting). Previous status was **${before.status}**.` +
              (movedTo != null
                ? `\n\n⚠️ \`growing_classes\` is part of the fingerprint, so this entry was RE-KEYED \`${target}\` → \`${movedTo}\`. Use the new fingerprint from now on; the old one no longer resolves.`
                : '') +
              (changed.includes('status') && entry.status === 'fixed'
                ? fixWarnings(entry)
                : ''),
          );
        }

        if (action === 'record' && findings != null && findings.length > 0) {
          const lines: string[] = [];
          const skipped: string[] = [];
          findings.forEach((f, i) => {
            const id = identityOf(f);
            if ('problem' in id) {
              skipped.push(`entry ${i}: ${id.problem}`);
              return;
            }
            lines.push(
              '- ' +
                describeRecorded(
                  recordFinding(index, {
                    // Per-entry fields (explainer, title, …) come from here;
                    // the ones below also fall back to the top level.
                    ...f,
                    identity: id,
                    growing_classes: f.growing_classes ?? [],
                    round: f.round ?? round,
                    status: f.status ?? status,
                    fixed_behind: f.fixed_behind ?? fixed_behind,
                    fixed_by_diffs: f.fixed_by_diffs ?? fixed_by_diffs,
                    fixed_by_commits: f.fixed_by_commits ?? fixed_by_commits,
                    verified_by_ab: f.verified_by_ab ?? verified_by_ab,
                    gate_state: f.gate_state ?? gate_state,
                    gate_checked_on: f.gate_checked_on ?? gate_checked_on,
                    fix_outcome: f.fix_outcome ?? fix_outcome,
                    fix_outcome_on: f.fix_outcome_on ?? fix_outcome_on,
                    retraction_reason: f.retraction_reason ?? retraction_reason,
                    note: f.note ?? f.notes,
                    dev_only: f.dev_only ?? dev_only,
                  }),
                ),
            );
          });
          if (lines.length > 0) saveIndex(indexPath, index);
          return result(
            [
              `Recorded ${lines.length} of ${findings.length} finding(s); the index now holds ${formatNumber(Object.keys(index.findings).length)}.`,
              '',
              ...lines,
              ...(skipped.length > 0
                ? [
                    '',
                    `Skipped ${skipped.length}:`,
                    ...skipped.map(x => `- ${x}`),
                  ]
                : []),
            ].join('\n'),
          );
        }

        if (!retainer_path && kind == null) {
          return errorResult(
            `action "${action}" requires a retainer_path or \`kind\` + \`keys\`` +
              (action === 'record' ? ' (or a `findings` batch).' : '.'),
          );
        }
        // Validated for BOTH check and record. A malformed path that only
        // fails on `record` still produces a confident NEW from `check`, and
        // "NEW" on a path that is not a path is the verdict that sends a round
        // off to investigate nothing.
        const identity = identityOf({retainer_path, kind, keys});
        if ('problem' in identity) {
          return errorResult(
            `Cannot fingerprint this finding: ${identity.problem}.\n\n` +
              'Refusing rather than fingerprinting it. The index is SHARED — later rounds `check` against it — ' +
              'so a malformed entry is permanent pollution that cannot be addressed by re-deriving the path. ' +
              'Pass the path exactly as `memlab_retainer_trace` / `memlab_retainer_summary` printed it, on one line, ' +
              'or identify the finding with `kind` + `keys`.',
          );
        }
        const {signature} = identity;
        const fingerprint = fingerprintOf(signature, growing_classes);
        const existing = index.findings[fingerprint];

        if (action === 'check') {
          if (!existing) {
            // The single most damaging thing this tool can do is answer NEW from
            // an index that has never been seeded — the verdict looks identical
            // to a real one, and it has already sent a round off to re-derive a
            // documented, already-fixed finding. Say so at the point of use.
            const indexSize = Object.keys(index.findings).length;
            const unseeded = !hasAppHistory(index);
            // Built-in artifact families are in every index; they say nothing
            // about this app, so they are counted apart from its findings.
            const builtins = Object.values(index.findings).filter(
              f => f.first_seen_round === 'builtin',
            ).length;
            const siblings = unseeded
              ? siblingWorkstreamIndexes(indexPath)
              : [];
            const unreliable = unseeded
              ? [
                  '',
                  `> ⚠️ **The index at \`${indexPath}\` has no findings for this app** (only the ${formatNumber(builtins)} built-in artifact families, and none matches), **so it cannot say whether this is new.** ` +
                    'Seed the workstream history with ' +
                    '`action: "import"` before reading anything from a `check`; until then, record `not_known_artifact` as unavailable.',
                  ...(siblings.length > 0
                    ? [
                        '>',
                        '> **But there is seeded history right next to it** — ' +
                          siblings
                            .map(
                              sib =>
                                `\`workstream: "${sib.workstream}"\` (${formatNumber(sib.count)} finding(s))`,
                            )
                            .join(', ') +
                          '. `import` writes a workstream-scoped file and `check` ' +
                          'defaults to the unscoped one, so this is very likely the ' +
                          'wrong index rather than an unseeded one. Re-run `check` with ' +
                          'that `workstream`.',
                      ]
                    : []),
                ]
              : [];
            const near = possibleSameFinding(
              index,
              signature,
              growing_classes,
              fingerprint,
            );
            const nearStatus = await fixStatusLines(near.map(({f}) => f));
            const nearLines =
              near.length === 0
                ? []
                : [
                    '',
                    `### Possibly the same finding (${near.length})`,
                    '',
                    ...near.map(
                      ({f, why}) =>
                        `- \`${f.fingerprint}\` **${f.title ?? f.signature}** (${f.first_seen_round}, ${f.status}) — ${why}` +
                        (fixReferences(f).length > 0
                          ? `; fix: ${fixReferences(f).join(', ')}`
                          : ''),
                    ),
                    ...nearStatus,
                    '',
                    'A path that differs only in a class or an edge is usually the same finding seen again. If it is, attach this sighting with `action: "reconfirm", fingerprint: "<id>"` instead of recording a new entry.',
                  ];
            const related = relatedByClass(
              index,
              growing_classes,
              fingerprint,
            ).filter(f => !near.some(n => n.f.fingerprint === f.fingerprint));
            const relatedLines =
              related.length === 0
                ? []
                : [
                    '',
                    `### ⚠️ ${related.length} known entr${related.length === 1 ? 'y shares' : 'ies share'} a growing class with this`,
                    '',
                    ...related.map(
                      f =>
                        `- **${f.signature}** (${f.first_seen_round}, ${f.status})` +
                        ` — shares \`${f.growing_classes.filter(c => growing_classes.includes(c)).join('`, `')}\`` +
                        (f.note ? `. ${f.note}` : ''),
                    ),
                    '',
                    'A shared class is a LEAD, not an identification — the fingerprint above really is new. ' +
                      'But if one of these is an artifact family, the population you are looking at is ' +
                      'probably not app memory, and that is worth settling before spending the round on it.',
                  ];
            noteRecord('memlab_finding_index', 'finding_check', {
              matches: [
                {
                  fingerprint,
                  verdict: unseeded ? 'UNAVAILABLE' : 'NEW',
                  classes: growing_classes.map(c => recordLabel(c, 'object')),
                  index_empty: unseeded,
                  possibly_same: near.map(({f}) => f.fingerprint),
                },
              ],
            });
            const what =
              identity.kind != null ? `${identity.kind} key` : 'retainer path';
            return result(
              [
                unseeded
                  ? `## UNAVAILABLE — no app history to check against (fingerprint \`${fingerprint}\`)`
                  : `## NEW finding — fingerprint \`${fingerprint}\``,
                '',
                `Signature: \`${signature}\``,
                ...unreliable,
                '',
                unseeded
                  ? `Nothing to compare this ${what} with. Once it is confirmed, \`action: "record"\` it so the next round can recognize it.`
                  : `No previous round in this index (${formatNumber(indexSize - builtins)} app finding(s), plus ${formatNumber(builtins)} built-in artifact families) recorded this ` +
                    `${what} with this class set. Confirm it, then \`action: "record"\` so the next ` +
                    'round recognizes it.',
                '',
                indexPathLine,
                ...nearLines,
                ...relatedLines,
              ].join('\n'),
            );
          }
          // Not gated on `status === 'fixed'`. A gate state recorded against
          // an `artifact` or `known` entry warned in the inline badge and read
          // as clean here — the same field saying two different things in the
          // same session.
          const gateWarning =
            existing.gate_state != null && existing.gate_state !== 'allocated'
              ? existing.gate_state === 'code_removed'
                ? `\n\n> ⚠️ **The code behind \`${existing.fixed_behind ?? 'that gate'}\` has been REMOVED from the tree**` +
                  `${existing.gate_checked_on != null ? ` (checked ${existing.gate_checked_on})` : ''}. ` +
                  'Re-enabling the gate does nothing. Do not plan an A/B against it.'
                : `\n\n> ⚠️ **That gate is recorded as ${existing.gate_state.toUpperCase()}**` +
                  `${existing.gate_checked_on != null ? ` (checked ${existing.gate_checked_on})` : ''}, ` +
                  'so the fix is NOT serving. "Fixed behind <gate>" is only true while the gate is ' +
                  'allocated AND its code still exists — verify both before treating this as fixed ' +
                  'or planning an A/B against it.'
              : '';
          const existingStatus = await fixStatusLines([existing]);
          const label =
            existing.status === 'artifact'
              ? `ARTIFACT — NOT PRODUCTION MEMORY (${existing.first_seen_round})`
              : existing.status === 'fixed'
                ? `KNOWN-AND-FIXED-BEHIND(${existing.fixed_behind ?? 'unknown gate'})`
                : existing.status === 'retracted'
                  ? `RETRACTED (${existing.first_seen_round})`
                  : existing.status === 'candidate'
                    ? `CANDIDATE — UNREPLICATED LEAD (${existing.first_seen_round})`
                    : `KNOWN (${existing.first_seen_round})`;
          noteRecord('memlab_finding_index', 'finding_check', {
            matches: [
              {
                fingerprint,
                verdict:
                  existing.status === 'artifact'
                    ? 'ARTIFACT'
                    : existing.status === 'fixed'
                      ? 'KNOWN-AND-FIXED-BEHIND'
                      : existing.status === 'retracted'
                        ? 'RETRACTED'
                        : existing.status === 'candidate'
                          ? 'CANDIDATE'
                          : 'KNOWN',
                classes: growing_classes.map(c => recordLabel(c, 'object')),
                fixed_behind: existing.fixed_behind ?? null,
                fixed_by_diffs: existing.fixed_by_diffs ?? [],
              },
            ],
          });
          return result(
            [
              `## ${label} — fingerprint \`${fingerprint}\``,
              '',
              ...(existing.title ? [`Title: ${existing.title}`] : []),
              `Signature: \`${signature}\``,
              ...(existing.example_path != null
                ? [`Example path: \`${existing.example_path}\``]
                : []),
              `First seen: ${existing.first_seen_round}; last seen: ${existing.last_seen_round}; seen ${existing.seen_count}×.`,
              indexPathLine,
              // List items, which a terse session keeps at any length: they
              // are the finding's recorded history, not an explanation.
              existing.note ? `- Note: ${existing.note}` : '',
              decidedByLine(
                decidedBySeed.get(index)?.get(fingerprint),
                existing.note,
              ),
              existing.dev_only === true
                ? 'Dev-only: a production build does not have this population.'
                : '',
              '',
              fixReferences(existing).length > 0
                ? `Fixed by: ${fixReferences(existing).join(', ')}${abVerified(existing.verified_by_ab) ? ` (${abLabel(existing.verified_by_ab)})` : ' (NOT A/B verified — the fix is a claim, not a measured result)'}`
                : '',
              existing.explainer != null
                ? `Explainer: ${existing.explainer}`
                : '',
              ...existingStatus,
              existing.status === 'artifact'
                ? '**Stop here — this population is NOT production memory.** A previous round ' +
                  'identified it as a measurement artifact (an automation bridge, a DevTools ' +
                  'hook, a dev-only registry, CDP bookkeeping). It will be present and may well ' +
                  'grow, and neither fact makes it a finding. Exclude it from any total you quote.'
                : existing.status === 'fixed'
                  ? `**Stop here.** This leak is already fixed behind \`${existing.fixed_behind}\`. If it is still reproducing, the gate is probably not enabled in this run — verify the gating state before treating it as a finding.${gateWarning}`
                  : existing.status === 'retracted'
                    ? `**Stop here — this was investigated and WITHDRAWN.** ${existing.retraction_reason ?? 'No reason was recorded, which is itself worth fixing in the index.'} Re-deriving a retracted finding is the same wasted round as re-deriving a fixed one, and it is harder to notice because the population really is there. If you believe the retraction was wrong, say what new evidence changes it before reopening.`
                    : existing.status === 'candidate'
                      ? `**An earlier round saw this and did not replicate it** (seen ${existing.seen_count}×). Replicate it in this round; if it holds, re-record it with \`status: "known"\`, and if it does not, with \`status: "retracted"\` and the reason.`
                      : '**This is not a new finding.** Check whether the earlier round already root-caused it before spending the rest of this one on it.',
              // Appended outside the status branches so a gate state recorded
              // against a non-`fixed` entry is not silently dropped. The
              // `fixed` branch interpolates it inline, so it is skipped here
              // rather than printed twice.
              existing.status !== 'fixed' ? gateWarning : '',
            ]
              .filter(Boolean)
              .join('\n'),
          );
        }

        // record
        const recorded = recordFinding(index, {
          identity,
          growing_classes,
          round,
          status,
          fixed_behind,
          gate_state,
          gate_checked_on,
          fix_outcome,
          fix_outcome_on,
          fixed_by_diffs,
          fixed_by_commits,
          explainer,
          verified_by_ab,
          retraction_reason,
          title,
          note: note ?? notes,
          dev_only,
        });
        saveIndex(indexPath, index);
        return result(
          describeRecorded(recorded) +
            ` The index now holds ${formatNumber(Object.keys(index.findings).length)} finding(s).`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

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
 * A fixed library of named heap probes, run on a round's settle rung and
 * compared with the previous round of the same combo.
 *
 * Each probe is one number a leak usually moves (pending promise chains,
 * stale context reads, deleted Map/Set slots, listeners per emitter). A
 * value tested once is a fact about one round; the question a sweep asks is
 * whether it moved since the last time the same interaction ran. Values are
 * kept per app and combo in MEMLAB_STATE_DIR, so the previous round is found
 * whichever sweep directory it ran in.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {z} from 'zod';
import {pendingPromises, promiseChains} from '../promise-chains.js';
import {servedRevisionOf} from '../run-manifest.js';
import {scanStaleContexts} from './stale-context-snapshots.js';
import {findCollections, splitOf} from './collection-census.js';
import {getSlotBytes} from '../heap-shapes.js';
import {
  DEFAULT_MIN_REGISTRY_EVENTS,
  findStructuralRegistries,
} from '../emitter-shapes.js';
import {isDetachedElementName} from '../dom-names.js';
import {withFileLock} from '../judge-ledger.js';
import {resolveRoundDir} from '../round-index.js';
import {withSnapshotAt} from '../snapshot-borrow.js';
import {snapshotExists} from '../snapshot-index.js';
import {
  errorResult,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';

export interface SweepProbe {
  name: string;
  what: string;
  run(snapshot: IHeapSnapshot): number;
}

/** Map/Set rows below this many entries are not worth a split. */
const MIN_COLLECTION_ENTRIES = 16;

function collectionSlots(snapshot: IHeapSnapshot): {
  deleted: number;
  maxLive: number;
} {
  const slotBytes = getSlotBytes(snapshot);
  let deleted = 0;
  let maxLive = 0;
  for (const row of findCollections(snapshot, MIN_COLLECTION_ENTRIES)) {
    if (row.node.name !== 'Map' && row.node.name !== 'Set') continue;
    deleted += splitOf(row.node, slotBytes).holes;
    maxLive = Math.max(maxLive, row.entries);
  }
  return {deleted, maxLive};
}

function listenerCounts(snapshot: IHeapSnapshot): {
  total: number;
  maxPerEvent: number;
} {
  let total = 0;
  let maxPerEvent = 0;
  for (const r of findStructuralRegistries(
    snapshot,
    DEFAULT_MIN_REGISTRY_EVENTS,
  )) {
    total += r.totalListeners;
    for (const e of r.events) {
      maxPerEvent = Math.max(maxPerEvent, e.listeners.length);
    }
  }
  return {total, maxPerEvent};
}

/** Per-snapshot memo, so two probes reading one scan pay for it once. */
function memo<T>(fn: (s: IHeapSnapshot) => T): (s: IHeapSnapshot) => T {
  const cache = new WeakMap<IHeapSnapshot, T>();
  return s => {
    if (!cache.has(s)) cache.set(s, fn(s));
    return cache.get(s) as T;
  };
}
const pendingOf = memo(pendingPromises);
const chainsOf = memo(s => promiseChains(s));
const staleOf = memo(scanStaleContexts);
const slotsOf = memo(collectionSlots);
const listenersOf = memo(listenerCounts);

export const SWEEP_PROBES: readonly SweepProbe[] = [
  {
    name: 'pending_promises',
    what: 'unsettled promises with a reaction attached',
    run: s => pendingOf(s).length,
  },
  {
    name: 'pending_reactions',
    what: '`.then` reactions on unsettled promises',
    run: s => pendingOf(s).reduce((n, p) => n + p.reactions, 0),
  },
  {
    name: 'promise_chains',
    what: 'chains of two or more linked pending promises',
    run: s => chainsOf(s).length,
  },
  {
    name: 'promise_chain_max_depth',
    what: 'the deepest pending chain, in promises (a recursive `.then` loop deepens it)',
    run: s => chainsOf(s).reduce((m, c) => Math.max(m, c.depth), 0),
  },
  {
    name: 'stale_context_reads',
    what: 'React context reads holding a value other than the provider’s current one',
    run: s => staleOf(s).hits.length,
  },
  {
    name: 'stale_context_only_bytes',
    what: 'bytes only those stale reads retain',
    run: s => {
      const seen = new Set<number>();
      let bytes = 0;
      for (const h of staleOf(s).hits) {
        if (seen.has(h.stale.id)) continue;
        seen.add(h.stale.id);
        bytes += h.onlyBytes;
      }
      return bytes;
    },
  },
  {
    name: 'map_set_deleted_slots',
    what: `deleted entries still in Map/Set tables (high-water minus live), over Maps/Sets of ${MIN_COLLECTION_ENTRIES}+ entries`,
    run: s => slotsOf(s).deleted,
  },
  {
    name: 'map_set_max_live',
    what: 'live entries of the largest Map/Set',
    run: s => slotsOf(s).maxLive,
  },
  {
    name: 'emitter_listeners',
    what: 'listeners across event registries (objects of event name → listener array)',
    run: s => listenersOf(s).total,
  },
  {
    name: 'emitter_max_listeners',
    what: 'listeners on the busiest single event',
    run: s => listenersOf(s).maxPerEvent,
  },
  {
    name: 'detached_elements',
    what: 'detached DOM elements',
    run: s => {
      let n = 0;
      s.nodes.forEach((node: IHeapNode) => {
        if (
          (node.is_detached || node.name.startsWith('Detached ')) &&
          isDetachedElementName(node.name)
        ) {
          n++;
        }
      });
      return n;
    },
  },
];

export type ProbeValues = Record<string, number | null>;

/** Every library probe on one snapshot; a probe that throws reads null. */
export function runSweepProbes(
  snapshot: IHeapSnapshot,
  errors: Record<string, string> = {},
): ProbeValues {
  const out: ProbeValues = {};
  for (const p of SWEEP_PROBES) {
    try {
      out[p.name] = p.run(snapshot);
    } catch (e) {
      out[p.name] = null;
      errors[p.name] = e instanceof Error ? e.message : String(e);
    }
  }
  return out;
}

/** What has to match for two rounds' values to compare (null: unknown). */
export interface SweepSetup {
  dev_build: boolean | null;
  browser_version: string | null;
  /** The served checkout's last recorded revision, for an app preset round. */
  served_revision: string | null;
}

export interface SweepEntry {
  round: string;
  run_dir: string;
  started_epoch: number | null;
  /** When the entry was recorded, the sort key of a round with no start time. */
  recorded_epoch?: number;
  settle_rung: string;
  values: ProbeValues;
  setup?: SweepSetup;
}

interface RoundFacts {
  round: string;
  runDir: string;
  app: string;
  combos: string[];
  startedEpoch: number | null;
  /** run.json `settle_rung.path`, else `snapshots/rung_99_settle.*` on disk. */
  settlePath: string | null;
  setup: SweepSetup;
}

/** The key rounds of the same interaction share: app and combo list. */
export function comboKey(app: string, combos: readonly string[]): string {
  return `${app}|${[...combos].sort().join('+')}`;
}

function roundFacts(runDir: string): RoundFacts {
  const raw = JSON.parse(
    fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
  ) as {
    app?: unknown;
    started_epoch?: unknown;
    config?: {combos?: unknown; mix?: unknown};
    settle_rung?: {path?: unknown} | null;
    environment?: {dev_build?: unknown; browser_version?: unknown} | null;
    served_revisions?: unknown;
  };
  const combos = Array.isArray(raw.config?.combos)
    ? raw.config.combos.map(String)
    : [];
  const mix = raw.config?.mix;
  let settlePath: string | null = null;
  const listed = raw.settle_rung?.path;
  if (typeof listed === 'string' && listed !== '') {
    settlePath = path.resolve(runDir, listed);
  } else {
    for (const name of [
      'rung_99_settle.heapsnapshot',
      'rung_99_settle.heapsnapshot.gz',
    ]) {
      const p = path.join(runDir, 'snapshots', name);
      if (fs.existsSync(p)) settlePath = p;
    }
  }
  // As memlab_verify_fix reads it: only a preset app is known to be served
  // from the checkout whose revision the runner records.
  const revs = Array.isArray(raw.served_revisions) ? raw.served_revisions : [];
  const lastRev = servedRevisionOf(revs[revs.length - 1]);
  const env = raw.environment ?? {};
  return {
    round: path.basename(path.resolve(runDir)),
    runDir: path.resolve(runDir),
    app: typeof raw.app === 'string' ? raw.app : '(unknown app)',
    combos: mix != null ? [...combos, `mix:${JSON.stringify(mix)}`] : combos,
    startedEpoch:
      typeof raw.started_epoch === 'number' ? raw.started_epoch : null,
    settlePath,
    setup: {
      dev_build: typeof env.dev_build === 'boolean' ? env.dev_build : null,
      browser_version:
        typeof env.browser_version === 'string' ? env.browser_version : null,
      served_revision:
        typeof raw.app === 'string' &&
        raw.app !== '' &&
        typeof lastRev === 'string'
          ? lastRev.split(' ')[0]
          : null,
    },
  };
}

/**
 * Why `prev`'s values do not compare with this round's: a different kind of
 * build, browser or served code. Empty when they match or are unknown.
 */
export function setupDifferences(prev: SweepEntry, me: SweepSetup): string[] {
  const p = prev.setup;
  if (p == null || typeof p !== 'object') return [];
  const out: string[] = [];
  const kind = (dev: boolean) =>
    dev ? 'a dev build' : 'a production-like build';
  if (
    p.dev_build != null &&
    me.dev_build != null &&
    p.dev_build !== me.dev_build
  ) {
    out.push(
      `${prev.round} measured ${kind(p.dev_build)} and this round ${kind(me.dev_build)}`,
    );
  }
  if (
    p.browser_version != null &&
    me.browser_version != null &&
    p.browser_version !== me.browser_version
  ) {
    out.push(
      `${prev.round} ran in ${p.browser_version} and this round in ${me.browser_version}`,
    );
  }
  if (
    p.served_revision != null &&
    me.served_revision != null &&
    p.served_revision !== me.served_revision
  ) {
    out.push(
      `${prev.round} was served ${p.served_revision} and this round ${me.served_revision}`,
    );
  }
  return out;
}

const MAX_PER_COMBO = 20;

function ledgerFile(): string {
  return path.join(
    process.env.MEMLAB_STATE_DIR ?? path.join(os.homedir(), '.memlab'),
    'hypothesis-sweep.json',
  );
}

/**
 * The ledger; a missing file is an empty one. An unreadable one throws, so it
 * is never treated as empty and overwritten with one entry.
 */
export function readLedger(): Record<string, SweepEntry[]> {
  let text: string;
  try {
    text = fs.readFileSync(ledgerFile(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return {};
    throw err;
  }
  const raw = JSON.parse(text) as unknown;
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('not a JSON object');
  }
  for (const [key, list] of Object.entries(raw)) {
    const ok =
      Array.isArray(list) &&
      list.every(
        (e: Partial<SweepEntry> | null) =>
          e != null &&
          typeof e === 'object' &&
          typeof e.run_dir === 'string' &&
          e.values != null &&
          typeof e.values === 'object',
      );
    if (!ok) throw new Error(`"${key}" is not a list of rounds`);
  }
  return raw as Record<string, SweepEntry[]>;
}

function writeLedger(ledger: Record<string, SweepEntry[]>): void {
  const file = ledgerFile();
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2));
  fs.renameSync(tmp, file);
}

/**
 * The latest recorded round of the same combo that started before this one
 * (any other round when either start time is unknown).
 */
export function previousEntry(
  entries: readonly SweepEntry[],
  me: {runDir: string; startedEpoch: number | null},
): SweepEntry | null {
  return priorEntries(entries, me)[0] ?? null;
}

/** When a round ran: its start, else when it was recorded (0 when neither). */
const whenOf = (e: SweepEntry): number =>
  e.started_epoch ?? e.recorded_epoch ?? 0;

/** The recorded rounds of the combo before this one, latest first. */
function priorEntries(
  entries: readonly SweepEntry[],
  me: {runDir: string; startedEpoch: number | null},
): SweepEntry[] {
  return entries
    .filter(
      e =>
        path.resolve(e.run_dir) !== me.runDir &&
        !(
          me.startedEpoch != null &&
          e.started_epoch != null &&
          e.started_epoch >= me.startedEpoch
        ),
    )
    .sort((a, b) => whenOf(b) - whenOf(a));
}

/**
 * A round's name, with its parent directory when another recorded round of
 * the combo has the same name (two sweeps both have a `round_01`).
 */
export function roundLabel(
  e: SweepEntry,
  entries: readonly SweepEntry[],
): string {
  const dir = path.resolve(e.run_dir);
  const shared = entries.some(
    o => o.round === e.round && path.resolve(o.run_dir) !== dir,
  );
  return shared ? `${path.basename(path.dirname(dir))}/${e.round}` : e.round;
}

/**
 * The previous round, with each probe that failed there (null) taken from the
 * latest earlier round where it did not; `from` labels that round and
 * `rounds` holds every round a value came from, the previous one first. A
 * failed probe in one round must not hide a rise in the next.
 */
export function previousBaseline(
  entries: readonly SweepEntry[],
  me: {runDir: string; startedEpoch: number | null},
): {
  entry: SweepEntry;
  from: Record<string, string>;
  rounds: SweepEntry[];
} | null {
  const prior = priorEntries(entries, me);
  if (prior.length === 0) return null;
  const values: ProbeValues = {...prior[0].values};
  const from: Record<string, string> = {};
  const rounds: SweepEntry[] = [prior[0]];
  for (const p of SWEEP_PROBES) {
    if (values[p.name] != null) continue;
    const older = prior.find(e => e.values[p.name] != null);
    if (older != null) {
      values[p.name] = older.values[p.name];
      from[p.name] = roundLabel(older, entries);
      if (!rounds.includes(older)) rounds.push(older);
    }
  }
  return {entry: {...prior[0], values}, from, rounds};
}

/**
 * Add `entry` under the ledger's cross-process lock, so two servers recording
 * at once do not drop each other's round. False when the lock was not taken.
 */
function recordEntry(key: string, entry: SweepEntry): Promise<boolean> {
  return withFileLock(ledgerFile(), () => {
    const ledger = readLedger();
    const list = (ledger[key] ?? []).filter(
      e => path.resolve(e.run_dir) !== path.resolve(entry.run_dir),
    );
    list.push(entry);
    // Sorted as priorEntries ranks rounds; a round with no start time sorts
    // by when it was recorded, so recording it never evicts it at once.
    list.sort((a, b) => whenOf(a) - whenOf(b));
    ledger[key] = list.slice(-MAX_PER_COMBO);
    writeLedger(ledger);
  });
}

function show(v: number | null | undefined): string {
  return v == null ? '—' : formatNumber(v);
}

/** The probe × {previous, this} table, with a flag on each probe that rose. */
export function renderSweep(
  values: ProbeValues,
  previous: SweepEntry | null,
  errors: Record<string, string>,
  from: Record<string, string> = {},
  comparable = true,
): {table: string; rose: string[]} {
  const rose: string[] = [];
  const rows = SWEEP_PROBES.map(p => {
    const now = values[p.name];
    const before = previous?.values[p.name];
    let delta = '—';
    let flag = '';
    if (now != null && before != null) {
      const d = now - before;
      delta = d === 0 ? '0' : `${d > 0 ? '+' : ''}${formatNumber(d)}`;
      // Up by more than 10% and by more than 1: the small-integer probes
      // (chain depth, listeners on one event) move by 1 between healthy runs.
      if (comparable && d > 1 && d > before * 0.1) {
        flag = '↑';
        rose.push(p.name);
      }
    }
    return [
      `\`${p.name}\``,
      previous != null
        ? `${show(before)}${from[p.name] != null ? ` (${from[p.name]})` : ''}`
        : '',
      errors[p.name] != null ? `error: ${errors[p.name]}` : show(now),
      delta,
      flag,
      p.what,
    ].filter((_, i) => previous != null || (i !== 1 && i !== 3 && i !== 4));
  });
  const head =
    previous != null
      ? ['Probe', previous.round, 'This round', 'Δ', '', 'Counts']
      : ['Probe', 'This round', 'Counts'];
  return {table: markdownTable(head, rows), rose};
}

export function registerHypothesisSweep(server: McpServer): void {
  server.tool(
    'memlab_hypothesis_sweep',
    'Run a fixed library of named heap probes on a round’s SETTLE rung — pending promises and reactions, pending promise chains and their deepest chain, stale React context reads and the bytes only they retain, deleted Map/Set slots (high-water minus live) and the largest Map/Set, listeners across event registries and on the busiest event, detached elements — and compare each with the PREVIOUS ROUND OF THE SAME COMBO (same app and combo list, started earlier). A probe that rose by more than 10% is flagged, unless the two rounds ran a different kind of build, browser or served code (then the table is shown with a caveat and nothing is flagged). Values are kept per app and combo (`MEMLAB_STATE_DIR`), so the previous round is found across sweep directories; the first round of a combo has nothing to compare with. Writes `hypothesis_sweep.json` to `out_dir` (default the round’s `analysis/`). One parse of the settle rung; for your own probes across the rungs of one round use `memlab_hypothesis` or `memlab_ladder_probe`.',
    {
      run_dir: z
        .string()
        .describe(
          'The round’s output directory (with run.json), or a round name in the round index.',
        ),
      out_dir: z
        .string()
        .optional()
        .describe(
          'Where to write `hypothesis_sweep.json` (default `<run_dir>/analysis`).',
        ),
      record: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Keep this round’s values as the combo’s latest, for the next round to compare with (default true). False to look without recording.',
        ),
    },
    async ({run_dir, out_dir, record}) => {
      try {
        const dir = resolveRoundDir(run_dir);
        const facts = roundFacts(dir);
        const rungPath = facts.settlePath;
        if (rungPath == null || !snapshotExists(rungPath)) {
          return errorResult(
            new Error(
              rungPath == null
                ? `${facts.round} has no settle rung: the sweep probes what survives settle, and a driven rung still holds in-flight work.`
                : `The settle rung ${rungPath} is not on this host.`,
            ),
          );
        }
        const errors: Record<string, string> = {};
        const values = await withSnapshotAt(rungPath, snap =>
          runSweepProbes(snap, errors),
        );
        const key = comboKey(facts.app, facts.combos);
        let ledger: Record<string, SweepEntry[]> | null = null;
        let ledgerProblem: string | null = null;
        try {
          ledger = readLedger();
        } catch (err) {
          ledgerProblem = err instanceof Error ? err.message : String(err);
        }
        const baseline = previousBaseline(ledger?.[key] ?? [], facts);
        const previous = baseline?.entry ?? null;
        // Every round the baseline's values come from has to compare.
        const incomparable = [
          ...new Set(
            (baseline?.rounds ?? []).flatMap(e =>
              setupDifferences(e, facts.setup),
            ),
          ),
        ];
        const entry: SweepEntry = {
          round: facts.round,
          run_dir: facts.runDir,
          started_epoch: facts.startedEpoch,
          recorded_epoch: Math.round(Date.now() / 1000),
          settle_rung: rungPath,
          values,
          setup: facts.setup,
        };
        // A ledger that cannot be written costs the record, not the answer.
        let recordProblem: string | null = null;
        if (record && ledger != null) {
          try {
            if (!(await recordEntry(key, entry))) {
              recordProblem = 'another process held its lock';
            }
          } catch (err) {
            recordProblem = err instanceof Error ? err.message : String(err);
          }
        }
        const outDir = out_dir ?? path.join(dir, 'analysis');
        fs.mkdirSync(outDir, {recursive: true});
        const outFile = path.join(outDir, 'hypothesis_sweep.json');
        fs.writeFileSync(
          outFile,
          JSON.stringify(
            {
              ...entry,
              combo: key,
              previous:
                previous != null
                  ? {round: previous.round, run_dir: previous.run_dir}
                  : null,
              ...(incomparable.length > 0 ? {incomparable} : {}),
              errors,
            },
            null,
            2,
          ),
        );
        const {table, rose} = renderSweep(
          values,
          previous,
          errors,
          baseline?.from,
          incomparable.length === 0,
        );
        const combo =
          facts.combos.length > 0 ? facts.combos.join(', ') : '(no combo)';
        const lines = [
          `## Hypothesis sweep — ${facts.round} settle rung`,
          '',
          ...(ledgerProblem != null
            ? [
                `> ⚠️ The ledger ${ledgerFile()} is unreadable (${ledgerProblem}): nothing to compare with, and this round is NOT recorded, so the file is left as it is. Fix or move it.`,
                '',
              ]
            : []),
          ...(recordProblem != null
            ? [
                `> ⚠️ The ledger ${ledgerFile()} could not be written (${recordProblem}): this round is NOT recorded, so the next round of the combo cannot compare with it.`,
                '',
              ]
            : []),
          previous != null
            ? `Compared with **${previous.round}**, the previous round of \`${combo}\` (${previous.run_dir}).`
            : `_No earlier round of \`${combo}\` is recorded: these values are the baseline the next round of it compares with._`,
          '',
          ...(incomparable.length > 0
            ? [
                `> ⚠️ Not comparable: ${incomparable.join('; ')}. The Δ column is shown, but no probe is flagged: a change of setup moves these counts by itself.`,
                '',
              ]
            : []),
          table,
        ];
        if (previous != null && incomparable.length === 0) {
          lines.push(
            '',
            rose.length > 0
              ? `**${rose.length} probe(s) rose since ${previous.round}:** ${rose.map(r => `\`${r}\``).join(', ')}. A probe that rises between two rounds of the same interaction is the population to chase next (\`memlab_pending_promises({group_by: "chain"})\`, \`memlab_stale_context_snapshots\`, \`memlab_collection_census\`, \`memlab_event_registry\`, \`memlab_detached_dom\`).`
              : `No probe rose by more than 10% since ${previous.round}.`,
          );
        }
        lines.push('', `_Written to ${outFile}._`);
        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

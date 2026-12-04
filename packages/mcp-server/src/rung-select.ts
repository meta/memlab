/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {loadRunManifest, type RunManifest} from './run-manifest.js';

/**
 * A rung of a run, picked by what a caller knows about it: an index
 * (negative from the end), a cycle count (`"c50"`), `"first"` / `"last"`,
 * `"settle"` (`"settle_off"` / `"settle_on"` for one arm of an A/B round), or
 * the rung's file name. Guessing file names fails because they carry cycle
 * counts nobody can predict: `rung_01_c100` was really `rung_01_c50`.
 */
export type RungSelector = number | string;

export const RUNG_SELECTOR_HELP =
  'an index (negative counts from the end), a cycle count like "c50", "r2" (the rung file `rung_02_…`), "first", "last", "settle" ("settle_off" / "settle_on" for one arm of an A/B round), or a rung file name';

/** The shared `rungs` parameter of the tools that take `run_dir`. */
export function rungsParam(what = 'which rungs, in report order') {
  return z
    .array(z.union([z.number().int(), z.string()]))
    .optional()
    .describe(
      `With \`run_dir\`: ${what}. Each is ${RUNG_SELECTOR_HELP}. Default: every driven rung.`,
    );
}

interface RungEntry {
  path: string;
  name: string;
  /** Index into run.json `rungs`; null for a settle rung. */
  index: number | null;
  cycles: number | null;
  /** `settle`, `settle_off`, … for a settle rung. */
  settle: string | null;
  /**
   * `settle_on` for the round's own settle rung when it followed the ON
   * arm's last rung and that arm has no settle rung of its own.
   */
  alias: string | null;
}

const stem = (p: string) =>
  path.basename(p).replace(/\.heapsnapshot(\.gz)?$/, '');

function entriesOf(manifest: RunManifest): RungEntry[] {
  const driven = manifest.paths.map((p, i) => ({
    path: p,
    name: stem(p),
    index: i,
    cycles: Number.isFinite(manifest.cyclesPerRung[i])
      ? manifest.cyclesPerRung[i]
      : null,
    settle: null,
    alias: null,
  }));
  const seen = new Set<string>();
  const settle: RungEntry[] = [];
  for (const r of manifest.settleRungs) {
    if (seen.has(r.path)) continue;
    seen.add(r.path);
    settle.push({
      path: r.path,
      name: stem(r.path),
      index: null,
      cycles: null,
      settle: r.arm == null ? 'settle' : `settle_${r.arm}`,
      alias: null,
    });
  }
  const own = manifest.settleRungs.find(r => r.arm == null && r.inArm != null);
  const ownEntry = settle.find(e => e.path === own?.path);
  if (
    own != null &&
    ownEntry != null &&
    !settle.some(e => e.settle === `settle_${own.inArm}`)
  ) {
    ownEntry.alias = `settle_${own.inArm}`;
  }
  if (
    settle.length === 0 &&
    manifest.settleRungPath != null &&
    !seen.has(manifest.settleRungPath)
  ) {
    const p = manifest.settleRungPath;
    settle.push({
      path: p,
      name: stem(p),
      index: null,
      cycles: null,
      settle: 'settle',
      alias: null,
    });
  }
  return [...driven, ...settle];
}

const MAX_LISTED = 12;

/** "0 rung_00_c0, 1 rung_01_c25, …; settle rung_99_settle". */
function describeEntries(entries: RungEntry[]): string {
  const driven = entries.filter(e => e.index != null);
  const shown =
    driven.length > MAX_LISTED
      ? [...driven.slice(0, MAX_LISTED - 2), null, ...driven.slice(-2)]
      : driven;
  const parts = shown.map(e => (e == null ? '…' : `${e.index} ${e.name}`));
  const settle = entries.filter(e => e.settle != null);
  return (
    parts.join(', ') +
    (settle.length > 0
      ? `; ${settle.map(e => `"${e.settle}"${e.alias != null ? ` / "${e.alias}"` : ''} ${e.name}`).join(', ')}`
      : '')
  );
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({length: b.length + 1}, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * The name a mistyped rung most likely meant: the one with the same
 * `rung_NN_` position, else the nearest by edit distance.
 */
export function closestRungName(
  wanted: string,
  names: string[],
): string | null {
  if (names.length === 0) return null;
  const w = stem(wanted);
  const pos = /^(rung_\d+_)/.exec(w)?.[1];
  if (pos != null) {
    const same = names.filter(n => stem(n).startsWith(pos));
    if (same.length === 1) return same[0];
  }
  let best = names[0];
  let bestD = Infinity;
  for (const n of names) {
    const d = levenshtein(w, stem(n));
    if (d < bestD) {
      bestD = d;
      best = n;
    }
  }
  return best;
}

function selectOne(
  runDir: string,
  entries: RungEntry[],
  sel: RungSelector,
): string {
  const driven = entries.filter(e => e.index != null);
  const notFound = (why: string, closest?: RungEntry | null) =>
    new Error(
      `${why} in ${runDir}. Its rungs: ${describeEntries(entries)}.` +
        (closest != null
          ? ` Closest: ${closest.settle != null ? `"${closest.settle}"` : closest.index} (${closest.name}).`
          : ''),
    );
  let s: RungSelector = sel;
  if (typeof s === 'string' && /^-?\d+$/.test(s.trim())) s = Number(s.trim());
  if (typeof s === 'number') {
    if (!Number.isInteger(s)) throw notFound(`rung ${s} is not an index`);
    const e = driven[s < 0 ? driven.length + s : s];
    if (e == null) {
      throw notFound(
        `there is no rung ${s} (${driven.length} driven rung(s), 0-${driven.length - 1})`,
      );
    }
    return e.path;
  }
  const want = String(s).trim().toLowerCase();
  // `r2`: the rung whose file is `rung_02_…` (the settle rung's `r99` too),
  // the same alias a resident snapshot answers to.
  const rn = /^r(?:ung)?_?(\d+)$/.exec(want);
  if (rn != null) {
    const n = Number(rn[1]);
    const hits = entries.filter(
      e => Number(/^rung_(\d+)_/i.exec(e.name)?.[1] ?? NaN) === n,
    );
    if (hits.length === 1) return hits[0].path;
    if (hits.length === 0 && !entries.some(e => /^rung_\d+_/i.test(e.name))) {
      const e = driven[n];
      if (e != null) return e.path;
    }
    throw notFound(
      hits.length > 1
        ? `"${sel}" matches ${hits.length} rungs`
        : `no rung is "${sel}"`,
    );
  }
  if (want === 'first' || want === 'last') {
    const e = want === 'first' ? driven[0] : driven[driven.length - 1];
    if (e == null) throw notFound('there are no driven rungs');
    return e.path;
  }
  const cyc = /^c(\d+)$/.exec(want);
  if (cyc != null) {
    const n = Number(cyc[1]);
    const hits = driven.filter(e => e.cycles === n);
    if (hits.length === 1) return hits[0].path;
    if (hits.length > 1) {
      throw new Error(
        `"${sel}" names ${hits.length} rungs in ${runDir} (${hits.map(e => `${e.index} ${e.name}`).join(', ')}): pass the index.`,
      );
    }
    let closest: RungEntry | null = null;
    for (const e of driven) {
      if (e.cycles == null) continue;
      if (
        closest == null ||
        Math.abs(e.cycles - n) < Math.abs((closest.cycles ?? 0) - n)
      ) {
        closest = e;
      }
    }
    throw notFound(`no rung is at ${n} cycles`, closest);
  }
  const settle = entries.filter(e => e.settle != null);
  if (want.startsWith('settle')) {
    const named = settle.filter(e => e.settle === want);
    if (named.length === 1) return named[0].path;
    const aliased = settle.filter(e => e.alias === want);
    if (aliased.length === 1) return aliased[0].path;
    if (want === 'settle' && settle.length === 1) return settle[0].path;
    if (want === 'settle' && settle.length > 1) {
      throw new Error(
        `"settle" is ambiguous in ${runDir}: each arm settled on its own (${settle.map(e => `"${e.settle}" ${e.name}`).join(', ')}). Pass one of those.`,
      );
    }
    throw notFound(
      settle.length === 0
        ? 'the round captured no settle rung'
        : `no settle rung is "${sel}"`,
    );
  }
  const exact = entries.filter(e => e.name.toLowerCase() === stem(want));
  if (exact.length === 1) return exact[0].path;
  const byName = entries.filter(e => e.name.toLowerCase().startsWith(want));
  if (byName.length === 1) return byName[0].path;
  const names = entries.map(e => e.name);
  const meant = closestRungName(want, names);
  throw notFound(
    byName.length > 1
      ? `"${sel}" matches ${byName.length} rungs`
      : `no rung is "${sel}"`,
    entries.find(e => e.name === meant) ?? null,
  );
}

/**
 * `run_dir` rung selectors to file paths, in the order given. No selectors
 * means every driven rung; `includeSettle` appends the settle rung(s) not
 * already named. Throws with the run's rungs listed when one names none.
 */
export function resolveRungSelectors(
  runDir: string,
  selectors: RungSelector[] | undefined | null,
  opts: {includeSettle?: boolean} = {},
): string[] {
  const manifest = loadRunManifest(runDir);
  const entries = entriesOf(manifest);
  const picked =
    selectors == null || selectors.length === 0
      ? [...manifest.paths]
      : selectors.map(s => selectOne(runDir, entries, s));
  if (opts.includeSettle) {
    for (const e of entries) {
      if (e.settle != null && !picked.includes(e.path)) picked.push(e.path);
    }
  }
  return picked;
}

/** The run directory a snapshot path belongs to, when it has a run.json. */
function runDirOf(dir: string): string | null {
  for (const d of [dir, path.dirname(dir)]) {
    if (fs.existsSync(path.join(d, 'run.json'))) return d;
  }
  return null;
}

/**
 * "File not found" for a snapshot path, with what IS there: the snapshots in
 * that directory, the closest name, and the `run_dir` + `rungs` call that
 * names it without guessing.
 */
export function missingSnapshotMessage(p: string): string {
  const head = `File not found: ${p}`;
  const dir = path.dirname(p);
  let names: string[];
  try {
    names = fs
      .readdirSync(dir)
      .filter(n => /\.heapsnapshot(\.gz)?$/.test(n))
      .sort();
  } catch {
    return `${head} (no directory ${dir}).`;
  }
  if (names.length === 0) return `${head} (${dir} holds no .heapsnapshot).`;
  const closest = closestRungName(path.basename(p), names);
  const shown =
    names.length > MAX_LISTED
      ? [
          ...names.slice(0, MAX_LISTED - 1),
          `… ${names.length - MAX_LISTED + 1} more`,
        ]
      : names;
  let hint = '';
  const run = runDirOf(dir);
  if (run != null && closest != null) {
    try {
      const entries = entriesOf(loadRunManifest(run));
      const e = entries.find(x => x.name === stem(closest));
      const sel =
        e?.settle != null
          ? `"${e.settle}"`
          : e?.index != null
            ? `${e.index}${e.cycles != null ? ` (or "c${e.cycles}")` : ''}`
            : null;
      if (sel != null) {
        hint = ` Or name it by rung: \`run_dir: "${run}", rungs: [${sel}]\`.`;
      }
    } catch {
      // No readable manifest: the file list is still the useful part.
    }
  }
  return (
    `${head}. ${dir} has ${names.length} snapshot(s): ${shown.map(n => stem(n)).join(', ')}.` +
    (closest != null ? ` Closest: ${closest}.` : '') +
    hint
  );
}

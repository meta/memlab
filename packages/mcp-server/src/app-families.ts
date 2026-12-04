/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import fs from 'fs';
import path from 'path';
import {
  familiesDirs,
  loadFamiliesFile,
  type FamiliesApp,
  type KnownFamily,
} from './known-families.js';
import {loadRunManifest} from './run-manifest.js';
import {readSidecarAsync} from './snapshot-index.js';
import {withSnapshotAt} from './snapshot-borrow.js';

/**
 * Known families for snapshot-only analysis.
 *
 * A round's run.json names its families file, but a ladder handed over as bare
 * snapshots has no run.json, so what earlier rounds already explained (a
 * time-bounded trace buffer, a dev-only registry) never reached the reader.
 * `MEMLAB_FAMILIES_DIR` names directories of `families.<app>.json` files; a
 * file whose `app.match.global` regex matches one of the snapshot's global
 * object names (`Window / <url>`) applies to that snapshot. No app is named
 * here: the match pattern lives in the data.
 */

export interface AppFamilies {
  file: string;
  /** The detected app, or null for an explicit file. */
  app: string | null;
  families: KnownFamily[];
}

interface DirEntry {
  file: string;
  app: FamiliesApp;
  families: KnownFamily[];
  re: RegExp;
}

let dirCache: {stamp: string; entries: DirEntry[]} | null = null;

function filesIn(dir: string, re: RegExp): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter(f => re.test(f))
      .sort()
      .map(f => path.join(dir, f));
  } catch {
    return [];
  }
}

/** `families.*.json` files that declare an app match, read once per change. */
function dirEntries(): DirEntry[] {
  const files = familiesDirs().flatMap(d => filesIn(d, /^families\..+\.json$/));
  const stamp = files
    .map(f => {
      try {
        return `${f}@${fs.statSync(f).mtimeMs}`;
      } catch {
        return f;
      }
    })
    .join('|');
  if (dirCache?.stamp === stamp) return dirCache.entries;
  const entries: DirEntry[] = [];
  for (const file of files) {
    try {
      const {app, families} = loadFamiliesFile(file);
      if (app != null) {
        entries.push({file, app, families, re: new RegExp(app.global)});
      }
    } catch {
      // A broken file is skipped: annotation is optional, a crash is not.
    }
  }
  dirCache = {stamp, entries};
  return entries;
}

const GLOBAL_NAME = /^Window\b|\[JSGlobalObject\]/;

/** Global object names from a sidecar's class table (`object::Window … / <url>`). */
async function sidecarGlobalNames(file: string): Promise<string[] | null> {
  const index = await readSidecarAsync(file);
  if (index == null) return null;
  const out: string[] = [];
  for (const key of Object.keys(index.classes)) {
    const name = key.replace(/^(object|native)::/, '');
    if (name !== key && GLOBAL_NAME.test(name)) out.push(name);
  }
  return out;
}

const snapshotNames = new WeakMap<IHeapSnapshot, string[]>();

/** Names of the snapshot's global objects and global proxies. */
export function globalNamesOfSnapshot(snapshot: IHeapSnapshot): string[] {
  const hit = snapshotNames.get(snapshot);
  if (hit != null) return hit;
  const out: string[] = [];
  snapshot.nodes.forEach((n: IHeapNode) => {
    if (
      (n.type === 'object' || n.type === 'native') &&
      GLOBAL_NAME.test(n.name)
    ) {
      out.push(n.name);
    }
  });
  snapshotNames.set(snapshot, out);
  return out;
}

function matchApp(names: readonly string[]): AppFamilies | null {
  for (const e of dirEntries()) {
    if (names.some(n => e.re.test(n))) {
      return {file: e.file, app: e.app.name, families: e.families};
    }
  }
  return null;
}

function explicitFamilies(file: string): AppFamilies | null {
  try {
    const {app, families} = loadFamiliesFile(file);
    return {file, app: app?.name ?? null, families};
  } catch {
    return null;
  }
}

/**
 * The families for a snapshot or a ladder: an explicit file (a tool argument
 * or run.json `families_file`) first, else the `MEMLAB_FAMILIES_DIR` file
 * whose app matches the snapshot. Paths are read from their sidecar index;
 * without one, the rung is read through the snapshot cache.
 */
export async function appFamiliesFor(opts: {
  file?: string | null;
  snapshot?: IHeapSnapshot | null;
  paths?: readonly string[];
}): Promise<AppFamilies | null> {
  if (opts.file != null && opts.file !== '') return explicitFamilies(opts.file);
  if (familiesDirs().length === 0 || dirEntries().length === 0) return null;
  if (opts.snapshot != null) {
    return matchApp(globalNamesOfSnapshot(opts.snapshot));
  }
  const paths = opts.paths ?? [];
  for (const p of paths) {
    const names = await sidecarGlobalNames(p);
    if (names != null && names.length > 0) return matchApp(names);
  }
  const last = paths[paths.length - 1];
  if (last == null) return null;
  try {
    return await withSnapshotAt(last, snap =>
      matchApp(globalNamesOfSnapshot(snap)),
    );
  } catch {
    return null;
  }
}

export interface FamilyAnnotator {
  file: string;
  app: string | null;
  /** The first family a key matches, or null. */
  match(...keys: Array<string | null | undefined>): KnownFamily | null;
  /** `known: <label>, <verdict>` for the first family a key matches, or null. */
  note(...keys: Array<string | null | undefined>): string | null;
}

/** `known: <label>, <verdict>`; the verdict falls back to the family's kind or status. */
export function knownNote(f: KnownFamily): string {
  const verdict =
    f.verdict ??
    (f.kind === 'dev_only'
      ? 'dev-only'
      : f.kind === 'bounded_window'
        ? 'bounded'
        : (f.status ?? 'recorded'));
  return `known: ${f.label}, ${verdict}`;
}

export function familyAnnotator(
  found: AppFamilies | null,
): FamilyAnnotator | null {
  if (found == null) return null;
  const keyed = found.families
    .filter(f => (f.keys ?? []).length > 0)
    .map(f => ({f, res: (f.keys ?? []).map(k => new RegExp(k))}));
  if (keyed.length === 0) return null;
  const match = (...keys: Array<string | null | undefined>) => {
    for (const k of keys) {
      if (k == null || k === '') continue;
      const hit = keyed.find(({res}) => res.some(re => re.test(k)));
      if (hit != null) return hit.f;
    }
    return null;
  };
  return {
    file: found.file,
    app: found.app,
    match,
    note: (...keys) => {
      const f = match(...keys);
      return f == null ? null : knownNote(f);
    },
  };
}

/** run.json `families_file` of a run directory, or null. */
export function runFamiliesFile(runDir?: string | null): string | null {
  if (runDir == null || runDir === '') return null;
  try {
    return loadRunManifest(runDir).familiesFile;
  } catch {
    return null;
  }
}

/**
 * `appFamiliesFor` + `familyAnnotator`; null when nothing applies. `runDir`
 * stands for its run.json `families_file` when `file` is not given.
 */
export async function annotatorFor(opts: {
  file?: string | null;
  runDir?: string | null;
  snapshot?: IHeapSnapshot | null;
  paths?: readonly string[];
}): Promise<FamilyAnnotator | null> {
  try {
    return familyAnnotator(
      await appFamiliesFor({
        ...opts,
        file: opts.file ?? runFamiliesFile(opts.runDir),
      }),
    );
  } catch {
    return null;
  }
}

/**
 * Adds a `Known family` column to a table when at least one row matched, and
 * leaves the table as it was otherwise. `at` places it (default: last); `cols`
 * maps a set of column indices (right-aligned columns) onto the new table.
 */
export function withKnownColumn(
  headers: string[],
  rows: string[][],
  notes: ReadonlyArray<string | null>,
  at: number = headers.length,
): {
  headers: string[];
  rows: string[][];
  matched: number;
  cols: (set: ReadonlySet<number>) => Set<number>;
} {
  const matched = notes.filter(n => n != null).length;
  if (matched === 0) {
    return {headers, rows, matched, cols: set => new Set(set)};
  }
  const insert = <T>(xs: T[], x: T) => [...xs.slice(0, at), x, ...xs.slice(at)];
  return {
    headers: insert(headers, 'Known family'),
    rows: rows.map((r, i) => insert(r, notes[i] ?? '—')),
    matched,
    cols: set => new Set([...set].map(i => (i >= at ? i + 1 : i))),
  };
}

/** The one-line note under a table that has a `Known family` column. */
export function knownFamiliesLine(a: FamilyAnnotator, matched: number): string {
  return (
    `_Known family: ${matched} row(s) match \`${path.basename(a.file)}\`` +
    (a.app != null ? ` (detected app: ${a.app})` : '') +
    '. The verdict is recorded history, not proof: a known row is still a leak only if its own Shape is `linear` with a non-zero last-interval Δ._'
  );
}

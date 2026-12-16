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
import {flushSidecarWrites, readSidecarAsync} from './snapshot-index.js';

/**
 * A growth family an earlier round already explained, keyed by the property
 * shape of its plain objects so that it matches on a minified build.
 *
 * Families file format: `{"families": [KnownFamily, ...]}`.
 */
export interface KnownFamily {
  id: string;
  label: string;
  /** Plain objects having ALL of the props of any one of these shapes. */
  shapes: string[][];
  /**
   * `dev_only` (a structure only a dev build keeps) or `bounded_window` (a
   * buffer the app caps). With `locator`, the ladder tools subtract what the
   * family retains before computing rates.
   */
  kind?: 'dev_only' | 'bounded_window';
  /**
   * Where the family's root lives, as a stable key: a module name plus the
   * edge path from its scope (`WAWebProfiler.seen`), the form
   * `helpers.stableKey` prints.
   */
  locator?: string;
  /** e.g. "known", "fixed", "bounded". */
  status?: string;
  /** Where it was found or tracked (a round, an issue, a doc). */
  finding?: string;
  /** The retainer the family was traced to. */
  retainer?: string;
  /**
   * Regular expressions matched against the key of a row a ladder or census
   * tool prints (a class name, a stable key, a closure or retainer label). A
   * row matching one is annotated `known: <label>, <verdict>`.
   */
  keys?: string[];
  /** A short verdict for that annotation, e.g. "time-bounded (cleanup timer)". */
  verdict?: string;
}

/**
 * The file-level `app` block: how to recognise the app a snapshot was taken
 * of, so the file is applied to snapshot-only analysis without a run.json.
 */
export interface FamiliesApp {
  name: string;
  /** A regex matched against the names of the snapshot's global objects (`Window / <url>`). */
  global: string;
}

export interface FamilyRow {
  family: KnownFamily;
  /** Matching plain objects per rung; null where the rung has no index. */
  counts: Array<number | null>;
}

/** The directories in `MEMLAB_FAMILIES_DIR` (path-delimiter separated). */
export function familiesDirs(): string[] {
  const raw = process.env.MEMLAB_FAMILIES_DIR;
  if (raw == null || raw.trim() === '') return [];
  return raw
    .split(path.delimiter)
    .map(d => d.trim())
    .filter(d => d !== '');
}

export function loadFamilies(file: string): KnownFamily[] {
  return loadFamiliesFile(file).families;
}

function checkKeys(file: string, i: number, keys: unknown): void {
  if (keys == null) return;
  if (!Array.isArray(keys) || !keys.every(k => typeof k === 'string')) {
    throw new Error(
      `${file}: family ${i} keys must be a list of regex strings`,
    );
  }
  for (const k of keys as string[]) {
    try {
      new RegExp(k);
    } catch {
      throw new Error(
        `${file}: family ${i} key ${JSON.stringify(k)} is not a valid regex`,
      );
    }
  }
}

function parseApp(file: string, app: unknown): FamiliesApp | null {
  if (app == null) return null;
  const a = app as {name?: unknown; match?: {global?: unknown}};
  const global = a.match?.global;
  if (typeof a.name !== 'string' || typeof global !== 'string') {
    throw new Error(
      `${file}: "app" needs a string name and match.global (a regex on the snapshot's global object names)`,
    );
  }
  try {
    new RegExp(global);
  } catch {
    throw new Error(`${file}: app match.global is not a valid regex`);
  }
  return {name: a.name, global};
}

/** A families file: its families and, when it declares one, how to detect its app. */
export function loadFamiliesFile(file: string): {
  app: FamiliesApp | null;
  families: KnownFamily[];
} {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    families?: unknown;
    app?: unknown;
  };
  if (!Array.isArray(raw.families)) {
    throw new Error(`${file}: expected {"families": [...]}`);
  }
  const app = parseApp(file, raw.app);
  const families = raw.families.map((f: unknown, i: number) => {
    const fam = f as Partial<KnownFamily>;
    const hasLocator = typeof fam.locator === 'string' && fam.locator !== '';
    const hasKeys = Array.isArray(fam.keys) && fam.keys.length > 0;
    checkKeys(file, i, fam.keys);
    if (
      typeof fam.id !== 'string' ||
      typeof fam.label !== 'string' ||
      (fam.shapes == null && !hasLocator && !hasKeys) ||
      (fam.shapes != null &&
        (!Array.isArray(fam.shapes) ||
          (fam.shapes.length === 0 && !hasLocator && !hasKeys) ||
          !fam.shapes.every(
            s => Array.isArray(s) && s.every(p => typeof p === 'string'),
          )))
    ) {
      throw new Error(
        `${file}: family ${i} needs a string id and label, and a non-empty shapes list of string arrays or a locator (or keys)`,
      );
    }
    if (
      fam.kind != null &&
      fam.kind !== 'dev_only' &&
      fam.kind !== 'bounded_window'
    ) {
      throw new Error(
        `${file}: family ${i} kind must be "dev_only" or "bounded_window"`,
      );
    }
    // Only a family with a kind is subtracted, so its locator would be ignored.
    if (hasLocator && fam.kind == null) {
      throw new Error(
        `${file}: family ${i} has a locator but no kind; set kind to "dev_only" or "bounded_window"`,
      );
    }
    return {...fam, shapes: fam.shapes ?? []} as KnownFamily;
  });
  return {app, families};
}

/** Split a sidecar shape key (`joinShapeKey`) back into property names. */
function splitShapeKey(key: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < key.length; i++) {
    const ch = key[i];
    if (ch === '\\' && i + 1 < key.length) {
      cur += key[++i];
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Count each family's plain objects per rung from the rung sidecars, which
 * already hold a count per property shape: no graph is loaded. An object is
 * counted once per family even when it matches several of its shapes.
 */
export async function familyCounts(
  paths: readonly string[],
  families: readonly KnownFamily[],
): Promise<FamilyRow[]> {
  // A rung the ladder walk just parsed has its sidecar still being written,
  // and read as missing it showed `?` for the last rung on every round.
  await flushSidecarWrites();
  const perRung = await Promise.all(
    paths.map(async p => {
      const index = await readSidecarAsync(p);
      if (index == null) {
        return null;
      }
      const shapes = Object.entries(index.objectShapes).map(
        ([key, [count]]) => ({props: new Set(splitShapeKey(key)), count}),
      );
      return families.map(f =>
        shapes.reduce(
          (n, s) =>
            f.shapes.some(want => want.every(p => s.props.has(p)))
              ? n + s.count
              : n,
          0,
        ),
      );
    }),
  );
  return families.map((family, i) => ({
    family,
    counts: perRung.map(r => (r == null ? null : r[i])),
  }));
}

/**
 * The plain objects matching ANY family, per rung, each counted once. A shape
 * can match several families, so the families' own deltas cannot be summed.
 */
export async function explainedTotals(
  paths: readonly string[],
  families: readonly KnownFamily[],
): Promise<Array<number | null>> {
  await flushSidecarWrites();
  return Promise.all(
    paths.map(async p => {
      const index = await readSidecarAsync(p);
      if (index == null) {
        return null;
      }
      let n = 0;
      for (const [key, [count]] of Object.entries(index.objectShapes)) {
        const props = new Set(splitShapeKey(key));
        if (
          families.some(f =>
            f.shapes.some(want => want.every(q => props.has(q))),
          )
        ) {
          n += count;
        }
      }
      return n;
    }),
  );
}

/** The plain objects of every shape, per rung: what the families explain. */
export async function plainObjectTotals(
  paths: readonly string[],
): Promise<Array<number | null>> {
  await flushSidecarWrites();
  return Promise.all(
    paths.map(async p => {
      const index = await readSidecarAsync(p);
      return index == null
        ? null
        : Object.values(index.objectShapes).reduce((n, [c]) => n + c, 0);
    }),
  );
}

/**
 * `explained`: the per-rung union from `explainedTotals`. Without it, the
 * families' positive deltas are summed, which over-counts overlapping ones.
 */
export function familiesSection(
  file: string,
  rows: FamilyRow[],
  totals: Array<number | null>,
  cycles: number | undefined,
  explainedPerRung?: Array<number | null>,
): string[] {
  if (rows.length === 0) {
    return [];
  }
  const delta = (c: Array<number | null>) => {
    const first = c[0];
    const last = c[c.length - 1];
    return first == null || last == null ? null : last - first;
  };
  const lines = [
    `### Known families (${path.basename(file)})`,
    '',
    '| Family | ' +
      rows[0].counts.map((_, i) => `#${i + 1}`).join(' | ') +
      ' | Δ | Δ/cycle | Status | Finding |',
    '|---|' + rows[0].counts.map(() => '--:').join('|') + '|--:|--:|---|---|',
  ];
  let explained = 0;
  for (const row of rows) {
    const d = delta(row.counts);
    if (d != null && d > 0) explained += d;
    lines.push(
      `| ${row.family.label} (\`${row.family.id}\`) | ` +
        row.counts
          .map(c => (c == null ? '?' : c.toLocaleString()))
          .join(' | ') +
        ` | ${d == null ? '?' : (d >= 0 ? '+' : '') + d.toLocaleString()}` +
        ` | ${d == null || cycles == null || cycles <= 0 ? '' : (d / cycles).toFixed(2)}` +
        ` | ${row.family.status ?? ''} | ${row.family.finding ?? ''} |`,
    );
  }
  const union = explainedPerRung != null ? delta(explainedPerRung) : null;
  if (union != null) {
    explained = Math.max(0, union);
  }
  const total = delta(totals);
  lines.push('');
  if (total != null && total > 0) {
    const rest = Math.max(0, total - explained);
    lines.push(
      `Known families explain ${explained.toLocaleString()} of the ${total.toLocaleString()} new plain objects (${((100 * Math.min(explained, total)) / total).toFixed(0)}%). ` +
        (rest > 0
          ? `**${rest.toLocaleString()} are NEW**: start there, not with the known rows.`
          : 'Nothing new among plain objects.'),
      '',
    );
  }
  return lines;
}

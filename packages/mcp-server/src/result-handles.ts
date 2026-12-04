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
import {
  deleteSavedResult,
  getCurrentHandle,
  getMetadataByHandle,
  getSavedResult,
  listSavedResults,
} from './heap-state.js';
import {z} from 'zod';

/**
 * Read a saved result (from `memlab_eval`'s `save_as` / `helpers.save`) as a
 * node-id list, so one tool's output can feed another's input without the ids
 * making a round trip through the transcript.
 *
 * A list of a few thousand ids is tens of thousands of tokens to print and
 * re-type, and re-typing them is where they get truncated or corrupted.
 *
 * Reads the SESSION REGISTRY, which is where both `save_as` and `helpers.save`
 * write (`setSavedResult`). It used to read `memlab_eval`'s per-snapshot scratch
 * under a `__saved:` prefix instead, which nothing has written for some time, so
 * `from_result` answered "nothing is saved" for a set that had just been saved.
 * The scratch is not consulted as a fallback: it also holds eval's own memoized
 * indexes under bare names, and it carries no record of which snapshot a value
 * belongs to, so reading it would mean either resolving an internal index as a
 * node-id list or stamping a value with a handle nobody verified.
 *
 * Accepts the shapes a result realistically has: an array of numbers, an array
 * of `{id}` objects, or an object with an `ids`/`node_ids` array.
 */
/** The `from_result` parameter: a saved id set in place of `node_ids`. */
export function fromResultParam() {
  return z
    .string()
    .optional()
    .describe(
      'Read the node ids from a result saved by memlab_eval ({save_as} / helpers.save) instead of listing them in `node_ids`.',
    );
}

/**
 * The node ids in a saved value: an array (or Set) of ids or of objects with a
 * numeric `id`, or an object whose `ids` / `node_ids` / `nodes` is one. Null
 * when the value has no such list or the list names no id; with `allowEmpty`,
 * an empty list is `[]` (a rung where the population has no member).
 */
export function idsOfValue(
  raw: unknown,
  opts: {allowEmpty?: boolean} = {},
): number[] | null {
  const isSet = Object.prototype.toString.call(raw) === '[object Set]';
  let list: unknown[] | null = Array.isArray(raw)
    ? raw
    : isSet
      ? [...(raw as Set<unknown>)]
      : null;
  if (list == null && raw != null && typeof raw === 'object') {
    const obj = raw as {ids?: unknown; node_ids?: unknown; nodes?: unknown};
    const inner = [obj.ids, obj.node_ids, obj.nodes].find(Array.isArray);
    list = (inner as unknown[] | undefined) ?? null;
  }
  if (list == null) return null;
  if (list.length === 0) return opts.allowEmpty === true ? [] : null;
  const ids: number[] = [];
  for (const item of list) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      ids.push(item);
    } else if (item != null && typeof item === 'object' && 'id' in item) {
      const id = (item as {id?: unknown}).id;
      if (typeof id === 'number' && Number.isInteger(id)) ids.push(id);
    }
  }
  return ids.length > 0 ? ids : null;
}

/** One rung of a saved population: the snapshot it was read on and its ids. */
export interface PopulationRung {
  /** The rung's label (file name, or handle). */
  label: string;
  handle: string | null;
  file: string | null;
  ids: number[];
}

/** A named node-id population: one rung (`memlab_eval`) or several (`memlab_eval_across`). */
export interface SavedPopulation {
  name: string;
  source: 'memlab_eval' | 'memlab_eval_across';
  rungs: PopulationRung[];
  /** Rungs whose result was not a node-id list (or whose code failed). */
  missing?: string[];
  /**
   * The `missing` rungs that are settle captures by file name, though their
   * label (a handle) does not say so: a gap there is no settle reading, not
   * a gap in the driven series.
   */
  missingSettle?: string[];
}

// `memlab_eval_across({save_as})` sets: one id list per rung. A single
// snapshot's set lives in the saved-result registry (`save_as` /
// `helpers.save`) and is read from there.
const acrossPopulations = new Map<string, SavedPopulation>();

/** Save a per-rung population; replaces a single-snapshot result of that name. */
export function savePopulationAcross(
  name: string,
  rungs: PopulationRung[],
  missing: string[] = [],
  missingSettle: string[] = [],
): SavedPopulation {
  deleteSavedResult(name);
  const pop: SavedPopulation = {
    name,
    source: 'memlab_eval_across',
    rungs,
    missing,
    missingSettle,
  };
  acrossPopulations.set(name, pop);
  return pop;
}

/** A single-snapshot save of `name` replaces a per-rung set of that name. */
export function dropPopulationAcross(name: string): void {
  acrossPopulations.delete(name);
}

/** The saved population `name`, or null when no saved value of that name holds ids. */
export function getPopulation(name: string): SavedPopulation | null {
  const across = acrossPopulations.get(name);
  if (across != null) return across;
  const saved = getSavedResult(name);
  if (saved == null) return null;
  const ids = idsOfValue(saved.value);
  if (ids == null) return null;
  return {
    name,
    source: 'memlab_eval',
    rungs: [
      {
        label: saved.handle,
        handle: saved.handle,
        file: saved.file ?? null,
        ids,
      },
    ],
  };
}

/** Every saved population, by name. */
export function listPopulations(): SavedPopulation[] {
  const names = new Set([
    ...acrossPopulations.keys(),
    ...listSavedResults().map(r => r.name),
  ]);
  return [...names]
    .sort()
    .map(getPopulation)
    .filter((p): p is SavedPopulation => p != null);
}

/** One line per saved population, for a status report; empty when none. */
export function populationLines(): string[] {
  return listPopulations().map(
    p =>
      `\`${p.name}\` (${p.source}): ` +
      p.rungs
        .map(r => `${r.ids.length.toLocaleString('en-US')} on \`${r.label}\``)
        .join(' · '),
  );
}

/**
 * The saved-population name in a `population` reference: `saved:<name>`, or a
 * bare name that is saved. Null for anything else (a `<kind>:<key>`).
 */
export function savedPopulationRef(ref: string): string | null {
  const t = ref.trim();
  if (t.startsWith('saved:')) return t.slice('saved:'.length).trim();
  return getPopulation(t) != null ? t : null;
}

function sameFile(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    if (fs.realpathSync(a) === fs.realpathSync(b)) return true;
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    return sa.ino !== 0 && sa.ino === sb.ino && sa.dev === sb.dev;
  } catch {
    return false;
  }
}

/** The rung of `pop` read on `handle`: the same handle, or the file it was parsed from. */
export function populationRungFor(
  pop: SavedPopulation,
  handle: string,
): PopulationRung | null {
  const byHandle = pop.rungs.find(r => r.handle === handle);
  if (byHandle != null) return byHandle;
  const file = getMetadataByHandle(handle)?.filePath;
  if (file == null) return null;
  return pop.rungs.find(r => r.file != null && sameFile(r.file, file)) ?? null;
}

function availableNames(handle: string | null): string[] {
  return listPopulations().map(p =>
    handle == null || populationRungFor(p, handle) != null
      ? p.name
      : `${p.name} (saved on ${p.rungs.map(r => `"${r.label}"`).join(', ')})`,
  );
}

/**
 * The node ids of a saved result or population (`from_result` /
 * `population`) on the snapshot a tool reads (`handle`, else the active
 * one). Refused, with what is saved, when the name is unknown, holds no ids,
 * or was saved on another snapshot: node ids are per capture, so they would
 * resolve to unrelated objects there.
 */
export function resolveSavedNodeIds(
  name: string,
  handle: string | null = getCurrentHandle(),
): number[] {
  const ref = name
    .trim()
    .replace(/^saved:/, '')
    .trim();
  const pop = getPopulation(ref);
  if (pop == null) {
    const available = availableNames(handle);
    throw new Error(
      getSavedResult(ref) != null
        ? `Saved result "${ref}" holds no node ids. Expected an array (or Set) of ids, an array of objects with an \`id\` field, or an object with an \`ids\` array.`
        : `No saved result named "${ref}". ` +
            (available.length > 0
              ? `Saved: ${available.join(', ')}.`
              : 'Nothing is saved. Save one with memlab_eval({code, save_as: "name"}), memlab_eval_across({code, save_as: "name"}) or helpers.save(name, ids).'),
    );
  }
  if (handle == null) return pop.rungs[pop.rungs.length - 1].ids;
  const rung = populationRungFor(pop, handle);
  if (rung == null) {
    throw new Error(
      `Saved population "${ref}" was saved on ${pop.rungs.map(r => `"${r.label}"`).join(', ')} and this call reads snapshot ` +
        `"${handle}". Node ids are per capture, so they would resolve to unrelated objects here. ` +
        'Pass `snapshot` naming the rung it was saved on, or re-save the set against this snapshot.',
    );
  }
  return rung.ids;
}

/** The `population` parameter of a tool that reads one snapshot. */
export function populationParam() {
  return z
    .string()
    .optional()
    .describe(
      'A saved node-id population (`save_as` on memlab_eval / memlab_eval_across, or helpers.save): its name, or `saved:<name>`. Read on this snapshot; a per-rung set gives the rung this snapshot is. The same as `from_result`.',
    );
}

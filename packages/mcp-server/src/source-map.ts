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
 * Source-map symbolication for minified frames and closures, opt-in.
 *
 * A production heap names functions `t` and `e` and places them at
 * `app.js:1:48213`. When the app's source maps are on disk, the position maps
 * back to the original file, line and name. Maps are read from a directory, a
 * single `.map` file, or a path pattern; nothing is fetched, and with no map
 * configured every lookup returns null at once.
 *
 * Only revision 3 maps with a flat `mappings` string are read (no index maps
 * with `sections`). Decoding is a base64 VLQ pass over `mappings`, once per
 * map; a small LRU keeps the decoded maps.
 */

import fs from 'fs';
import path from 'path';

/** A position in the original source, 1-based like the frames it maps. */
export interface OriginalPosition {
  source: string;
  line: number;
  column: number;
  name: string | null;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_VALUE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_VALUE[B64.charCodeAt(i)] = i;

/** The integers of one base64 VLQ segment (`"AAgBC"` -> `[0, 0, 16, 1]`). */
export function decodeVlqSegment(segment: string): number[] {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (let i = 0; i < segment.length; i++) {
    const digit = B64_VALUE[segment.charCodeAt(i)] ?? -1;
    if (digit < 0)
      throw new Error(`invalid base64 VLQ character in "${segment}"`);
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    out.push(value % 2 === 1 ? -(value - 1) / 2 : value / 2);
    value = 0;
    shift = 0;
  }
  if (shift !== 0) throw new Error(`truncated base64 VLQ segment "${segment}"`);
  return out;
}

// Per generated line: [genColumn, source, line, column, name] per segment,
// sorted by genColumn; -1 marks a segment with no source or no name.
const FIELDS = 5;

export class SourceMap {
  readonly sources: string[];
  readonly names: string[];
  readonly file: string | null;
  private readonly lines: Int32Array[];

  constructor(raw: unknown) {
    const map = raw as {
      version?: unknown;
      sources?: unknown;
      sourceRoot?: unknown;
      names?: unknown;
      mappings?: unknown;
      file?: unknown;
      sections?: unknown;
    };
    if (map == null || typeof map !== 'object') {
      throw new Error('a source map is a JSON object');
    }
    if (map.sections != null) {
      throw new Error('index source maps (`sections`) are not supported');
    }
    if (map.version !== 3 || typeof map.mappings !== 'string') {
      throw new Error('only version 3 source maps with `mappings` are read');
    }
    const root =
      typeof map.sourceRoot === 'string' && map.sourceRoot !== ''
        ? map.sourceRoot.replace(/\/?$/, '/')
        : '';
    this.sources = (Array.isArray(map.sources) ? map.sources : []).map(s =>
      typeof s === 'string' ? root + s : '',
    );
    this.names = (Array.isArray(map.names) ? map.names : []).map(n =>
      typeof n === 'string' ? n : '',
    );
    this.file = typeof map.file === 'string' ? map.file : null;
    this.lines = decodeMappings(map.mappings);
  }

  /** The original position of a 0-based generated line and column. */
  lookup(
    line: number,
    column: number,
  ): {
    source: string;
    line: number;
    column: number;
    name: string | null;
  } | null {
    const segs = this.lines[line];
    if (segs == null || segs.length === 0) return null;
    let lo = 0;
    let hi = segs.length / FIELDS - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid * FIELDS] <= column) {
        at = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (at < 0) return null;
    const o = at * FIELDS;
    const src = segs[o + 1];
    if (src < 0 || src >= this.sources.length) return null;
    const name = segs[o + 4];
    return {
      source: this.sources[src],
      line: segs[o + 2],
      column: segs[o + 3],
      name: name >= 0 && name < this.names.length ? this.names[name] : null,
    };
  }
}

function decodeMappings(mappings: string): Int32Array[] {
  const lines: Int32Array[] = [];
  let src = 0;
  let line = 0;
  let col = 0;
  let name = 0;
  for (const text of mappings.split(';')) {
    const row: number[] = [];
    let genCol = 0;
    for (const segment of text.split(',')) {
      if (segment === '') continue;
      const v = decodeVlqSegment(segment);
      genCol += v[0];
      if (v.length >= 4) {
        src += v[1];
        line += v[2];
        col += v[3];
        if (v.length >= 5) name += v[4];
        row.push(genCol, src, line, col, v.length >= 5 ? name : -1);
      } else {
        row.push(genCol, -1, -1, -1, -1);
      }
    }
    const segs = Int32Array.from(row);
    // Segments are written in column order, but nothing enforces it.
    let sorted = true;
    for (let i = FIELDS; i < segs.length; i += FIELDS) {
      if (segs[i] < segs[i - FIELDS]) sorted = false;
    }
    lines.push(sorted ? segs : sortSegments(segs));
  }
  return lines;
}

function sortSegments(segs: Int32Array): Int32Array {
  const order = Array.from({length: segs.length / FIELDS}, (_, i) => i).sort(
    (a, b) => segs[a * FIELDS] - segs[b * FIELDS],
  );
  const out = new Int32Array(segs.length);
  order.forEach((from, to) => {
    out.set(segs.subarray(from * FIELDS, from * FIELDS + FIELDS), to * FIELDS);
  });
  return out;
}

let sessionSpec: string | null = null;

/**
 * Where maps are read from for the rest of the session: a directory, one
 * `.map` file, or a pattern with `{file}` / `{path}`. Null or '' falls back to
 * `MEMLAB_SOURCEMAP_DIR`.
 */
export function setSessionSourceMap(spec: string | null): void {
  sessionSpec = spec != null && spec.trim() !== '' ? spec.trim() : null;
  // Maps may have been written since the last lookup under the old setting.
  pathCache.clear();
  loggedMapErrors.clear();
  for (const [file, entry] of mapCache) {
    if (entry.map == null) mapCache.delete(file);
  }
}

/** The map location in effect: the call's, the session's, else the env's. */
export function sourceMapSpec(override?: string | null): string | null {
  const spec =
    override != null && override.trim() !== ''
      ? override.trim()
      : (sessionSpec ?? process.env.MEMLAB_SOURCEMAP_DIR ?? '');
  return spec === '' ? null : spec;
}

/**
 * Candidate map paths for a script URL: `{file}` is the script's file name and
 * `{path}` its URL path in a pattern; a directory is searched for
 * `<file>.map`, then `<path>.map`; a `.map` file is itself.
 */
export function mapPathsFor(scriptUrl: string, spec: string): string[] {
  const clean = scriptUrl.replace(/[?#].*$/, '');
  const file = clean.replace(/^.*\//, '');
  let urlPath = clean;
  try {
    urlPath = new URL(clean).pathname;
  } catch {
    // Not a URL: a plain path or a bare file name.
  }
  urlPath = urlPath.replace(/^\/+/, '');
  if (spec.includes('{file}') || spec.includes('{path}')) {
    return [spec.split('{file}').join(file).split('{path}').join(urlPath)];
  }
  if (spec.endsWith('.map')) return [spec];
  return [...new Set([`${file}.map`, `${urlPath}.map`])]
    .filter(p => p !== '.map')
    .map(p => path.join(spec, p));
}

type CachedMap = {
  mtimeMs: number;
  checkedAt: number;
  map: SourceMap | null;
  error: string | null;
};

const MAP_CACHE_SIZE = 8;
/** Loaded maps by path, least recently used first. */
const mapCache = new Map<string, CachedMap>();
/** Map path per spec + script, or null (with when) when none exists. */
const pathCache = new Map<string, {file: string | null; at: number}>();
const PATH_CACHE_SIZE = 2048;
/** A "no map for this script" answer is re-checked on disk after this. */
const MISSING_MAP_RECHECK_MS = 5_000;
/** A cached map is re-statted for changes at most this often. */
const MAP_STAT_INTERVAL_MS = 1_000;
/** Deduplicates stderr warnings independently of cache eviction. */
const loggedMapErrors = new Map<string, string>();

function rememberMap(file: string, entry: CachedMap): CachedMap {
  mapCache.delete(file);
  mapCache.set(file, entry);
  if (mapCache.size > MAP_CACHE_SIZE) {
    mapCache.delete(mapCache.keys().next().value as string);
  }
  return entry;
}

function loadMap(file: string): CachedMap | null {
  const now = Date.now();
  const hit = mapCache.get(file);
  if (hit != null && now - hit.checkedAt < MAP_STAT_INTERVAL_MS) {
    return rememberMap(file, hit);
  }
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  if (hit != null && hit.mtimeMs === mtimeMs) {
    hit.checkedAt = now;
    return rememberMap(file, hit);
  }
  const entry: CachedMap = {mtimeMs, checkedAt: now, map: null, error: null};
  try {
    entry.map = new SourceMap(JSON.parse(fs.readFileSync(file, 'utf8')));
    loggedMapErrors.delete(file);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    entry.error = why;
    if (loggedMapErrors.get(file) !== why) {
      process.stderr.write(`memlab: source map ${file} not used: ${why}\n`);
    }
    loggedMapErrors.set(file, why);
  }
  return rememberMap(file, entry);
}

/** The file name of a script URL, without query or hash. */
function baseName(url: string): string {
  return url.replace(/[?#].*$/, '').replace(/^.*\//, '');
}

/** The source map for a script URL under `spec`, or null. */
export function sourceMapFor(
  scriptUrl: string,
  spec: string,
  errors?: Map<string, string>,
): SourceMap | null {
  const key = `${spec}\u0000${scriptUrl}`;
  const now = Date.now();
  let cached = pathCache.get(key);
  if (
    cached === undefined ||
    (cached.file == null && now - cached.at >= MISSING_MAP_RECHECK_MS)
  ) {
    cached = {
      file: mapPathsFor(scriptUrl, spec).find(p => fs.existsSync(p)) ?? null,
      at: now,
    };
    if (pathCache.size >= PATH_CACHE_SIZE) pathCache.clear();
    pathCache.set(key, cached);
  }
  const file = cached.file;
  if (file == null) return null;
  const loaded = loadMap(file);
  if (loaded?.error != null) {
    errors?.set(file, loaded.error);
  }
  const map = loaded?.map ?? null;
  // One map file for every script would place every frame in that bundle:
  // apply it only to the script it names (its `file`, else the map's own
  // name less `.map`).
  if (map != null && spec.endsWith('.map')) {
    const named = map.file ?? baseName(spec).replace(/\.map$/, '');
    if (baseName(named) !== baseName(scriptUrl)) return null;
  }
  return map;
}

/**
 * The original position of a 1-based generated line and column in
 * `scriptUrl`, or null: no map configured, none for this script, or no
 * mapping at that position. If provided, `errors` records failures by path
 * for maps consulted by the caller.
 */
export function symbolicate(
  scriptUrl: string | null | undefined,
  line: number,
  column: number,
  override?: string | null,
  errors?: Map<string, string>,
): OriginalPosition | null {
  const spec = sourceMapSpec(override);
  if (spec == null || scriptUrl == null || scriptUrl === '' || line < 1) {
    return null;
  }
  const map = sourceMapFor(scriptUrl, spec, errors);
  const hit = map?.lookup(line - 1, Math.max(0, column - 1)) ?? null;
  return hit == null
    ? null
    : {
        source: hit.source,
        line: hit.line + 1,
        column: hit.column + 1,
        name: hit.name,
      };
}

/** `name (file.ts:12:5)` for an original position, file shortened. */
export function formatOriginal(
  orig: OriginalPosition,
  fallbackName: string,
): string {
  const file = orig.source.replace(/^.*\//, '') || orig.source;
  return `${orig.name ?? fallbackName} (${file}:${orig.line}:${orig.column})`;
}

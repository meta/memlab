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
 * The per-tool JSON sidecar the analysis battery writes beside each
 * `<stem>.txt`: the tool's verdict, a headline and its main table's rows,
 * small enough to read many of at once. `memlab_round_digest({format:
 * "json"})` merges a round's sidecars, so adjudicating a round no longer
 * means scraping tables out of hundreds of KB of prose.
 */

import fs from 'fs';
import path from 'path';

import {markdownToJson} from './terse-output.js';
import type {JsonCell, JsonTable} from './terse-output.js';

export const SIDECAR_VERSION = 1;
/** Rows kept from the main table, and characters kept per cell. */
export const SIDECAR_MAX_ROWS = 20;
const SIDECAR_MAX_CELL = 200;
/** A sidecar is trimmed (rows from the end, then `structured`) to fit this. */
export const SIDECAR_MAX_BYTES = 24 * 1024;
const STRUCTURED_MAX_BYTES = 8 * 1024;

export interface ToolSidecar {
  version: number;
  tool: string;
  /** The output file's stem: the tool name, or `<tool>.<arm>` / `.<rank>`. */
  stem: string;
  status: 'ok' | 'error';
  /** A labelled verdict (`Verdict: **X**`, `Audit verdict: X`), when there is one. */
  verdict?: string;
  /** The first finding line (bold or ⚠), else the first line of prose. */
  headline?: string;
  /** Heading of the section the rows come from. */
  table?: string | null;
  columns: string[];
  rows: Array<Record<string, JsonCell>>;
  /** Rows in that table before the cut to `SIDECAR_MAX_ROWS`. */
  rows_total: number;
  /** The tool's own `structuredContent`, when it has one and it is small. */
  structured?: unknown;
}

const clip = (s: string, n: number): string =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

const clipCell = (c: JsonCell): JsonCell =>
  typeof c === 'string' ? clip(c, SIDECAR_MAX_CELL) : c;

const VERDICT_RE =
  /(?:^|\*\*|\s)(?:[Aa]udit )?[Vv]erdict(?: hint)?\s*:\s*\**\s*([A-Z][A-Z0-9_/+()-]*(?![\w/+()-])(?: [A-Z][A-Z0-9_/+()-]*(?![\w/+()-]))*)/;

/** A labelled verdict in `text`, upper-case words only. */
export function verdictOf(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const m = VERDICT_RE.exec(line.trim());
    if (m != null && /[A-Z]{2}/.test(m[1])) return clip(m[1].trim(), 60);
  }
  return undefined;
}

function mainTable(
  sections: ReturnType<typeof markdownToJson>['sections'],
): {heading: string | null; table: JsonTable} | null {
  // The first table with rows: every tool puts its answer table first, and
  // later tables are breakdowns of it.
  for (const s of sections) {
    for (const t of s.tables) {
      if (t.rows.length > 0) return {heading: s.heading, table: t};
    }
  }
  return null;
}

/** The sidecar for one tool run: `text` is its output, `result` its MCP result. */
export function buildToolSidecar(
  tool: string,
  stem: string,
  text: string,
  result?: unknown,
): ToolSidecar {
  const status = /^(ERROR|❌|Error:)/.test(text.trimStart()) ? 'error' : 'ok';
  const report = markdownToJson(tool, text);
  // A bold label that heads a legend (`**Kind:**`) says nothing by itself.
  const finding = report.sections
    .flatMap(s => s.verdicts)
    .find(v => !/^[^:]{1,40}:$/.test(v.trim()));
  const prose =
    report.sections.flatMap(s => s.text)[0] ??
    text.split('\n').find(l => l.trim() !== '' && !l.startsWith('#'));
  const main = mainTable(report.sections);
  const out: ToolSidecar = {
    version: SIDECAR_VERSION,
    tool,
    stem,
    status,
    ...(verdictOf(text) != null ? {verdict: verdictOf(text)} : {}),
    ...((finding ?? prose)
      ? {headline: clip((finding ?? prose ?? '').trim(), 300)}
      : {}),
    table: main?.heading ?? null,
    columns: main?.table.columns ?? [],
    rows: (main?.table.rows ?? [])
      .slice(0, SIDECAR_MAX_ROWS)
      .map(r =>
        Object.fromEntries(Object.entries(r).map(([k, v]) => [k, clipCell(v)])),
      ),
    rows_total: main?.table.rows.length ?? 0,
  };
  const structured = (result as {structuredContent?: unknown} | null)
    ?.structuredContent;
  if (structured != null) {
    const json = JSON.stringify(structured);
    // Typed rows (whole class names, fingerprints) are kept when the rest
    // is too large: as many from the top as fit, with a count of the rest.
    const rows = (structured as {rows?: unknown}).rows;
    const keptRows = Array.isArray(rows) ? leadingRows(rows) : {};
    out.structured =
      json.length <= STRUCTURED_MAX_BYTES
        ? structured
        : {
            omitted: `${json.length} bytes`,
            keys: Object.keys(structured),
            ...keptRows,
          };
  }
  // Bounded whatever the table holds: wide rows lose rows from the end.
  while (
    JSON.stringify(out).length > SIDECAR_MAX_BYTES &&
    out.rows.length > 1
  ) {
    out.rows.pop();
  }
  if (JSON.stringify(out).length > SIDECAR_MAX_BYTES) delete out.structured;
  return out;
}

/**
 * The leading `rows` whose JSON fits `STRUCTURED_MAX_BYTES`, and how many
 * did not fit when some did not.
 */
function leadingRows(rows: readonly unknown[]): {
  rows: unknown[];
  rows_omitted?: number;
} {
  let bytes = 2;
  let n = 0;
  for (; n < rows.length; n++) {
    bytes += (JSON.stringify(rows[n]) ?? 'null').length + (n > 0 ? 1 : 0);
    if (bytes > STRUCTURED_MAX_BYTES) break;
  }
  return n < rows.length
    ? {rows: rows.slice(0, n), rows_omitted: rows.length - n}
    : {rows: [...rows]};
}

/** Delete `<outDir>/<stem>.json` if there is one; never throws. */
export function removeToolSidecar(outDir: string, stem: string): void {
  try {
    fs.rmSync(path.join(outDir, `${stem}.json`), {force: true});
  } catch {
    // A sidecar that cannot be removed is reported by the next write.
  }
}

/**
 * Write `<outDir>/<stem>.json`. Best effort: a failure to build or write the
 * sidecar is returned as a message, never thrown, so it is not mistaken for
 * a failure of the `.txt` report beside it. On failure an older sidecar of
 * the same stem is deleted, so it is not read as this run's.
 */
export function writeToolSidecar(
  outDir: string,
  tool: string,
  stem: string,
  text: string,
  result?: unknown,
): string | null {
  try {
    fs.writeFileSync(
      path.join(outDir, `${stem}.json`),
      JSON.stringify(buildToolSidecar(tool, stem, text, result)),
      'utf8',
    );
    return null;
  } catch (err: unknown) {
    removeToolSidecar(outDir, stem);
    return err instanceof Error ? err.message : String(err);
  }
}

/** The sidecar in `file`, or null when it is not one (battery.done.json, a partial write). */
function readSidecarFile(file: string): ToolSidecar | null {
  try {
    const v = JSON.parse(
      fs.readFileSync(file, 'utf8'),
    ) as Partial<ToolSidecar> | null;
    return v != null &&
      v.version === SIDECAR_VERSION &&
      typeof v.tool === 'string' &&
      typeof v.stem === 'string' &&
      Array.isArray(v.rows)
      ? (v as ToolSidecar)
      : null;
  } catch {
    return null;
  }
}

function jsonFiles(dir: string): string[] | null {
  try {
    return fs
      .readdirSync(dir)
      .filter(f => f.endsWith('.json'))
      .sort();
  } catch {
    return null;
  }
}

/**
 * Delete every sidecar in `outDir`, leaving its other JSON files. A battery
 * calls it before its first step, so a sidecar from an earlier battery, for a
 * tool this plan omits or never reaches, is not merged as this run's.
 */
export function clearToolSidecars(outDir: string): void {
  for (const name of jsonFiles(outDir) ?? []) {
    if (readSidecarFile(path.join(outDir, name)) != null) {
      removeToolSidecar(outDir, name.slice(0, -'.json'.length));
    }
  }
}

export interface SidecarSet {
  /** The directory the sidecars come from, or null when no directory has one. */
  dir: string | null;
  sidecars: ToolSidecar[];
  /** Other directories holding sidecars, all older: an earlier battery's. */
  older: string[];
}

/**
 * The sidecars of the latest battery among `dirs`: those of the directory
 * whose newest sidecar was written last (the earlier directory on a tie). A
 * battery clears and writes only its own output directory, so merging two
 * directories would mix an earlier battery's verdicts in with this one's.
 */
export function readToolSidecars(dirs: readonly string[]): SidecarSet {
  let best: {dir: string; mtime: number; sidecars: ToolSidecar[]} | null = null;
  const found: string[] = [];
  for (const d of dirs) {
    const sidecars: ToolSidecar[] = [];
    let mtime = -Infinity;
    for (const name of jsonFiles(d) ?? []) {
      const file = path.join(d, name);
      const v = readSidecarFile(file);
      if (v == null) continue;
      sidecars.push(v);
      try {
        mtime = Math.max(mtime, fs.statSync(file).mtimeMs);
      } catch {
        // removed since it was read
      }
    }
    if (sidecars.length === 0) continue;
    found.push(d);
    if (best == null || mtime > best.mtime) best = {dir: d, mtime, sidecars};
  }
  return {
    dir: best?.dir ?? null,
    sidecars: best?.sidecars ?? [],
    older: found.filter(d => d !== best?.dir),
  };
}

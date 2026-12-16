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
 * `sections` for the long round reports (`memlab_leak_report`,
 * `memlab_hunt_report`): a one-screen digest, or only the named sections of
 * the full markdown, cut from the finished text by its headings so the full
 * report stays the single source.
 */

import {z} from 'zod';

export interface ReportSection {
  /** `summary` for the text before the first sub-heading, else the heading as a slug. */
  name: string;
  lines: string[];
}

/** Bold or warning lines a digest lifts from anywhere in the report. */
const DIGEST_HEADLINES = 14;
/** Rows of the report's main table a digest keeps. */
const DIGEST_TABLE_ROWS = 5;

function slug(heading: string): string {
  return (
    heading
      .replace(/^#+\s*/, '')
      .replace(/^\d+(\.\d+)*\.?\s+/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'section'
  );
}

/**
 * The report's sections. The title (the first heading) and what follows it
 * up to the next heading are `summary`; each later `##`/`###` heading starts
 * a section named by its slug (a numbered heading drops its number).
 */
export function splitSections(text: string): ReportSection[] {
  const out: ReportSection[] = [{name: 'summary', lines: []}];
  let titleSeen = false;
  for (const line of text.split('\n')) {
    const heading = /^#{1,3} /.test(line);
    if (heading && titleSeen) {
      let name = slug(line);
      // Two headings with one slug stay apart.
      for (let k = 2; out.some(s => s.name === name); k++) {
        name = `${slug(line)}-${k}`;
      }
      out.push({name, lines: [line]});
      continue;
    }
    if (heading) titleSeen = true;
    out[out.length - 1].lines.push(line);
  }
  return out;
}

function isTableRow(line: string): boolean {
  return line.trim().startsWith('|');
}

/** The first markdown table in `lines`, cut to `rows` data rows. */
function firstTable(lines: readonly string[], rows: number): string[] {
  const start = lines.findIndex(
    (l, i) =>
      isTableRow(l) &&
      i + 1 < lines.length &&
      /^\s*\|[\s:|-]*-{3,}[\s:|-]*\|?\s*$/.test(lines[i + 1]),
  );
  if (start < 0) return [];
  let end = start;
  while (end < lines.length && isTableRow(lines[end])) end++;
  const body = end - start - 2;
  const kept = lines.slice(start, start + 2 + Math.min(rows, body));
  return body > rows
    ? [
        ...kept,
        `_… ${body - rows} more row(s); \`sections: ["all"]\` lists them._`,
      ]
    : kept;
}

/**
 * The list of sections, as a list item: an italic note this long was dropped
 * by the terse output (memlab-cli scripts, `serve`), and the digest lost the
 * names it promises.
 */
function footer(sections: readonly ReportSection[]): string {
  return `- Sections: ${sections.map(s => `\`${s.name}\``).join(', ')}. Pass \`sections: ["<name>", …]\` for those in full, or \`sections: ["all"]\` for the whole report.`;
}

/**
 * One screen: the title, every bold or warning headline (verdicts, gate and
 * dev-share lines, probe findings), the first rows of the main table (the
 * first table, or the one in `tableSection`), and the list of sections.
 */
export function reportDigest(
  text: string,
  opts: {tableSection?: string} = {},
): string {
  const sections = splitSections(text);
  const all = sections.flatMap(s => s.lines);
  const title = all.find(l => /^#{1,3} /.test(l));
  const headlines = all
    .filter(
      l =>
        !isTableRow(l) &&
        /^(\*\*|> ⚠|⚠|_?Dev-only share of growth)/.test(l.trim()),
    )
    .slice(0, DIGEST_HEADLINES);
  const tableFrom =
    sections.find(s => s.name === opts.tableSection)?.lines ?? all;
  const table = firstTable(tableFrom, DIGEST_TABLE_ROWS);
  return [
    ...(title != null ? [title, ''] : []),
    ...headlines.flatMap(l => [l, '']),
    ...(table.length > 0 ? [...table, ''] : []),
    footer(sections),
  ].join('\n');
}

/**
 * `text` cut to `sections`: undefined or `["all"]` is the whole report,
 * `["digest"]` the digest, else the named sections (always with the title),
 * with the list of sections at the end.
 */
export function selectSections(
  text: string,
  sections: readonly string[] | undefined,
  opts: {tableSection?: string} = {},
): string {
  const lowered = (sections ?? []).map(sec => sec.trim().toLowerCase());
  if (lowered.length === 0 || lowered.includes('all')) {
    return text;
  }
  if (lowered.includes('digest')) return reportDigest(text, opts);
  const all = splitSections(text);
  const wanted = new Set(lowered);
  const kept = all.filter(s => wanted.has(s.name));
  const missing = [...wanted].filter(w => !all.some(s => s.name === w));
  const title = all[0].lines.find(l => /^#{1,3} /.test(l));
  return [
    ...(title != null && !wanted.has('summary') ? [title, ''] : []),
    ...kept.flatMap(s => s.lines),
    '',
    ...(missing.length > 0
      ? [`_No section named ${missing.map(m => `\`${m}\``).join(', ')}._`]
      : []),
    footer(all),
  ].join('\n');
}

export function sectionsParam() {
  return z
    .array(z.string())
    .optional()
    .describe(
      'Which parts to print. Omitted or `["all"]`: the whole report, as before. `["digest"]`: one screen — the title, every bold verdict or warning line (gates, dev-only share, probe findings), the first 5 rows of the main table and the list of section names. Otherwise the named sections in full (names are listed at the end of a digest; `summary` is the part before the first sub-heading).',
    );
}

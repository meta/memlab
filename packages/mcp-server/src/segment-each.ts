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
 * `segment: "each"` for the ladder tools: run the tool once per isolate
 * segment and print one section per segment.
 *
 * An A/B round puts each arm on its own ladder segment, so a ladder tool
 * called with only `run_dir` refused ("this run's ladder is split … Pass
 * segment") and the per-arm evidence took one call per arm, by hand. On a
 * round whose run.json has `ab`, "each" is the default: the sections are
 * named by arm (OFF / ON), with the arm's rungs. On any other split run it is
 * opt-in and the sections are named by segment. An explicit `segment: <n>` or
 * `"all"` is passed through unchanged.
 */

import fs from 'fs';
import path from 'path';
import {
  describeSegments,
  ladderSegments,
  loadRunManifest,
} from './run-manifest.js';
import type {LadderSegment} from './run-manifest.js';
import {resolveRoundDir} from './round-index.js';

/** Ladder tools that take `run_dir` + `segment` and answer per segment. */
export const SEGMENT_EACH_TOOLS: ReadonlySet<string> = new Set([
  'memlab_leak_report',
  'memlab_growth_atlas',
  'memlab_collection_diff',
  'memlab_shape_census_diff',
  'memlab_react_update_queues',
  'memlab_event_registry',
  'memlab_census_diff',
  'memlab_detached_dom',
]);

export interface EachSection {
  /** `OFF`, `ON`, `OFF2` on an A/B round, else `segment <n>`. */
  label: string;
  segment: LadderSegment;
}

type ToolResult = {
  content: Array<{type: string; text?: string}>;
  isError?: boolean;
};

type Handler = (params: unknown, extra?: unknown) => unknown;

/** The arm each segment of an A/B round belongs to, by its first rung. */
function abArmOf(
  runDir: string,
  segments: LadderSegment[],
): Map<number, string> | null {
  let raw: {
    ab?: Record<string, {rungs?: unknown} | null | undefined> | null;
    rungs?: Array<{index?: unknown; path?: unknown}>;
  };
  try {
    raw = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
  } catch {
    return null;
  }
  const ab = raw.ab;
  if (ab?.off == null || ab?.on == null) return null;
  const byIndex = new Map<number, string>();
  for (const r of raw.rungs ?? []) {
    if (typeof r.index === 'number' && typeof r.path === 'string') {
      byIndex.set(r.index, path.basename(r.path));
    }
  }
  const out = new Map<number, string>();
  for (const name of ['off', 'on', 'off2']) {
    const rungs = ab[name]?.rungs;
    if (!Array.isArray(rungs) || rungs.length === 0) continue;
    const first = byIndex.get(rungs[0] as number);
    if (first == null) continue;
    const seg = segments.find(s =>
      s.paths.some(p => path.basename(p) === first),
    );
    if (seg != null && !out.has(seg.index)) {
      out.set(seg.index, name.toUpperCase());
    }
  }
  return out.size >= 2 ? out : null;
}

/**
 * The sections to run for `params`, or null to run the tool as called: no
 * `run_dir`, an explicit segment, an unsplit run, or a split run that is not
 * an A/B round without `segment: "each"`.
 */
export function eachSections(params: unknown): EachSection[] | null {
  if (params == null || typeof params !== 'object') return null;
  const p = params as {run_dir?: unknown; segment?: unknown};
  if (typeof p.run_dir !== 'string' || p.run_dir === '') return null;
  if (p.segment != null && p.segment !== 'each') return null;
  let runDir: string;
  let segments: LadderSegment[];
  try {
    runDir = resolveRoundDir(p.run_dir);
    segments = ladderSegments(loadRunManifest(runDir));
  } catch {
    // The tool itself reports a run it cannot read.
    return null;
  }
  if (segments.length < 2) {
    return p.segment === 'each' && segments.length === 1
      ? [{label: 'segment 0', segment: segments[0]}]
      : null;
  }
  const arms = abArmOf(runDir, segments);
  if (arms == null && p.segment !== 'each') return null;
  return segments.map(segment => ({
    label: arms?.get(segment.index) ?? `segment ${segment.index}`,
    segment,
  }));
}

function textOf(r: unknown): string {
  const res = r as ToolResult | null;
  return (res?.content ?? [])
    .map(c => c.text ?? '')
    .filter(t => t !== '')
    .join('\n');
}

/** Demote a section's own headings one level, so they nest under the arm. */
function nest(text: string): string {
  return text.replace(/^(#{1,5}) /gm, '#$1 ');
}

/** One section's own result in a `format: "json"` call. */
interface JsonSection {
  label: string;
  segment: number;
  rungs: [number, number];
  /** The tool's parsed JSON, or its text when it did not return JSON. */
  result?: unknown;
  error?: string;
  skipped?: string;
}

function parsedOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Wrap a ladder tool's handler so it runs once per section and returns one
 * result with a section per arm (or segment). A section that fails keeps its
 * error in place; the others still print. The result is an error when no
 * section produced an analysis: every runnable section failed, or none had
 * two rungs. With `format: "json"` the result is one JSON object,
 * `{tool, ab, sections: [{label, segment, rungs, result | error | skipped}]}`.
 */
export function withSegmentEach(name: string, inner: Handler): Handler {
  if (!SEGMENT_EACH_TOOLS.has(name)) return inner;
  return async (params: unknown, extra?: unknown) => {
    const sections = eachSections(params);
    if (sections == null) return inner(params, extra);
    const isAb = sections.some(s => !s.label.startsWith('segment '));
    const json = (params as {format?: unknown}).format === 'json';
    const parts: string[] = [
      isAb
        ? `## ${name}: one section per A/B arm`
        : `## ${name}: one section per isolate segment`,
      '',
      isAb
        ? '_run.json records an A/B round, so each arm is analyzed on its own ladder (`segment: "each"`, the default here). Arms are separate isolates: compare their rows, never difference across them. `segment: <n>` runs one arm; `memlab_ab_compare` gives per-cycle rates and a verdict._'
        : '_`segment: "each"`: the page reloaded mid-ladder, so each segment is a separate isolate, analyzed on its own._',
      '',
      `_Segments: ${describeSegments(sections.map(s => s.segment))}._`,
    ];
    const jsonSections: JsonSection[] = [];
    let attempted = 0;
    let failed = 0;
    for (const s of sections) {
      const {segment} = s;
      const js: JsonSection = {
        label: s.label,
        segment: segment.index,
        rungs: [segment.firstRung, segment.lastRung],
      };
      jsonSections.push(js);
      parts.push(
        '',
        `## ${s.label}${isAb ? ` arm (segment ${segment.index})` : ''}: rungs ${segment.firstRung}-${segment.lastRung}, cycles ${segment.cyclesPerRung[0]}-${segment.cyclesPerRung[segment.cyclesPerRung.length - 1]}`,
        '',
      );
      if (segment.paths.length < 2) {
        js.skipped = 'one rung only: nothing to compare';
        parts.push('_One rung only: nothing to compare in this section._');
        continue;
      }
      attempted++;
      try {
        const r = (await inner(
          {...(params as object), segment: segment.index},
          extra,
        )) as ToolResult;
        const text = textOf(r);
        if (r?.isError === true) {
          failed++;
          js.error = text;
        } else {
          js.result = json ? parsedOrText(text) : text;
        }
        parts.push(nest(text));
      } catch (err: unknown) {
        failed++;
        const message = err instanceof Error ? err.message : String(err);
        js.error = message;
        parts.push(`Error: ${message}`);
      }
    }
    const text = json
      ? JSON.stringify({tool: name, ab: isAb, sections: jsonSections}, null, 2)
      : parts.join('\n');
    const result: ToolResult = {content: [{type: 'text', text}]};
    if (failed === attempted) result.isError = true;
    return result;
  };
}

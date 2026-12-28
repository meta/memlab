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
 * `segment: "all"` on a split round is the explicit override of the refusal
 * to read rungs from different V8 isolates as one ladder. It stays allowed,
 * but a spanning analysis must not read as clean: every such call's answer
 * opens with a CAVEATED line, and its `tool_call` record carries the count.
 */

import {scaffoldOn} from './harness-profile.js';
import {loadRunManifest, ladderSegments} from './run-manifest.js';
import {resolveRoundDir} from './round-index.js';

/**
 * Isolates a call's `segment: "all"` spans on a split round, else 0. Only a
 * tool that takes `segment` reads a ladder by segment, so only its call can
 * default to `all`.
 */
export function spannedIsolates(params: unknown, takesSegment = true): number {
  if (params == null || typeof params !== 'object') return 0;
  const p = params as {segment?: unknown; run_dir?: unknown; round?: unknown};
  const segment = takesSegment ? effectiveSegment(p.segment) : p.segment;
  if (segment !== 'all') return 0;
  // The same round references the guardrail resolves: `run_dir`, else `round`.
  const ref = [p.run_dir, p.round].find(
    r => typeof r === 'string' && r !== '',
  ) as string | undefined;
  if (ref == null) return 0;
  try {
    const n = ladderSegments(loadRunManifest(resolveRoundDir(ref))).length;
    return n > 1 ? n : 0;
  } catch {
    // The tool reports a round it cannot read.
    return 0;
  }
}

/** The line a spanning answer opens with. */
/**
 * The segment a ladder call reads: the one asked for, else `all` when the
 * `process_refusals` scaffold is off (`harness-profile.ts`), so a split ladder
 * is read whole under a CAVEATED line instead of refused.
 */
export function effectiveSegment(segment: unknown): unknown {
  if (segment != null) return segment;
  return scaffoldOn('process_refusals') ? undefined : 'all';
}

export function spanningCaveatLine(isolates: number): string {
  return (
    `**CAVEATED — \`segment: "all"\` spans ${isolates} V8 isolates.** The page reloaded mid-run ` +
    '(or each A/B arm started its own ladder), so these rungs are not one heap and no rate or ' +
    'delta below describes a single heap. Pass `segment: <n>` for a reading that can be quoted.'
  );
}

/** The `tool_call` record fields of a spanning call; empty otherwise. */
export function spanningRecordFields(
  isolates: number,
  params?: unknown,
): Record<string, unknown> {
  if (isolates <= 0) return {};
  const asked = (params as {segment?: unknown} | null)?.segment;
  return {
    caveat: 'CAVEATED',
    spans_isolates: isolates,
    // The refusal a profile turned into this caveat, for measuring it.
    ...(params != null && asked == null
      ? {refusal_waived: 'split_ladder'}
      : {}),
  };
}

type TextResult = {
  content?: Array<{type: string; text?: string}>;
  isError?: boolean;
};

/**
 * `result` with the caveat in front of its first text block: as a field of a
 * JSON answer, as a line above a markdown one. Errors are left alone.
 */
export function withSpanningCaveat(result: unknown, isolates: number): unknown {
  const r = result as TextResult;
  if (isolates <= 0 || r?.isError === true || !Array.isArray(r?.content)) {
    return result;
  }
  const first = r.content.find(
    c => c.type === 'text' && typeof c.text === 'string',
  );
  if (first == null || first.text == null) return result;
  const line = spanningCaveatLine(isolates);
  try {
    const json = JSON.parse(first.text) as unknown;
    if (json != null && typeof json === 'object' && !Array.isArray(json)) {
      first.text = JSON.stringify({spanning_caveat: line, ...json});
      return result;
    }
  } catch {
    // Markdown.
  }
  first.text = `${line}\n\n${first.text}`;
  return result;
}

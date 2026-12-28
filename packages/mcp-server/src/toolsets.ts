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
 * Opt-in toolsets: expose a subset of the ~150 tools.
 *
 * Every registered tool costs schema tokens in every session, and most
 * investigations use a few dozen. `MEMLAB_TOOLSETS=core,growth` exposes only
 * those groups (plus the session essentials), `MEMLAB_TOOLSET=analysis` the
 * snapshot-analysis profile; `memlab_tools({enable})` turns
 * more on mid-session, and the client is told the tool list changed. Unset,
 * every tool is exposed as before.
 */

import {scaffoldOn} from './harness-profile.js';
import {runsCode} from './tool-annotations.js';

interface SdkTool {
  enabled: boolean;
  enable(): void;
  disable(): void;
}

/** Always exposed: without them a session cannot start or recover. */
const ALWAYS = new Set([
  'memlab_tools',
  'memlab_load_snapshot',
  'memlab_snapshots',
  'memlab_server_status',
  'memlab_snapshot_header',
  'memlab_job_status',
]);

/**
 * The everyday investigation set: the tools that made up most calls in
 * measured investigations (the first pass, eval, the retainer and cut tools,
 * the coverage check), plus the claim checks they should be making.
 */
export const CORE_TOOLS = new Set([
  'memlab_verdict_table',
  'memlab_sweep',
  'memlab_app_heap',
  'memlab_eval',
  'memlab_eval_across',
  'memlab_retainer_trace',
  'memlab_trace_all',
  'memlab_trace_dominators',
  'memlab_what_if',
  'memlab_residual',
  'memlab_island_doors',
  'memlab_object_shape',
  'memlab_get_value',
  'memlab_get_references',
  'memlab_get_referrers',
  'memlab_closure_inspection',
  'memlab_map_entries',
  'memlab_shape_histogram',
  'memlab_detached_dom',
  'memlab_native_contexts',
  'memlab_collection_diff',
  'memlab_explain_delta',
  'memlab_validate_finding',
  'memlab_counterevidence',
  'memlab_report_lint',
  'memlab_bound_evidence',
  'memlab_growth_check',
  'memlab_coverage_check',
  'memlab_finding_note',
  'memlab_feedback',
]);

/**
 * The snapshot-analysis profile (`MEMLAB_TOOLSET=analysis`): about 25 tools
 * with the session essentials, for a session that reads snapshots and drives
 * no browser or harness. Every registered tool costs schema tokens and, under
 * deferred loading, a search to fetch; the ladder questions are answered by
 * these, and `memlab_tools` lists and enables the rest.
 */
export const ANALYSIS_TOOLS = new Set([
  'memlab_verdict_table',
  'memlab_validate_finding',
  'memlab_counterevidence',
  'memlab_report_lint',
  'memlab_bound_evidence',
  'memlab_sweep',
  'memlab_app_heap',
  'memlab_eval',
  'memlab_eval_across',
  'memlab_retainer_trace',
  'memlab_retainer_summary',
  'memlab_trace_all',
  'memlab_what_if',
  'memlab_residual',
  'memlab_island_doors',
  'memlab_detached_dom',
  'memlab_pending_promises',
  'memlab_retry_loops',
  'memlab_collection_diff',
  'memlab_finding_index',
  'memlab_growth_check',
  'memlab_coverage_check',
  'memlab_feedback',
]);

/**
 * The `lean` harness profile's tools (`harness-profile.ts`): the heap engine
 * as a scriptable library, live capture, the retainer trace, the claim check
 * and lookups, with the session essentials. Every specialist tool stays
 * registered and one `memlab_tools({enable})` call away.
 */
export const LEAN_TOOLS = new Set([
  'memlab_eval',
  'memlab_eval_across',
  'memlab_retainer_trace',
  'memlab_capture',
  'memlab_live_eval',
  'memlab_validate_finding',
  'memlab_finding_index',
  'memlab_finding_note',
  'memlab_start_job',
  'memlab_feedback',
]);

/** Named profiles: a toolset key that stands for a fixed tool list. */
const PROFILES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['core', CORE_TOOLS],
  ['analysis', ANALYSIS_TOOLS],
  ['lean', LEAN_TOOLS],
]);

/** The tools a profile key exposes (besides the always-on ones), or null. */
export function profileTools(key: string): ReadonlySet<string> | null {
  return PROFILES.get(key) ?? null;
}

/** The tools exposed whatever the selection. */
export function alwaysTools(): string[] {
  return [...ALWAYS].sort();
}

function parseSelection(raw: string | undefined): Set<string> | null {
  if (raw == null || raw.trim() === '' || raw.trim() === 'all') return null;
  return new Set(
    raw
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * The selection from `MEMLAB_TOOLSET` (one profile, e.g. `analysis`) and
 * `MEMLAB_TOOLSETS` (a comma list), which select the same way: given both,
 * both apply, so `all` in either exposes every tool. Null = every tool.
 * Neither set and the `specialists` scaffold off (the `lean` harness
 * profile): the `lean` toolset.
 */
export function toolsetSelection(
  env: Record<string, string | undefined>,
): Set<string> | null {
  const keys = [env.MEMLAB_TOOLSETS, env.MEMLAB_TOOLSET].flatMap(v =>
    (v ?? '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  );
  if (keys.length === 0 && !scaffoldOn('specialists', env)) {
    return new Set(['lean']);
  }
  if (keys.length === 0 || keys.includes('all')) return null;
  return parseSelection(keys.join(','));
}

let selected = toolsetSelection(process.env);

/**
 * `MEMLAB_DISABLE_CODE_TOOLS=1` turns off every tool that runs caller-supplied
 * JavaScript, for good: `memlab_tools({enable})` cannot bring them back. They
 * run with the server's privileges, and snapshot contents can steer a model
 * into calling them; the structured query tools cover most of what they are
 * used for.
 */
const codeToolsDisabled = /^(1|true|yes)$/i.test(
  process.env.MEMLAB_DISABLE_CODE_TOOLS ?? '',
);

export function codeToolsAreDisabled(): boolean {
  return codeToolsDisabled;
}
const sdkTools = new Map<
  string,
  {tool: SdkTool; toolsets: string[]; params: string[]}
>();

/** The selected toolset keys, or null when every tool is exposed. */
export function selectedToolsets(): string[] | null {
  return selected == null ? null : [...selected].sort();
}

function wanted(
  name: string,
  toolsets: string[],
  params: string[] = [],
): boolean {
  if (codeToolsDisabled && runsCode(name, params)) return false;
  if (selected == null || ALWAYS.has(name)) return true;
  // One tool enabled by name (`memlab_tools({enable: "memlab_timers"})`).
  if (selected.has(name)) return true;
  for (const [key, tools] of PROFILES) {
    if (selected.has(key) && tools.has(name)) return true;
  }
  return toolsets.some(t => selected?.has(t));
}

/** Remember a registered tool, and hide it if its toolsets are not selected. */
export function trackSdkTool(
  name: string,
  tool: unknown,
  toolsets: string[],
  params: string[] = [],
): void {
  const t = tool as SdkTool | undefined;
  if (t == null || typeof t.disable !== 'function') return;
  sdkTools.set(name, {tool: t, toolsets, params});
  if (!wanted(name, toolsets, params)) t.disable();
}

/** Tool names currently hidden. */
export function hiddenTools(): string[] {
  return [...sdkTools.entries()]
    .filter(([, e]) => !e.tool.enabled)
    .map(([n]) => n)
    .sort();
}

/**
 * Expose more toolsets ("all" exposes everything). Returns the tools that
 * became available; the SDK notifies the client that the list changed.
 */
export function enableToolsets(keys: string[]): string[] {
  const asked = keys.map(k => k.trim().toLowerCase()).filter(Boolean);
  if (asked.includes('all')) {
    selected = null;
  } else if (selected != null) {
    // With every tool already exposed (`selected` null) there is nothing to
    // add, and recording the group would misreport what is exposed.
    for (const k of asked) selected.add(k);
  }
  const toEnable = [...sdkTools.entries()].filter(
    ([name, e]) => !e.tool.enabled && wanted(name, e.toolsets, e.params),
  );
  // `enable()` notifies the client each time; flip the flag directly for all
  // but the last, whose `enable()` then sends one notification for the batch.
  toEnable.forEach(([, e], i) => {
    if (i < toEnable.length - 1) e.tool.enabled = true;
    else e.tool.enable();
  });
  return toEnable.map(([name]) => name).sort();
}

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
 * Wall-clock guardrail for heap analysis.
 *
 * Node.js is single-threaded, so a timer cannot interrupt a synchronous
 * full-heap loop mid-iteration — the guardrail has to be COOPERATIVE: hot loops
 * call `tick()` (cheap, clock checked only every few thousand iterations) and a
 * {@link ScanTimeoutError} is thrown once the budget is exceeded. The per-call
 * wrapper (see guardrail.ts) arms a process-global "active" budget around every
 * tool invocation, and the shared `snapshot.nodes`/`edges.forEach` funnels feed
 * it via {@link tickAnalysis}, so any tool that does a full-heap scan is bounded
 * without per-tool wiring.
 *
 * This module imports nothing so it can be shared by utils, heap-state and the
 * guardrail wrapper without creating an import cycle.
 */

/**
 * Thrown by a budget when a heap walk exceeds its wall-clock limit. Callers
 * either catch it locally to return partial results, or let it bubble to the
 * per-call guardrail which turns it into a clean "analysis stopped" result.
 */
export class ScanTimeoutError extends Error {
  constructor(
    public iterations: number,
    public timeoutMs: number,
  ) {
    super(`Scan exceeded its ${timeoutMs}ms budget after ~${iterations} nodes`);
    this.name = 'ScanTimeoutError';
  }
}

/**
 * Wall-clock budget. Call `tick()` once per iteration; it cheaply checks
 * elapsed time every few thousand iterations and throws {@link ScanTimeoutError}
 * when the budget is exceeded.
 */
export function makeScanBudget(
  timeoutMs: number,
  start = Date.now(),
): {tick: () => void} {
  let i = 0;
  return {
    tick() {
      i++;
      if ((i & 0x3fff) === 0 && Date.now() - start > timeoutMs) {
        throw new ScanTimeoutError(i, timeoutMs);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Process-global "active" budget for the current tool call.
// ---------------------------------------------------------------------------

const DEFAULT_ANALYSIS_TIMEOUT_MS = 90_000;

let activeBudget: {tick: () => void} | null = null;
let activeStart = 0;
let activeTimeoutMs = 0;
// The budget came from the default, so a walked snapshot may widen it.
let activeIsDefault = false;

/** Default budget per node of the active snapshot: 90 s covers ~10M nodes. */
const DEFAULT_TIMEOUT_MS_PER_NODE = 0.009;

/**
 * Resolve the analysis timeout in ms: an explicit per-call override wins, then
 * the MEMLAB_ANALYSIS_TIMEOUT_MS env var, then the default: 90 s, or 9 µs per
 * node of the active snapshot when that is larger. A value <= 0 disables the
 * guardrail (returns 0 → never trips).
 */
export function getAnalysisTimeoutMs(
  override?: number | null,
  activeNodeCount = 0,
): number {
  if (override != null && Number.isFinite(override)) {
    return override > 0 ? override : 0;
  }
  const env = Number(process.env.MEMLAB_ANALYSIS_TIMEOUT_MS);
  if (Number.isFinite(env)) {
    return env > 0 ? env : 0;
  }
  return Math.max(
    DEFAULT_ANALYSIS_TIMEOUT_MS,
    Math.ceil(activeNodeCount * DEFAULT_TIMEOUT_MS_PER_NODE),
  );
}

/**
 * Arm the global budget for one tool call. `timeoutMs <= 0` disables it.
 * `isDefault`: no `timeout_ms` was passed, so {@link scaleBudgetToHeap} may
 * widen it.
 */
export function beginAnalysisBudget(
  timeoutMs: number,
  isDefault = false,
): void {
  activeStart = Date.now();
  activeTimeoutMs = timeoutMs;
  activeBudget = timeoutMs > 0 ? makeScanBudget(timeoutMs) : null;
  activeIsDefault = isDefault && timeoutMs > 0;
}

/**
 * Widen a default budget to the one a snapshot of `nodeCount` nodes gets.
 * The default is sized from the active snapshot; a call that walks another
 * one (a per-call `snapshot`, a ladder rung) calls this once it has it. An
 * explicit `timeout_ms`, MEMLAB_ANALYSIS_TIMEOUT_MS or a tool's own re-arm
 * is never changed. The clock keeps running from the start of the call.
 */
export function scaleBudgetToHeap(nodeCount: number): void {
  if (!activeIsDefault) return;
  const want = getAnalysisTimeoutMs(undefined, nodeCount);
  if (want <= activeTimeoutMs) return;
  activeTimeoutMs = want;
  activeBudget = makeScanBudget(want, activeStart);
}

/** Disarm the global budget at the end of a tool call. */
export function endAnalysisBudget(): void {
  activeBudget = null;
  activeTimeoutMs = 0;
  activeIsDefault = false;
}

/**
 * Cooperative checkpoint for high-iteration loops (e.g. full-heap scans). Cheap
 * no-op when no budget is armed; the clock is only sampled every few thousand
 * calls, so this is meant for loops that run millions of times. For loops with
 * few iterations but expensive bodies (e.g. per-class dominator aggregation),
 * use {@link checkAnalysisDeadline} instead.
 */
export function tickAnalysis(): void {
  activeBudget?.tick();
}

/**
 * Unconditional deadline check (samples the clock every call). Use in loops
 * with a small iteration count but an expensive body, where the sampled
 * {@link tickAnalysis} would not check often enough to be effective.
 */
export function checkAnalysisDeadline(): void {
  if (activeTimeoutMs > 0 && Date.now() - activeStart > activeTimeoutMs) {
    throw new ScanTimeoutError(-1, activeTimeoutMs);
  }
}

/** Wall-clock ms elapsed in the current tool call (0 if none armed). */
export function activeElapsedMs(): number {
  return activeStart ? Date.now() - activeStart : 0;
}

/** The timeout the active budget was armed with (0 if disabled/none). */
export function activeTimeoutMs_(): number {
  return activeTimeoutMs;
}

/**
 * `vm` run options for a `timeout_ms`: 0 (or less) means no limit, as it does
 * for the scan budget. Passed through as `{timeout: 0}`, `vm` threw
 * "options.timeout out of range" before running anything.
 */
export function scriptTimeoutOption(timeoutMs: number | null | undefined): {
  timeout?: number;
} {
  // A positive fraction is the shortest limit, not none.
  return timeoutMs != null && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? {timeout: Math.max(1, Math.floor(timeoutMs))}
    : {};
}

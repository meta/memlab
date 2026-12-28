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
import {z} from 'zod';
import {scaffoldOn} from './harness-profile.js';
import {findResidentByPath} from './heap-state.js';
import {loadRunManifest} from './run-manifest.js';
import {resolveRungSelectors, type RungSelector} from './rung-select.js';
import {resolveLadderPaths} from './tools/ladder.js';

/**
 * Ladder tools that parse rung files, and so can run past the client's
 * foreground limit (~120 s). A call past it is moved to the background by the
 * client, and its result arrives later as a notification the agent cannot
 * chain on; as a job it can be collected with `memlab_job_status`.
 */
export const AUTO_JOB_TOOLS = new Set([
  'memlab_ladder_probe',
  'memlab_ab_compare',
  'memlab_eval_across',
  'memlab_pending_promises',
  'memlab_leak_report',
  'memlab_settle_check',
  'memlab_collection_diff',
  'memlab_replicate',
  'memlab_shape_census_diff',
  'memlab_sequence_analysis',
  'memlab_model_duplicates',
  'memlab_retained_errors',
  'memlab_native_pin_cost',
  'memlab_rendered_text_audit',
  'memlab_eval',
  'memlab_detached_dom',
  'memlab_growth_atlas',
  'memlab_verdict_table',
  'memlab_validate_finding',
  'memlab_counterevidence',
  'memlab_report_lint',
  'memlab_retry_loops',
]);

/** Parse plus a first pass, per MB of snapshot file not already in memory. */
const MS_PER_MB = 55;

/**
 * Whole-heap scan per node of a rung ALREADY in memory, for the tools whose
 * every rung costs a full scan. A cached rung used to be priced at 0, so a
 * call over cached rungs never went to the background and ran out of the
 * foreground budget instead: `memlab_collection_diff` over four cached rungs
 * of a large web app (5-6M nodes each) stopped after ~56M scanned nodes in 90
 * s. Measured at 3.9 µs per node on an idle host; priced at 5 µs for a busy
 * one.
 */
export const SCAN_MS_PER_NODE: Readonly<Record<string, number>> = {
  memlab_collection_diff: 0.005,
  // Collections, detached DOM, listeners and promise chains: four scans.
  memlab_verdict_table: 0.02,
  // The leak gate reads the same censuses (cached after a verdict table).
  memlab_validate_finding: 0.02,
  memlab_counterevidence: 0.02,
  memlab_report_lint: 0.02,
};

export function autoJobThresholdMs(): number {
  const raw = process.env.MEMLAB_AUTO_JOB_MS;
  const n = raw == null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 90_000;
}

export function backgroundParam() {
  return z
    .boolean()
    .optional()
    .describe(
      'Default: run as a background job when the rungs left to parse predict more than 90 s, and return a job id at once (collect with `memlab_job_status({job_id, wait_s: 90})`). `false` always runs in the foreground; `true` always starts a job.',
    );
}

/**
 * `wait_s` on the tools that can become background jobs: the caller's own
 * bound on how long the call may block, so a job that finishes in time is
 * answered inline instead of by a second, polling call.
 */
export function waitParam(maxSeconds: number) {
  return z
    .number()
    .min(0)
    .max(maxSeconds)
    .optional()
    .describe(
      `Seconds you are willing to wait (up to ${maxSeconds}) when this call runs as a background job: a job that finishes within them is answered here with its full result, else you get its job id. Unset, a job returns its id at once.`,
    );
}

export interface RungEstimate {
  ms: number;
  toParse: number;
  cached: number;
  /** The part of `ms` that scans cached rungs. */
  scanMs: number;
}

function sizeMB(p: string): number | null {
  // A gzipped rung (pruned, or passed as `.gz`) parses at ~4x its size.
  const mb = (f: string, gz: boolean) =>
    (fs.statSync(f).size * (gz ? 4 : 1)) / (1024 * 1024);
  try {
    return mb(p, p.endsWith('.gz'));
  } catch {
    try {
      return mb(`${p}.gz`, true);
    } catch {
      return null;
    }
  }
}

/**
 * The rung files a call will read, from its `paths`, `run_dir` (or
 * `control_run_dir` and `fix_run_dir`) or `snapshot`.
 */
export function rungFilesOf(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  const paths = params.paths;
  if (Array.isArray(paths) && paths.every(p => typeof p === 'string')) {
    try {
      out.push(...resolveLadderPaths(paths as string[]).paths);
    } catch {
      out.push(...(paths as string[]));
    }
  }
  const runDir = params.run_dir;
  if (typeof runDir === 'string' && runDir !== '' && out.length === 0) {
    try {
      const rungs = params.rungs;
      const includeSettle = params.include_settle === true;
      if ((Array.isArray(rungs) && rungs.length > 0) || includeSettle) {
        // include_settle reads every settle rung (each A/B arm's), as the tool does.
        out.push(
          ...resolveRungSelectors(
            runDir,
            Array.isArray(rungs) ? (rungs as RungSelector[]) : null,
            {includeSettle},
          ),
        );
      } else {
        const m = loadRunManifest(runDir);
        out.push(...m.paths);
        if (m.settleRungPath != null) out.push(m.settleRungPath);
      }
    } catch {
      // The tool reports a bad run_dir itself.
    }
  }
  for (const key of ['control_run_dir', 'fix_run_dir']) {
    const dir = params[key];
    if (typeof dir !== 'string' || dir === '' || params.run_dir != null) {
      continue;
    }
    try {
      out.push(...loadRunManifest(dir).paths);
    } catch {
      // The tool reports a bad run directory itself.
    }
  }
  const snap = params.snapshot;
  if (typeof snap === 'string' && /\.heapsnapshot(\.gz)?$/.test(snap)) {
    out.push(snap);
  }
  return out;
}

/**
 * Per tool, whether a rung's scan result is already cached (and so costs no
 * parse or scan) for a call with these params: a cache the call's params
 * bypass must answer false. Registered by the tool that owns the cache.
 */
type ScanCached = (file: string, params: Record<string, unknown>) => boolean;
const scanCached = new Map<string, ScanCached>();

export function registerScanCache(name: string, cached: ScanCached): void {
  scanCached.set(name, cached);
}

export function estimateRungReads(
  files: readonly string[],
  scanMsPerNode = 0,
  isCached: ((file: string) => boolean) | null = null,
): RungEstimate {
  let ms = 0;
  let toParse = 0;
  let cached = 0;
  let scanMs = 0;
  for (const f of new Set(files)) {
    const resident = findResidentByPath(f);
    // A rung whose scan result is cached needs neither a parse nor a scan.
    if (resident == null && isCached?.(f) === true) {
      cached++;
      continue;
    }
    if (resident != null) {
      cached++;
      if (isCached == null || !isCached(resident.filePath)) {
        scanMs += resident.nodeCount * scanMsPerNode;
      }
      continue;
    }
    const mb = sizeMB(f);
    if (mb == null) continue;
    toParse++;
    ms += mb * MS_PER_MB;
  }
  return {
    ms: Math.round(ms + scanMs),
    toParse,
    cached,
    scanMs: Math.round(scanMs),
  };
}

/**
 * The estimate when `name` should run as a job for these params, else null.
 * An explicit `background` (or a tool's own `async`) decides outright.
 */
export function shouldAutoJob(
  name: string,
  params: unknown,
): RungEstimate | null {
  if (!AUTO_JOB_TOOLS.has(name)) return null;
  if (params == null || typeof params !== 'object') return null;
  const p = params as Record<string, unknown>;
  if (p.background === false || p.async === false) return null;
  // A tool with its own `async` starts its own job.
  if (p.async === true) return null;
  // The `job_polling` scaffold off (`harness-profile.ts`): a job only when the
  // caller asks for one or sets how long it will wait.
  if (p.background !== true && p.wait_s == null && !scaffoldOn('job_polling')) {
    return null;
  }
  const cached = scanCached.get(name);
  const est = estimateRungReads(
    rungFilesOf(p),
    SCAN_MS_PER_NODE[name] ?? 0,
    cached != null ? f => cached(f, p) : null,
  );
  if (p.background === true) return est;
  const threshold = autoJobThresholdMs();
  return threshold > 0 && est.ms > threshold ? est : null;
}

/** True when a tool's `background` parameter defaults to true. */
export function backgroundByDefault(param: unknown): boolean {
  const def = (param as {_def?: {defaultValue?: unknown}} | null)?._def;
  const value =
    typeof def?.defaultValue === 'function'
      ? (def.defaultValue as () => unknown)()
      : def?.defaultValue;
  return value === true;
}

export function autoJobReply(
  name: string,
  jobId: string,
  est: RungEstimate,
  forced: boolean,
  byDefault = false,
): string {
  const eta = Math.max(1, Math.round(est.ms / 1000));
  return [
    `Started \`${name}\` as background job \`${jobId}\`` +
      (forced
        ? byDefault
          ? ': this tool runs as a job by default.'
          : ' (`background: true`).'
        : `: ${est.toParse} rung(s) to parse${est.cached > 0 ? `, ${est.cached} cached${est.scanMs > 0 ? ` (~${Math.max(1, Math.round(est.scanMs / 1000))} s to scan)` : ''}` : ''}, predicted ~${eta} s, over the ${Math.round(autoJobThresholdMs() / 1000)} s foreground budget.`),
    '',
    `Collect it with \`memlab_job_status({job_id: "${jobId}", wait_s: 90})\`, which returns as soon as it finishes (while it runs, one \`{state, pct, eta_s}\` line). Pass \`background: false\` to run in the foreground instead.`,
    '',
    "_The job runs in this server's process: while it parses or scans, every other call to this server waits, including ones that read no snapshot; a call that waited says so._",
  ].join('\n');
}

/** The reply to a call already running as a background job. */
export function attachedJobReply(
  name: string,
  jobId: string,
  startedAt: number,
): string {
  const ago = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  return [
    `\`${name}\` with these arguments is already running as background job \`${jobId}\` (started ${ago} s ago); no second job was started.`,
    '',
    `Collect it with \`memlab_job_status({job_id: "${jobId}", wait_s: 90})\`.`,
  ].join('\n');
}

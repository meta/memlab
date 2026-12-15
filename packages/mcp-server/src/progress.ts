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
 * Phase-level progress reporting for long, single-call operations.
 *
 * Why this exists: loading a large snapshot emits NOTHING for its whole
 * duration, so a caller cannot distinguish "working" from "hung" and starts
 * killing sessions that were about to succeed. MCP already has a progress
 * channel; the server simply never used it.
 *
 * Two deliveries, because neither alone covers the callers:
 *  - `notifications/progress` when the client supplied a `progressToken` (an
 *    MCP host that renders progress);
 *  - a stderr line, always, since the plugin's `start.sh` and the fallback CLI
 *    both surface stderr and neither speaks the progress channel.
 *
 * IMPORTANT — what this cannot do: memlab's parse and dominator passes are
 * synchronous blocks that never yield to the event loop, so no update can be
 * emitted *during* a phase. Progress is therefore reported at phase BOUNDARIES,
 * and a phase that is about to block says so. That is still the information the
 * caller needs ("it is in the dominator pass, which is expected to be silent"),
 * but it is not a live percentage and must not be presented as one.
 *
 * The file read before a parse's graph build does yield, and so do parallel
 * sidecar builds in worker threads: `withHeartbeat` notes every
 * `MEMLAB_PROGRESS_HEARTBEAT_MS` (default 10 s) that such work is still
 * running, so a slow parse of a large snapshot is visibly alive.
 */

import {AsyncLocalStorage} from 'node:async_hooks';
import fs from 'fs';
import path from 'path';

interface ProgressCapableExtra {
  _meta?: {progressToken?: string | number};
  sendNotification?: (notification: {
    method: 'notifications/progress';
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
}

export interface ProgressReporter {
  /**
   * Report entry into a phase. `step` is 1-based and `total` is the expected
   * number of phases, so a host can render a determinate bar.
   */
  phase(step: number, total: number, message: string): void;
  /**
   * An event with no known total — "loading rung 3" from code that does not
   * know how many rungs its caller will ask for.
   */
  note?(message: string): void;
  /**
   * Name the stage the work is in (`fetch`, `parse + dominator pass`), for a
   * job status poll; no step count, so a job's percent stays time-based.
   */
  stage?(label: string): void;
  /**
   * The work's predicted time left from now, once it is known (after a
   * fetch); a job adds the time it has already run.
   */
  predict?(ms: number): void;
}

const NOOP: ProgressReporter = {
  phase: () => {
    // No progress channel and no stderr labelling to do for a caller that
    // supplied no `extra` (in-process dispatch); reporting is simply off.
  },
};

/**
 * The reporter for the tool call currently executing, set by the guardrail
 * wrapper every tool goes through. Lets shared code — the rung loader most of
 * all — report progress for every ladder tool without each tool threading a
 * reporter through: only two ladder tools reported anything, and the rest
 * went silent for minutes until the client backgrounded them.
 */
const active = new AsyncLocalStorage<ProgressReporter>();

export function runWithProgress<T>(
  reporter: ProgressReporter,
  fn: () => Promise<T>,
): Promise<T> {
  return active.run(reporter, fn);
}

/** The current call's reporter; a no-op outside a tool call. */
export function currentProgress(): ProgressReporter {
  return active.getStore() ?? NOOP;
}

/**
 * Build a reporter from a tool handler's `extra` argument.
 *
 * Tolerates a missing or empty `extra`: tools dispatched in-process by
 * `memlab_batch` are called with `{}`, and a reporter that threw there would
 * turn a progress nicety into a batch-wide failure.
 */
export function makeProgressReporter(
  extra: unknown,
  label: string,
): ProgressReporter {
  if (extra == null || typeof extra !== 'object') return NOOP;
  const e = extra as ProgressCapableExtra;
  const token = e._meta?.progressToken;
  const send =
    typeof e.sendNotification === 'function' ? e.sendNotification : null;

  let notes = 0;
  return {
    note(message: string): void {
      notes++;
      process.stderr.write(`[${label}] ${message}\n`);
      if (send == null || token == null) return;
      void send({
        method: 'notifications/progress',
        params: {progressToken: token, progress: notes, message},
      }).catch(() => {
        // Same as phase(): a notification is never worth failing the call.
      });
    },
    phase(step: number, total: number, message: string): void {
      process.stderr.write(`[${label} ${step}/${total}] ${message}\n`);
      if (send == null || token == null) return;
      // Fire-and-forget: a client that cannot accept the notification must not
      // fail the operation the notification is about.
      void send({
        method: 'notifications/progress',
        params: {progressToken: token, progress: step, total, message},
      }).catch(() => {
        // Swallowed on purpose: a client that rejects the notification must not
        // fail the operation the notification is merely describing.
      });
    },
  };
}

const DEFAULT_HEARTBEAT_MS = 10_000;

/** `MEMLAB_PROGRESS_HEARTBEAT_MS`; 0 turns heartbeats off. */
function heartbeatMs(): number {
  const raw = process.env.MEMLAB_PROGRESS_HEARTBEAT_MS;
  const ms = raw == null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_HEARTBEAT_MS;
}

/**
 * Run `fn`, and while it runs note `describe(elapsed seconds)` on the current
 * call's reporter every heartbeat interval. A heartbeat fires only while the
 * event loop is free: during a file read or while workers run, not inside a
 * synchronous graph build.
 */
export async function withHeartbeat<T>(
  describe: (elapsedS: number) => string,
  fn: () => Promise<T>,
): Promise<T> {
  const progress = currentProgress();
  const every = heartbeatMs();
  if (progress.note == null || every <= 0) return fn();
  const started = Date.now();
  const timer = setInterval(
    () => progress.note?.(describe(Math.round((Date.now() - started) / 1000))),
    every,
  );
  timer.unref();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

/** `withHeartbeat` for parsing the snapshot in `file`, naming it and its size. */
export function withParseHeartbeat<T>(
  file: string,
  fn: () => Promise<T>,
): Promise<T> {
  let mb = '?';
  try {
    mb = String(Math.round(fs.statSync(file).size / 1048576));
  } catch {
    // An unreadable file fails in `fn`, which says why.
  }
  const name = path.basename(file);
  return withHeartbeat(
    s => `still parsing ${name} (${mb} MB): ${s}s so far`,
    fn,
  );
}

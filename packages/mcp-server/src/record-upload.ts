/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {spawn} from 'child_process';

/**
 * Runs the wrapper's upload command for session records after a report-type
 * record is written, so rounds reach wherever the wrapper sends them without
 * depending on a hook of the client.
 *
 * Off unless `MEMLAB_RECORD_UPLOAD_CMD` names a shell command, and off with
 * `MEMLAB_UPLOAD_RUNS=0`. Runs are debounced (`MEMLAB_RECORD_UPLOAD_DEBOUNCE_MS`,
 * default 30 s, and at most 5 windows after the first pending report so a
 * steady stream of reports still uploads), one at a time, detached from the
 * server. A run that exits
 * non-zero is retried after each delay of `MEMLAB_RECORD_UPLOAD_BACKOFF_MS`
 * (comma-separated, default 1, 5 and 15 minutes), then left until the next
 * record. An upload still owed or in flight when the server exits (SIGTERM,
 * SIGINT, stdin closed, or an empty event loop) is attempted once more,
 * detached.
 */

const DEFAULT_DEBOUNCE_MS = 30_000;
const DEFAULT_BACKOFF_MS = [60_000, 300_000, 900_000];

export interface RecordUploadState {
  command: string;
  runs: number;
  running: boolean;
  last: {at: number; exit: number | null; error: string | null} | null;
  /** Retries already made after the last failure. */
  retries: number;
  /** When the next run is due, while one is scheduled. */
  next_at: number | null;
  /** Gave up after the last retry; the next record schedules again. */
  gave_up: boolean;
}

let timer: NodeJS.Timeout | null = null;
let nextAt: number | null = null;
let running = false;
let rerun = false;
let runs = 0;
let retries = 0;
let gaveUp = false;
let last: RecordUploadState['last'] = null;
let shutdownInstalled = false;
let finalSent = false;
/** When the first report still waiting on the debounce was written. */
let pendingSince: number | null = null;
let current: ReturnType<typeof spawn> | null = null;

/** The configured command, or null when uploads are off. */
export function recordUploadCommand(): string | null {
  if (process.env.MEMLAB_UPLOAD_RUNS === '0') return null;
  const cmd = process.env.MEMLAB_RECORD_UPLOAD_CMD;
  return cmd != null && cmd.trim() !== '' ? cmd : null;
}

function debounceMs(): number {
  const n = Number(process.env.MEMLAB_RECORD_UPLOAD_DEBOUNCE_MS);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DEBOUNCE_MS;
}

function backoffMs(): number[] {
  const raw = process.env.MEMLAB_RECORD_UPLOAD_BACKOFF_MS;
  if (raw == null || raw.trim() === '') return DEFAULT_BACKOFF_MS;
  const list = raw.split(',').map(s => Number(s.trim()));
  return list.every(n => Number.isFinite(n) && n >= 0)
    ? list
    : DEFAULT_BACKOFF_MS;
}

function arm(delay: number): void {
  if (timer != null) clearTimeout(timer);
  nextAt = Date.now() + delay;
  timer = setTimeout(fire, delay);
  // A pending upload never keeps the server alive; the exit hook sends it.
  timer.unref();
}

function launch(cmd: string): ReturnType<typeof spawn> | null {
  try {
    const child = spawn('sh', ['-c', cmd], {detached: true, stdio: 'ignore'});
    child.unref();
    return child;
  } catch (err) {
    last = {
      at: Date.now(),
      exit: null,
      error: err instanceof Error ? err.message : String(err),
    };
    return null;
  }
}

/** The longest a report waits while newer ones keep re-arming the debounce. */
function maxWaitMs(): number {
  return 5 * debounceMs();
}

function fire(): void {
  timer = null;
  pendingSince = null;
  nextAt = null;
  const cmd = recordUploadCommand();
  if (cmd == null) return;
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  runs++;
  const child = launch(cmd);
  if (child == null) {
    running = false;
    failed();
    return;
  }
  current = child;
  let settled = false;
  const done = (exit: number | null, error: string | null): void => {
    if (settled) return;
    settled = true;
    running = false;
    current = null;
    last = {at: Date.now(), exit, error};
    if (exit === 0 && error == null) {
      retries = 0;
      gaveUp = false;
      if (rerun) {
        rerun = false;
        arm(debounceMs());
      }
      return;
    }
    failed();
  };
  child.once('error', err => done(null, err.message));
  child.once('exit', (code, signal) =>
    done(code, signal != null ? `killed by ${signal}` : null),
  );
}

function failed(): void {
  const delays = backoffMs();
  if (rerun) {
    // A newer record is waiting: send it on the normal schedule.
    rerun = false;
    retries = 0;
    arm(debounceMs());
  } else if (retries < delays.length) {
    arm(delays[retries++]);
  } else {
    gaveUp = true;
  }
}

/**
 * Whether an upload is scheduled, waiting on a retry, or in flight: a run in
 * flight may still fail after the server is gone, with no one to retry it,
 * so shutdown queues one more run after it.
 */
function owed(): boolean {
  return timer != null || rerun || running;
}

function finalAttempt(): void {
  if (finalSent || !owed()) return;
  const cmd = recordUploadCommand();
  if (cmd == null) return;
  finalSent = true;
  if (timer != null) clearTimeout(timer);
  timer = null;
  nextAt = null;
  pendingSince = null;
  rerun = false;
  runs++;
  // One run at a time: after the one in flight, not beside it.
  const pid = running ? current?.pid : undefined;
  const child = launch(
    pid != null
      ? `while kill -0 ${pid} 2>/dev/null; do sleep 1; done; ${cmd}`
      : cmd,
  );
  // An asynchronous spawn failure must not turn a clean exit into a crash.
  child?.once('error', err => {
    last = {at: Date.now(), exit: null, error: err.message};
  });
}

function installShutdown(): void {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      finalAttempt();
      // Keep the default behaviour of a signal nobody else handles.
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
    });
  }
  process.once('beforeExit', finalAttempt);
  process.stdin.once('end', finalAttempt);
}

/**
 * Schedule an upload after a report-type record. Does nothing when no
 * command is configured.
 */
export function scheduleRecordUpload(): void {
  if (recordUploadCommand() == null) return;
  installShutdown();
  finalSent = false;
  retries = 0;
  gaveUp = false;
  if (running) {
    rerun = true;
    return;
  }
  const now = Date.now();
  if (timer == null || pendingSince == null) pendingSince = now;
  arm(Math.max(0, Math.min(debounceMs(), pendingSince + maxWaitMs() - now)));
}

export function recordUploadState(): RecordUploadState | null {
  const command = recordUploadCommand();
  if (command == null) return null;
  return {
    command,
    runs,
    running,
    last,
    retries,
    next_at: nextAt,
    gave_up: gaveUp,
  };
}

function inMinutes(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`;
}

/** One line for `memlab_server_status`, or null when no command is set. */
export function recordUploadLine(
  state: RecordUploadState | null = recordUploadState(),
  now: number = Date.now(),
): string | null {
  if (state == null) return null;
  const parts: string[] = [];
  if (state.last == null) {
    parts.push(state.running ? 'running' : 'not run yet in this process');
  } else {
    const how =
      state.last.error != null
        ? `failed: ${state.last.error}`
        : state.last.exit === 0
          ? 'exit 0'
          : `exit ${state.last.exit}`;
    parts.push(
      `${state.runs} run(s), last ${inMinutes(now - state.last.at)} ago (${how})`,
    );
    if (state.running) parts.push('running now');
  }
  if (state.next_at != null) {
    parts.push(
      state.retries > 0
        ? `retry ${state.retries} in ${inMinutes(state.next_at - now)}`
        : `next run in ${inMinutes(state.next_at - now)}`,
    );
  }
  if (state.gave_up) {
    parts.push('gave up after the last retry; the next report tries again');
  }
  return parts.join('; ');
}

/** For tests: forget all state and cancel a pending run. */
export function resetRecordUploadForTests(): void {
  if (timer != null) clearTimeout(timer);
  timer = null;
  nextAt = null;
  running = false;
  rerun = false;
  pendingSince = null;
  current = null;
  runs = 0;
  retries = 0;
  gaveUp = false;
  last = null;
  finalSent = false;
}

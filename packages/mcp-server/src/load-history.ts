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
 * Per snapshot file name, what its full loads did on this host: the
 * old-space limit each ran under, and whether the server died in the middle.
 *
 * A load that kills the server cannot report it. So a load writes an
 * in-progress mark before its parse, clears it when it ends, and a mark left
 * by a process that is gone is read, later, as a crash. A server stopped
 * mid-load (SIGTERM, SIGINT, SIGHUP or a clean exit) clears its mark first:
 * it did not crash. Kept in
 * `load-history.json` under MEMLAB_STATE_DIR so a restarted server, or the
 * next session, can say "this file crashed a server with a 16 GB limit"
 * before the same load is tried again.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import {withFileLockSync} from './judge-ledger.js';

export interface LoadCrash {
  at: string;
  /** The old-space limit of the server that died, in MB. */
  oldSpaceMb: number;
  /** `crash`: the process died; `oom`: the loader caught an out-of-memory. */
  kind: 'crash' | 'oom';
}

export interface LoadEntry {
  loads: number;
  lastOk?: {at: string; oldSpaceMb: number; seconds: number};
  crashes: LoadCrash[];
  inProgress?: {pid: number; at: string; oldSpaceMb: number};
}

type History = Record<string, LoadEntry>;

const MAX_FILES = 500;
const MAX_CRASHES = 5;

function historyFile(): string {
  const dir =
    process.env.MEMLAB_STATE_DIR ?? path.join(os.homedir(), '.memlab');
  return path.join(dir, 'load-history.json');
}

function read(): History {
  try {
    const raw = JSON.parse(fs.readFileSync(historyFile(), 'utf8'));
    return raw != null && typeof raw === 'object' ? (raw as History) : {};
  } catch {
    return {};
  }
}

function write(h: History): void {
  const file = historyFile();
  try {
    const names = Object.keys(h);
    if (names.length > MAX_FILES) {
      const byAge = names.sort((a, b) =>
        lastAt(h[a]).localeCompare(lastAt(h[b])),
      );
      for (const n of byAge.slice(0, names.length - MAX_FILES)) delete h[n];
    }
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(h), {mode: 0o600});
    fs.renameSync(tmp, file);
  } catch {
    // A history that cannot be written must never fail the load it records.
  }
}

/**
 * Read, change and write the history under a cross-process lock: several
 * servers on one host share the file, and an unlocked write-back of a stale
 * read drops another server's in-progress mark, the one a crash leaves.
 * Unlocked when the lock cannot be had (a history must never fail a load).
 */
function update(change: (h: History) => boolean): History {
  let out: History = {};
  const run = (): void => {
    out = read();
    if (change(out)) write(out);
  };
  let locked = false;
  try {
    locked = withFileLockSync(historyFile(), run);
  } catch {
    locked = false;
  }
  if (!locked) run();
  return out;
}

function lastAt(e: LoadEntry): string {
  return (
    e.inProgress?.at ??
    e.lastOk?.at ??
    e.crashes[e.crashes.length - 1]?.at ??
    ''
  );
}

function alive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, under another user.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Marks left by a process that is gone become crashes. */
function reap(h: History): boolean {
  let changed = false;
  for (const e of Object.values(h)) {
    const p = e.inProgress;
    if (p == null || alive(p.pid)) continue;
    e.crashes = [
      ...e.crashes,
      {at: p.at, oldSpaceMb: p.oldSpaceMb, kind: 'crash' as const},
    ].slice(-MAX_CRASHES);
    delete e.inProgress;
    changed = true;
  }
  return changed;
}

function current(): History {
  const h = read();
  // Locked only when there is a mark to turn into a crash.
  return reap(h) ? update(reap) : h;
}

const entry = (h: History, name: string): LoadEntry =>
  (h[name] ??= {loads: 0, crashes: []});

const STOP_SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
let disarmStop: (() => void) | null = null;
const heldMarks = new Set<string>();

function clearOwnMarks(): void {
  update(h => {
    let changed = false;
    for (const e of Object.values(h)) {
      if (e.inProgress?.pid === process.pid) {
        delete e.inProgress;
        changed = true;
      }
    }
    return changed;
  });
}

/**
 * While a mark is held, a stop signal or a clean exit clears it. The signal
 * is raised again once its handler is gone, so the process still stops the
 * way it would have. An exit with an error code keeps the mark.
 */
function armStop(): void {
  if (disarmStop != null) return;
  const onSignal = (signal: NodeJS.Signals): void => {
    clearOwnMarks();
    disarmStop?.();
    process.kill(process.pid, signal);
  };
  const onExit = (code: number): void => {
    if (code === 0) clearOwnMarks();
  };
  for (const s of STOP_SIGNALS) process.on(s, onSignal);
  process.on('exit', onExit);
  disarmStop = () => {
    for (const s of STOP_SIGNALS) process.off(s, onSignal);
    process.off('exit', onExit);
    disarmStop = null;
  };
}

/** Before a full parse of `name` starts. */
export function beginLoad(name: string, oldSpaceMb: number): void {
  heldMarks.add(name);
  armStop();
  update(h => {
    reap(h);
    entry(h, name).inProgress = {
      pid: process.pid,
      at: new Date().toISOString(),
      oldSpaceMb,
    };
    return true;
  });
}

/** When that load ends: `ok`, `oom` (caught), or `aborted` (any other end). */
export function endLoad(
  name: string,
  outcome: 'ok' | 'oom' | 'aborted',
  seconds = 0,
): void {
  heldMarks.delete(name);
  if (heldMarks.size === 0) disarmStop?.();
  update(h => {
    const e = h[name];
    if (e?.inProgress == null || e.inProgress.pid !== process.pid) {
      return false;
    }
    const {oldSpaceMb, at} = e.inProgress;
    delete e.inProgress;
    if (outcome === 'ok') {
      e.loads++;
      e.lastOk = {at: new Date().toISOString(), oldSpaceMb, seconds};
    } else if (outcome === 'oom') {
      e.crashes = [...e.crashes, {at, oldSpaceMb, kind: 'oom' as const}].slice(
        -MAX_CRASHES,
      );
    }
    return true;
  });
}

export function loadHistoryOf(name: string): LoadEntry | null {
  return current()[name] ?? null;
}

/** Files whose load crashed a server or ran out of memory, newest first. */
export function crashedFiles(): Array<[string, LoadEntry]> {
  return Object.entries(current())
    .filter(([, e]) => e.crashes.length > 0)
    .sort((a, b) => lastAt(b[1]).localeCompare(lastAt(a[1])));
}

export function loadHistoryCount(): number {
  return Object.keys(current()).length;
}

/**
 * The warning `memlab_snapshot_header` prints for a file that crashed a
 * server before, comparing that server's limit with this one's. Null when it
 * never did.
 */
export function crashWarning(
  name: string,
  oldSpaceMbNow: number,
): string | null {
  const e = loadHistoryOf(name);
  if (e == null || e.crashes.length === 0) return null;
  const last = e.crashes[e.crashes.length - 1];
  const kinds = e.crashes.filter(c => c.kind === 'crash').length;
  const ooms = e.crashes.length - kinds;
  const what = [
    kinds > 0 ? `crashed a memlab server ${kinds} time(s) during its load` : '',
    ooms > 0 ? `ran out of memory ${ooms} time(s) while loading` : '',
  ]
    .filter(Boolean)
    .join(' and ');
  const limit =
    oldSpaceMbNow <= 0 || last.oldSpaceMb <= 0
      ? ''
      : oldSpaceMbNow > last.oldSpaceMb
        ? ` The old-space limit is now ~${oldSpaceMbNow} MB, up from ~${last.oldSpaceMb} MB then.`
        : ` The old-space limit is ~${oldSpaceMbNow} MB, not higher than the ~${last.oldSpaceMb} MB it had then, so the same load is likely to fail again: use \`light: true\` or a server with a larger limit.`;
  const ok =
    e.lastOk != null
      ? ` It last loaded fine on ${e.lastOk.at.slice(0, 10)} under ~${e.lastOk.oldSpaceMb} MB.`
      : '';
  return `⚠ This file ${what} on this host (last on ${last.at.slice(0, 10)}, old-space limit ~${last.oldSpaceMb} MB).${limit}${ok}`;
}

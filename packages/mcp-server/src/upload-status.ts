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
import path from 'path';
import {fileURLToPath} from 'url';

/**
 * The outcome of the last upload of session records, as a wrapper that
 * uploads them writes it. Without it, a failing upload is visible only in the
 * upload command's own log, so rounds can go unrecorded for days unnoticed.
 *
 * The file is `{at, exit, rounds: [{round_key, label, status, error}],
 * error?, fix?, log?, skipped?}`: `at` an ISO time, `exit` the upload
 * command's exit code, one row per round it tried (`status` "failed" or
 * anything else for recorded), `error` the command's own failure when it
 * produced no rows, `fix` what to do about it, `log` where its output went,
 * and `skipped` set (with `exit` null) when the wrapper chose not to run the
 * upload at all; `error` then holds the reason.
 */
export interface UploadStatus {
  at: string | null;
  exit: number | null;
  rounds: Array<{
    round_key: string;
    label: string | null;
    status: string;
    error: string | null;
  }>;
  error: string | null;
  fix: string | null;
  log: string | null;
  skipped: string | null;
}

/**
 * `MEMLAB_UPLOAD_STATUS_FILE`, else `upload-status.json` in the install
 * directory (the parent of the built `dist/`).
 */
export function uploadStatusPath(): string {
  const env = process.env.MEMLAB_UPLOAD_STATUS_FILE;
  if (env != null && env.trim() !== '') return env;
  const dist = path.dirname(fileURLToPath(import.meta.url));
  return path.join(dist, '..', 'upload-status.json');
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

/** The parsed status file, or null when there is none or it is unreadable. */
export function readUploadStatus(
  file: string = uploadStatusPath(),
): UploadStatus | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const rounds = Array.isArray(r.rounds) ? r.rounds : [];
  return {
    at: str(r.at),
    exit: typeof r.exit === 'number' ? r.exit : null,
    rounds: rounds
      .filter(x => x != null && typeof x === 'object')
      .map(x => {
        const row = x as Record<string, unknown>;
        return {
          round_key: str(row.round_key) ?? '?',
          label: str(row.label),
          status: str(row.status) ?? '?',
          error: str(row.error),
        };
      }),
    error: str(r.error),
    fix: str(r.fix),
    log: str(r.log),
    skipped: str(r.skipped),
  };
}

function ago(at: string | null, now: number): string {
  const t = at != null ? Date.parse(at) : NaN;
  if (!Number.isFinite(t)) return '';
  const min = Math.max(0, Math.round((now - t) / 60000));
  if (min < 60) return ` ${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? ` ${h} h ago` : ` ${Math.round(h / 24)} d ago`;
}

/**
 * One line on the last upload: how many rounds it could not record, with the
 * last error and the fix, that it was not attempted and why, or that it
 * recorded them all. Null when there is no status file.
 */
export function uploadStatusLine(
  status: UploadStatus | null = readUploadStatus(),
  now: number = Date.now(),
): string | null {
  if (status == null) return null;
  const when = `last upload${ago(status.at, now)}`;
  const failed = status.rounds.filter(r => r.status === 'failed');
  const fix =
    status.fix ??
    `run the upload again${status.log != null ? ` and read ${status.log}` : ''}`;
  if (failed.length > 0) {
    const last = failed[failed.length - 1];
    return (
      `${failed.length} of ${status.rounds.length} round(s) not recorded (${when}) — ` +
      `last error: ${last.error ?? 'none given'}${last.label != null ? ` (${last.label})` : ''}; fix: ${fix}`
    );
  }
  if (status.skipped != null) {
    const reason = (status.error ?? status.skipped).replace(
      /^not attempted:\s*/,
      '',
    );
    return `upload not attempted${ago(status.at, now)}: ${reason}; fix: ${fix}`;
  }
  if (status.error != null || (status.exit != null && status.exit !== 0)) {
    return (
      `upload failed (${when}${status.exit != null ? `, exit ${status.exit}` : ''}) — ` +
      `last error: ${status.error ?? 'none given'}; fix: ${fix}`
    );
  }
  return status.rounds.length > 0
    ? `all ${status.rounds.length} round(s) recorded (${when})`
    : `nothing to record (${when})`;
}

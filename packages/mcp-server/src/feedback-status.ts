/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {exec} from 'child_process';

/**
 * What became of the feedback agents sent before, read with the operator's
 * `MEMLAB_FEEDBACK_STATUS_CMD`: a shell command that prints a JSON list of
 * `{id, status, note?, diffs?, resolved_at?}` (or an object holding that list
 * as `feedback` or `items`; a nested `resolution: {status, note, diffs, at}`
 * is read too). An agent asked for feedback writes better suggestions when it
 * sees that earlier ones were acted on, and which were declined.
 *
 * Optional and silent: with no command, or one that fails or prints no list,
 * there is no summary. A summary is cached for the process; a failure is
 * retried after a few minutes.
 */

const TIMEOUT_MS = 15_000;
const RETRY_AFTER_MS = 5 * 60 * 1000;
const RECENT = 3;

export interface FeedbackStatusEntry {
  id: string;
  status: string;
  note: string | null;
  diffs: string[];
  resolvedAt: string | null;
}

let cached: {lines: string[] | null; at: number} | null = null;
let inFlight: Promise<string[] | null> | null = null;

export function feedbackStatusCommand(): string | null {
  const cmd = process.env.MEMLAB_FEEDBACK_STATUS_CMD;
  return cmd == null || cmd.trim() === '' ? null : cmd;
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

/** The entries in a status command's output; null when it prints no list. */
export function parseFeedbackStatus(
  stdout: string,
): FeedbackStatusEntry[] | null {
  let v: unknown;
  try {
    v = JSON.parse(stdout);
  } catch {
    return null;
  }
  const list = Array.isArray(v)
    ? v
    : v != null && typeof v === 'object'
      ? ((v as {feedback?: unknown}).feedback ?? (v as {items?: unknown}).items)
      : null;
  if (!Array.isArray(list)) return null;
  return list.flatMap(raw => {
    if (raw == null || typeof raw !== 'object') return [];
    const e = raw as Record<string, unknown>;
    const r = (e.resolution ?? {}) as Record<string, unknown>;
    const id = str(e.id);
    const status = str(e.status) ?? str(r.status);
    if (id == null || status == null) return [];
    const diffs = Array.isArray(e.diffs)
      ? e.diffs
      : Array.isArray(r.diffs)
        ? r.diffs
        : [];
    return [
      {
        id,
        status: status.toLowerCase(),
        note: str(e.note) ?? str(r.note),
        diffs: diffs.filter((d): d is string => typeof d === 'string'),
        resolvedAt: str(e.resolved_at) ?? str(r.at),
      },
    ];
  });
}

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** The summary of `entries`: counts by status, then the latest resolutions. */
export function feedbackStatusLines(entries: FeedbackStatusEntry[]): string[] {
  if (entries.length === 0) return [];
  const count = (s: string) => entries.filter(e => e.status === s).length;
  const resolved = count('resolved');
  const declined = count('declined');
  const open = count('open');
  const other = entries.length - resolved - declined - open;
  const lines = [
    `**What became of past feedback:** ${resolved} of ${entries.length} suggestion submission(s) resolved, ${declined} declined, ${open} open` +
      (other > 0 ? `, ${other} other` : '') +
      '.',
  ];
  const latest = entries
    .filter(e => e.status === 'resolved' || e.status === 'declined')
    .sort((a, b) => (b.resolvedAt ?? '').localeCompare(a.resolvedAt ?? ''))
    .slice(0, RECENT);
  for (const e of latest) {
    const what = [
      e.diffs.length > 0 ? `by ${e.diffs.slice(0, 4).join(', ')}` : null,
      e.note != null ? oneLine(e.note, 160) : null,
    ]
      .filter(Boolean)
      .join(': ');
    lines.push(
      `- \`${e.id}\` ${e.status}${e.resolvedAt != null ? ` ${e.resolvedAt.slice(0, 10)}` : ''}${what !== '' ? ` ${what}` : ''}`,
    );
  }
  if (declined > 0) {
    lines.push(
      '_A declined suggestion says why in its note; build on it rather than repeat it._',
    );
  }
  return lines;
}

function runCommand(cmd: string): Promise<string | null> {
  return new Promise(resolve => {
    exec(
      cmd,
      {timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024},
      (err, stdout) => resolve(err == null ? String(stdout) : null),
    );
  });
}

/**
 * The summary lines, or null when there is no command or it gave no list.
 * Never throws.
 */
export async function feedbackStatusSummary(): Promise<string[] | null> {
  const cmd = feedbackStatusCommand();
  if (cmd == null) return null;
  if (
    cached != null &&
    (cached.lines != null || Date.now() - cached.at < RETRY_AFTER_MS)
  ) {
    return cached.lines;
  }
  inFlight ??= (async () => {
    const out = await runCommand(cmd);
    const entries = out != null ? parseFeedbackStatus(out) : null;
    const lines =
      entries != null && entries.length > 0
        ? feedbackStatusLines(entries)
        : null;
    cached = {lines, at: Date.now()};
    return lines;
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** For tests: forget the cached summary. */
export function resetFeedbackStatusForTests(): void {
  cached = null;
  inFlight = null;
}

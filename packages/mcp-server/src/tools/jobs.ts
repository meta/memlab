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
 * Run any tool as a background job and poll for it.
 *
 * Ladder tools routinely run past an MCP client's ~120 s tool timeout (six
 * rungs of 500 MB is minutes of parsing), and the client then backgrounds the
 * call with no progress and no way back to its result except waiting.
 * `memlab_analysis_battery` solved that for itself with `async: true`; this is
 * the same thing for every tool, without each one growing its own job table.
 *
 * Honest limit: memlab's parse and dominator passes are synchronous, so a
 * status call made while a job is inside one is answered when that pass ends.
 * It never fails — it waits — and the job's notes say which rung it is on.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import crypto from 'crypto';
import fs from 'fs';
import {z} from 'zod';
import {runWithProgress, type ProgressReporter} from '../progress.js';
import {getRegisteredTool, listToolNames} from '../tool-registry.js';
import {errorResult, markdownTable, toolResult} from '../utils.js';
import {runWithReadScope} from '../read-scope.js';
import {
  describeForeignEntry,
  ledgerNoteWriter,
  readLedger,
  writeLedger,
  writeLedgerResult,
  type LedgerEntry,
} from '../job-ledger.js';

export interface Job {
  id: string;
  tool: string;
  startedAt: number;
  finishedAt: number | null;
  status: 'running' | 'done' | 'error';
  notes: string[];
  result: unknown;
  /** The finished result has been returned by memlab_job_status. */
  retrieved: boolean;
  /** The call it runs (`jobKey`), so a repeat can attach to it. */
  key: string | null;
}

const MAX_JOBS = 50;

/**
 * Longest a status call waits server-side before answering.
 *
 * Claude Code moves any MCP call that runs past 120 s to the background, and
 * the reply then arrives later with the status as it was when the wait
 * ended. A 110 s wait plus transport overhead crossed that line about one
 * call in three, and the late reply said RUNNING for a job that had already
 * finished. 90 s leaves room.
 */
export const MAX_STATUS_WAIT_MS = 90_000;

/**
 * Work predicted to finish within this runs inline even when `async: true`
 * was asked for. A background job costs the caller a second call to collect
 * it, and a blocking pass (a parse, an eval walk) answers no poll until it
 * ends anyway; in measured sessions nearly every async eval and load had
 * finished before its first poll.
 */
export const INLINE_JOB_BUDGET_MS = 60_000;

/** Predicted wall time of a full load: ~3 µs per node and 0.5 µs per edge. */
export function predictLoadMs(counts: {
  nodeCount: number;
  edgeCount: number;
}): number {
  return Math.round(counts.nodeCount * 0.003 + counts.edgeCount * 0.0005);
}

/** Predicted wall time of a whole-heap eval walk: ~3 µs per node. */
export function predictEvalMs(nodeCount: number): number {
  return Math.round(nodeCount * 0.003);
}

/** `result` with `note` ahead of its first text block. */
export function prependNote<T>(result: T, note: string): T {
  const r = result as {content?: Array<{type: string; text?: string}>};
  const first = r?.content?.find(c => c.type === 'text');
  if (first != null) first.text = `${note}\n\n${first.text ?? ''}`;
  return result;
}

/** The line put ahead of a result that ran inline instead of as a job. */
export function ranInlineNote(predictedMs: number): string {
  return `_Ran inline instead of as a background job: predicted ~${Math.max(1, Math.round(predictedMs / 1000))} s, under the ${INLINE_JOB_BUDGET_MS / 1000} s inline budget, so there is no job to collect._`;
}

/** Wall-clock time for a status line, so a late reply reads as stale. */
export function statusTime(): string {
  return `${new Date().toISOString().slice(11, 19)} UTC`;
}
// No tool runs this long; a job still "running" past it awaits something that
// will never settle, and must not hold a slot forever.
const JOB_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const jobs = new Map<string, Job>();

/** Jobs that were running at some point in [start, end]. */
export function jobsActiveBetween(start: number, end: number): Job[] {
  return [...jobs.values()].filter(
    j => j.startedAt <= end && (j.finishedAt ?? Infinity) >= start,
  );
}

function textOf(result: unknown): string {
  const content = (result as {content?: Array<{type: string; text?: string}>})
    ?.content;
  if (!Array.isArray(content)) return JSON.stringify(result);
  return content
    .filter(c => c.type === 'text')
    .map(c => c.text ?? '')
    .join('\n');
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function elapsed(job: Job): string {
  return `${Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000)}s`;
}

/** JSON with object keys sorted at every level. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value != null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map(k => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** One tool call, whatever order its arguments came in and `background` aside. */
export function jobKey(tool: string, params: unknown): string {
  const p =
    params != null && typeof params === 'object' && !Array.isArray(params)
      ? {...(params as Record<string, unknown>)}
      : params;
  if (p != null && typeof p === 'object') {
    delete (p as Record<string, unknown>).background;
  }
  return `${tool} ${stableJson(p)}`;
}

/** A job still running the call `key` names. */
export function runningJobFor(key: string): Job | null {
  for (const j of jobs.values()) {
    if (j.key === key && j.status === 'running') return j;
  }
  return null;
}

/**
 * Register a job and start `run` on a later turn of the event loop. Returns
 * the job, or why it could not be started.
 */
export function startJob(
  tool: string,
  run: (extra: {signal: AbortSignal}) => unknown,
  key: string | null = null,
): Job | string {
  const job: Job = {
    id: crypto.randomBytes(4).toString('hex'),
    tool,
    startedAt: Date.now(),
    finishedAt: null,
    status: 'running',
    notes: [],
    result: null,
    retrieved: false,
    key,
  };
  if (jobs.size >= MAX_JOBS) {
    // Only a result someone has read is safe to drop; evicting an unread
    // one loses the analysis the job existed to deliver. An unread one
    // older than JOB_MAX_AGE_MS was abandoned by its caller, though, and
    // must not hold a slot forever.
    const now = Date.now();
    const oldest = [...jobs.values()]
      .filter(
        j =>
          j.status !== 'running' &&
          (j.retrieved || now - (j.finishedAt ?? now) > JOB_MAX_AGE_MS),
      )
      .sort((a, b) => a.startedAt - b.startedAt)[0];
    if (oldest == null) {
      return `${MAX_JOBS} jobs are running or hold unread results; collect finished ones with memlab_job_status first`;
    }
    jobs.delete(oldest.id);
  }
  jobs.set(job.id, job);
  // On disk too, so a restarted server can still answer for it.
  const ledger: LedgerEntry = {
    id: job.id,
    kind: 'job',
    tool,
    pid: process.pid,
    started_at: new Date(job.startedAt).toISOString(),
    status: 'running',
  };
  writeLedger(ledger);
  const writeNotes = ledgerNoteWriter(ledger);
  const reporter: ProgressReporter = {
    phase: (step, total, message) => {
      job.notes.push(`[${elapsed(job)}] ${step}/${total} ${message}`);
      writeNotes(job.notes);
    },
    note: message => {
      job.notes.push(`[${elapsed(job)}] ${message}`);
      writeNotes(job.notes);
    },
  };
  const record = (): void => {
    writeLedger({
      ...ledger,
      status: job.status,
      finished_at: new Date(job.finishedAt ?? Date.now()).toISOString(),
      result_file: writeLedgerResult(job.id, textOf(job.result)) ?? undefined,
      notes: job.notes.slice(-8),
    });
  };
  // Deliberately not awaited: the point is to return before the work.
  // No sendNotification in `extra`: the reporter above is the job's
  // progress channel, and one built from `extra` would replace it.
  const controller = new AbortController();
  const extra = {signal: controller.signal};
  // Enforced on a timer, not on the next start_job: a handler awaiting
  // something that never settles would otherwise read "running" forever.
  // This only marks the job and frees its slot. abort() cannot stop a
  // synchronous parse or dominator pass, so the work (and its snapshot
  // memory) runs on until that pass returns.
  const abandon = setTimeout(() => {
    if (job.status !== 'running') return;
    controller.abort();
    job.status = 'error';
    job.finishedAt = Date.now();
    // Read or not, it may be evicted.
    job.retrieved = true;
    job.result = errorResult(
      new Error(
        `abandoned after ${JOB_MAX_AGE_MS / 3600000} h without finishing`,
      ),
    );
    record();
  }, JOB_MAX_AGE_MS);
  abandon.unref();
  // Started on a later turn of the event loop, so the "started" reply is
  // written before a synchronous handler blocks the loop.
  void runWithProgress(reporter, async () => {
    await new Promise(resolve => setImmediate(resolve));
    return run(extra);
  })
    // finishedAt is set WITH the status, so no poll sees a finished job
    // whose elapsed time is still running.
    // An abandoned job stays abandoned: it may already have been evicted.
    .then(result => {
      if (job.status !== 'running') return;
      job.result = result;
      job.finishedAt = Date.now();
      job.status = (result as {isError?: boolean})?.isError ? 'error' : 'done';
      record();
    })
    .catch((err: unknown) => {
      if (job.status !== 'running') return;
      job.result = errorResult(err);
      job.finishedAt = Date.now();
      job.status = 'error';
      record();
    })
    .finally(() => clearTimeout(abandon));
  return job;
}

export function registerJobs(server: McpServer): void {
  server.tool(
    'memlab_start_job',
    'Start ANY memlab tool as a background job and return a job id at once; collect the result with `memlab_job_status`. Use it for ladder tools (leak_report, detached_dom / event_registry with run_dir, ladder_probe, replicate, shape_census_diff, collection_diff, …) that would otherwise run past the client tool timeout and be backgrounded with no progress. The job records a note per rung loaded. A job still running after 6 h is marked abandoned, which frees its slot but does not stop a synchronous parse already under way.',
    {
      tool: z.string().describe('Tool name, e.g. "memlab_leak_report".'),
      args: z
        .record(z.unknown())
        .optional()
        .default({})
        .describe("That tool's arguments, exactly as for a direct call."),
    },
    async ({tool, args}) => {
      try {
        const entry = getRegisteredTool(tool);
        if (entry == null) {
          return errorResult(
            new Error(
              `unknown tool \`${tool}\`. Known: ${listToolNames().join(', ')}`,
            ),
          );
        }
        if (tool === 'memlab_start_job' || tool === 'memlab_job_status') {
          return errorResult(new Error('a job cannot start a job'));
        }
        const parsed =
          entry.shape != null
            ? z.object(entry.shape as never).parse(args)
            : args;
        const job = startJob(tool, extra =>
          runWithReadScope(async () => entry.handler(parsed, extra)),
        );
        if (typeof job === 'string') return errorResult(new Error(job));
        return toolResult(
          `Started \`${tool}\` as job \`${job.id}\`. Poll with ` +
            `\`memlab_job_status({job_id: "${job.id}"})\`.`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'memlab_job_status',
    'Report on a job started with `memlab_start_job`, and return its full result once it has finished. With no `job_id`, lists every job this server knows about.',
    {
      job_id: z
        .string()
        .optional()
        .describe('The id `memlab_start_job` returned.'),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(MAX_STATUS_WAIT_MS)
        .optional()
        .describe(
          `Wait up to this long for a running job to finish before answering, instead of returning its progress at once. Capped at ${MAX_STATUS_WAIT_MS} so the call stays under the client tool timeout; a larger value is read as the cap.`,
        ),
    },
    async ({job_id, wait_ms}) => {
      if (job_id == null || job_id === '') {
        if (jobs.size === 0) {
          return toolResult(
            'No jobs have been started in this server process.',
          );
        }
        return toolResult(
          markdownTable(
            ['Job', 'Tool', 'Status', 'Elapsed', 'Last note'],
            [...jobs.values()].map(j => [
              j.id,
              j.tool,
              j.status,
              elapsed(j),
              j.notes[j.notes.length - 1] ?? '—',
            ]),
          ),
        );
      }
      const job = jobs.get(job_id);
      if (job == null) {
        // Not this process's: a restarted server, or a second server. The
        // ledger still knows how it ended.
        const entry = readLedger(job_id);
        if (entry != null && entry.kind === 'job') {
          const answer = describeForeignEntry(entry, e =>
            e.result_file != null ? readText(e.result_file) : null,
          );
          return answer.isError
            ? errorResult(new Error(answer.text))
            : toolResult(answer.text);
        }
        return errorResult(
          new Error(
            `no job \`${job_id}\` in this server process or in the job ledger`,
          ),
        );
      }
      if (wait_ms != null && wait_ms > 0) {
        const until = Date.now() + Math.min(wait_ms, MAX_STATUS_WAIT_MS);
        while (job.status === 'running' && Date.now() < until) {
          await new Promise(r =>
            setTimeout(r, Math.min(500, Math.max(0, until - Date.now()))),
          );
        }
      }
      const header = `Job \`${job.id}\` (\`${job.tool}\`): **${job.status}** after ${elapsed(job)}.`;
      if (job.status === 'running') {
        return toolResult(
          [
            header,
            '',
            ...job.notes.slice(-8).map(n => `- ${n}`),
            '',
            `_Status as of ${statusTime()}. If this reply arrived late it is stale: call again, the job may have finished since._`,
          ].join('\n'),
        );
      }
      job.retrieved = true;
      return toolResult([header, '', textOf(job.result)].join('\n'));
    },
  );
}

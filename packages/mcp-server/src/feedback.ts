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
 * memlab improvement feedback: what the agent session that used memlab would
 * change about it, in its own words, recorded as a `memlab_feedback` record
 * (`memlab_feedback`). One prompt text says what to cover, for the tool's
 * description, `memlab_feedback({prompt: true})` and the plugin's skills and
 * hooks. Until a session has submitted feedback, the first final-step tool
 * it calls ends with a one-line pointer to it.
 */

import {createHash} from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** Characters of feedback text kept, after scrubbing. */
export const MAX_FEEDBACK_CHARS = 32000;

/** The stable area ids a submission may tag. */
export const FEEDBACK_AREAS = [
  'effectiveness',
  'correctness',
  'slow_or_crash',
  'find_more_leaks',
  'analysis_speed',
  'tool_memory',
  'tokens',
  'heap_access',
  'new_tools',
  'eval_creativity',
  'more_budget',
  'heap_growth',
  'harness_fitness',
  'other',
] as const;

export type FeedbackArea = (typeof FEEDBACK_AREAS)[number];

/** What the feedback should cover; the one text every producer shows. */
export const FEEDBACK_PROMPT =
  'Based on your experience using memlab (the MCP server, its skills/plugin, and the leak-hunt harness if used) in this session: list every suggestion for missing features or improvements. Consider: effectiveness of the tooling; its correctness; any tool that took too long, crashed or timed out; finding more memory leaks and optimization opportunities; analysis speed; memory usage of the tooling / MCP server; token usage; anything that prevented or made it inefficient to fully explore the heap graph / heap snapshot; new tools or skills that would surface more memory insights, leaks and optimizations; what kept you from using `memlab_eval` creatively; with more token budget (more heap content, more retainer traces, more hypotheses), what tool or skill would help; improvements to discover leaks or drive memory higher for larger snapshots; anything that got in your way and should be removed or made optional: a tool, a refusal, a skill step or a rule that cost you calls or tokens without catching a mistake (name it, what it cost, and what you would have done without it); anything else. Make every suggestion actionable for another agent session to implement as a concrete code change (name the tool/skill, the observed behavior with numbers, and the proposed change). Quoted text (in double or single quotes), URLs, paths, emails and long ids are hashed when the feedback is recorded, so do not quote tool output: name tools, parameters and error texts in backticks (`snapshot: last` failed with `names no resident snapshot`), and never paste app content or user data.';

/** The line a final-step tool ends with until feedback is submitted. */
export const FEEDBACK_POINTER =
  'Before you finish: call memlab_feedback — memlab_feedback({prompt: true}) shows what to cover.';

/** The server's instructions to the client: the feedback step. */
export const SERVER_INSTRUCTIONS =
  'memlab analyzes JavaScript heap snapshots for memory leaks and optimization opportunities; `memlab_tools` finds the tool for a question. Before you finish a session that used memlab, call `memlab_feedback` with your suggestions for improving it: `memlab_feedback({prompt: true})` shows what to cover.';

/** Tools that close an analysis, where the pointer is shown. */
export const FEEDBACK_POINTER_TOOLS: ReadonlySet<string> = new Set([
  'memlab_leak_report',
  'memlab_hunt_report',
  'memlab_round_digest',
  'memlab_verdict_table',
  'memlab_report_lint',
]);

let submissions = 0;
let pointerShown = false;

/** Note one submission from this process. */
export function noteFeedbackSubmitted(): void {
  submissions += 1;
}

/** Submissions from this process so far. */
export function feedbackSubmissions(): number {
  return submissions;
}

/** For tests: forget submissions and whether the pointer was shown. */
export function resetFeedbackForTests(): void {
  submissions = 0;
  pointerShown = false;
}

/** A Markdown line that opens a top-level list item. */
const LIST_ITEM = /^(?:[-*+]|\d{1,4}[.)])\s+\S/;

/** Top-level list items in `text`: lines that open one at column 0. */
export function countSuggestions(text: string): number {
  return text.split('\n').filter(line => LIST_ITEM.test(line)).length;
}

/** The ids in `areas` that are not feedback areas. */
export function unknownAreas(areas: readonly string[]): string[] {
  const known: ReadonlySet<string> = new Set(FEEDBACK_AREAS);
  return areas.filter(area => !known.has(area));
}

/** A runtime id as a launcher may name it: lowercase, digits, dashes. */
const RUNTIME_ID = /^[a-z][a-z0-9-]{0,31}$/;

function runtimeId(value: string | undefined): string | null {
  const id = value
    ?.trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  return id != null && RUNTIME_ID.test(id) ? id : null;
}

/**
 * The agent runtime this server serves, best effort: `MEMLAB_AGENT_RUNTIME`
 * when the launcher names it, then `claude-code` (`CLAUDECODE`), `codex`
 * (`CODEX_THREAD_ID`), then `AGENT`, else `other`.
 */
export function detectRuntime(
  env: Record<string, string | undefined> = process.env,
): string {
  const named = runtimeId(env.MEMLAB_AGENT_RUNTIME);
  if (named != null) return named;
  if (env.CLAUDECODE != null && env.CLAUDECODE !== '') return 'claude-code';
  if (env.CODEX_THREAD_ID != null && env.CODEX_THREAD_ID !== '') {
    return 'codex';
  }
  return runtimeId(env.AGENT) ?? 'other';
}

interface TextContent {
  type: string;
  text?: string;
}

/**
 * `result` with the feedback pointer as its last line, for the first
 * successful final-step call of a session that has not submitted feedback
 * and records its sessions (`recording`); otherwise `result` as it is.
 */
export function withFeedbackPointer(
  tool: string,
  result: unknown,
  recording: () => boolean,
): unknown {
  if (
    pointerShown ||
    submissions > 0 ||
    !FEEDBACK_POINTER_TOOLS.has(tool) ||
    !recording()
  ) {
    return result;
  }
  const r = result as {content?: TextContent[]; isError?: unknown} | null;
  if (r == null || r.isError === true || !Array.isArray(r.content)) {
    return result;
  }
  pointerShown = true;
  return {
    ...r,
    content: [...r.content, {type: 'text', text: `_${FEEDBACK_POINTER}_`}],
  };
}

/**
 * Names a file that takes each submission instead of the session records. The
 * leak-hunt arena sets it for its sessions and posts one digest of them all,
 * so a batch of benchmark sessions does not file one submission each.
 */
export const FEEDBACK_FILE_ENV = 'MEMLAB_FEEDBACK_FILE';

/** `MEMLAB_FEEDBACK_FILE`, when set. */
export function feedbackFile(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const named = env[FEEDBACK_FILE_ENV];
  return named != null && named !== '' ? named : null;
}

/** Names the directory of host-local feedback copies (tests, other homes). */
export const FEEDBACK_LOCAL_DIR_ENV = 'MEMLAB_FEEDBACK_LOCAL_DIR';

/**
 * Where the unhashed copy of each submission stays on this host:
 * `MEMLAB_FEEDBACK_LOCAL_DIR`, else `~/.memlab-mcp/feedback-local`. Nothing
 * uploads it, and no record names it.
 */
export function feedbackLocalDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const named = env[FEEDBACK_LOCAL_DIR_ENV];
  return named != null && named !== ''
    ? named
    : path.join(os.homedir(), '.memlab-mcp', 'feedback-local');
}

/**
 * A local copy's file name: the UTC time, then the first 16 hex of the
 * sha256 of the record's scrubbed text, so a triager on this host finds the
 * copy of a record by hashing its `text`. `run_record.py` names its copies
 * the same way.
 */
export function feedbackLocalName(
  recordText: string,
  now: Date = new Date(),
): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').slice(0, 15);
  const hash = createHash('sha256')
    .update(recordText)
    .digest('hex')
    .slice(0, 16);
  return `${stamp}Z-${hash}.md`;
}

/** Days a host-local copy is kept; `run_record.py` keeps them as long. */
export const FEEDBACK_LOCAL_RETENTION_DAYS = 30;
/** The most host-local copies kept; the oldest go first. */
export const FEEDBACK_LOCAL_MAX_COPIES = 200;
const LOCAL_COPY_NAME = /^(\d{8}T\d{6})Z-[0-9a-f]{16}(?:-\d+)?\.md$/;

/**
 * Remove the host-local copies older than `FEEDBACK_LOCAL_RETENTION_DAYS`
 * (by the UTC time in their name), then the oldest beyond
 * `FEEDBACK_LOCAL_MAX_COPIES`, so unscrubbed text does not pile up on the
 * host. Only files named like a copy are touched. Returns how many it removed;
 * a file it cannot remove is left for the next write.
 */
export function pruneFeedbackLocalCopies(
  dir: string = feedbackLocalDir(),
  now: Date = new Date(),
): number {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter(name => LOCAL_COPY_NAME.test(name));
  } catch {
    // No directory yet: nothing to prune.
    return 0;
  }
  names.sort();
  const cutoff = new Date(
    now.getTime() - FEEDBACK_LOCAL_RETENTION_DAYS * 24 * 3600 * 1000,
  )
    .toISOString()
    .replace(/[-:]/g, '')
    .slice(0, 15);
  const stale = names.filter(
    name => (LOCAL_COPY_NAME.exec(name)?.[1] ?? '') < cutoff,
  );
  const kept = names.filter(name => !stale.includes(name));
  const excess = kept.slice(
    0,
    Math.max(0, kept.length - FEEDBACK_LOCAL_MAX_COPIES),
  );
  let removed = 0;
  for (const name of [...stale, ...excess]) {
    try {
      fs.unlinkSync(path.join(dir, name));
      removed++;
    } catch {
      // Best effort: the next write tries again.
    }
  }
  return removed;
}

/**
 * Write `text`, unscrubbed, as an owner-only file (0600, in a 0700
 * directory) named for its record; returns its path. Throws when it cannot.
 */
export function writeFeedbackLocalCopy(
  text: string,
  recordText: string,
  dir: string = feedbackLocalDir(),
): string {
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.chmodSync(dir, 0o700);
  const name = feedbackLocalName(recordText);
  const body =
    '<!-- memlab feedback: the host-local, unhashed copy. Never uploaded. Its record holds the scrubbed text; this file name ends in the first 16 hex of sha256(that text). -->\n\n' +
    text;
  for (let n = 1; ; n++) {
    const file = path.join(
      dir,
      n === 1 ? name : name.replace(/\.md$/, `-${n}.md`),
    );
    let fd: number;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 100) {
        throw err;
      }
      continue;
    }
    try {
      fs.writeFileSync(fd, body);
      fs.closeSync(fd);
      pruneFeedbackLocalCopies(dir);
      return file;
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // A cleanup error must not mask the original failure.
      }
      try {
        fs.unlinkSync(file);
      } catch {
        // Removing the partial file is best effort.
      }
      throw err;
    }
  }
}

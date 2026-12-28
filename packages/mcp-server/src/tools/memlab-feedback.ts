/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {
  countSuggestions,
  detectRuntime,
  FEEDBACK_AREAS,
  FEEDBACK_FILE_ENV,
  FEEDBACK_PROMPT,
  MAX_FEEDBACK_CHARS,
  feedbackFile,
  noteFeedbackSubmitted,
  unknownAreas,
  writeFeedbackLocalCopy,
} from '../feedback.js';
import {
  feedbackStatusCommand,
  feedbackStatusSummary,
} from '../feedback-status.js';
import {scrubNote} from '../note-scrub.js';
import {sessionUsage} from '../perf-stats.js';
import {
  noteRecord,
  recordFiles,
  type RecordRound,
  roundOf,
} from '../session-record.js';
import {errorResult, toolResult} from '../utils.js';

/** Where feedback goes when this host records no sessions. */
export const FEEDBACK_ISSUES_URL = 'https://github.com/meta/memlab/issues';

/** Input characters read; the record keeps `MAX_FEEDBACK_CHARS` of them. */
const MAX_INPUT_CHARS = 200_000;

function promptText(): string {
  return [
    '## memlab feedback: what to cover',
    '',
    FEEDBACK_PROMPT,
    '',
    'Write it as a Markdown list, one suggestion per top-level item, and send it with `memlab_feedback({text, areas})`.',
    `\`areas\` (optional) tags what it is about: ${FEEDBACK_AREAS.map(a => `\`${a}\``).join(', ')}.`,
    'Give `round_dir` when the feedback is about one leak-hunt round, so it is stored with that run. Nothing was recorded by this call.',
  ].join('\n');
}

/** A round's directory, given it or its `snapshots` directory. */
function roundDirOf(dir: string): string {
  const resolved = path.resolve(dir);
  return path.basename(resolved) === 'snapshots'
    ? path.dirname(resolved)
    : resolved;
}

export function registerMemlabFeedback(server: McpServer): void {
  server.tool(
    'memlab_feedback',
    `Before you finish a session that used memlab: send your suggestions for improving memlab (the MCP server, its skills/plugin, the leak-hunt harness). Where this host records sessions, they are recorded with the session's records; each call is one more submission, never a replacement. Where it records none, nothing is sent: the text is saved on this host and the answer names the file and where to open an issue with it. \`memlab_feedback({prompt: true})\` returns what to cover and records nothing. A recorded text is scrubbed before it leaves the host: URLs, email addresses, quoted strings and long ids become short hashes, so name tools, classes and counts, never page content. The unhashed text is kept only on this host, owner-only, at the path the answer names (\`~/.memlab-mcp/feedback-local/\`). What to cover: "${FEEDBACK_PROMPT}"`,
    {
      prompt: z
        .boolean()
        .optional()
        .describe(
          'true: return what the feedback should cover (and, where the host reports it, what became of past feedback), and record nothing.',
        ),
      status: z
        .boolean()
        .optional()
        .describe(
          'true: return only what became of past feedback (resolved, declined, open), as `MEMLAB_FEEDBACK_STATUS_CMD` reports it, and record nothing.',
        ),
      text: z
        .string()
        .max(MAX_INPUT_CHARS)
        .optional()
        .describe(
          `Your suggestions as Markdown, one per top-level list item (at most ${MAX_FEEDBACK_CHARS.toLocaleString('en-US')} characters are kept).`,
        ),
      areas: z
        .array(z.string().max(64))
        .max(FEEDBACK_AREAS.length)
        .optional()
        .describe(`What the feedback is about: ${FEEDBACK_AREAS.join(', ')}.`),
      round_dir: z
        .string()
        .min(1)
        .optional()
        .describe(
          "A leak-hunt round's directory, when the feedback is about that round; without it the feedback is the session's.",
        ),
    },
    async params => {
      try {
        if (params.status === true) {
          const lines = await feedbackStatusSummary();
          return toolResult(
            lines?.join('\n') ??
              (feedbackStatusCommand() == null
                ? 'No feedback status is available: this host sets no `MEMLAB_FEEDBACK_STATUS_CMD`.'
                : 'No feedback status is available: `MEMLAB_FEEDBACK_STATUS_CMD` failed or printed no list.'),
            null,
          );
        }
        if (params.prompt === true) {
          const lines = await feedbackStatusSummary();
          return toolResult(
            [promptText(), ...(lines != null ? ['', ...lines] : [])].join('\n'),
            null,
          );
        }
        const text = params.text ?? '';
        if (text.trim() === '') {
          return errorResult(
            'Nothing to record: give your suggestions as `text`, or call `memlab_feedback({prompt: true})` for what to cover.',
          );
        }
        const areas = [...new Set(params.areas ?? [])];
        const unknown = unknownAreas(areas);
        if (unknown.length > 0) {
          return errorResult(
            `Unknown area(s): ${unknown.join(', ')}. Use any of: ${FEEDBACK_AREAS.join(', ')}.`,
          );
        }
        let round: RecordRound | null = null;
        if (params.round_dir != null) {
          const dir = roundDirOf(params.round_dir);
          if (!fs.statSync(dir, {throwIfNoEntry: false})?.isDirectory()) {
            return errorResult(
              `\`round_dir\` ${dir} is not a directory: give the round's directory, or leave it out for the session's feedback.`,
            );
          }
          round = roundOf(dir);
        }
        const note = scrubNote(text, MAX_FEEDBACK_CHARS);
        const held = feedbackFile();
        if (held != null) {
          const suggestions = countSuggestions(note.text);
          try {
            fs.mkdirSync(path.dirname(held), {recursive: true, mode: 0o700});
            fs.appendFileSync(
              held,
              JSON.stringify({
                at: new Date().toISOString(),
                text: note.text,
                ...(areas.length > 0 ? {areas} : {}),
                suggestions,
              }) + '\n',
              {mode: 0o600},
            );
          } catch (err) {
            return errorResult(
              `The feedback could not be written to \`${FEEDBACK_FILE_ENV}\` (${err instanceof Error ? err.message : String(err)}); call memlab_feedback again.`,
            );
          }
          noteFeedbackSubmitted();
          return toolResult(
            `Kept your feedback for the digest of this batch of sessions: ${suggestions} suggestion(s). Whatever launched this session posts one feedback for the whole batch, so this one is not sent on its own.`,
            null,
          );
        }
        if (recordFiles().length === 0) {
          noteFeedbackSubmitted();
          const lines = [
            'Recording is off on this host (no records file and no uploader), so the feedback was not recorded and nothing was sent.',
          ];
          try {
            const local = writeFeedbackLocalCopy(text, note.text);
            lines.push(
              `It is saved on this host (owner-only): ${local}`,
              `To share it with the memlab maintainers, open an issue at ${FEEDBACK_ISSUES_URL} with it, after checking it holds no app content or user data.`,
            );
          } catch (err) {
            lines.push(
              `It could not be saved on this host: ${err instanceof Error ? err.message : String(err)}.`,
              `To share it with the memlab maintainers, open an issue at ${FEEDBACK_ISSUES_URL}.`,
            );
          }
          return toolResult(lines.join('\n'), null);
        }
        const suggestions = countSuggestions(note.text);
        const written = noteRecord(
          'memlab_feedback',
          'memlab_feedback',
          {
            text: note.text,
            scrubbed: note.scrubbed,
            truncated: note.truncated,
            ...(areas.length > 0 ? {areas} : {}),
            suggestions,
            runtime: detectRuntime(),
            session_usage: sessionUsage(),
          },
          round,
        );
        if (!written) {
          return errorResult(
            'The feedback could not be written to the records file (see the server log); call memlab_feedback again.',
          );
        }
        noteFeedbackSubmitted();
        const lines = [
          `Recorded your feedback: ${suggestions} suggestion(s)` +
            (areas.length > 0 ? `, areas ${areas.join(', ')}` : '') +
            (round != null
              ? `, with round \`${round.label ?? round.key}\``
              : ", as this session's") +
            '. It goes with the session records.',
        ];
        if (suggestions === 0) {
          lines.push(
            'No top-level list item was found: write each suggestion as a `- ` or `1. ` item so they can be counted.',
          );
        }
        if (note.scrubbed > 0) {
          lines.push(
            `${note.scrubbed} quoted value(s) were replaced by short hashes before recording.`,
          );
        }
        if (note.truncated) {
          lines.push(
            `Cut to ${MAX_FEEDBACK_CHARS.toLocaleString('en-US')} characters.`,
          );
        }
        try {
          const local = writeFeedbackLocalCopy(text, note.text);
          lines.push(
            `The unhashed text stays on this host only (owner-only, never uploaded, not named in any record): ${local}`,
          );
        } catch (err) {
          lines.push(
            `The host-local unhashed copy was not written: ${err instanceof Error ? err.message : String(err)}.`,
          );
        }
        return toolResult(lines.join('\n'), null);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

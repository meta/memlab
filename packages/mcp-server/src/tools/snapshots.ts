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
import {z} from 'zod';
import {releaseMemory} from '../memory-release.js';
import {setSessionSourceMap, sourceMapSpec} from '../source-map.js';
import {
  cachedRungLine,
  listSnapshots,
  getCurrentHandle,
  setCurrentSnapshot,
  removeSnapshot,
  snapshotRefHelpText,
  setSessionConfig,
  getSessionConfig,
  resetEmittedNotes,
} from '../heap-state.js';
import {
  formatBytes,
  formatNumber,
  errorResult,
  resetSuggestionBudget,
  textResult,
} from '../utils.js';

export function registerSnapshots(server: McpServer): void {
  server.tool(
    'memlab_snapshots',
    "Manage the multi-snapshot session: list resident snapshots, switch the active one, or unload one to free memory. Also toggles session-level output controls (quiet header, suppress suggestions, terse) to trim repeated boilerplate tokens. Load several snapshots with memlab_load_snapshot({keep_previous:true}) then switch between them by handle. Node ids are only valid within the snapshot they came from. `repeat_notes` reprints the standing explanatory notes that tools print once per session. `source_map` names where the app's source maps are, so minified frames and closures show original names and lines.",
    {
      action: z
        .enum(['list', 'switch', 'unload'])
        .optional()
        .default('list')
        .describe(
          '"list" (default) shows resident snapshots; "switch" makes the given handle active; "unload" removes the given handle to free memory.',
        ),
      handle: z
        .string()
        .optional()
        .describe('Snapshot handle to switch to or unload (see action).'),
      quiet: z
        .boolean()
        .optional()
        .describe(
          'When set, toggles the session "quiet header" mode: the "> Snapshot: …" header prints once per snapshot instead of on every tool result.',
        ),
      suppress_suggestions: z
        .boolean()
        .optional()
        .describe(
          'When set, toggles whether tools omit their "Suggested next steps" trailers.',
        ),
      terse: z
        .boolean()
        .optional()
        .describe(
          'When set, toggles session-wide terse output for every tool: explanatory notes, long prose paragraphs, suggested next steps and the load orientation menu are dropped; headings, tables (unpadded), verdict and warning lines and finding bullets are kept. High-volume sections are also cut to a count plus the top rows. Also set at startup by the env var `MEMLAB_TERSE=1`.',
        ),
      max_name_length: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Clip every node name in every tool to this many characters for the rest of the session (newlines collapsed). 0 restores each tool's own default.",
        ),
      table_format: z
        .enum(['markdown', 'csv'])
        .optional()
        .describe(
          'How every tool renders tables for the rest of the session: aligned markdown (default) or compact CSV in a fenced block, which costs far fewer tokens on long rankings.',
        ),
      source_map: z
        .string()
        .optional()
        .describe(
          'Symbolicate minified code for the rest of the session from the app\'s source maps: a directory of .map files (`<script file>.map`, else `<url path>.map`), one .map file, or a path pattern with `{file}` / `{path}`; "" turns it off. Allocation frames, closure positions and names in retainer traces, and `helpers.sourceOf` then show the original name, file and line. Local files only; defaults to `MEMLAB_SOURCEMAP_DIR`.',
        ),
      repeat_notes: z
        .boolean()
        .optional()
        .describe(
          'Print the standing explanatory notes in full again. Several tools state a long caveat the first time it applies in a session and a one-line pointer afterwards; this clears that memory, which is what you want after a context reset or when handing the transcript to someone else.',
        ),
    },
    async ({
      action,
      handle,
      quiet,
      suppress_suggestions,
      terse,
      max_name_length,
      table_format,
      source_map,
      repeat_notes,
    }) => {
      try {
        const configChanges: string[] = [];
        if (source_map != null) {
          setSessionSourceMap(source_map);
          const spec = sourceMapSpec();
          configChanges.push(
            spec == null
              ? 'Source maps: off.'
              : `Source maps: read from \`${spec}\` for the rest of the session.`,
          );
        }
        if (repeat_notes === true) {
          resetEmittedNotes();
          configChanges.push(
            'Standing notes reset — the next tool that has one will print it in full.',
          );
        }
        if (
          quiet != null ||
          suppress_suggestions != null ||
          terse != null ||
          max_name_length != null ||
          table_format != null
        ) {
          setSessionConfig({
            ...(quiet != null ? {quietHeader: quiet} : {}),
            ...(suppress_suggestions != null
              ? {suppressSuggestions: suppress_suggestions}
              : {}),
            ...(terse != null ? {terse} : {}),
            ...(max_name_length != null
              ? {maxNameLength: max_name_length > 0 ? max_name_length : null}
              : {}),
            ...(table_format != null ? {tableFormat: table_format} : {}),
          });
          // Explicitly turning suppression OFF means "I want the trailers
          // back", which has to also clear the automatic budget — otherwise the
          // flag reads as broken once the budget has already run out.
          if (suppress_suggestions === false) resetSuggestionBudget();
          const cfg = getSessionConfig();
          configChanges.push(
            `Output config: quietHeader=${cfg.quietHeader}, suppressSuggestions=${cfg.suppressSuggestions}, terse=${cfg.terse}, maxNameLength=${cfg.maxNameLength ?? 'per-tool default'}, tableFormat=${cfg.tableFormat}`,
          );
        }

        if (action === 'switch') {
          if (!handle) {
            return errorResult('action "switch" requires a handle.');
          }
          if (!setCurrentSnapshot(handle)) {
            return errorResult(
              `No resident snapshot is "${handle}". ${snapshotRefHelpText()}`,
            );
          }
          return textResult(
            [
              `Active snapshot is now "${getCurrentHandle() ?? handle}".`,
              ...configChanges,
            ].join('\n'),
          );
        }

        if (action === 'unload') {
          if (!handle) {
            return errorResult('action "unload" requires a handle.');
          }
          if (!removeSnapshot(handle)) {
            return errorResult(
              `No resident snapshot is "${handle}". ${snapshotRefHelpText()}`,
            );
          }
          const cur = getCurrentHandle();
          const mem = releaseMemory();
          return textResult(
            [
              `Unloaded snapshot "${handle}".`,
              cur
                ? `Active snapshot is now "${cur}".`
                : 'No snapshots remain loaded.',
              mem.collected
                ? `Memory: resident ${formatBytes(mem.rssBefore)} → ${formatBytes(mem.rssAfter)}, JS heap and buffers ${formatBytes(mem.heapBefore)} → ${formatBytes(mem.heapAfter)}.` +
                  (mem.rssAfter > mem.heapAfter * 1.5
                    ? ' Resident memory stays above what is in use because the allocator keeps freed pages for reuse; the next load fills them rather than growing the process.'
                    : '')
                : `Memory: resident ${formatBytes(mem.rssAfter)} (garbage collection could not be triggered, so it is freed at V8's next collection).`,
              ...configChanges,
            ].join('\n'),
          );
        }

        // list
        const all = listSnapshots();
        const cur = getCurrentHandle();
        const cachedLine = cachedRungLine();
        if (all.length === 0) {
          return textResult(
            [
              'No snapshots loaded. Use memlab_load_snapshot first.',
              ...(cachedLine != null ? [cachedLine + '.'] : []),
              ...configChanges,
            ].join('\n'),
          );
        }
        const lines = [`Resident snapshots (${all.length}):`];
        for (const m of all) {
          lines.push(
            `${m.handle === cur ? '→' : ' '} ${m.handle} — ${m.fileName}, ` +
              `${formatBytes(m.totalSize)}, ${formatNumber(m.nodeCount)} nodes (${m.env})`,
          );
        }
        if (cachedLine != null) lines.push(cachedLine + '.');
        if (configChanges.length > 0) lines.push('', ...configChanges);
        return textResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

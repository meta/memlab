/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {boundEvidence} from '../bound-evidence.js';
import {getSnapshot} from '../heap-state.js';
import {resolveRungs, withSnapshotAt} from '../snapshot-borrow.js';
import {structuredResult} from '../structured.js';
import {clampLabel, errorResult, formatNumber} from '../utils.js';
import {censusCollections} from './collection-diff.js';

/** The largest instance of the collection a verdict-table Key names. */
export function collectionByKey(
  snapshot: IHeapSnapshot,
  key: string,
): {node: IHeapNode; key: string} | null {
  const want = key.trim();
  const low = want.toLowerCase();
  const stats = [...censusCollections(snapshot)];
  const names = (k: string, s: (typeof stats)[number][1]) =>
    [k, s.moduleLabel, s.locator].filter((x): x is string => x != null);
  const hit =
    stats.find(([k, s]) => names(k, s).includes(want)) ??
    stats.find(([k, s]) =>
      names(k, s).some(n => n.toLowerCase().includes(low)),
    );
  if (hit == null) return null;
  const top = [...hit[1].ids].sort((a, b) => b.entries - a.entries)[0];
  const node = top != null ? snapshot.getNodeById(top.id) : null;
  return node != null ? {node, key: hit[0]} : null;
}

function report(
  snapshot: IHeapSnapshot,
  node: IHeapNode,
  title: string,
): ReturnType<typeof structuredResult> {
  const b = boundEvidence(snapshot, node);
  const c = b.collection;
  const what =
    c != null
      ? `@${c.id} ${c.name}${b.entries != null ? `, ${formatNumber(b.entries)} entries` : ''}`
      : `@${node.id} ${clampLabel(node.name, 40)}`;
  const text = [
    `## Bound evidence: ${title} (${what})`,
    '',
    `**${b.verdict}** — ${b.summary}.`,
    '',
    ...b.lines.map(l => `- ${l}`),
    '',
    '_`bounded-by-time`: a pending timer that sees the collection and holds one of its keys or values in its own scope (a per-entry expiry or cleanup) will run; `bounded-by-cap`: a cap field (`max…`, `limit`, `capacity`) at or above the current size, or an LRU shape (a Map plus a linked list), sits next to it. Evidence, not proof: read the timer or the cap check in the source before citing it. `numbers not captured`: the bound may exist, but a capture without numeric values cannot show it; re-capture with numbers on before calling it unbounded._',
  ].join('\n');
  return structuredResult(text, {
    verdict: b.verdict,
    summary: b.summary,
    evidence: b.lines,
    collection_id: c?.id ?? null,
    entries: b.entries,
    numbers_captured: b.numbers,
    timers_checked: b.timersChecked,
  });
}

export function registerBoundEvidence(server: McpServer): void {
  server.tool(
    'memlab_bound_evidence',
    'Is this collection bounded by the app? Looks for the two bounds a heap holds: a pending timer (Node.js `Timeout`, a scheduler task record, a browser timer) whose callback sees the collection and holds one of its keys or values in its own scope — a per-entry expiry or cleanup timer, with its delay when numbers were captured (a poller that only sees the collection is listed, not counted) — and a cap next to it: a `max…` / `limit` / `capacity` field on its owner or in its closure scope at or above its current size, or an LRU shape (a Map plus a linked list). Returns `bounded-by-time`, `bounded-by-cap`, `no-bound-found`, or `numbers not captured` when the capture has no numeric values (a cap and a delay are numbers), with one line per piece of evidence. ' +
      'Pass `node_id` (the collection, or a node it holds) or `key` (a collection Key from memlab_verdict_table / memlab_collection_diff), on the loaded snapshot or `snapshot` (path or handle). memlab_validate_finding and the verdict table call it on leak candidates.',
    {
      node_id: z
        .number()
        .int()
        .optional()
        .describe('The collection, or a node a collection holds.'),
      key: z
        .string()
        .optional()
        .describe(
          'A collection Key (`<Module>.<binding>`, `<Owner>.<prop>`), exact else a case-blind substring.',
        ),
      snapshot: z
        .string()
        .optional()
        .describe('A snapshot path or handle (default: the loaded snapshot).'),
    },
    async ({node_id, key, snapshot}) => {
      try {
        if ((node_id == null) === (key == null || key.trim() === '')) {
          return errorResult('Pass exactly one of `node_id` or `key`.');
        }
        const run = (snap: IHeapSnapshot) => {
          if (node_id != null) {
            const node = snap.getNodeById(node_id);
            if (node == null) return errorResult(`No node @${node_id}.`);
            return report(snap, node, `@${node_id}`);
          }
          const hit = collectionByKey(snap, key as string);
          if (hit == null) {
            return errorResult(
              `No collection with a Key like \`${key}\` in this snapshot. Copy a Key from memlab_verdict_table, or pass \`node_id\`.`,
            );
          }
          return report(snap, hit.node, `\`${hit.key}\``);
        };
        if (snapshot == null) return run(getSnapshot());
        const {rungs} = resolveRungs([snapshot]);
        return await withSnapshotAt(rungs[0].localPath, run);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

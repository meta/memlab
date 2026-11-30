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
import type {IHeapSnapshot} from '@memlab/core';
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {findResidentByPath, getSnapshot} from '../heap-state.js';
import {mapResidentFirst, withSnapshotAt} from '../snapshot-borrow.js';
import memlabCore from '@memlab/core';
import {prewarmSidecars} from '../sidecar-prewarm.js';
import {
  ensureSidecar,
  flushSidecarWrites,
  normalizeClassName,
  readSidecarAsync,
  type SnapshotIndex,
} from '../snapshot-index.js';
import {resolveSnapshotPath} from './load-snapshot.js';

const {utils: memlabUtils} = memlabCore;
import {loadRunManifest} from '../run-manifest.js';
import {resolveLadderPaths} from './ladder.js';
import {linearFit} from './ladder-probe.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';

/**
 * Unrevoked `blob:` object URLs.
 *
 * An object URL pins its Blob in the browser's blob registry until
 * `URL.revokeObjectURL`, and those bytes are not in the V8 heap. A leak of
 * them is invisible to every heap-size metric: what IS in the heap is the URL
 * string, the Blob/File wrapper, and — when the page instruments
 * `URL.createObjectURL` — a register entry per live URL. Counting those per
 * rung is the heap-side signal; the bytes come from the page itself (the
 * leak-hunt runner records `object_url_bytes` per rung).
 */

const BLOB_PREFIX = 'blob:';
const MAX_UNIQUE = 200_000;

export interface ObjectUrlCounts {
  blobStrings: number;
  uniqueBlobUrls: number;
  // Objects keyed by `blob:` URLs (an instrumented createObjectURL register).
  registers: number;
  registerEntries: number;
  registerByType: Map<string, number>;
  blobs: number;
  files: number;
  // `<holder class>.<edge>` for the property edges holding `blob:` strings.
  holders: Map<string, number>;
}

export function countObjectUrls(snapshot: IHeapSnapshot): ObjectUrlCounts {
  const out: ObjectUrlCounts = {
    blobStrings: 0,
    uniqueBlobUrls: 0,
    registers: 0,
    registerEntries: 0,
    registerByType: new Map(),
    blobs: 0,
    files: 0,
    holders: new Map(),
  };
  const unique = new Set<string>();
  snapshot.nodes.forEach(node => {
    if (node.isString) {
      if (!node.name.startsWith(BLOB_PREFIX)) return;
      out.blobStrings++;
      if (unique.size < MAX_UNIQUE) unique.add(node.name);
      for (const e of node.referrers) {
        if (e.type !== 'property') continue;
        const key = `${e.fromNode.name || '(anonymous)'}.${String(e.name_or_index)}`;
        out.holders.set(key, (out.holders.get(key) ?? 0) + 1);
      }
      return;
    }
    // A File or Blob is a `native` node on some builds, as `memlab_census`
    // counts them; reading only `object` nodes reported 0 where it saw 206.
    if (node.type === 'object' || node.type === 'native') {
      if (node.name === 'Blob') out.blobs++;
      else if (node.name === 'File') out.files++;
    }
    if (node.type !== 'object') return;
    let entries = 0;
    for (const e of node.references) {
      if (e.type !== 'property') continue;
      const key = e.name_or_index;
      if (typeof key !== 'string' || !key.startsWith(BLOB_PREFIX)) continue;
      entries++;
      let type = '(unknown)';
      for (const ve of e.toNode.references) {
        if (ve.name_or_index === 'type' && ve.toNode.isString) {
          type = ve.toNode.name;
          break;
        }
      }
      out.registerByType.set(type, (out.registerByType.get(type) ?? 0) + 1);
    }
    if (entries > 0) {
      out.registers++;
      out.registerEntries += entries;
    }
  });
  out.uniqueBlobUrls = unique.size;
  return out;
}

const STRING_TYPES = new Set([
  'string',
  'concatenated string',
  'sliced string',
]);

/**
 * The counts a rung's sidecar index answers without its graph: `blob:`
 * strings (a string node's class is its content), Blob/File wrappers, and
 * register entries (holders of a `property` edge named by a `blob:` URL).
 * The holder edges and the register objects need the graph, so they are
 * empty here.
 */
export function objectUrlCountsFromIndex(
  index: SnapshotIndex,
): ObjectUrlCounts {
  const out: ObjectUrlCounts = {
    blobStrings: 0,
    uniqueBlobUrls: 0,
    registers: 0,
    registerEntries: 0,
    registerByType: new Map(),
    blobs: 0,
    files: 0,
    holders: new Map(),
  };
  const unique = new Set<string>();
  for (const [key, [count]] of Object.entries(index.classes)) {
    const sep = key.indexOf('::');
    if (sep < 0) continue;
    const type = key.slice(0, sep);
    const name = key.slice(sep + 2);
    if (STRING_TYPES.has(type)) {
      if (!name.startsWith(BLOB_PREFIX)) continue;
      out.blobStrings += count;
      if (unique.size < MAX_UNIQUE) unique.add(name);
    } else if (type === 'object' || type === 'native') {
      if (name === 'Blob') out.blobs += count;
      else if (name === 'File') out.files += count;
    }
  }
  for (const [name, byType] of Object.entries(index.edgeNames)) {
    if (name.startsWith(BLOB_PREFIX)) {
      out.registerEntries += byType.property ?? 0;
    }
  }
  out.uniqueBlobUrls = unique.size;
  return out;
}

/**
 * A stack frame as `fn @ file:line:col`, or `fn @ file:line` for a frame
 * with no column. A bundled page's frame names its script by URL, and a
 * packaged bundle URL runs to a thousand characters of package ids that said
 * nothing and pushed the function name off the table.
 */
export function shortFrame(frame: string): string {
  const m =
    /^(.*?)\s*\((.+?):(\d+)(?::(\d+))?\)$/.exec(frame) ??
    /^()(.+?):(\d+)(?::(\d+))?$/.exec(frame);
  if (m == null) return frame.slice(0, 120);
  const fn = m[1].trim() || '(anonymous)';
  let file = m[2].split(/[?#]/)[0].replace(/^.*\//, '');
  if (file.length > 40) file = `${file.slice(0, 24)}…`;
  const at = m[4] != null ? `${m[3]}:${m[4]}` : m[3];
  return `${fn.slice(0, 80)} @ ${file}:${at}`;
}

/** Per-rung in-page register totals the runner recorded, by rung index. */
function offHeapByRung(
  runDir: string,
): Array<{urls: number | null; bytes: number | null}> {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
    ) as {rungs?: Array<{off_heap?: Record<string, unknown>}>};
    return (raw.rungs ?? []).map(r => ({
      urls:
        typeof r.off_heap?.object_urls === 'number'
          ? r.off_heap.object_urls
          : null,
      bytes:
        typeof r.off_heap?.object_url_bytes === 'number'
          ? r.off_heap.object_url_bytes
          : null,
    }));
  } catch {
    return [];
  }
}

export interface UrlCreator {
  creator: string;
  stack?: string[];
  count: number;
  bytes: number;
}

/**
 * Per-rung live object URLs grouped by creating frame, as recorded by a
 * runner that traced `URL.createObjectURL` (`off_heap.object_url_creators`).
 */
export function creatorsByRung(runDir: string): Array<UrlCreator[] | null> {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'),
    ) as {rungs?: Array<{off_heap?: Record<string, unknown>}>};
    return (raw.rungs ?? []).map(r => {
      const c = r.off_heap?.object_url_creators;
      return Array.isArray(c) ? (c as UrlCreator[]) : null;
    });
  } catch {
    return [];
  }
}

/**
 * Creators ranked by how fast their live URLs grow: the per-rung count of
 * each, its rate, and the bytes it holds on the last traced rung.
 */
export function creatorTable(
  perRung: Array<UrlCreator[] | null>,
  xs: number[],
  limit = 10,
): Array<{
  creator: string;
  stack: string[];
  counts: Array<number | null>;
  slope: number | null;
  bytes: number;
}> {
  const names = new Map<string, string[]>();
  for (const rung of perRung) {
    for (const c of rung ?? []) {
      if (!names.has(c.creator)) names.set(c.creator, c.stack ?? []);
    }
  }
  const lastTraced = [...perRung].reverse().find(r => r != null) ?? [];
  const rows = [...names].map(([creator, stack]) => {
    const counts = perRung.map(r =>
      r == null ? null : (r.find(c => c.creator === creator)?.count ?? 0),
    );
    const pts = counts
      .map((y, i) => ({x: xs[i], y}))
      .filter((p): p is {x: number; y: number} => p.y != null && p.x != null);
    const slope =
      pts.length >= 2 && new Set(pts.map(p => p.x)).size >= 2
        ? linearFit(
            pts.map(p => p.x),
            pts.map(p => p.y),
          ).slope
        : null;
    const bytes = lastTraced.find(c => c.creator === creator)?.bytes ?? 0;
    return {creator, stack, counts, slope, bytes};
  });
  return rows
    .sort(
      (a, b) =>
        (b.slope ?? -Infinity) - (a.slope ?? -Infinity) || b.bytes - a.bytes,
    )
    .slice(0, limit);
}

function rate(xs: number[], ys: number[]): string {
  if (xs.length < 2 || new Set(xs).size < 2) return '—';
  const fit = linearFit(xs, ys);
  return `${fit.slope >= 0 ? '+' : ''}${fit.slope.toFixed(3)}`;
}

function singleReport(c: ObjectUrlCounts): string {
  const lines = [
    '## Object URLs',
    '',
    markdownTable(
      ['Signal', 'Count'],
      [
        ['`blob:` URL strings (unique)', formatNumber(c.uniqueBlobUrls)],
        ['`blob:` string nodes', formatNumber(c.blobStrings)],
        [
          'createObjectURL register entries',
          c.registers > 0
            ? `${formatNumber(c.registerEntries)} (${[...c.registerByType]
                .map(([t, n]) => `${t} ${formatNumber(n)}`)
                .join(', ')})`
            : '— (no register found)',
        ],
        ['Live `Blob` wrappers', formatNumber(c.blobs)],
        ['Live `File` wrappers', formatNumber(c.files)],
      ],
      new Set([1]),
    ),
  ];
  const holders = [...c.holders].sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (holders.length > 0) {
    lines.push(
      '',
      '**Who holds the URL strings** (property edges):',
      '',
      markdownTable(
        ['Holder.edge', 'URLs'],
        holders.map(([k, n]) => [`\`${k}\``, formatNumber(n)]),
        new Set([1]),
      ),
    );
  }
  lines.push(
    '',
    '_Each live URL pins its Blob OFF the V8 heap until it is revoked, so none of those bytes show in heap size. A URL count that grows with interaction is a leak of that off-heap memory even when the heap is flat. Pass `run_dir` for the per-rung trend and the byte totals the runner recorded._',
  );
  return lines.join('\n');
}

export function registerObjectUrls(server: McpServer): void {
  server.tool(
    'memlab_object_urls',
    'Unrevoked `blob:` object URLs — a leak that every heap-size metric misses, because each live URL pins its Blob in the browser blob registry, OFF the V8 heap. ' +
      'Counts `blob:` URL strings, the entries of an instrumented `URL.createObjectURL` register (grouped by File/Blob/MediaSource), live Blob/File wrappers, and which property edges hold the URLs. ' +
      'With `run_dir` (or `paths`) it counts every rung and reports per-cycle rates, plus the in-page register byte totals the leak-hunt runner records per rung (`object_url_bytes`). Only the last rung is parsed (for the holder edges and register types); the others are counted from their sidecar index, or from memory when already parsed (`detail: "all"` parses every rung). When the round traced `URL.createObjectURL` (runner `--trace-object-urls`), it also ranks the CREATORS of the live URLs (calling frame, count per rung, rate, bytes) and prints the stack of the fastest-growing one. Without either it reads the loaded snapshot.',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          'A leak-hunt run directory: count every rung (and the settle rung) and read the per-rung off-heap byte totals from its run.json.',
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Ordered snapshot paths, oldest first (or ["ladder:<name>"]), instead of run_dir.',
        ),
      detail: z
        .enum(['last', 'all'])
        .optional()
        .default('last')
        .describe(
          'Which rungs are read from their graph: `last` (default) parses only the last rung, for the holder edges and register types, and counts the others from their sidecar index (or from memory when already parsed); `all` parses every rung.',
        ),
    },
    async ({run_dir, paths, detail}) => {
      try {
        if (run_dir == null && (paths == null || paths.length === 0)) {
          return toolResult(singleReport(countObjectUrls(getSnapshot())));
        }
        let rungPaths: string[];
        let axis: number[] | null = null;
        let settlePath: string | null = null;
        let offHeap: Array<{urls: number | null; bytes: number | null}> = [];
        if (run_dir != null) {
          const manifest = loadRunManifest(run_dir);
          rungPaths = manifest.paths;
          axis = manifest.cyclesPerRung;
          settlePath = manifest.settleRungPath;
          offHeap = offHeapByRung(run_dir);
        } else {
          rungPaths = resolveLadderPaths(paths as string[]).paths;
        }
        if (rungPaths.length === 0) {
          return errorResult(
            new Error('No rungs to count: the ladder is empty.'),
          );
        }
        const visits =
          settlePath != null ? [...rungPaths, settlePath] : rungPaths;
        const lastAt = rungPaths.length - 1;
        // Only the last rung needs its graph (holders, register types); a
        // rung already in memory is counted from it, the rest from their
        // sidecar index, built in parallel workers when missing.
        const fromIndex = visits.map(
          (p, i) =>
            detail !== 'all' && i !== lastAt && findResidentByPath(p) == null,
        );
        // A compressed rung is left to the inline path, which decompresses it.
        const prewarm = await prewarmSidecars(
          visits
            .filter((p, i) => fromIndex[i] && fs.existsSync(p))
            .map(p => ({sidecarBase: p, localPath: p})),
        );
        let parsedForIndex = prewarm.built;
        const counted = await mapResidentFirst(
          visits,
          p => p,
          async (p, i) => {
            if (!fromIndex[i]) {
              return withSnapshotAt(p, snap => countObjectUrls(snap));
            }
            const index = await readSidecarAsync(p);
            if (index != null) return objectUrlCountsFromIndex(index);
            // No sidecar: one light parse counts the rung from its graph and
            // leaves a sidecar for the next call.
            parsedForIndex++;
            const snap = await memlabUtils.getSnapshotFromFile(
              resolveSnapshotPath(p).localPath,
              {buildNodeIdIndex: true, verbose: false},
            );
            ensureSidecar(snap, p, normalizeClassName);
            return countObjectUrls(snap);
          },
        );
        const indexed = fromIndex.filter(Boolean).length;
        // Written before the reply, so a server that exits right after it
        // (a one-shot CLI call) still leaves the sidecars for the next call.
        if (parsedForIndex > 0) await flushSidecarWrites();
        const rows = rungPaths.map((p, i) => ({
          label: p.replace(/^.*\//, ''),
          c: counted[i],
        }));
        const settle = settlePath != null ? counted[rungPaths.length] : null;
        // An axis that does not match the rungs is dropped, so the rate is
        // labeled per rung rather than mislabeled per cycle.
        if (axis != null && axis.length !== rows.length) axis = null;
        const xs = axis ?? rows.map((_, i) => i);
        const unit = axis != null ? 'cycle' : 'rung';
        const haveBytes = offHeap.some(o => o.bytes != null);
        const series: Array<[string, number[]]> = [
          ['`blob:` URLs (unique)', rows.map(r => r.c.uniqueBlobUrls)],
          ['register entries', rows.map(r => r.c.registerEntries)],
          ['Blob wrappers', rows.map(r => r.c.blobs)],
          ['File wrappers', rows.map(r => r.c.files)],
        ];
        const settleVals = settle
          ? [
              settle.uniqueBlobUrls,
              settle.registerEntries,
              settle.blobs,
              settle.files,
            ]
          : null;
        const table = series.map(([name, ys], i) => [
          name,
          ...ys.map(v => formatNumber(v)),
          ...(settleVals != null ? [formatNumber(settleVals[i])] : []),
          rate(xs, ys),
        ]);
        if (haveBytes) {
          const bytes = rows.map((_, i) => offHeap[i]?.bytes ?? null);
          // Fitted over the rungs that recorded bytes only: a rung that
          // failed to record is not a rung with 0 bytes.
          const measured = bytes
            .map((b, i) => ({b, x: xs[i]}))
            .filter((p): p is {b: number; x: number} => p.b != null);
          table.push([
            'register bytes (in-page)',
            ...bytes.map(b => (b == null ? '—' : formatBytes(b))),
            ...(settleVals != null ? ['—'] : []),
            rate(
              measured.map(p => p.x),
              measured.map(p => p.b / 1024),
            ) + ' KB',
          ]);
        }
        const lines = [
          '## Object URLs across the ladder',
          '',
          markdownTable(
            [
              'Signal',
              ...rows.map((r, i) => (axis != null ? `c${xs[i]}` : r.label)),
              ...(settle != null ? ['settled'] : []),
              `Δ/${unit}`,
            ],
            table,
          ),
          '',
        ];
        const last = rows[rows.length - 1].c;
        const holders = [...last.holders]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8);
        if (holders.length > 0) {
          lines.push(
            `**Holders of the URL strings on the last rung:** ${holders
              .map(([k, n]) => `\`${k}\` ${formatNumber(n)}`)
              .join(', ')}`,
            '',
          );
        }
        const creators =
          run_dir != null ? creatorsByRung(run_dir).slice(0, rows.length) : [];
        if (creators.some(c => c != null)) {
          const ranked = creatorTable(creators, xs);
          lines.push(
            '**Who created the live URLs** (traced `URL.createObjectURL`, grouped by the calling frame):',
            '',
            markdownTable(
              [
                'Creator',
                ...rows.map((r, i) => (axis != null ? `c${xs[i]}` : r.label)),
                `Δ/${unit}`,
                'Bytes (last rung)',
              ],
              ranked.map(r => [
                `\`${shortFrame(r.creator)}\``,
                ...r.counts.map(c => (c == null ? '—' : formatNumber(c))),
                r.slope == null
                  ? '—'
                  : `${r.slope >= 0 ? '+' : ''}${r.slope.toFixed(3)}`,
                formatBytes(r.bytes),
              ]),
            ),
            '',
          );
          const top = ranked.find(r => (r.slope ?? 0) > 0.01);
          if (top != null && top.stack.length > 1) {
            lines.push(
              `Fastest-growing creator's stack: ${top.stack.map(f => `\`${shortFrame(f)}\``).join(' ← ')}`,
              '',
            );
          }
        } else if (run_dir != null) {
          lines.push(
            "_No creator stacks in this run.json. Re-run the round with the runner's `--trace-object-urls` to name the code creating each live URL._",
            '',
          );
        }
        if (!haveBytes && run_dir != null) {
          lines.push(
            '_No `object_url_bytes` in this run.json: the page has no instrumented register, or the round predates the runner recording it. The counts above are still the trend; the pinned BYTES are not visible from the heap._',
            '',
          );
        }
        if (indexed > 0) {
          lines.push(
            `_${indexed} of ${visits.length} rung(s) were counted without a full parse, from their sidecar index${parsedForIndex > 0 ? ` (${parsedForIndex} had none and got one from a light parse)` : ''}; the holders and register types are the last rung's. \`detail: "all"\` parses every rung._`,
            '',
          );
        }
        lines.push(
          '_A URL count rising per cycle and not falling on the settle rung is unrevoked object URLs: their Blobs stay pinned off-heap. Name the creator from the holder edges above, then check that every `createObjectURL` on that path has a matching `revokeObjectURL`._',
        );
        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

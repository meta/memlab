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
import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import fs from 'fs';
import path from 'path';
import {z} from 'zod';
import {resolveLadderInputs, segmentEachArg} from '../run-manifest.js';
import {withSnapshotAt} from '../snapshot-borrow.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  pathsHeader,
  sanitizeForTable,
  toolResult,
} from '../utils.js';
import {
  fingerprintOf,
  loadFindingIndex,
  lookupFindingIn,
  normalizeRetainerPath,
  possibleSameFinding,
  workstreamFromRun,
  type LoadedFindingIndex,
} from './finding-index.js';
import {sourceOfNode} from './module-attribution.js';
import {formatTraceChain, traceToKey} from './retainer-summary.js';
import {clusterByRetainerPath, renderClusterChain} from './trace-all.js';
import {
  computeSequenceTrends,
  normalizeClassName,
  type SequenceRow,
} from './sequence-analysis.js';

/**
 * `memlab_growth_atlas`: every growing cluster of a ladder in one markdown
 * file. The per-class growth is `memlab_leak_report`'s trend pass (class
 * histograms per rung, so it needs no node-id pairing between rungs); each
 * growing class is placed at the holder its sampled last-rung instances
 * share most (`memlab_trace_all`'s path clustering, production paths), and
 * classes under one normalized holder path are one cluster. Each cluster carries its bytes per cycle, source module and
 * finding-index verdict, so a long investigation can work down one file
 * instead of tracing one candidate at a time.
 */

export interface AtlasClass {
  name: string;
  type: string;
  netCount: number;
  netSize: number;
}

export interface AtlasCluster {
  /** The normalized holder path its classes share. */
  key: string;
  /** That holder path, as printed (`… --edge--> ⋯`); null when untraceable. */
  holder: string | null;
  /** Its last hops, for one-line summaries. */
  tail: string;
  /** The largest class's example path down to the instance, for lookups. */
  trace: string | null;
  classes: AtlasClass[];
  netCount: number;
  netSize: number;
  /** Last-rung instances of the largest class. */
  exampleIds: number[];
  /** Retained only through dev tooling: no production path. */
  devOnly: boolean;
  /**
   * A generic engine class (`(array)`, `system / …`): its growth is spread
   * over many holders, so it is not placed under the holder of its newest
   * sample; `sampleHolder` is that holder, shown as a sample only.
   */
  generic?: boolean;
  sampleHolder?: string | null;
  module?: string | null;
  verdict?: string;
}

/** A growing class and the holder most of its sampled instances share. */
export interface PlacedClass {
  cls: AtlasClass;
  key: string | null;
  holder: string | null;
  tail: string | null;
  trace: string | null;
  exampleIds: number[];
  devOnly: boolean;
  generic?: boolean;
  sampleHolder?: string | null;
}

const GENERIC_TYPES = new Set(['array', 'hidden', 'code', 'object shape']);

/**
 * An engine class whose instances back every kind of object: `(array)`,
 * `(object elements)`, `system / Context`, an unnamed node. Its newest
 * instances say which holder allocated last, not which one grew.
 */
export function isGenericClass(k: {name: string; type: string}): boolean {
  return (
    k.name === '' ||
    GENERIC_TYPES.has(k.type) ||
    k.name.startsWith('system / ') ||
    /^\((object elements|object properties|array|internal array)\)$/.test(
      k.name,
    )
  );
}

/** A class's display name: an unnamed node reads as its type. */
export function className(k: {name: string; type: string}): string {
  return k.name !== '' ? k.name : `(${k.type})`;
}

/**
 * Group classes by the normalized holder path they hang from, largest
 * self-size growth first. An untraceable class is a cluster of its own.
 */
export function clusterClasses(placed: readonly PlacedClass[]): AtlasCluster[] {
  const byKey = new Map<string, AtlasCluster>();
  const sorted = [...placed].sort((a, b) => b.cls.netSize - a.cls.netSize);
  for (const p of sorted) {
    // Keyed by type too, as the rows are: `Foo` objects and the `Foo`
    // closure are two populations.
    const key =
      p.generic === true
        ? `(generic) ${p.cls.type}::${className(p.cls)}`
        : (p.key ??
          `(no traceable instance) ${p.cls.type}::${className(p.cls)}`);
    let c = byKey.get(key);
    if (c == null) {
      c = {
        key,
        holder: p.generic === true ? null : p.holder,
        tail:
          p.generic === true
            ? '(spread over many holders)'
            : (p.tail ?? `(no traceable instance) ${className(p.cls)}`),
        trace: p.generic === true ? null : p.trace,
        classes: [],
        netCount: 0,
        netSize: 0,
        exampleIds: p.exampleIds.slice(0, 3),
        devOnly: p.generic === true ? false : p.devOnly,
        ...(p.generic === true
          ? {generic: true, sampleHolder: p.sampleHolder ?? null}
          : {}),
      };
      byKey.set(key, c);
    }
    c.classes.push(p.cls);
    c.netCount += p.cls.netCount;
    c.netSize += p.cls.netSize;
  }
  return [...byKey.values()].sort((a, b) => b.netSize - a.netSize);
}

/** The finding-index verdict for one cluster, as one short cell. */
export function clusterVerdict(
  loaded: LoadedFindingIndex,
  c: AtlasCluster,
): string {
  if (c.trace == null) return '—';
  const classes = c.classes.map(className);
  const hit = lookupFindingIn(loaded, c.trace, classes);
  if (hit.verdict !== 'NEW') {
    return `${hit.verdict}${hit.round != null ? ` (${hit.round})` : ''}`;
  }
  if (hit.indexEmpty) return 'NEW (index empty)';
  const signature = normalizeRetainerPath(c.trace);
  const maybe = possibleSameFinding(
    loaded.index,
    signature,
    classes,
    fingerprintOf(signature, classes),
  );
  if (maybe.length === 0) return 'NEW';
  const f = maybe[0].f;
  return `NEW, maybe \`${f.fingerprint}\` ${f.status}${f.title != null ? ` "${f.title.slice(0, 40)}"` : ''}`;
}

const clip = (s: string, room: number): string =>
  s.length > room ? `${s.slice(0, room - 1)}…` : s;

function perCycle(bytes: number, cycles: number | null): string {
  return cycles != null && cycles > 0
    ? formatBytes(Math.round(bytes / cycles))
    : '—';
}

function classText(k: AtlasClass): string {
  return `\`${clip(className(k), 60)}\` (${k.type}) +${formatNumber(k.netCount)}, +${formatBytes(k.netSize)}`;
}

/** `<tail> → <Class>` (+N classes), for a table cell or a summary line. */
function clusterLabel(c: AtlasCluster, room: number): string {
  const top = clip(className(c.classes[0]), 40);
  const more = c.classes.length > 1 ? ` +${c.classes.length - 1}` : '';
  return `${clip(c.tail, room)} → ${top}${more}`;
}

export interface AtlasContext {
  first: string;
  last: string;
  cycles: number | null;
  rungs: number;
  generated: string;
}

/** The atlas file: a summary table, then one section per cluster. */
export function renderAtlas(
  clusters: readonly AtlasCluster[],
  ctx: AtlasContext,
): string {
  const lines: string[] = [
    '# Growth atlas',
    '',
    `${formatNumber(ctx.rungs)} rungs, \`${ctx.first}\` → \`${ctx.last}\`` +
      (ctx.cycles != null ? `, ${formatNumber(ctx.cycles)} cycles` : '') +
      `; ${formatNumber(clusters.length)} cluster(s). Generated ${ctx.generated}.`,
    '',
    'Growth is the self size each class added between the first and last rung (class histograms per rung, as `memlab_leak_report` counts it); each class sits under the holder most of its sampled last-rung instances share, on the path a production build keeps (dev-tooling edges avoided). A cluster is a lead, not a verdict: confirm it with the retainer_trace call in its section.',
    '',
    markdownTable(
      ['#', 'Holder → classes', 'Self added', 'Bytes/cycle', 'Verdict'],
      clusters.map((c, i) => [
        String(i + 1),
        sanitizeForTable(clusterLabel(c, 70)),
        `+${formatBytes(c.netSize)}`,
        perCycle(c.netSize, ctx.cycles),
        sanitizeForTable(c.verdict ?? '—'),
      ]),
      new Set([2, 3]),
    ),
    '',
  ];
  clusters.forEach((c, i) => {
    const top = c.classes[0];
    lines.push(
      `## ${i + 1}. ${sanitizeForTable(clip(className(top), 60))}${c.classes.length > 1 ? ` and ${c.classes.length - 1} more class(es)` : ''}`,
      '',
      c.generic === true
        ? `- Held by: no single holder — a generic engine class backs many kinds of object, so its growth is not one holder's.${c.sampleHolder != null ? ` Its newest sample sits under \`${c.sampleHolder}\`; that holder's own growth is not this total.` : ''} \`memlab_cohort_owners({classes: [${JSON.stringify(className(top))}]})\` tallies the owners of its newest instances.`
        : `- Held by: ${c.holder != null ? `\`${c.holder}\`` : 'no traceable instance in the last rung'}${c.devOnly ? ' (DEV-ONLY: no production path)' : ''}`,
      `- Growth: +${formatNumber(c.netCount)} objects, +${formatBytes(c.netSize)} self; ${perCycle(c.netSize, ctx.cycles)}/cycle`,
      `- Classes: ${c.classes.slice(0, 5).map(classText).join('; ')}${c.classes.length > 5 ? `; +${c.classes.length - 5} more` : ''}`,
      `- Module: ${c.module != null ? `\`${c.module}\`` : '—'}`,
      `- Finding index: ${c.verdict ?? '—'}`,
      ...(c.exampleIds.length > 0
        ? [
            `- Examples (last rung): ${c.exampleIds.map(id => `@${id}`).join(', ')}`,
            `- Next: \`memlab_load_snapshot({file_path: ${JSON.stringify(ctx.last)}})\` → \`memlab_retainer_trace({node_id: ${c.exampleIds[0]}})\``,
          ]
        : []),
      '',
    );
  });
  return lines.join('\n');
}

/** The reply: the top rows and where the atlas was written. */
export function atlasSummary(
  clusters: readonly AtlasCluster[],
  cycles: number | null,
  file: string,
  top = 10,
): string {
  return [
    `## Growth atlas: ${formatNumber(clusters.length)} cluster(s)`,
    '',
    ...clusters
      .slice(0, top)
      .map(
        (c, i) =>
          `${i + 1}. ${clusterLabel(c, 90)} — +${formatBytes(c.netSize)}, ${perCycle(c.netSize, cycles)}/cycle — ${c.verdict ?? '—'}`,
      ),
    ...(clusters.length > top
      ? [`… ${formatNumber(clusters.length - top)} more in the file.`]
      : []),
    '',
    `Full atlas (path, classes, module, verdict and a retainer_trace call per cluster): \`${file}\``,
  ].join('\n');
}

/** Traceable instances kept per class, highest ids first. */
const SAMPLES = 8;

/** Hops of the holder path a one-line summary shows. */
const TAIL_HOPS = 3;

/**
 * Place each growing class under the holder most of its sampled last-rung
 * instances share: `memlab_trace_all`'s path clustering on production paths,
 * with the instance itself dropped from the key so classes held by one
 * holder through one edge meet.
 */
function placeClasses(
  snapshot: IHeapSnapshot,
  rows: readonly SequenceRow[],
): PlacedClass[] {
  const samples = new Map<string, IHeapNode[]>(rows.map(r => [r.key, []]));
  snapshot.nodes.forEach(node => {
    if (node.id <= 3 || !node.hasPathEdge) return;
    const list = samples.get(`${node.type}::${normalizeClassName(node.name)}`);
    if (list == null) return;
    if (list.length < SAMPLES || node.id > list[list.length - 1].id) {
      let i = list.length;
      while (i > 0 && list[i - 1].id < node.id) i--;
      list.splice(i, 0, node);
      if (list.length > SAMPLES) list.pop();
    }
  });
  return rows.map(r => {
    const cls = {
      name: r.name,
      type: r.type,
      netCount: r.netCount,
      netSize: r.netSize,
    };
    const {clusters} = clusterByRetainerPath(
      samples.get(r.key) ?? [],
      true,
      SAMPLES,
      undefined,
      snapshot,
    );
    const top = clusters[0];
    const generic = isGenericClass(cls);
    if (top == null || top.steps.length < 2) {
      return {
        cls,
        key: null,
        holder: null,
        tail: null,
        trace: null,
        exampleIds: [],
        devOnly: false,
        ...(generic ? {generic, sampleHolder: null} : {}),
      };
    }
    const holderSteps = top.steps.slice(0, -1);
    const tailSteps = holderSteps.slice(-TAIL_HOPS);
    if (generic) {
      return {
        cls,
        key: null,
        holder: null,
        tail: null,
        trace: null,
        exampleIds: top.exampleIds,
        devOnly: false,
        generic,
        sampleHolder: renderClusterChain(tailSteps),
      };
    }
    return {
      cls,
      key: `${top.devOnly === true ? 'dev-only|' : ''}${traceToKey(holderSteps, true)}`,
      holder: renderClusterChain(holderSteps),
      tail:
        (holderSteps.length > TAIL_HOPS ? '… ' : '') +
        renderClusterChain(tailSteps).replace(/ --([^>]*)--> ⋯$/, ' .$1'),
      trace: formatTraceChain(top.steps),
      exampleIds: top.exampleIds,
      devOnly: top.devOnly === true,
    };
  });
}

/** Growing classes the atlas places: the largest by self size added. */
const MAX_CLASSES = 80;

export function registerGrowthAtlas(server: McpServer): void {
  server.tool(
    'memlab_growth_atlas',
    'Every growing cluster of a ladder in ONE markdown file, for working down a list instead of tracing one candidate at a time. ' +
      "Runs `memlab_leak_report`'s trend pass (per-class growth across the rungs; no node-id pairing, so it holds on captures that renumber objects), places each growing class at the retainer path most of its traceable last-rung instances share, and merges classes on one normalized path into a cluster. A generic engine class (`(object elements)`, `system / …`, an unnamed node) is its own cluster with no holder: its growth is spread over many holders, so the holder of its newest sample is shown as a sample, not as the owner of the total. " +
      'Per cluster: the retainer path, objects and self bytes added, bytes per cycle (from run.json), its classes, the source module, the finding-index verdict (NEW / KNOWN / KNOWN-AND-FIXED / RETRACTED, or a likely match), example ids and a ready `memlab_retainer_trace` call. ' +
      'Writes `<run_dir>/analysis/growth_atlas.md` (or `out`) and returns the top 10 lines and the path. Runs as a background job by default (`background: false` for the foreground).',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          "A leak-hunt round's output directory: the rungs and the cycle count come from run.json, and the atlas goes to its `analysis/`.",
        ),
      segment: segmentEachArg(),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Snapshot paths, OLDEST FIRST (2+), instead of `run_dir`. The atlas then goes next to the last rung unless `out` is given.',
        ),
      top_n: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(20)
        .describe('Clusters to write (default 20).'),
      min_bytes: z
        .number()
        .optional()
        .default(32 * 1024)
        .describe(
          'Smallest self-size growth of a cluster to write (default 32 KB).',
        ),
      min_growth_count: z
        .number()
        .optional()
        .default(50)
        .describe(
          'Only classes whose instance count grew by at least this (default 50, as memlab_leak_report).',
        ),
      out: z
        .string()
        .optional()
        .describe(
          'Where to write the atlas (default `<run_dir>/analysis/growth_atlas.md`).',
        ),
      workstream: z
        .string()
        .optional()
        .describe(
          'Finding-index workstream for the verdicts (default: the one run.json names).',
        ),
      background: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Default true: start a job and return its id at once (collect with `memlab_job_status({job_id, wait_s: 90})`). `false` runs in the foreground.',
        ),
    },
    async ({
      run_dir,
      segment,
      paths,
      top_n,
      min_bytes,
      min_growth_count,
      out,
      workstream,
    }) => {
      try {
        const t0 = Date.now();
        const inputs = resolveLadderInputs({run_dir, segment, paths});
        const {steps, rows} = await computeSequenceTrends(inputs.paths, {
          minGrowthCount: min_growth_count,
          toolName: 'memlab_growth_atlas',
        });
        const first = steps[0];
        const last = steps[steps.length - 1];
        const cycles =
          inputs.cyclesPerRung != null && inputs.cyclesPerRung.length >= 2
            ? inputs.cyclesPerRung[inputs.cyclesPerRung.length - 1] -
              inputs.cyclesPerRung[0]
            : (inputs.cycles ?? null);
        const growing = rows
          .filter(r => r.artifact == null && r.netCount > 0 && r.netSize > 0)
          .sort((a, b) => b.netSize - a.netSize)
          .slice(0, MAX_CLASSES);
        const loaded = loadFindingIndex(
          workstream ??
            (run_dir != null && run_dir !== ''
              ? workstreamFromRun(run_dir)
              : undefined),
        );
        const clusters = await withSnapshotAt(last.localPath, snapshot => {
          const shown = clusterClasses(placeClasses(snapshot, growing))
            .filter(c => c.netSize >= min_bytes)
            .slice(0, top_n);
          for (const c of shown) {
            const example =
              c.exampleIds.length > 0
                ? snapshot.getNodeById(c.exampleIds[0])
                : null;
            c.module =
              example != null ? sourceOfNode(snapshot, example).module : null;
            c.verdict = clusterVerdict(loaded, c);
          }
          return shown;
        });
        const file =
          out ??
          (run_dir != null && run_dir !== ''
            ? path.join(run_dir, 'analysis', 'growth_atlas.md')
            : path.join(path.dirname(last.localPath), 'growth_atlas.md'));
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(
          file,
          renderAtlas(clusters, {
            first: first.localPath,
            last: last.localPath,
            cycles,
            rungs: steps.length,
            generated: new Date().toISOString(),
          }),
        );
        const header = pathsHeader(steps.map(s => s.label));
        if (clusters.length === 0) {
          return toolResult(
            `No growing cluster added at least ${formatBytes(min_bytes)} of self size across the ladder. Wrote an empty atlas to \`${file}\`; lower \`min_bytes\` or \`min_growth_count\` to see smaller growth.`,
            header,
          );
        }
        return toolResult(
          `${atlasSummary(clusters, cycles, file)}\n\n_${((Date.now() - t0) / 1000).toFixed(1)} s_`,
          header,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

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
import {excludableFamilies, excludedFamilies} from '../excluded-families.js';
import type {ExcludedFamily} from '../excluded-families.js';
import {loadFamilies} from '../known-families.js';
import type {KnownFamily} from '../known-families.js';
import {z} from 'zod';
import {artifactLabel} from '../artifact-classes.js';
import {DEV_ROOTS_PARAM, invalidDevRootPattern} from './dev-artifacts.js';
import {computeHeapBudget, devFamilyBytes} from '../heap-budget.js';
import type {IHeapSnapshot} from '@memlab/core';
import {findDeclaredCollection} from './positive-controls.js';
import {freedByReleasing, reachabilityOf} from './what-if.js';
import type {Reachability} from './what-if.js';
import {enumerateMapEntries, enumerateSetElements} from '../utils.js';
import type {HeapBudget} from '../heap-budget.js';
import {
  armScanBudgetFor,
  resolveRungs,
  scaledTimeoutMs,
  withSnapshotAt,
} from '../snapshot-borrow.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  pathsHeader,
  toolResult,
} from '../utils.js';

/**
 * One call for "how much of this heap is not the app, and did the app itself
 * move?"
 *
 * The structural baseline currently requires composing three tools by hand —
 * `app_heap` for the bundle/code/app split, `dev_artifacts` for the React DEV /
 * Fast Refresh / console / a11y families, and `explain_delta --include-artifacts`
 * for JIT warmup, which `dev_artifacts` deliberately does not count. Skipping any
 * of the three produces a confident wrong answer rather than a gap: one measured
 * round showed +67 MB of aggregate growth that was ~85-90% React DEV tooling
 * with app memory flat, and the artifact share across a single sweep ranged from
 * 2.0% to 18.5%. Reported without the composition, that round is a leak.
 *
 * The `app_delta` is therefore the headline, not the total delta: it is the only
 * number in the report that a production build would also show.
 */

const DEV_FAMILY_LABEL: Record<string, string> = {
  console: 'DevTools console (CDP inspector)',
  a11y: 'a11y / CDP automation cache',
  devGlobal: 'dev/extension global or declared dev root',
  reactDebugStack: 'React DEV owner stack (_debugStack)',
  reactFastRefresh: 'React Fast Refresh registry ($RefreshSig$)',
  harness: 'automation/devtools bridge (test harness)',
  frameworkDev: 'framework dev-server state (Next.js dev debug channel)',
};

function budgetRows(budget: HeapBudget): string[][] {
  const pct = (n: number): string =>
    budget.total > 0 ? `${((n / budget.total) * 100).toFixed(1)}%` : '—';
  return [
    ['App', formatBytes(budget.app), pct(budget.app)],
    ['Bundle / source text', formatBytes(budget.bundle), pct(budget.bundle)],
    ['Code / bytecode', formatBytes(budget.code), pct(budget.code)],
    [
      'Dev/automation-retained',
      formatBytes(budget.devOnly),
      pct(budget.devOnly),
    ],
    ['Known artifacts', formatBytes(budget.artifact), pct(budget.artifact)],
    ...(budget.otherRealms > 0
      ? [
          [
            'Other realms',
            formatBytes(budget.otherRealms),
            pct(budget.otherRealms),
          ],
        ]
      : []),
  ];
}

function signed(n: number): string {
  return `${n >= 0 ? '+' : '-'}${formatBytes(Math.abs(n))}`;
}

/**
 * Each registered family's change between two rungs. A root found at one end
 * only has no delta: subtracting it would count the whole family as growth or
 * shrinkage.
 */
export function familyDeltas(
  target: ReadonlyArray<Pick<ExcludedFamily, 'family' | 'root' | 'bytes'>>,
  base: ReadonlyArray<Pick<ExcludedFamily, 'root' | 'bytes'>>,
  targetLabel: string,
  baseLabel: string,
): Array<{label: string; delta: number | null; missing: string | null}> {
  return target.map((f, i) => {
    const b = base[i];
    const missing =
      f.root == null && b?.root == null
        ? 'not found'
        : f.root == null
          ? `not found at ${targetLabel}, not subtracted`
          : b?.root == null
            ? `not found at ${baseLabel}, not subtracted`
            : null;
    return {
      label: f.family.label,
      delta: missing == null ? f.bytes - b.bytes : null,
      missing,
    };
  });
}

export function registerArtifactBudget(server: McpServer): void {
  server.tool(
    'memlab_artifact_budget',
    'ONE number for "how much of this heap is not the application", broken down by source — and, with a baseline, how much of the growth was the app rather than the tooling. ' +
      'Composes what otherwise takes three separate tools and a manual reconciliation: `memlab_app_heap` (bundle/code/app split), `memlab_dev_artifacts` (React DEV, Fast Refresh, CDP console, a11y) and the JIT-warmup family that `dev_artifacts` explicitly does NOT count.\n\n' +
      'Run it before quoting any growth number. Composing only two of the three produces a confident wrong answer, not a visible gap: one measured round showed +67 MB of aggregate growth that was ~85-90% React DEV tooling with app memory flat, and across a single sweep the artifact share ranged from 2.0% to 18.5%. ' +
      'With `baseline` set, **app_delta is the headline** — it is the only figure in the report that a production build would also show.',
    {
      target: z
        .string()
        .describe(
          'Snapshot to budget. Local path, manifold:// URL, or bare filename.',
        ),
      baseline: z
        .string()
        .optional()
        .describe(
          'Earlier rung. When given, every bucket is diffed and the APP delta is reported separately from the total — the difference between "the heap grew 67 MB" and "the app grew 4 MB".',
        ),
      max_file_size_mb: z
        .number()
        .optional()
        .describe('Per-file size ceiling, matching memlab_load_snapshot.'),
      windows: z
        .array(
          z.object({
            name: z.string(),
            edge: z.string(),
            value_keys: z.array(z.string()).optional(),
          }),
        )
        .optional()
        .describe(
          "Collections the app bounds by a retention window (a 30-minute trace buffer, a TTL cache), as `{name, edge, value_keys?}`: the edge that binds the Map/Set/Array, and the property names its values carry for a minified build. With `baseline`, their retained growth is reported and `app_delta` is also given without it. The battery passes the round's `map-size` positive controls.",
        ),
      families: z
        .string()
        .optional()
        .describe(
          'A known-families JSON file. Families with `kind` ("dev_only" or "bounded_window") and a `locator` (a stable key such as `Profiler.seen`) are measured by what their root retains, and `app_delta` is also given without them. The battery passes run.json `families_file`.',
        ),
      harness_as_app: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Count the measurement harness's injected wrappers (functions marked `__memlabHarness`, or `{self, key, orig}` pass-through closures) and `__memlab*` globals as App. Default false: they are Dev/automation-retained, and the functions they wrap stay App. `MEMLAB_HARNESS_AS_APP=1` sets it for every tool.",
        ),
      dev_roots: DEV_ROOTS_PARAM,
    },
    async ({
      target,
      baseline,
      max_file_size_mb,
      windows,
      families,
      harness_as_app,
      dev_roots,
    }) => {
      try {
        const bad = invalidDevRootPattern(dev_roots);
        if (bad != null) {
          return errorResult(
            new Error(`dev_roots: ${JSON.stringify(bad)} is not a valid regex`),
          );
        }
        const paths = baseline != null ? [baseline, target] : [target];
        const {rungs, largestMB} = resolveRungs(paths, max_file_size_mb);
        const targetRung = rungs[rungs.length - 1];
        const baseRung = baseline != null ? rungs[0] : null;
        // `computeHeapBudget` walks every node, so it is subject to the same
        // 90s scan guardrail as any other full-heap tool. Scale it from the
        // capture size rather than losing a large snapshot to the default.
        const scanBudgetMs = scaledTimeoutMs(largestMB);

        const declared = windows ?? [];
        let excludable: KnownFamily[] = [];
        let familiesError: string | null = null;
        if (families != null) {
          try {
            excludable = excludableFamilies(loadFamilies(families));
          } catch (err: unknown) {
            familiesError = err instanceof Error ? err.message : String(err);
          }
        }
        const measure = (snap: IHeapSnapshot) => {
          // The unremoved reachability walk is the same for every window.
          let reach: Reachability | null = null;
          return {
            budget: computeHeapBudget(snap, {
              ...(harness_as_app ? {harness: false} : {}),
              ...(dev_roots != null && dev_roots.length > 0
                ? {devRoots: dev_roots}
                : {}),
            }),
            excluded:
              excludable.length > 0
                ? excludedFamilies(snap, excludable, () => '')
                : [],
            windows: declared.map(w => {
              const hit = findDeclaredCollection(
                snap,
                w.edge,
                w.value_keys ?? [],
              );
              if (hit == null) return null;
              // The entries, not the collection: an entry with a cleanup timer
              // has two holders, so the Map alone dominates almost nothing.
              const values =
                hit.node.name === 'Map'
                  ? enumerateMapEntries(hit.node).map(e => e.value)
                  : hit.node.name === 'Set'
                    ? enumerateSetElements(hit.node)
                    : hit.node.references
                        .filter(e => e.type === 'element')
                        .map(e => e.toNode);
              const ids = values.flatMap(v =>
                v != null && v.type === 'object' ? [v.id] : [],
              );
              return {
                bytes:
                  ids.length > 0
                    ? freedByReleasing(
                        snap,
                        ids,
                        (reach ??= reachabilityOf(snap)),
                      ).bytes
                    : hit.node.retainedSize,
                entries: hit.entries,
                byShape: hit.byShape,
              };
            }),
          };
        };
        let base: ReturnType<typeof measure> | null = null;
        if (baseRung != null) {
          armScanBudgetFor(scanBudgetMs);
          base = await withSnapshotAt(baseRung.localPath, measure);
        }
        armScanBudgetFor(scanBudgetMs);
        const measured = await withSnapshotAt(targetRung.localPath, measure);
        const baseBudget = base?.budget ?? null;
        const budget = measured.budget;

        const nonApp = budget.total - budget.app;
        const nonAppPct = budget.total > 0 ? (nonApp / budget.total) * 100 : 0;

        const lines: string[] = [];
        lines.push('## Artifact budget');
        lines.push('');
        lines.push(
          `**${nonAppPct.toFixed(1)}% of \`${targetRung.label}\` is not the application** ` +
            `(${formatBytes(nonApp)} of ${formatBytes(budget.total)}); ` +
            `app-attributable is ${formatBytes(budget.app)} across ${formatNumber(budget.appNodes)} nodes.`,
        );
        lines.push('');
        if (familiesError != null) {
          lines.push(
            `> ⚠️ Known families not read from ${families}: ${familiesError}`,
            '',
          );
        }

        if (baseBudget != null && baseRung != null) {
          const rows = [
            ['App', 'app', baseBudget.app, budget.app],
            [
              'Bundle / source text',
              'bundle',
              baseBudget.bundle,
              budget.bundle,
            ],
            ['Code / bytecode', 'code', baseBudget.code, budget.code],
            [
              'Dev/automation-retained',
              'devOnly',
              baseBudget.devOnly,
              budget.devOnly,
            ],
            [
              'Known artifacts',
              'artifact',
              baseBudget.artifact,
              budget.artifact,
            ],
            ...(baseBudget.otherRealms > 0 || budget.otherRealms > 0
              ? [
                  [
                    'Other realms',
                    'otherRealms',
                    baseBudget.otherRealms,
                    budget.otherRealms,
                  ],
                ]
              : []),
            ['TOTAL', 'total', baseBudget.total, budget.total],
          ] as Array<[string, string, number, number]>;
          lines.push(
            markdownTable(
              ['Bucket', baseRung.label, targetRung.label, 'Δ'],
              rows.map(([label, , b, t]) => [
                label,
                formatBytes(b),
                formatBytes(t),
                signed(t - b),
              ]),
              new Set([1, 2, 3]),
            ),
          );
          lines.push('');
          const appDelta = budget.app - baseBudget.app;
          const totalDelta = budget.total - baseBudget.total;
          // A share only means anything when the two move the SAME way. On a
          // real Ads Manager ladder the total fell 46.8 MB while the app grew
          // 6.3 MB — JIT code being discarded masking real app growth — and
          // `appDelta/totalDelta` rendered that as "-14% of the -46.8 MB
          // total", which reads like the app shrank. That inversion is the
          // exact misreading this tool exists to prevent, so name it instead.
          const sameDirection =
            (appDelta >= 0 && totalDelta > 0) ||
            (appDelta <= 0 && totalDelta < 0);
          // Same direction is not enough. A share above 100% is arithmetically
          // fine and semantically nonsense: one measured round printed
          // "app_delta: +2.6 MB — 693% of the +386.5 KB total" because
          // code/bytecode shrank 8.5 MB underneath a growing app. "693% of the
          // total" is not a share of anything, and a reader who takes it as one
          // concludes the app is 7x the heap. Same cause as the inversion
          // below — a bucket moving the other way — so it gets the same
          // treatment rather than a number.
          const shareIsMeaningful =
            sameDirection && Math.abs(appDelta) <= Math.abs(totalDelta);
          const share =
            totalDelta !== 0 && shareIsMeaningful
              ? ` — ${Math.abs((appDelta / totalDelta) * 100).toFixed(0)}% of the ${signed(totalDelta)} total`
              : '';
          // A window fills until its first entries expire, so on a ladder
          // shorter than the window it reads as linear app growth.
          const windowRows = declared.map((w, i) => {
            const b = base?.windows[i] ?? null;
            const t = measured.windows[i];
            // Found one way on one rung and the other way on the other,
            // the two ends may be different collections: not a delta.
            const paired = b != null && t != null && b.byShape === t.byShape;
            return {
              name: w.name,
              delta: paired ? t.bytes - b.bytes : null,
              entries: paired ? t.entries - b.entries : null,
              byShape: t?.byShape === true,
            };
          });
          const windowDelta = windowRows.reduce(
            (n, r) => n + (r.delta ?? 0),
            0,
          );
          const resolved = windowRows.filter(r => r.delta != null);
          const exclWindows =
            resolved.length > 0
              ? ` Without the bounded window(s), counting what releasing their entries frees (${resolved
                  .map(
                    r =>
                      `\`${r.name}\` ${signed(r.delta ?? 0)}, ${r.entries != null && r.entries >= 0 ? '+' : ''}${formatNumber(r.entries ?? 0)} entries${r.byShape ? ' (found by value shape)' : ''}`,
                  )
                  .join('; ')}): **${signed(appDelta - windowDelta)}**.`
              : '';
          lines.push(
            `**app_delta: ${signed(appDelta)}**${share}.${exclWindows}`,
          );
          if (measured.excluded.length > 0) {
            const famRows = familyDeltas(
              measured.excluded,
              base?.excluded ?? [],
              targetRung.label,
              baseRung.label,
            );
            const famDelta = famRows.reduce((n, r) => n + (r.delta ?? 0), 0);
            lines.push(
              '',
              `Without registered families (${famRows
                .map(r => `\`${r.label}\` ${r.missing ?? signed(r.delta ?? 0)}`)
                .join('; ')}): **app_delta ${signed(appDelta - famDelta)}**.`,
            );
          }
          const unresolved = windowRows.filter(r => r.delta == null);
          if (unresolved.length > 0) {
            lines.push(
              '',
              `_Bounded window(s) not found the same way (by edge, or by shape) in both rungs, so not subtracted: ${unresolved.map(r => `\`${r.name}\``).join(', ')}._`,
            );
          }
          if (totalDelta !== 0 && sameDirection && !shareIsMeaningful) {
            lines.push('');
            lines.push(
              `> ⚠️ **The app moved MORE than the total**: the app ` +
                `${appDelta >= 0 ? 'grew' : 'shrank'} ${formatBytes(Math.abs(appDelta))} while the total only ` +
                `${totalDelta >= 0 ? 'grew' : 'fell'} ${formatBytes(Math.abs(totalDelta))}, so another bucket ` +
                `moved the opposite way and no share of the total is meaningful. Quote ` +
                `**${signed(appDelta)}** and read the per-bucket table for what offset it.`,
            );
          }
          if (totalDelta !== 0 && !sameDirection) {
            lines.push('');
            lines.push(
              `> ⚠️ **The app and the total moved in OPPOSITE directions**: the app ` +
                `${appDelta >= 0 ? 'GREW' : 'shrank'} ${formatBytes(Math.abs(appDelta))} while the total ` +
                `${totalDelta >= 0 ? 'grew' : 'fell'} ${formatBytes(Math.abs(totalDelta))}. Reading the total here ` +
                `would give exactly the wrong answer — quote **${signed(appDelta)}**.`,
            );
          }
          if (totalDelta > 0 && appDelta / totalDelta < 0.25) {
            lines.push('');
            lines.push(
              `> ⚠️ **Most of this growth is not the app.** Quoting ${signed(totalDelta)} as the leak ` +
                `would overstate it by ${formatBytes(totalDelta - appDelta)}. Report ${signed(appDelta)}.`,
            );
          }
        } else {
          lines.push(
            markdownTable(
              ['Bucket', 'Self size', '% of heap'],
              budgetRows(budget),
              new Set([1, 2]),
            ),
          );
          if (measured.excluded.length > 0) {
            lines.push(
              '',
              `Registered families inside the app figure: ${measured.excluded
                .map(
                  f =>
                    `\`${f.family.label}\` ${f.root == null ? 'not found' : formatBytes(f.bytes)}`,
                )
                .join('; ')}.`,
            );
          }
        }
        lines.push('');

        const devFamilies = devFamilyBytes(budget);
        lines.push('### Dev/automation, by family');
        lines.push('');
        if (devFamilies.length === 0) {
          lines.push(
            'No dev/automation roots found. On a dev build driven over CDP that is itself ' +
              'suspicious — it usually means the families this looks for are not present under ' +
              'the names it knows, not that the capture is clean. Cross-check `memlab_dev_artifacts`.',
          );
        } else {
          lines.push(
            markdownTable(
              ['Family', 'Nodes', 'Self size'],
              devFamilies.map(f => [
                DEV_FAMILY_LABEL[f.family] ?? f.family,
                formatNumber(f.nodes),
                formatBytes(f.selfBytes),
              ]),
              new Set([1, 2]),
            ),
          );
        }
        lines.push('');

        lines.push('### Known-artifact families');
        lines.push('');
        const kinds = [...budget.artifactByKind.entries()].sort(
          (a, b) => b[1] - a[1],
        );
        if (kinds.length === 0) {
          lines.push('None.');
        } else {
          lines.push(
            markdownTable(
              ['Family', 'Self size'],
              kinds.map(([kind, bytes]) => [
                artifactLabel(kind),
                formatBytes(bytes),
              ]),
              new Set([1]),
            ),
          );
          lines.push('');
          lines.push(
            '_JIT warmup (`Code`/`BytecodeArray`/`FeedbackVector`/…) is counted here and NOT by ' +
              '`memlab_dev_artifacts`. It climbs at every rung of any hunt that drives new interactions, ' +
              'because new code paths compile — which is why a warmup-heavy ladder reads as a linear leak._',
          );
        }

        lines.push('');
        lines.push(
          '_Buckets are mutually exclusive self sizes and sum to the total; each node lands in the most ' +
            'specific bucket explaining why it is not app memory. Retained sizes overlap and would not sum._',
        );

        return toolResult(
          lines.join('\n'),
          pathsHeader(rungs.map(r => r.label)),
        );
      } catch (e) {
        return errorResult(e instanceof Error ? e : new Error(String(e)));
      }
    },
  );
}

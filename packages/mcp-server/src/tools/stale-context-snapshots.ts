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
 * React context consumers holding an OLD context value.
 *
 * Every fiber that reads a context records what it read:
 * `fiber.dependencies.firstContext -> {context, memoizedValue, next}`. When
 * the provider's value changes, a consumer that has not re-rendered since
 * still holds the previous value in `memoizedValue`, and with it whatever
 * that value closes over — an old Map of open menus, its `close` closure, the
 * detached element the closure captured. That is not a provider leak and not
 * a `{current}` ref, so no ref- or provider-shaped check finds it.
 *
 * The current value is the nearest provider fiber's `memoizedProps.value`
 * (or its alternate's), found up the consumer's `return` chain; with no
 * provider above, the context's default `_currentValue`. (Outside a render,
 * `_currentValue` holds the default, not what a provider supplies.) Bytes
 * "only via the snapshot" are the value's retained size when its dominator
 * chain runs through the consumer's dependency record: memory a re-render of
 * that consumer would free.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IHeapNode, IHeapSnapshot} from '@memlab/core';
import {z} from 'zod';
import {getSnapshot} from '../heap-state.js';
import {cachedPathLabeler, ownerLabelKind} from '../heap-families.js';
import {edgeTo, fiberComponentName} from '../react-shapes.js';
import {indexFibers} from './react-stale-refs.js';
import {
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';

const MAX_RETURN_HOPS = 2_000;
const MAX_ITEMS_PER_FIBER = 100;

export interface StaleContextHit {
  fiber: IHeapNode;
  item: IHeapNode;
  context: IHeapNode;
  stale: IHeapNode;
  current: IHeapNode;
  /** The value came from a provider fiber (else the context default). */
  fromProvider: boolean;
  /** Retained bytes only the stale snapshot keeps alive. */
  onlyBytes: number;
  mounted: boolean;
}

export interface StaleContextScan {
  consumers: number;
  reads: number;
  unreadable: number;
  hits: StaleContextHit[];
}

/** The nearest provider fiber of `context` above `fiber`. */
function providerOf(fiber: IHeapNode, context: IHeapNode): IHeapNode | null {
  let f = edgeTo(fiber, 'return');
  for (let i = 0; f != null && i < MAX_RETURN_HOPS; i++) {
    const t = edgeTo(f, 'type');
    // React 19 types a provider fiber with the context itself, React 18 with
    // `context.Provider`, which points back through `_context`.
    if (
      t != null &&
      (t.id === context.id || edgeTo(t, '_context')?.id === context.id)
    ) {
      return f;
    }
    f = edgeTo(f, 'return');
  }
  return null;
}

function providedValue(provider: IHeapNode | null): IHeapNode | null {
  if (provider == null) return null;
  const props = edgeTo(provider, 'memoizedProps');
  return props != null ? edgeTo(props, 'value') : null;
}

/** Retained size of `value` when its dominator chain runs through `holders`. */
function onlyThrough(value: IHeapNode, holders: Set<number>): number {
  let dom: IHeapNode | null = value.dominatorNode ?? null;
  for (let i = 0; dom != null && i < 8; i++) {
    if (holders.has(dom.id)) return value.retainedSize;
    const next: IHeapNode | null = dom.dominatorNode ?? null;
    if (next == null || next.id === dom.id) break;
    dom = next;
  }
  return 0;
}

export function scanStaleContexts(snapshot: IHeapSnapshot): StaleContextScan {
  const {mounted} = indexFibers(snapshot);
  const scan: StaleContextScan = {
    consumers: 0,
    reads: 0,
    unreadable: 0,
    hits: [],
  };
  const seenItems = new Set<number>();
  snapshot.nodes.forEach((fiber: IHeapNode) => {
    if (fiber.type !== 'object') return;
    const deps = edgeTo(fiber, 'dependencies');
    if (deps == null || deps.type !== 'object') return;
    let item = edgeTo(deps, 'firstContext');
    if (item == null || item.type !== 'object') return;
    scan.consumers++;
    for (let k = 0; item != null && k < MAX_ITEMS_PER_FIBER; k++) {
      if (item.type !== 'object' || seenItems.has(item.id)) break;
      seenItems.add(item.id);
      scan.reads++;
      const context = edgeTo(item, 'context');
      const stale = edgeTo(item, 'memoizedValue');
      // A primitive value (a small integer) emits no edge: not comparable.
      if (context == null || stale == null) {
        scan.unreadable++;
        item = edgeTo(item, 'next');
        continue;
      }
      const provider = providerOf(fiber, context);
      const candidates: IHeapNode[] = [];
      if (provider != null) {
        const v = providedValue(provider);
        const alt = edgeTo(provider, 'alternate');
        const va = alt != null ? providedValue(alt) : null;
        if (v != null) candidates.push(v);
        if (va != null) candidates.push(va);
      } else {
        const d = edgeTo(context, '_currentValue');
        if (d != null) candidates.push(d);
      }
      if (candidates.length === 0) {
        scan.unreadable++;
      } else if (!candidates.some(c => c.id === stale.id)) {
        scan.hits.push({
          fiber,
          item,
          context,
          stale,
          current: candidates[0],
          fromProvider: provider != null,
          onlyBytes: onlyThrough(stale, new Set([item.id, deps.id])),
          mounted: mounted.has(fiber.id),
        });
      }
      item = edgeTo(item, 'next');
    }
  });
  return scan;
}

function contextLabel(snapshot: IHeapSnapshot, context: IHeapNode): string {
  const name = edgeTo(context, 'displayName');
  if (name != null && name.type === 'string' && name.name !== '') {
    return name.name;
  }
  const label = cachedPathLabeler(snapshot).labelOf(context);
  // A context first reached through a dev registry (Fast Refresh) is still
  // the app's context; say the label is the dev path's.
  return ownerLabelKind(label) === 'dev' ? `${label} (dev path)` : label;
}

export function registerStaleContextSnapshots(server: McpServer): void {
  server.tool(
    'memlab_stale_context_snapshots',
    'React context consumers that still hold an OLD context value: a fiber whose `dependencies.firstContext*.memoizedValue` differs from what its nearest provider supplies now (`memoizedProps.value`, or the context default with no provider), because it has not re-rendered since the value changed. The old value and whatever it closes over (an old Map, its closures, the detached DOM they captured) stay alive through that one record — not a provider leak and not a `{current}` ref, so `memlab_react_stale_refs` / `memlab_stale_refs` do not see it. ' +
      'Grouped by context and consumer component, with the bytes only the stale snapshot retains (dominator-based: what re-rendering the consumer would free) and whether the consumer is still mounted.',
    {
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(20)
        .describe('Rows to report (default 20).'),
      min_bytes: z
        .number()
        .min(0)
        .optional()
        .default(0)
        .describe(
          'Hide rows whose stale snapshots retain less than this, in bytes (default 0: every stale consumer).',
        ),
    },
    async ({limit, min_bytes}) => {
      try {
        const run = (snap: IHeapSnapshot): string => {
          const scan = scanStaleContexts(snap);
          const groups = new Map<
            string,
            {
              context: string;
              component: string;
              consumers: Set<number>;
              mounted: number;
              onlyBytes: number;
              values: Set<number>;
              example: StaleContextHit;
            }
          >();
          for (const h of scan.hits) {
            const context = contextLabel(snap, h.context);
            const component = fiberComponentName(h.fiber) ?? '(unnamed)';
            const key = `${context}\u0000${component}`;
            let g = groups.get(key);
            if (g == null) {
              g = {
                context,
                component,
                consumers: new Set(),
                mounted: 0,
                onlyBytes: 0,
                values: new Set(),
                example: h,
              };
              groups.set(key, g);
            }
            if (!g.consumers.has(h.fiber.id)) {
              g.consumers.add(h.fiber.id);
              if (h.mounted) g.mounted++;
            }
            if (!g.values.has(h.stale.id)) {
              g.values.add(h.stale.id);
              g.onlyBytes += h.onlyBytes;
            }
            if (h.onlyBytes > g.example.onlyBytes) g.example = h;
          }
          const rows = [...groups.values()]
            .filter(g => g.onlyBytes >= min_bytes)
            .sort(
              (a, b) =>
                b.onlyBytes - a.onlyBytes ||
                b.consumers.size - a.consumers.size,
            );
          const lines: string[] = [
            '## Stale React context snapshots',
            '',
            `${formatNumber(scan.consumers)} context consumer fiber(s), ${formatNumber(scan.reads)} context read(s); **${formatNumber(scan.hits.length)} read(s) hold a value other than what the provider supplies now**${scan.unreadable > 0 ? ` (${formatNumber(scan.unreadable)} not comparable: a primitive value or no readable provider value)` : ''}.`,
          ];
          if (rows.length === 0) {
            lines.push('', '_No stale context snapshot above the threshold._');
            return lines.join('\n');
          }
          lines.push(
            '',
            markdownTable(
              [
                'Context',
                'Consumer',
                'Consumers (mounted)',
                'Stale values',
                'Only via snapshot',
                'Example: stale → current',
              ],
              rows
                .slice(0, limit)
                .map(g => [
                  `\`${g.context}\``,
                  g.component,
                  `${formatNumber(g.consumers.size)} (${formatNumber(g.mounted)})`,
                  formatNumber(g.values.size),
                  formatBytes(g.onlyBytes),
                  `${g.example.stale.name.slice(0, 24)} @${g.example.stale.id} → ${g.example.current.name.slice(0, 24)} @${g.example.current.id} (fiber @${g.example.fiber.id}${g.example.fromProvider ? '' : ', context default'})`,
                ]),
              new Set([2, 3, 4]),
            ),
            '',
            "_**Only via snapshot**: retained size of each distinct stale value whose dominator chain runs through the consumer's dependency record — what that consumer re-rendering (or unmounting) would free. 0 B means the old value is also held elsewhere. Trace the example stale value (`memlab_retainer_trace`) or list what it holds (`memlab_dominator_subtree`). Mounted consumers include the alternate copy of a mounted fiber; an UNMOUNTED consumer keeping its snapshot is itself retained by something — trace the fiber._",
          );
          return lines.join('\n');
        };
        return toolResult(run(getSnapshot()));
      } catch (e: unknown) {
        return errorResult(e);
      }
    },
  );
}

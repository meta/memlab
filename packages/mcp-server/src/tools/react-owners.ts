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
import type {IHeapNode} from '@memlab/core';
import {z} from 'zod';
import {getSnapshot} from '../heap-state.js';
import {
  domFiber,
  hookHolding,
  nearestComponentFiber,
  nearestFiber,
  fiberComponentName,
  isFiberNode,
  isUpdateRecord,
  UPDATE_RECORD_FIELDS,
  type HookInfo,
} from '../react-shapes.js';
import {nodeRef, structuredResult} from '../structured.js';
import {
  errorResult,
  toolResult,
  formatNumber,
  markdownTable,
  suggestionsSuppressed,
} from '../utils.js';

/**
 * Resolve a population from whichever of the three selectors was given. With
 * none, it is the React update records (`defaulted`): the population this
 * tool is most often run on, and a call with no arguments (a batch step) then
 * answers instead of failing.
 */
export function resolvePopulation(
  snapshot: Pick<ReturnType<typeof getSnapshot>, 'nodes' | 'getNodeById'>,
  nodeIds: number[] | undefined,
  shape: string[] | undefined,
  updateRecords: boolean,
): {nodes: IHeapNode[]; how: string; defaulted: boolean} {
  const defaulted =
    (nodeIds == null || nodeIds.length === 0) &&
    (shape == null || shape.length === 0) &&
    !updateRecords;
  if (nodeIds != null && nodeIds.length > 0) {
    const nodes: IHeapNode[] = [];
    for (const id of nodeIds) {
      const n = snapshot.getNodeById(id);
      if (n != null) nodes.push(n);
    }
    return {
      nodes,
      how: `${formatNumber(nodes.length)} node id(s)`,
      defaulted,
    };
  }
  if (updateRecords || defaulted) {
    const nodes: IHeapNode[] = [];
    snapshot.nodes.forEach(node => {
      if (isUpdateRecord(node)) nodes.push(node);
    });
    return {
      nodes,
      how: `React update records (\`${UPDATE_RECORD_FIELDS.join('`, `')}\`)`,
      defaulted,
    };
  }
  const want = new Set(shape ?? []);
  const nodes: IHeapNode[] = [];
  snapshot.nodes.forEach(node => {
    if (node.type !== 'object') return;
    // Collect the NAMES rather than counting edges. A node can carry more than
    // one property edge under the same name, and counting them made `matched`
    // exceed `want.size`, so the strict equality below dropped a node that has
    // every wanted property — the opposite of what the filter is for.
    const matched = new Set<string>();
    for (const edge of node.references) {
      if (edge.type !== 'property') continue;
      const name = String(edge.name_or_index);
      if (want.has(name)) matched.add(name);
      if (matched.size === want.size) break;
    }
    if (matched.size === want.size) nodes.push(node);
  });
  return {nodes, how: `shape \`${[...want].join('`, `')}\``, defaulted};
}

export interface NodeOwner {
  /**
   * `fiber`: the node is a fiber. `dom`: its own `__reactFiber$`. `dom-ancestor`:
   * the nearest referrer carrying one. `referrers`: the walk up to a fiber.
   */
  via: 'fiber' | 'dom' | 'dom-ancestor' | 'referrers';
  /** The element whose `__reactFiber$` names the fiber. */
  element: IHeapNode | null;
  fiber: IHeapNode;
  /** The fiber, or its nearest `return` ancestor, that renders a component. */
  component: IHeapNode | null;
  hook: HookInfo | null;
}

function looksLikeDom(node: IHeapNode): boolean {
  return (
    node.type === 'native' || /^(Detached )?(HTML|SVG|Text\b|<)/.test(node.name)
  );
}

/** The nearest referrer, within `maxHops`, that carries a `__reactFiber$`. */
function reactElementAbove(
  node: IHeapNode,
  maxHops: number,
  maxVisit = 5000,
): IHeapNode | null {
  let frontier = [node];
  const seen = new Set<number>([node.id]);
  for (let hop = 0; hop < maxHops && frontier.length > 0; hop++) {
    const next: IHeapNode[] = [];
    for (const n of frontier) {
      for (const e of n.referrers) {
        if (e.type === 'weak') continue;
        const from = e.fromNode;
        if (from.id <= 3 || seen.has(from.id)) continue;
        seen.add(from.id);
        // A fiber reached first means a hook or fiber holds the node, not a
        // rendered element: neither an answer here nor a way up to one.
        if (isFiberNode(from)) continue;
        if (domFiber(from) != null) return from;
        if (seen.size >= maxVisit) return null;
        next.push(from);
      }
    }
    frontier = next;
  }
  return null;
}

/**
 * The React owner of one node: for a DOM node, its host fiber (or that of its
 * nearest React-rendered ancestor) and the component that rendered it; for a
 * hook, queue, hook value or update record, its fiber and hook position;
 * otherwise the fiber the referrer walk reaches.
 */
export function ownerOfNode(
  node: IHeapNode,
  maxHops: number,
): NodeOwner | null {
  const own = domFiber(node);
  if (own != null) {
    const isFiber = own.id === node.id;
    return {
      via: isFiber ? 'fiber' : 'dom',
      element: isFiber ? null : node,
      fiber: own,
      component: nearestComponentFiber(own),
      hook: null,
    };
  }
  if (looksLikeDom(node)) {
    const element = reactElementAbove(node, maxHops);
    const fiber = element != null ? domFiber(element) : null;
    if (element != null && fiber != null) {
      return {
        via: 'dom-ancestor',
        element,
        fiber,
        component: nearestComponentFiber(fiber),
        hook: null,
      };
    }
  }
  const fiber = nearestFiber(node, maxHops);
  if (fiber == null) return null;
  return {
    via: 'referrers',
    element: null,
    fiber,
    component: nearestComponentFiber(fiber),
    hook: hookHolding(fiber, node),
  };
}

function hookLabel(h: HookInfo): string {
  const kind =
    h.kind === 'state'
      ? `useState #${h.statefulOrdinal}`
      : h.kind === 'reducer'
        ? `useReducer #${h.statefulOrdinal}`
        : 'not a state hook: effect, ref, memo, …';
  return `hook #${h.index} (${kind})`;
}

function fiberName(fiber: IHeapNode | null): string {
  return fiber == null
    ? '(no component above)'
    : (fiberComponentName(fiber) ?? '(unnamed fiber)');
}

/** One node's owner as a sentence, `Component › hook #k (useState #n)` first. */
export function formatNodeOwner(node: IHeapNode, owner: NodeOwner): string {
  const comp = owner.component;
  const rendered =
    comp != null && comp.id !== owner.fiber.id
      ? `, rendered by \`${fiberName(comp)}\` (fiber @${comp.id})`
      : '';
  const host = `host fiber @${owner.fiber.id} \`${fiberName(owner.fiber)}\`${rendered}`;
  switch (owner.via) {
    case 'fiber':
      return `**@${node.id} is a fiber: \`${fiberName(owner.fiber)}\`**${rendered}.`;
    case 'dom':
      return `**${host}**, from the element's \`__reactFiber$\` property.`;
    case 'dom-ancestor':
      return `@${node.id} has no fiber of its own. **Its nearest React-rendered ancestor @${owner.element?.id} \`${owner.element?.name ?? ''}\`: ${host}.**`;
    case 'referrers':
      return owner.hook != null
        ? `**\`${fiberName(comp ?? owner.fiber)}\` › ${hookLabel(owner.hook)}**, fiber @${owner.fiber.id}. Hook # is the position in the fiber's hook list, from 0; the useState/useReducer number counts only state hooks, so it is the Nth such call in the component source.`
        : `**Nearest fiber @${owner.fiber.id} \`${fiberName(owner.fiber)}\`**${rendered}, up the referrer chain; @${node.id} is not one of its hooks, their queues or values.`;
  }
}

export function registerReactOwners(server: McpServer): void {
  server.tool(
    'memlab_react_owners',
    'Name the React COMPONENT behind a population of plain `Object`s. Fibers, hooks, update queues and update records are all `Object` in a production bundle, so every class-name heuristic — including memlab_get_referrers and helpers.owner — walks straight past them: on one measured population `owner()` returned `(none)` for 100% of 1,645 records. This walks each node up to its owning fiber (preferring `memoizedState` / `queue` / `baseQueue` / `next`) and resolves `elementType` through all three of its shapes (function closure, host string, and the `render`/`type` indirection memo and forwardRef add), then groups the population by component. With no population argument it defaults to `update_records: true` and says so in its header. `node_id` asks about ONE node instead: the component and hook position (`Component › hook #k (useState #n)`) of a hook, queue, value or update record, or the host fiber of a DOM node and the component that rendered it. Turning "Object grew 13/cycle" into "a tooltip component, 13 mounted, one record each" is the step that makes a finding filable.',
    {
      node_id: z
        .number()
        .optional()
        .describe(
          "Single-node mode: the owner of ONE node, `Component › hook #k (useState #n)` for a hook, its queue, value or update record; for a DOM node, its host fiber (from `__reactFiber$`, or the nearest React-rendered ancestor's) and the component that rendered it; otherwise the fiber its referrer walk reaches. Takes precedence over the population selectors.",
        ),
      node_ids: z
        .array(z.number())
        .optional()
        .describe(
          'Explicit population to attribute. Takes precedence over `shape` and `update_records`.',
        ),
      shape: z
        .array(z.string())
        .optional()
        .describe(
          'Find the population by own-property names, e.g. ["action","lane","next"]. A node matches when it carries ALL of them.',
        ),
      update_records: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Use the built-in React update-record shape instead of `shape` — the eager-bailout leak family. Equivalent to passing that literal, without having to remember it. The default when neither `node_ids` nor `shape` is given.',
        ),
      max_hops: z
        .number()
        .optional()
        .default(12)
        .describe(
          'How far up the referrer chain to look for a fiber before giving up (default 12).',
        ),
      limit: z
        .number()
        .optional()
        .default(25)
        .describe('Maximum components to report (default 25).'),
    },
    async ({node_id, node_ids, shape, update_records, max_hops, limit}) => {
      try {
        const snapshot = getSnapshot();
        if (node_id != null) {
          const node = snapshot.getNodeById(node_id);
          if (node == null) {
            return errorResult(`Node with id ${node_id} not found`);
          }
          const owner = ownerOfNode(node, max_hops);
          const head = `## React owner of @${node.id} \`${node.name || node.type}\``;
          if (owner == null) {
            return toolResult(
              `${head}\n\nNo React owner: no \`__reactFiber$\` on it or a nearby ancestor, and no fiber within ${max_hops} hops up its referrers. Raise \`max_hops\`, or it is not held by React (\`memlab_retainer_trace\` shows what holds it).`,
            );
          }
          return structuredResult(
            `${head}\n\n${formatNodeOwner(node, owner)}`,
            {
              node: nodeRef(node),
              via: owner.via,
              fiber: nodeRef(owner.fiber),
              ...(owner.element != null ? {element: owner.element.id} : {}),
              component:
                owner.component != null
                  ? {
                      name: fiberComponentName(owner.component),
                      fiber: owner.component.id,
                    }
                  : null,
              hook:
                owner.hook != null
                  ? {
                      index: owner.hook.index,
                      stateful_ordinal: owner.hook.statefulOrdinal,
                      kind: owner.hook.kind,
                    }
                  : null,
            },
          );
        }
        const {nodes, how, defaulted} = resolvePopulation(
          snapshot,
          node_ids,
          shape,
          update_records ?? false,
        );
        const defaultNote = defaulted
          ? '_No population given: defaulted to `update_records: true`. Pass `node_ids` or `shape` for another population._'
          : null;
        if (nodes.length === 0) {
          return toolResult(
            `${defaultNote != null ? `${defaultNote}\n\n` : ''}No nodes matched ${how}. If you used \`shape\`, check the names with \`memlab_property_names\` — a shape test against a property the bundle renamed silently matches nothing.`,
          );
        }

        interface Bucket {
          component: string;
          records: number;
          fibers: Set<number>;
          exampleRecord: number;
          exampleFiber: number;
        }
        const byComponent = new Map<string, Bucket>();
        let unattributed = 0;

        for (const node of nodes) {
          const fiber = nearestFiber(node, max_hops);
          if (fiber == null) {
            unattributed++;
            continue;
          }
          // An unnamed fiber is still an ANSWER — it groups records that share
          // an owner — so it gets a bucket rather than being discarded.
          const name = fiberComponentName(fiber) ?? `(unnamed fiber)`;
          let bucket = byComponent.get(name);
          if (!bucket) {
            bucket = {
              component: name,
              records: 0,
              fibers: new Set(),
              exampleRecord: node.id,
              exampleFiber: fiber.id,
            };
            byComponent.set(name, bucket);
          }
          bucket.records++;
          bucket.fibers.add(fiber.id);
        }

        const ranked = [...byComponent.values()].sort(
          (a, b) => b.records - a.records,
        );
        const shown = ranked.slice(0, limit);

        const lines: string[] = [
          `## React owners for ${formatNumber(nodes.length)} node(s) — ${how}`,
          '',
          ...(defaultNote != null ? [defaultNote, ''] : []),
          markdownTable(
            [
              'Component',
              'Records',
              'Owning fibers',
              'Records / fiber',
              'Example',
            ],
            shown.map(b => [
              b.component,
              formatNumber(b.records),
              formatNumber(b.fibers.size),
              (b.records / b.fibers.size).toFixed(1),
              `@${b.exampleRecord} → fiber @${b.exampleFiber}`,
            ]),
            new Set([1, 2, 3]),
          ),
          '',
        ];
        if (ranked.length > shown.length) {
          lines.push(
            `_${formatNumber(ranked.length - shown.length)} further component(s) not shown; raise \`limit\`._`,
            '',
          );
        }

        // The ratio is the verdict, and it is the thing most often skipped.
        // One record per mounted owner is a structural baseline, however large
        // the absolute count; many records per owner is accumulation.
        const accumulating = shown.filter(b => b.records / b.fibers.size >= 2);
        lines.push(
          '### Structural or accumulating?',
          '',
          accumulating.length === 0 && unattributed * 2 > nodes.length
            ? `**Cannot tell:** ${Math.round((unattributed / nodes.length) * 100)}% of the population reached no fiber, so the components above are not the population; no structural verdict is given. Raise \`max_hops\`, or read the queues with \`memlab_react_update_queues\`.`
            : accumulating.length === 0
              ? 'Every component above holds about ONE record per owning fiber. That is a structural baseline — the population scales with how many components are mounted, not with how long the session ran. A growing total with a flat ratio means more mounts, not a leak.'
              : `${accumulating.length} component(s) hold two or more records per owning fiber: ${accumulating
                  .map(
                    b =>
                      `**${b.component}** (${(b.records / b.fibers.size).toFixed(1)})`,
                  )
                  .join(
                    ', ',
                  )}. That is accumulation — the owner is collecting records rather than replacing them. Confirm across a ladder before filing: the number that separates a leak from "more hooks mounted" is whether the FIBER count stays flat while the record count grows.`,
          '',
        );

        if (unattributed > 0) {
          lines.push(
            `_${formatNumber(unattributed)} node(s) (${Math.round((unattributed / nodes.length) * 100)}%) reached no fiber within ${max_hops} hops and are not represented above. Raise \`max_hops\`, or check whether they are owned by something that is not React at all._`,
            '',
          );
        }

        if (!suggestionsSuppressed('memlab_react_owners') && shown.length > 0) {
          lines.push(
            '**Suggested next steps**',
            `- \`memlab_chain_walk({start_id: ${shown[0].exampleRecord}, next_edges: ["next"]})\` — how long is this owner's chain, and does it terminate or cycle?`,
            `- \`memlab_population_vs_owners\` — the same structural-vs-accumulating question across the whole heap.`,
            `- \`memlab_verify_fix({metric_kind: "pending_chain"})\` — once you have a before and after ladder.`,
          );
        }

        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

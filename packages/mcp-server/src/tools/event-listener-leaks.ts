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
import {jsonFormatParam} from '../terse-output.js';
import {fixPatternPointer} from '../fix-knowledge.js';
import {getSnapshot} from '../heap-state.js';
import {
  DEFAULT_MIN_REGISTRY_EVENTS,
  findStructuralRegistries,
} from '../emitter-shapes.js';
import {
  formatBytes,
  formatNumber,
  markdownTable,
  truncateNodeName,
  errorResult,
  toolResult,
} from '../utils.js';

// Container property names, NOT emitter class names: the scan looks for an
// object that OWNS one of these and treats the target as eventName -> listeners.
//
// Every name here has to be enumerated, because a container this scan cannot
// name is reported as "no accumulation found" — a confident zero that reads as
// evidence of absence. `_subscriptionsForType` is the one that proved that
// hurts: it is the container of the EventSubscriptionVendor emitter used
// throughout Meta's web codebase, it was absent from this list, and the scan
// answered "No event listener accumulation found" at min_listeners:2 on a
// capture holding 62,780 live subscription records across 382 arrays, one of
// them 4,155 deep. `memlab_event_registry` and `memlab_census_diff` both saw
// that population on the same heap, so the two disagreed with no way to tell
// which was right. Its records are {context, eventType, key, listener, remove,
// subscriber}, which `inspectEventContainer` already destructures via the
// `listener` / `context` aliases; the arrays are also hole-ridden, because that
// emitter unsubscribes with `delete arr[key]` and never compacts, and holes
// emit no element edge so the count below stays the LIVE count.
const EVENT_PROPERTY_NAMES = new Set([
  '_events',
  '_listeners',
  'eventMap',
  '__events',
  '_eventHandlers',
  'listeners',
  '__listeners',
  '_subscriptionsForType',
]);

/**
 * Undo a compiler's class-name decoration on a property name.
 *
 * An exact-name match against the set above is not enough on a BUILT bundle,
 * and this was measured rather than reasoned: on a real browser capture of a
 * www page the container of a live 360-listener emitter is not
 * `_subscriptionsForType` at all, it is
 * `$EventSubscriptionVendor_subscriptionsForType` — the class-property
 * transform prefixes the field with its declaring class (and a private `#x`
 * becomes `$Class$p_x`, e.g. `$BaseEventEmitter$p_subscriber`). The heap held
 * 11 `EventSubscriptionVendor` objects and `memlab_find_by_property` for the
 * undecorated name returned nothing.
 *
 * So keying on the source spelling alone reproduces the very failure the name
 * list exists to prevent — a confident zero — just one build step later. The
 * decoration is stripped before matching, which costs one regex per candidate
 * edge and makes the set match both the authored and the compiled spelling.
 * The RAW name is what gets reported, so the reader sees the property that is
 * actually in the heap.
 */
export function undecoratePropertyName(name: string): string {
  const m = /^\$[A-Za-z0-9]+(?:\$p)?(_[A-Za-z0-9_]+)$/.exec(name);
  return m != null ? m[1] : name;
}

interface ListenerEntry {
  callbackId: number;
  callbackName: string;
  contextId: number | null;
  contextName: string | null;
}

interface ContextDistribution {
  uniqueCallbacks: number;
  uniqueContexts: number;
  totalListeners: number;
  contextShapes: Array<{
    shapeName: string;
    count: number;
    exampleId: number;
  }>;
  orphanedContextCount: number;
}

interface EventAccumulation {
  hostNodeId: number;
  hostName: string;
  hostType: string;
  eventPropertyName: string;
  eventContainerId: number;
  totalListeners: number;
  eventBreakdown: Array<{
    eventName: string;
    listenerCount: number;
    sampleListeners: ListenerEntry[];
  }>;
  zombieCount: number;
  duplicateCallbackCount: number;
  /** Set when the population carries no emitter grouping, so duplicates are not answerable. */
  duplicatesUnavailable?: boolean;
  totalRetainedSize: number;
  contextDistribution?: ContextDistribution;
}

function inspectEventContainer(
  container: IHeapNode,
): Array<{eventName: string; listeners: ListenerEntry[]}> {
  const events: Array<{eventName: string; listeners: ListenerEntry[]}> = [];

  for (const edge of container.references) {
    const eventName = String(edge.name_or_index);
    if (edge.toNode.type === 'hidden' || edge.toNode.id <= 3) continue;

    const listeners: ListenerEntry[] = [];

    if (edge.toNode.type === 'object' && edge.toNode.name === 'Array') {
      for (const arrEdge of edge.toNode.references) {
        if (arrEdge.type !== 'element') continue;
        const entry = arrEdge.toNode;
        if (entry.id <= 3) continue;

        if (entry.type === 'closure') {
          listeners.push({
            callbackId: entry.id,
            callbackName: entry.name,
            contextId: null,
            contextName: null,
          });
        } else if (entry.type === 'object') {
          let callbackId = 0;
          let callbackName = '';
          let contextId: number | null = null;
          let contextName: string | null = null;

          for (const propEdge of entry.references) {
            const pName = String(propEdge.name_or_index);
            if (
              pName === 'callback' ||
              pName === 'fn' ||
              pName === 'handler' ||
              pName === 'listener'
            ) {
              callbackId = propEdge.toNode.id;
              callbackName = propEdge.toNode.name;
            }
            if (
              pName === 'context' ||
              pName === 'ctx' ||
              pName === 'this' ||
              pName === 'target'
            ) {
              contextId = propEdge.toNode.id;
              contextName = propEdge.toNode.name;
            }
          }
          if (callbackId > 0) {
            listeners.push({
              callbackId,
              callbackName,
              contextId,
              contextName,
            });
          }
        }
      }
    } else if (edge.toNode.type === 'closure') {
      listeners.push({
        callbackId: edge.toNode.id,
        callbackName: edge.toNode.name,
        contextId: null,
        contextName: null,
      });
    }

    if (listeners.length > 0) {
      events.push({eventName, listeners});
    }
  }

  return events;
}

function countZombies(
  listeners: ListenerEntry[],
  snapshot: ReturnType<typeof getSnapshot>,
): number {
  let zombies = 0;
  for (const l of listeners) {
    if (l.contextId == null) continue;
    const ctxNode = snapshot.getNodeById(l.contextId);
    if (!ctxNode) continue;
    if (ctxNode.numOfReferrers <= 2) {
      zombies++;
    }
  }
  return zombies;
}

function analyzeContextDistribution(
  listeners: ListenerEntry[],
  snapshot: ReturnType<typeof getSnapshot>,
): ContextDistribution {
  const callbackIds = new Set<number>();
  const contextIds = new Set<number>();
  const contextShapeMap = new Map<string, {count: number; exampleId: number}>();
  let orphanedCount = 0;

  for (const l of listeners) {
    callbackIds.add(l.callbackId);
    if (l.contextId != null) {
      contextIds.add(l.contextId);

      const ctxNode = snapshot.getNodeById(l.contextId);
      if (ctxNode) {
        const shapeName = ctxNode.name;
        const existing = contextShapeMap.get(shapeName);
        if (existing) {
          existing.count++;
        } else {
          contextShapeMap.set(shapeName, {count: 1, exampleId: ctxNode.id});
        }

        if (ctxNode.numOfReferrers <= 2) {
          orphanedCount++;
        }
      }
    }
  }

  const contextShapes = [...contextShapeMap.entries()]
    .map(([shapeName, info]) => ({
      shapeName,
      count: info.count,
      exampleId: info.exampleId,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  return {
    uniqueCallbacks: callbackIds.size,
    uniqueContexts: contextIds.size,
    totalListeners: listeners.length,
    contextShapes,
    orphanedContextCount: orphanedCount,
  };
}

// A duplicate is the SAME callback function instance bound to the SAME context
// instance, registered more than once. We key by node ids (callbackId +
// contextId), NOT by name/shape — keying by name counted distinct closures that
// merely share a name across different hosts as "duplicates", which produced
// wildly inflated counts (e.g. 99.95%) on per-model registries that are really
// structural, one-listener-per-model (Feedback §8).
function countDuplicateCallbacks(groups: ListenerEntry[][]): number {
  // Counted WITHIN a single (emitter, event) list, never across lists. The same
  // callback+context appearing on two different emitters — or on two different
  // events of one emitter — is one subscriber wired up twice on purpose, which
  // is ordinary. Only a repeat inside one list is a double-registration.
  //
  // Flattening first is what produced the headline figure this fixes: a
  // measured capture reported "639,981 duplicate callbacks — classic
  // mount/unmount leak" for a population whose per-emitter repeat factor was
  // 1.0 at every emitter, and where `memlab_event_registry` independently
  // reported zero duplicates on the same heap.
  let duplicates = 0;
  for (const listeners of groups) {
    const pairs = new Map<string, number>();
    for (const l of listeners) {
      if (l.callbackId <= 0) continue;
      const key = `${l.callbackId}\0${l.contextId ?? 0}`;
      pairs.set(key, (pairs.get(key) ?? 0) + 1);
    }
    for (const count of pairs.values()) {
      if (count > 1) duplicates += count - 1;
    }
  }
  return duplicates;
}

export function registerEventListenerLeaks(server: McpServer): void {
  server.tool(
    'memlab_event_listener_leaks',
    'Detect EventEmitter-style listener accumulation — the #1 cause of memory leaks in ' +
      'event-driven apps. Scans for: (1) objects with _events/_listeners/_subscriptionsForType ' +
      'properties (Backbone/Node.js, EventSubscriptionVendor), ' +
      'and (2) accumulations of {callback, context}-shaped objects (custom event systems like ' +
      'an app-level EventEmitter, Signal, etc.). Detects arrays with >N entries (accumulation), entries ' +
      'where the context/ctx object has no other referrers (zombie listeners), and multiple entries ' +
      'with the same callback (mount/unmount leaks). ' +
      'Use extra_event_properties to detect app-specific event container property names ' +
      '(e.g., "#eventMap" for private class fields). ' +
      '⚠ Full-heap scan — slow on very large heaps (millions of nodes).',
    {
      min_listeners: z
        .number()
        .optional()
        .default(50)
        .describe(
          'Minimum total listener count on a single host to report (default 50)',
        ),
      limit: z
        .number()
        .optional()
        .default(15)
        .describe('Maximum number of hosts to return (default 15)'),
      check_zombies: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Check for zombie listeners whose context objects have no other referrers (default true). Can be slow on very large snapshots.',
        ),
      extra_event_properties: z
        .array(z.string())
        .optional()
        .describe(
          'Additional property names to scan as event containers (e.g., ["#eventMap", "#listeningTo"] for private class fields). ' +
            'These are checked in addition to the built-in patterns (_events, _listeners, eventMap, etc.).',
        ),
      detect_shapes: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Also detect accumulations of {callback, context}-shaped objects regardless of parent property naming (default true). ' +
            "Catches custom event systems that don't use standard _events/_listeners patterns.",
        ),
      analyze_contexts: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'For each accumulation, analyze the distribution of unique callbacks vs contexts, ' +
            'group context objects by shape/class, and detect orphaned contexts (default true). ' +
            'This is the key signal for identifying listener-based memory leaks where many ' +
            'orphaned objects register on the same event.',
        ),
      format: jsonFormatParam,
    },
    async ({
      min_listeners,
      limit,
      check_zombies,
      extra_event_properties,
      detect_shapes,
      analyze_contexts,
    }) => {
      try {
        const snapshot = getSnapshot();
        const accumulations: EventAccumulation[] = [];

        const effectiveEventProps = new Set(EVENT_PROPERTY_NAMES);
        if (extra_event_properties) {
          for (const p of extra_event_properties) {
            effectiveEventProps.add(p);
          }
        }

        snapshot.nodes.forEach(node => {
          if (node.id <= 3) return;
          if (node.type !== 'object') return;

          for (const edge of node.references) {
            const eName = String(edge.name_or_index);
            // Match on the undecorated name, report the raw one.
            if (
              !effectiveEventProps.has(eName) &&
              !effectiveEventProps.has(undecoratePropertyName(eName))
            ) {
              continue;
            }
            if (edge.toNode.id <= 3) continue;

            const events = inspectEventContainer(edge.toNode);
            const totalListeners = events.reduce(
              (s, e) => s + e.listeners.length,
              0,
            );
            if (totalListeners < min_listeners) continue;

            const allListeners = events.flatMap(e => e.listeners);
            const zombieCount = check_zombies
              ? countZombies(allListeners, snapshot)
              : 0;
            const duplicateCallbackCount = countDuplicateCallbacks(
              events.map(e => e.listeners),
            );

            const contextDist = analyze_contexts
              ? analyzeContextDistribution(allListeners, snapshot)
              : undefined;

            const entry: EventAccumulation = {
              hostNodeId: node.id,
              hostName: node.name,
              hostType: node.type,
              eventPropertyName: eName,
              eventContainerId: edge.toNode.id,
              totalListeners,
              eventBreakdown: events
                .sort((a, b) => b.listeners.length - a.listeners.length)
                .slice(0, 10)
                .map(e => ({
                  eventName: e.eventName,
                  listenerCount: e.listeners.length,
                  sampleListeners: e.listeners.slice(0, 3),
                })),
              zombieCount,
              duplicateCallbackCount,
              totalRetainedSize: node.retainedSize,
              contextDistribution: contextDist,
            };

            let inserted = false;
            for (let i = 0; i < accumulations.length; i++) {
              if (totalListeners > accumulations[i].totalListeners) {
                accumulations.splice(i, 0, entry);
                inserted = true;
                break;
              }
            }
            if (!inserted) accumulations.push(entry);
            if (accumulations.length > limit) accumulations.length = limit;
            break;
          }
        });

        // Shape-based detection: find accumulations of {callback, context}-shaped objects
        if (detect_shapes) {
          const CALLBACK_PROPS = new Set([
            'callback',
            'fn',
            'handler',
            'listener',
          ]);
          const CONTEXT_PROPS = new Set([
            'context',
            'ctx',
            'this',
            'target',
            'scope',
          ]);

          const shapeMap = new Map<
            string,
            {
              count: number;
              totalRetained: number;
              properties: string[];
              exampleId: number;
              allListeners: ListenerEntry[];
            }
          >();

          snapshot.nodes.forEach(node => {
            if (node.id <= 3) return;
            if (node.type !== 'object' || node.name !== 'Object') return;

            const propNames: string[] = [];
            let hasCallback = false;
            let hasContext = false;
            let callbackId = 0;
            let callbackName = '';
            let contextId: number | null = null;
            let contextName: string | null = null;

            for (const edge of node.references) {
              if (edge.type !== 'property') continue;
              const pName = String(edge.name_or_index);
              propNames.push(pName);
              if (CALLBACK_PROPS.has(pName)) {
                hasCallback = true;
                callbackId = edge.toNode.id;
                callbackName = edge.toNode.name;
              }
              if (CONTEXT_PROPS.has(pName)) {
                hasContext = true;
                contextId = edge.toNode.id;
                contextName = edge.toNode.name;
              }
            }

            if (!hasCallback || !hasContext) return;
            if (propNames.length === 0 || propNames.length > 10) return;

            propNames.sort();
            const key = propNames.join(',');
            const existing = shapeMap.get(key);
            if (existing) {
              existing.count++;
              existing.totalRetained += node.retainedSize;
              existing.allListeners.push({
                callbackId,
                callbackName,
                contextId,
                contextName,
              });
            } else {
              shapeMap.set(key, {
                count: 1,
                totalRetained: node.retainedSize,
                properties: propNames,
                exampleId: node.id,
                allListeners: [
                  {callbackId, callbackName, contextId, contextName},
                ],
              });
            }
          });

          for (const [, shape] of shapeMap) {
            if (shape.count < min_listeners) continue;

            const contextDist = analyze_contexts
              ? analyzeContextDistribution(shape.allListeners, snapshot)
              : undefined;

            const entry: EventAccumulation = {
              hostNodeId: shape.exampleId,
              hostName: `{${shape.properties.join(', ')}}`,
              hostType: 'shape',
              eventPropertyName: `(${shape.properties.join(', ')})`,
              eventContainerId: shape.exampleId,
              totalListeners: shape.count,
              eventBreakdown: [
                {
                  eventName: '(shape-based)',
                  listenerCount: shape.count,
                  sampleListeners: shape.allListeners.slice(0, 3),
                },
              ],
              zombieCount: 0,
              // A shape-derived population is collected across the whole heap
              // and carries no emitter grouping, so "registered twice on one
              // emitter" is not answerable from it. Report nothing rather than
              // a cross-emitter count that reads as a leak.
              duplicateCallbackCount: 0,
              duplicatesUnavailable: true,
              totalRetainedSize: shape.totalRetained,
              contextDistribution: contextDist,
            };

            let inserted = false;
            for (let i = 0; i < accumulations.length; i++) {
              if (entry.totalListeners > accumulations[i].totalListeners) {
                accumulations.splice(i, 0, entry);
                inserted = true;
                break;
              }
            }
            if (!inserted) accumulations.push(entry);
            if (accumulations.length > limit) accumulations.length = limit;
          }
        }

        // STRUCTURAL FALLBACK. Everything above is keyed on a container
        // PROPERTY NAME, and that cannot work on a minified build: on a real
        // capture the container was reached through property `$1`, which no
        // enumerable name list can contain and which it would be reckless to
        // match on sight. When the named scan finds nothing, fall back to the
        // shape — an object whose property values are arrays of listener-shaped
        // records — which is what `memlab_event_registry` already does and why
        // the two tools disagreed (762 hosts / 11,016 listeners vs "none").
        let structuralNote = '';
        if (accumulations.length === 0) {
          // The same floor `memlab_event_registry` defaults to. This tool has
          // no event-count knob of its own — it is keyed on listener counts —
          // so the two paths are pinned to one constant rather than to two
          // literals that can drift apart.
          const registries = findStructuralRegistries(
            snapshot,
            DEFAULT_MIN_REGISTRY_EVENTS,
          )
            .filter(r => r.totalListeners >= min_listeners)
            .sort((a, b) => b.totalListeners - a.totalListeners)
            .slice(0, limit);
          for (const r of registries) {
            const allListeners: ListenerEntry[] = r.events.flatMap(e =>
              e.listeners.map(l => ({
                callbackId: l.callbackId,
                callbackName: snapshot.getNodeById(l.callbackId)?.name ?? '',
                contextId: l.contextId || null,
                contextName:
                  l.contextId > 0
                    ? (snapshot.getNodeById(l.contextId)?.name ?? null)
                    : null,
              })),
            );
            const host = snapshot.getNodeById(r.hostId);
            accumulations.push({
              hostNodeId: r.hostId,
              hostName: r.hostName,
              hostType: 'object',
              // Report the RAW property the container hangs off, even when it
              // is a meaningless minified token: that token is the answer to
              // "why did the named scan miss this?".
              eventPropertyName:
                r.containerProp != null
                  ? `${r.containerProp} (structural)`
                  : '(structural)',
              eventContainerId: r.containerId,
              totalListeners: r.totalListeners,
              eventBreakdown: r.events
                .sort((a, b) => b.listeners.length - a.listeners.length)
                .slice(0, 10)
                .map(e => ({
                  eventName: e.name,
                  listenerCount: e.listeners.length,
                  sampleListeners: e.listeners.slice(0, 3).map(l => ({
                    callbackId: l.callbackId,
                    callbackName:
                      snapshot.getNodeById(l.callbackId)?.name ?? '',
                    contextId: l.contextId || null,
                    contextName:
                      l.contextId > 0
                        ? (snapshot.getNodeById(l.contextId)?.name ?? null)
                        : null,
                  })),
                })),
              zombieCount: check_zombies
                ? countZombies(allListeners, snapshot)
                : 0,
              duplicateCallbackCount: countDuplicateCallbacks(
                r.events.map(e =>
                  e.listeners.map(l => ({
                    callbackId: l.callbackId,
                    callbackName: '',
                    contextId: l.contextId || null,
                    contextName: null,
                  })),
                ),
              ),
              totalRetainedSize: host?.retainedSize ?? 0,
              contextDistribution: analyze_contexts
                ? analyzeContextDistribution(allListeners, snapshot)
                : undefined,
            });
          }
          if (accumulations.length > 0) {
            structuralNote =
              '\n_Found by the STRUCTURAL scan, not by container name: no known ' +
              'container property matched, so these were identified by shape ' +
              '(an object whose property values are arrays of listener-shaped ' +
              'records). On a minified build the container property is often a ' +
              'token like `$1`, which is why the name-keyed scan reports nothing. ' +
              'The `Property` column shows the raw name it hangs off._\n';
          }
        }

        if (accumulations.length === 0) {
          // This is a zero that has been wrong before, so it does not get to
          // read as "there is no accumulation on this heap". The scan only sees
          // containers it can NAME, and an app whose emitter names its
          // container something not in the built-in list produces exactly this
          // message on a heap holding tens of thousands of live records. Point
          // at the two tools that find the population WITHOUT needing the name,
          // and at the parameter that fixes the scan once the name is known.
          return toolResult(
            `No event listener accumulation found with >= ${min_listeners} listeners. ` +
              `This means no *named* event container was found — it is not proof the heap has none: ` +
              `the scan only recognizes containers whose property name it knows. ` +
              `Before concluding there is no listener leak, cross-check with ` +
              `\`memlab_event_registry\` (walks registries structurally, no name needed) and ` +
              `\`memlab_census_diff\` across a ladder. If those show a population this missed, ` +
              `re-run with extra_event_properties: ["<the container property name>"]. ` +
              `Also try lowering min_listeners, \`memlab_find_by_property\` with property_name="callback", ` +
              `or \`memlab_shape_histogram\` with sort_by="count" to find high-count shapes.`,
          );
        }

        const lines = [
          `## Event Listener Leak Detection`,
          `Found ${accumulations.length} object(s) with potential listener accumulation`,
          '',
          '_"Duplicates" = the same callback instance bound to the same context, registered more than once (by node id, not by name/shape). One listener per distinct model/host is structural, not a leak. A `-` means the population carries no emitter grouping, so duplicates are not determinable — not that there are none._',
          '',
        ];

        const headers = [
          'Host',
          'Class',
          'Property',
          'Listeners',
          'Zombies',
          'Duplicates',
          'Retained',
        ];
        const rightCols = new Set([3, 4, 5, 6]);
        const rows = accumulations.map(a => [
          `@${a.hostNodeId}`,
          truncateNodeName(a.hostName, a.hostType, 0, 30),
          a.eventPropertyName,
          formatNumber(a.totalListeners),
          check_zombies ? formatNumber(a.zombieCount) : '-',
          // "0" here would read as "checked, found none". For a shape-derived
          // population duplicates cannot be determined at all, and only the
          // top few rows carry the narrative that says so.
          a.duplicatesUnavailable
            ? '-'
            : formatNumber(a.duplicateCallbackCount),
          formatBytes(a.totalRetainedSize),
        ]);

        lines.push(markdownTable(headers, rows, rightCols));
        if (structuralNote) lines.push(structuralNote);
        lines.push('');

        let wantsListenerPattern = false;
        for (const a of accumulations.slice(0, 5)) {
          lines.push(
            `### @${a.hostNodeId} \`${truncateNodeName(a.hostName, a.hostType, 0, 40)}\` — ${formatNumber(a.totalListeners)} listeners`,
          );
          lines.push('');

          if (a.zombieCount > 0) {
            lines.push(
              `**${formatNumber(a.zombieCount)} zombie listener(s)** — context objects with no other referrers (likely from missing \`.off()\` calls)`,
            );
            lines.push('');
          }
          if (a.duplicatesUnavailable) {
            lines.push(
              '**Duplicates: not determinable for this population.** It was collected by object shape across the whole heap, so it carries no emitter grouping, and "the same callback registered twice on one emitter" cannot be answered from it. Use `memlab_event_registry`, which walks real registries, if you need that verdict.',
            );
          } else if (a.duplicateCallbackCount > 0) {
            wantsListenerPattern = true;
            lines.push(
              `**${formatNumber(a.duplicateCallbackCount)} duplicate callback(s)** — the same callback *instance* bound to the same context, registered more than once ON THE SAME EMITTER AND EVENT (a genuine double-registration). Counted within each event's own list: the same pair on two different emitters, or on two events of one emitter, is ordinary wiring and is not counted. One listener per distinct model is structural, not a duplicate.`,
            );
            lines.push('');
          }

          if (a.contextDistribution) {
            const cd = a.contextDistribution;
            lines.push('**Context distribution:**');
            lines.push(
              `- ${formatNumber(cd.uniqueCallbacks)} unique callback(s) across ${formatNumber(cd.totalListeners)} listeners`,
            );
            lines.push(
              `- ${formatNumber(cd.uniqueContexts)} unique context object(s) across ${formatNumber(cd.totalListeners)} listeners`,
            );
            if (cd.orphanedContextCount > 0) {
              const orphanPct =
                cd.uniqueContexts > 0
                  ? ` (${((cd.orphanedContextCount / cd.uniqueContexts) * 100).toFixed(0)}%)`
                  : '';
              lines.push(
                `- **${formatNumber(cd.orphanedContextCount)} orphaned context(s)**${orphanPct} — only retained by listener registrations`,
              );
              wantsListenerPattern = true;
            }
            if (cd.contextShapes.length > 0) {
              lines.push('- Context shapes:');
              for (const cs of cd.contextShapes) {
                lines.push(
                  `  - ${formatNumber(cs.count)}× \`${cs.shapeName}\` (example: @${cs.exampleId})`,
                );
              }
            }
            if (
              cd.uniqueCallbacks <= 3 &&
              cd.uniqueContexts > 10 &&
              cd.orphanedContextCount > cd.uniqueContexts * 0.5
            ) {
              lines.push('');
              lines.push(
                `**⚠ LEAK PATTERN:** Few callbacks (${cd.uniqueCallbacks}) but many orphaned contexts (${formatNumber(cd.orphanedContextCount)}) — ` +
                  `classic listener-based memory leak where orphaned objects register on shared models but are never unregistered.`,
              );
            }
            lines.push('');
          }

          lines.push('Event breakdown:');
          for (const ev of a.eventBreakdown) {
            lines.push(
              `- \`${ev.eventName}\`: ${formatNumber(ev.listenerCount)} listener(s)`,
            );
            for (const l of ev.sampleListeners) {
              const ctx = l.contextName
                ? `, context: \`${l.contextName}\` @${l.contextId}`
                : '';
              lines.push(
                `  - callback: \`${l.callbackName}\` @${l.callbackId}${ctx}`,
              );
            }
          }
          lines.push('');
        }

        if (wantsListenerPattern) {
          lines.push(fixPatternPointer('listener-per-mount'), '');
        }
        lines.push('**Suggested next steps:**');
        const top = accumulations[0];
        lines.push(
          `- Inspect host: \`memlab_object_shape(${top.hostNodeId})\``,
        );
        lines.push(
          `- Trace retention: \`memlab_retainer_trace(${top.hostNodeId})\``,
        );
        lines.push(
          `- Inspect event container: \`memlab_get_references(${top.eventContainerId})\``,
        );
        if (top.zombieCount > 0) {
          lines.push(
            `- Find zombie contexts: use \`memlab_referrer_summary(${top.eventContainerId})\` to identify which context classes dominate`,
          );
        }

        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

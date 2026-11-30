/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {UPDATE_RECORD_FIELDS} from './react-shapes.js';

/**
 * Growth class → specialist tool routing.
 *
 * A growing class in a ladder report often has a tool built for exactly its
 * family (native `EventListener` → `memlab_duplicate_subscriptions`, a
 * `Detached <div>` → `memlab_detached_dom`), and nothing in the report said
 * so. This maps report rows to those tools, with their arguments filled in.
 */

/** One growing row of a ladder report. */
export interface RouteRow {
  name: string;
  type: string;
  /** Own property names, when the row is a plain-object shape. */
  props?: readonly string[];
  netCount?: number;
  /** Net growth per driven cycle, when the cycle axis is known. */
  perCycle?: number | null;
  /** An instance in the last rung. */
  exampleId?: number;
}

export interface RouteContext {
  /** The round directory, when the ladder came from one. */
  runDir?: string;
  /** The ladder's rungs, oldest first. */
  paths: readonly string[];
}

export interface SpecialistCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface SpecialistRoute {
  id: string;
  label: string;
  why: string;
  /** Run in order; a `memlab_load_snapshot` call makes the next one read it. */
  calls: SpecialistCall[];
  rows: RouteRow[];
}

interface RouteRule {
  id: string;
  label: string;
  matches: (row: RouteRow) => boolean;
  why: string;
  calls: (ctx: RouteContext, rows: RouteRow[]) => SpecialistCall[];
}

const DOM_LISTENER =
  /^(?:blink::)?(?:EventListener|V8EventListener|JSEventListener|JSBasedEventListener|RegisteredEventListener|EventListenerMap|EventTargetData)$/;
const PROMISE =
  /^(?:Promise|PromiseReaction|PromiseReactionJobTask|PromiseFulfillReactionJobTask|PromiseRejectReactionJobTask|(?:blink::)?(?:TaskAttributionInfoImpl|SoftNavigationContext|ScriptPromiseResolver\w*))$/;
const TIMER =
  /^(?:blink::)?(?:DOMTimer|ScheduledAction|TimerBase)$|^(?:Timeout|Immediate|TimersList)$/;
const SCHEDULER_TASK = ['callback', 'priorityLevel', 'sortIndex'];
const COLLECTION = /^(?:Map|Set|WeakMap|WeakSet|Array)$/;
const OBSERVER =
  /^(?:blink::)?(?:Animation|CSSAnimation|CSSTransition|KeyframeEffect|MutationObserver|MutationObserverRegistration|ResizeObserver|ResizeObservation|IntersectionObserver|IntersectionObservation|ElementIntersectionObserverData)$/;

function hasAll(props: readonly string[] | undefined, want: string[]) {
  return props != null && want.every(p => props.includes(p));
}

const first = (ctx: RouteContext) => ctx.paths[0];
const last = (ctx: RouteContext) => ctx.paths[ctx.paths.length - 1];

/** `{run_dir}` when the ladder is a round, else its `paths`. */
function ladderArgs(ctx: RouteContext): Record<string, unknown> {
  return ctx.runDir != null ? {run_dir: ctx.runDir} : {paths: [...ctx.paths]};
}

function exampleOf(rows: RouteRow[]): number | undefined {
  return rows.find(r => r.exampleId != null)?.exampleId;
}

const RULES: RouteRule[] = [
  {
    id: 'listeners',
    label: 'DOM listeners',
    matches: r => DOM_LISTENER.test(r.name),
    why: 'native DOM listener registrations grew; it keys each one by target and callback code, so the same callback added again on every interaction is one growing row',
    calls: ctx => [
      {
        tool: 'memlab_duplicate_subscriptions',
        args: {paths: [first(ctx), last(ctx)]},
      },
    ],
  },
  {
    id: 'detached',
    label: 'Detached DOM',
    matches: r => r.name.startsWith('Detached '),
    why: 'detached DOM grew; the ladder call gives the per-element rate, the dominator grouping names the owner to release, and island_doors lists every reference into the subtree',
    calls: (ctx, rows) => {
      const id = exampleOf(rows);
      return [
        {tool: 'memlab_detached_dom', args: ladderArgs(ctx)},
        {tool: 'memlab_load_snapshot', args: {file_path: last(ctx)}},
        {
          tool: 'memlab_detached_dom',
          args: {group_by: 'dominator', baseline: first(ctx)},
        },
        ...(id != null
          ? [{tool: 'memlab_island_doors', args: {seed_node_ids: [id]}}]
          : []),
      ];
    },
  },
  {
    id: 'promises',
    label: 'Promises',
    matches: r => PROMISE.test(r.name),
    why: 'promises or their reactions grew; it reads the top pending promises at every rung, so one that never settles while each interaction attaches to it shows its reactions per cycle',
    calls: ctx => [{tool: 'memlab_pending_promises', args: ladderArgs(ctx)}],
  },
  {
    id: 'timers',
    label: 'Timers',
    matches: r =>
      TIMER.test(r.name) ||
      (r.name === 'Object' && hasAll(r.props, SCHEDULER_TASK)),
    why: 'timers or scheduler tasks grew; it groups pending ones by the function they run and what that function captures',
    calls: ctx => [
      {tool: 'memlab_load_snapshot', args: {file_path: last(ctx)}},
      {tool: 'memlab_timers', args: {}},
    ],
  },
  {
    id: 'update_queues',
    label: 'React update queues',
    matches: r =>
      r.name === 'FiberNode' ||
      (r.name === 'Object' &&
        hasAll(
          r.props,
          UPDATE_RECORD_FIELDS.filter(f => f !== 'eagerState'),
        )),
    why: 'React update records or fibers grew; it splits queue BREADTH from chain LENGTH per component, which decides whether pending updates accumulate',
    calls: ctx => [{tool: 'memlab_react_update_queues', args: ladderArgs(ctx)}],
  },
  {
    id: 'observers',
    label: 'Animations and observers',
    matches: r => r.type === 'native' && OBSERVER.test(r.name),
    why: 'animations or DOM observers grew; it lists each with its targets split attached / detached, its callback and its holder',
    calls: ctx => [{tool: 'memlab_observer_census', args: ladderArgs(ctx)}],
  },
  {
    id: 'collections',
    label: 'Collections',
    matches: r => r.type === 'object' && COLLECTION.test(r.name),
    why: 'collections grew; it names each one by owner and property, with entries added per rung',
    calls: ctx => [{tool: 'memlab_collection_diff', args: ladderArgs(ctx)}],
  },
  {
    id: 'bound',
    label: 'Bound functions',
    matches: r =>
      r.name === 'native_bind' ||
      (r.type === 'closure' && r.name.startsWith('bound ')),
    why: 'bound functions grew; it groups them by target function and bound receiver',
    calls: ctx => [{tool: 'memlab_bound_functions', args: ladderArgs(ctx)}],
  },
];

/**
 * The specialist calls for a report's growing rows, one route per family,
 * in the order the families first appear in `rows`.
 */
export function routesFor(
  rows: readonly RouteRow[],
  ctx: RouteContext,
): SpecialistRoute[] {
  // Every route compares a first rung with a last one: one rung would be
  // compared with itself and show no growth.
  if (ctx.paths.length < 2) return [];
  const byRule = new Map<RouteRule, RouteRow[]>();
  for (const row of rows) {
    const rule = RULES.find(r => r.matches(row));
    if (rule == null) continue;
    const list = byRule.get(rule) ?? [];
    list.push(row);
    byRule.set(rule, list);
  }
  return [...byRule].map(([rule, matched]) => ({
    id: rule.id,
    label: rule.label,
    why: rule.why,
    calls: rule.calls(ctx, matched),
    rows: matched,
  }));
}

function argText(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(argText).join(', ')}]`;
  return JSON.stringify(v);
}

/** `memlab_x({key: value, ...})`, pasteable. */
export function callText(call: SpecialistCall): string {
  const args = Object.entries(call.args)
    .map(([k, v]) => `${k}: ${argText(v)}`)
    .join(', ');
  return `${call.tool}({${args}})`;
}

function rowText(r: RouteRow): string {
  const name = r.name.length > 40 ? `${r.name.slice(0, 39)}…` : r.name;
  const label = r.props != null ? `{${r.props.join(', ')}}` : name;
  const clipped = label.length > 60 ? `${label.slice(0, 59)}…` : label;
  if (r.perCycle != null) {
    return `${clipped} +${Math.round(r.perCycle * 100) / 100}/cycle`;
  }
  return r.netCount != null ? `${clipped} +${r.netCount}` : clipped;
}

/** One markdown line per route. */
export function renderRoutes(routes: readonly SpecialistRoute[]): string[] {
  return routes.map(route => {
    const shown = route.rows.slice(0, 3).map(rowText).join(', ');
    const more = route.rows.length > 3 ? `, +${route.rows.length - 3}` : '';
    const calls = route.calls.map(c => `\`${callText(c)}\``).join(' → ');
    return `- **${route.label}** (${shown}${more}): ${calls} — ${route.why}.`;
  });
}

/**
 * Parse a `"<class> (<type>)"` label (round_digest's leak-candidate form).
 * The type is the LAST parenthesized group, since a class name can hold one.
 */
export function rowFromLabel(label: string): RouteRow | null {
  const m = /^(.*) \(([^()]+)\)$/.exec(label);
  return m == null ? null : {name: m[1], type: m[2]};
}

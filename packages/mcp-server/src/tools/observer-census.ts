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
import type {IHeapEdge, IHeapNode, IHeapSnapshot} from '@memlab/core';
import {z} from 'zod';
import {isDetachedElementName} from '../dom-names.js';
import {getSnapshot} from '../heap-state.js';
import {loadRunManifest} from '../run-manifest.js';
import {mapResidentFirst, withSnapshotAt} from '../snapshot-borrow.js';
import {
  clampLabel,
  errorResult,
  formatBytes,
  formatNumber,
  markdownTable,
  toolResult,
} from '../utils.js';
import {codeOf} from './duplicate-subscriptions.js';
import {resolveLadderPaths} from './ladder.js';

/**
 * Web Animations and DOM observers, each with the element it targets and
 * whether that element is still in the document.
 *
 * `document.getAnimations()` does not list an animation whose target was
 * detached, and an observer's targets are reachable only through Blink
 * records, so neither shows up in a JS-level census. A `fill: "forwards"`
 * animation or an observer that is never disconnected keeps its detached
 * target (and the subtree under it) alive.
 */

export type ObserverKind = 'animation' | 'mutation' | 'resize' | 'intersection';

export const OBSERVER_KINDS: readonly ObserverKind[] = [
  'animation',
  'mutation',
  'resize',
  'intersection',
];

const KIND_NAMES: ReadonlyArray<[ObserverKind, RegExp]> = [
  ['animation', /^(?:blink::)?(?:Animation|CSSAnimation|CSSTransition)$/],
  ['mutation', /^(?:blink::)?MutationObserver$/],
  ['resize', /^(?:blink::)?ResizeObserver$/],
  ['intersection', /^(?:blink::)?IntersectionObserver$/],
];

/** The kind a heap node is the binding for, else null. */
export function observerKindOf(node: IHeapNode): ObserverKind | null {
  if (node.type !== 'native') return null;
  for (const [kind, re] of KIND_NAMES) {
    if (re.test(node.name)) return kind;
  }
  return null;
}

/**
 * Blink bookkeeping between an observer and its targets: registrations,
 * observations, per-node rare data and the heap containers holding them.
 */
const BLINK_RECORD =
  /^(?:blink::|cppgc::)?(?:InternalNode|NodeRareData|ElementRareData\w*|Heap(?:Vector|HashMap|HashSet|LinkedHashSet)\w*|HashTable|Member|KeyframeEffect|\w*Observer(?:Data|Delegate|::Delegate)|\w*Observation\w*|\w*Registration|\w*Registry)\b/;
const REGISTRATION = /(?:Registration|Observation)$/;
const DOCUMENT = /^(?:HTML|XML)?Document$/;

function bare(name: string): string {
  return name.replace(/^Detached\s+/, '');
}

/** The name a binding's halves and its JS wrapper share. */
function bindingName(name: string): string {
  return bare(name).replace(/^blink::/, '');
}

/** A DOM node (not a document, not a Blink record that hangs off one). */
export function isDomTarget(node: IHeapNode): boolean {
  return (
    node.type === 'native' &&
    isDetachedElementName(node.name) &&
    !DOCUMENT.test(bare(node.name))
  );
}

function isDetachedTarget(node: IHeapNode): boolean {
  return node.name.startsWith('Detached ') || node.is_detached === true;
}

function isRecord(node: IHeapNode): boolean {
  return (
    node.type === 'native' &&
    BLINK_RECORD.test(bare(node.name)) &&
    observerKindOf(node) == null
  );
}

/** DOM nodes reached from `start` through Blink records only. */
function domWithin(
  start: IHeapNode,
  dir: 'out' | 'in',
  maxDepth: number,
  seen: Set<number>,
  found: Map<number, IHeapNode>,
): void {
  let frontier = [start];
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const next: IHeapNode[] = [];
    for (const n of frontier) {
      const hops =
        dir === 'out'
          ? n.references.map(e => ({e, to: e.toNode}))
          : n.referrers.map(e => ({e, to: e.fromNode}));
      for (const {e, to} of hops) {
        if (e.type === 'weak' || e.type === 'shortcut' || seen.has(to.id)) {
          continue;
        }
        seen.add(to.id);
        if (isDomTarget(to)) {
          found.set(to.id, to);
        } else if (isRecord(to)) {
          next.push(to);
        }
      }
    }
    frontier = next;
  }
}

/** Registrations / observations that point at the observer. */
function registrationsOf(node: IHeapNode): IHeapNode[] {
  const out: IHeapNode[] = [];
  for (const e of node.referrers) {
    const from = e.fromNode;
    if (from.type === 'native' && REGISTRATION.test(bare(from.name))) {
      out.push(from);
    }
  }
  for (const e of node.references) {
    const to = e.toNode;
    if (to.type === 'native' && REGISTRATION.test(bare(to.name))) {
      out.push(to);
    }
  }
  return out;
}

const JS_TYPES = new Set(['object', 'closure', 'array']);

/**
 * The nodes of one binding: the node itself, a native of the same name it
 * holds or is held by (its other half), and a JS object of the same name
 * that holds it (its wrapper).
 */
export function partsOf(node: IHeapNode): IHeapNode[] {
  const parts = new Map<number, IHeapNode>([[node.id, node]]);
  for (const e of node.references) {
    const to = e.toNode;
    if (to.name === node.name && to.type === 'native') parts.set(to.id, to);
  }
  for (const e of node.referrers) {
    const from = e.fromNode;
    if (bindingName(from.name) !== bindingName(node.name)) continue;
    if (from.type === 'native' || JS_TYPES.has(from.type)) {
      parts.set(from.id, from);
    }
  }
  return [...parts.values()];
}

/** Every DOM node the binding targets. */
export function targetsOf(node: IHeapNode, kind: ObserverKind): IHeapNode[] {
  const found = new Map<number, IHeapNode>();
  const halves = partsOf(node).filter(p => p.type === 'native');
  const partIds = halves.map(p => p.id);
  for (const half of halves) {
    const seen = new Set<number>(partIds);
    domWithin(half, 'out', kind === 'animation' ? 2 : 3, seen, found);
    if (kind === 'animation') continue;
    for (const reg of registrationsOf(half)) {
      // A registration lives on the observed node (its rare data), so the
      // target is up its referrers, or on its own edges for observations.
      domWithin(reg, 'out', 2, new Set([reg.id, ...partIds]), found);
      domWithin(reg, 'in', 4, new Set([reg.id, ...partIds]), found);
    }
  }
  return [...found.values()];
}

/** The callback's code, `name:line:col`, via the V8 callback wrapper. */
export function callbackOf(node: IHeapNode): string | null {
  const halves = partsOf(node).filter(p => p.type === 'native');
  let frontier = halves;
  const seen = new Set<number>(halves.map(p => p.id));
  for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
    const next: IHeapNode[] = [];
    for (const n of frontier) {
      for (const e of n.references) {
        const to = e.toNode;
        if (seen.has(to.id) || e.type === 'weak') continue;
        seen.add(to.id);
        if (to.type === 'closure' && /Callback$/.test(n.name)) {
          return codeOf(to).label;
        }
        if (to.type === 'native' && !isDomTarget(to)) next.push(to);
      }
    }
    frontier = next;
  }
  return null;
}

type CallbackClosures = {
  closures: Map<number, IHeapNode>;
  /** The binding's parts and the natives between them and a callback. */
  inside: Set<number>;
};

/** Closures the binding's natives reach through other natives: its callback. */
function callbackClosures(parts: IHeapNode[]): CallbackClosures {
  const closures = new Map<number, IHeapNode>();
  let frontier = parts.filter(p => p.type === 'native');
  const inside = new Set<number>(parts.map(p => p.id));
  const seen = new Set<number>(frontier.map(p => p.id));
  for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
    const next: IHeapNode[] = [];
    for (const n of frontier) {
      for (const e of n.references) {
        const to = e.toNode;
        if (seen.has(to.id) || e.type === 'weak') continue;
        seen.add(to.id);
        if (to.type === 'closure') closures.set(to.id, to);
        else if (to.type === 'native' && !isDomTarget(to)) {
          inside.add(to.id);
          next.push(to);
        }
      }
    }
    frontier = next;
  }
  return {closures, inside};
}

function strongReferrers(n: IHeapNode): IHeapEdge[] {
  return n.referrers.filter(r => r.type !== 'weak' && r.type !== 'shortcut');
}

/**
 * Held only by the binding, its scope `ctx`, or its own prototype's
 * `constructor`: nothing outside the binding keeps the callback alive.
 */
function isHeldOnlyByBinding(
  fn: IHeapNode,
  ctx: IHeapNode,
  inside: Set<number>,
): boolean {
  const prototypes = new Set<number>();
  for (const e of fn.references) {
    if (String(e.name_or_index) === 'prototype') prototypes.add(e.toNode.id);
  }
  return strongReferrers(fn).every(
    r =>
      r.fromNode.id === ctx.id ||
      inside.has(r.fromNode.id) ||
      (prototypes.has(r.fromNode.id) &&
        String(r.name_or_index) === 'constructor'),
  );
}

/**
 * A scope only the binding's own callback holds (`const mo = new
 * MutationObserver(() => mo.disconnect())`), while only the binding holds
 * that callback: its variable is a cycle back to the binding, not a holder.
 */
function isOwnCallbackScope(
  ctx: IHeapNode,
  callbacks: CallbackClosures,
): boolean {
  if (callbacks.closures.size === 0) return false;
  const holders = strongReferrers(ctx);
  return (
    holders.length > 0 &&
    holders.every(r => {
      const fn = callbacks.closures.get(r.fromNode.id);
      return fn != null && isHeldOnlyByBinding(fn, ctx, callbacks.inside);
    })
  );
}

/** The Map or Set whose backing store `table` is, else null. */
function collectionOwning(table: IHeapNode): IHeapNode | null {
  if (table.type !== 'array') return null;
  for (const e of table.referrers) {
    if (String(e.name_or_index) === 'table' && e.fromNode.type === 'object') {
      return e.fromNode;
    }
  }
  return null;
}

/** The JS array whose elements store `store` is, else null. */
function arrayOwning(store: IHeapNode): IHeapNode | null {
  if (store.type !== 'array') return null;
  for (const e of store.referrers) {
    if (
      String(e.name_or_index) === 'elements' &&
      e.fromNode.type === 'object'
    ) {
      return e.fromNode;
    }
  }
  return null;
}

/**
 * `Owner.edge[]` for a binding in a JS array, named by the array's own
 * holder, so every binding in one array shares one label.
 */
function arrayHolder(arr: IHeapNode): string {
  for (const e of arr.referrers) {
    if (e.type === 'weak' || e.type === 'shortcut') continue;
    const from = e.fromNode;
    const edge = String(e.name_or_index);
    if (e.type === 'context') return `closure var ${edge}[]`;
    if (!JS_TYPES.has(from.type) || from.name.startsWith('system / ')) {
      continue;
    }
    return `${clampLabel(from.name || `(${from.type})`, 40)}.${edge}[]`;
  }
  return `${arr.name || 'Array'} @${arr.id} (element)`;
}

/**
 * Who keeps the binding alive, best first: a JavaScript property, element
 * or closure variable (`Owner.edge`; `Owner.edge[]` for a JS array);
 * membership in a Map or Set; an internal edge (a promise resolved with
 * it); else the browser alone (a timeline or observer registry).
 */
export function holderOf(node: IHeapNode): string {
  const parts = partsOf(node);
  const own = new Set<number>();
  for (const p of parts) {
    own.add(p.id);
    // A JS object the binding points at can still hold it (`wrapper.owner =
    // panel; panel.observer = wrapper`), so only native back-edges are skipped.
    for (const e of p.references) {
      if (!JS_TYPES.has(e.toNode.type)) own.add(e.toNode.id);
    }
  }
  const callbacks = callbackClosures(parts);
  let member: string | null = null;
  let internal: string | null = null;
  let native: string | null = null;
  for (const e of parts.flatMap(p => p.referrers)) {
    const from = e.fromNode;
    if (e.type === 'weak' || e.type === 'shortcut' || own.has(from.id)) {
      continue;
    }
    const edge = String(e.name_or_index);
    if (e.type === 'context') {
      if (isOwnCallbackScope(from, callbacks)) continue;
      return `closure var ${edge}`;
    }
    if (!JS_TYPES.has(from.type)) {
      if (from.type === 'native') native = native ?? bare(from.name);
      continue;
    }
    const coll = collectionOwning(from);
    if (coll != null) {
      member = member ?? `${coll.name} @${coll.id} (entry)`;
      continue;
    }
    const arr = arrayOwning(from);
    if (arr != null) return arrayHolder(arr);
    if (from.name.startsWith('system / ')) continue;
    const label = `${clampLabel(from.name || `(${from.type})`, 40)}.${edge}`;
    if (e.type !== 'internal') return label;
    internal = internal ?? label;
  }
  return (
    member ??
    internal ??
    `browser only${native != null ? ` (${clampLabel(native, 30)})` : ''}`
  );
}

export interface Binding {
  kind: ObserverKind;
  id: number;
  attached: number;
  detached: number;
  exampleTarget: number | null;
  callback: string | null;
  holder: string;
  retained: number;
}

export type TargetState = 'detached' | 'attached' | 'none';

export function targetState(b: Binding): TargetState {
  return b.detached > 0 ? 'detached' : b.attached > 0 ? 'attached' : 'none';
}

/**
 * The other native half of a binding that stands for both: a native node of
 * the same name that holds this one. When the two hold each other, the
 * lower id stands for the pair. A JS wrapper (not native) is never counted,
 * so it never hides the native it holds.
 */
function heldByOtherHalf(node: IHeapNode): boolean {
  for (const e of node.referrers) {
    const from = e.fromNode;
    if (from.id === node.id || from.name !== node.name) continue;
    if (from.type !== 'native') continue;
    const mutual = node.references.some(r => r.toNode.id === from.id);
    if (!mutual || from.id < node.id) return true;
  }
  return false;
}

/**
 * Every animation and observer binding in the snapshot. A JS wrapper and
 * its Blink object are one binding: a native held by another native of the
 * same name is that node's other half (see heldByOtherHalf).
 */
export function collectBindings(
  snapshot: IHeapSnapshot,
  kinds: readonly ObserverKind[] = OBSERVER_KINDS,
): Binding[] {
  const want = new Set(kinds);
  const out: Binding[] = [];
  snapshot.nodes.forEach(node => {
    const kind = observerKindOf(node);
    if (kind == null || !want.has(kind)) return;
    if (heldByOtherHalf(node)) return;
    const targets = targetsOf(node, kind);
    const detached = targets.filter(isDetachedTarget);
    const example = detached[0] ?? targets[0] ?? null;
    out.push({
      kind,
      id: node.id,
      attached: targets.length - detached.length,
      detached: detached.length,
      exampleTarget: example?.id ?? null,
      callback: kind === 'animation' ? null : callbackOf(node),
      holder: holderOf(node),
      retained: node.retainedSize ?? 0,
    });
  });
  return out;
}

interface BindingRow {
  kind: ObserverKind;
  state: TargetState;
  callback: string | null;
  holder: string;
  count: number;
  attached: number;
  detached: number;
  example: number;
  exampleTarget: number | null;
  retained: number;
}

/** One row per (kind, target state, callback, holder), detached first. */
export function groupBindings(bindings: readonly Binding[]): BindingRow[] {
  const rows = new Map<string, BindingRow>();
  for (const b of bindings) {
    const state = targetState(b);
    const key = `${b.kind}|${state}|${b.callback ?? ''}|${b.holder}`;
    let r = rows.get(key);
    if (r == null) {
      r = {
        kind: b.kind,
        state,
        callback: b.callback,
        holder: b.holder,
        count: 0,
        attached: 0,
        detached: 0,
        example: b.id,
        exampleTarget: b.exampleTarget,
        retained: 0,
      };
      rows.set(key, r);
    }
    r.count++;
    r.attached += b.attached;
    r.detached += b.detached;
    r.retained += b.retained;
  }
  const rank: Record<TargetState, number> = {detached: 0, attached: 1, none: 2};
  return [...rows.values()].sort(
    (a, b) =>
      rank[a.state] - rank[b.state] ||
      b.count - a.count ||
      b.retained - a.retained,
  );
}

interface KindCount {
  total: number;
  detached: number;
}

function countByKind(
  bindings: readonly Binding[],
): Map<ObserverKind, KindCount> {
  const m = new Map<ObserverKind, KindCount>();
  for (const b of bindings) {
    const c = m.get(b.kind) ?? {total: 0, detached: 0};
    c.total++;
    if (b.detached > 0) c.detached++;
    m.set(b.kind, c);
  }
  return m;
}

function bindingsSection(
  bindings: readonly Binding[],
  kinds: readonly ObserverKind[],
  limit: number,
): string[] {
  const counts = countByKind(bindings);
  const summary = kinds
    .map(k => {
      const c = counts.get(k) ?? {total: 0, detached: 0};
      return `${formatNumber(c.total)} ${k}${c.detached > 0 ? ` (**${formatNumber(c.detached)} with a detached target**)` : ''}`;
    })
    .join(', ');
  const lines = [summary + '.', ''];
  const rows = groupBindings(bindings);
  if (rows.length === 0) return lines;
  lines.push(
    markdownTable(
      [
        'Kind',
        'Count',
        'Targets attached / detached',
        'Example',
        'Callback',
        'Held by',
        'Retained',
      ],
      rows
        .slice(0, limit)
        .map(r => [
          r.kind,
          formatNumber(r.count),
          r.state === 'none'
            ? 'none found'
            : `${formatNumber(r.attached)} / ${r.detached > 0 ? `**${formatNumber(r.detached)}**` : '0'}`,
          `@${r.example}${r.exampleTarget != null ? ` → @${r.exampleTarget}` : ''}`,
          r.callback != null ? `\`${r.callback}\`` : '—',
          r.holder,
          formatBytes(r.retained),
        ]),
      new Set([1, 6]),
    ),
  );
  if (rows.length > limit) {
    lines.push(
      '',
      `_${formatNumber(rows.length - limit)} more row(s); raise \`limit\`._`,
    );
  }
  const det = rows.find(r => r.state === 'detached');
  if (det != null) {
    lines.push(
      '',
      `A binding with a detached target keeps that element and its subtree alive until it is cancelled or disconnected. Trace who holds it with \`memlab_retainer_trace({node_id: ${det.example}})\`; \`memlab_island_doors({seed_node_ids: [${det.exampleTarget ?? det.example}]})\` lists every reference into the target's subtree.`,
    );
  }
  return lines;
}

export function registerObserverCensus(server: McpServer): void {
  server.tool(
    'memlab_observer_census',
    'Web Animations (`Animation`, `CSSAnimation`, `CSSTransition` via their `KeyframeEffect`) and `MutationObserver` / `ResizeObserver` / `IntersectionObserver` bindings, each with the elements it targets split attached / DETACHED, its callback (function and line) and what holds it: a JavaScript owner, or the browser alone (a timeline keeping a `fill: "forwards"` animation in effect). `document.getAnimations()` skips animations whose target is detached and an observer reaches its targets only through Blink records, so a JS census misses both. ' +
      'Rows are grouped by kind, target state, callback and holder, detached first. Pass `run_dir` or `paths` for a per-rung count of each kind and of those with a detached target; the binding table is then for the last rung. Without either it reads the active snapshot.',
    {
      run_dir: z
        .string()
        .optional()
        .describe(
          'A leak-hunt run directory (rungs and cycle axis from run.json).',
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe('Ordered snapshot paths, oldest first, instead of run_dir.'),
      kinds: z
        .array(z.enum(['animation', 'mutation', 'resize', 'intersection']))
        .optional()
        .describe('Kinds to report (default all four).'),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .default(15)
        .describe('Binding rows to show (default 15).'),
    },
    async ({run_dir, paths, kinds, limit}) => {
      try {
        const want = kinds != null && kinds.length > 0 ? kinds : OBSERVER_KINDS;
        let rungPaths: string[] | null = null;
        let axis: number[] | null = null;
        if (run_dir != null && run_dir !== '') {
          const m = loadRunManifest(run_dir);
          rungPaths = m.paths;
          axis = m.cyclesPerRung;
        } else if (paths != null && paths.length > 0) {
          rungPaths = resolveLadderPaths(paths).paths;
        }
        if (rungPaths == null) {
          const bindings = collectBindings(getSnapshot(), want);
          return toolResult(
            [
              '## Animations and observers',
              '',
              ...bindingsSection(bindings, want, limit),
            ].join('\n'),
          );
        }
        if (rungPaths.length === 0) {
          return errorResult(new Error('No rungs to read.'));
        }
        const earlier = await mapResidentFirst(
          rungPaths.slice(0, -1),
          p => p,
          p => withSnapshotAt(p, s => countByKind(collectBindings(s, want))),
        );
        const last = await withSnapshotAt(rungPaths[rungPaths.length - 1], s =>
          collectBindings(s, want),
        );
        const series = [...earlier, countByKind(last)];
        if (axis != null && axis.length !== rungPaths.length) axis = null;
        const span =
          axis != null ? axis[axis.length - 1] - axis[0] : rungPaths.length - 1;
        const unit = axis != null ? 'cycle' : 'rung';
        const cell = (c: KindCount | undefined) =>
          c == null
            ? '0'
            : `${formatNumber(c.total)}${c.detached > 0 ? ` (${formatNumber(c.detached)} det.)` : ''}`;
        const per = (a: number, b: number) =>
          span > 0
            ? `${b - a >= 0 ? '+' : ''}${Math.round(((b - a) / span) * 100) / 100}`
            : '—';
        const labels = rungPaths.map((_, i) =>
          axis != null ? `c${axis[i]}` : `#${i}`,
        );
        const table = markdownTable(
          ['Kind', ...labels, `Δ/${unit}`, `Δ detached/${unit}`],
          want.map(k => {
            const ys = series.map(m => m.get(k));
            const first = ys[0];
            const end = ys[ys.length - 1];
            return [
              k,
              ...ys.map(cell),
              per(first?.total ?? 0, end?.total ?? 0),
              per(first?.detached ?? 0, end?.detached ?? 0),
            ];
          }),
          new Set(labels.map((_, i) => i + 1)),
        );
        return toolResult(
          [
            `## Animations and observers (${rungPaths.length} rungs)`,
            '',
            table,
            '',
            `### Bindings on the last rung (${labels[labels.length - 1]})`,
            '',
            ...bindingsSection(last, want, limit),
          ].join('\n'),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

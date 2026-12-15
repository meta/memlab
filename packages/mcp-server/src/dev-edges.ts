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
 * Edges that exist only in a development build or with devtools attached.
 *
 * Every dev-only check used to key on dev ROOTS: a global, the inspector's
 * console handles, a Fast Refresh registry. That misses the edges React DEV
 * threads through ordinary app objects. Measured on WhatsApp Web: detached
 * islands pinned through `WDSIcon (module scope).children -> _owner ->
 * _debugStack -> ChatImpl` were reported as production leaks by `leak_report`,
 * `detached_dom` and `island_doors` alike, because no dev root is on that path.
 *
 * These are refused as EDGES, not turned into sink nodes. `_owner` and
 * `_debugOwner` point at live fibers that the app reaches anyway; sinking the
 * target would mark the whole fiber tree dev-only.
 */

import type {IHeapEdge, IHeapNode, IHeapSnapshot} from '@memlab/core';
import {classifyModuleName} from './dev-modules.js';
import {moduleRecords, moduleScopes} from './module-registry.js';
import {isStrongEdge} from './node-distance.js';
import {clampLabel} from './utils.js';

/**
 * Globals installed by browser dev tools / extensions. Anything retained ONLY
 * through one of these would be garbage-collected in production.
 */
export const DEV_GLOBAL_EDGE_NAMES: ReadonlySet<string> = new Set([
  '__REACT_DEVTOOLS_GLOBAL_HOOK__',
  '__REACT_DEVTOOLS_ATTACH__',
  '__REDUX_DEVTOOLS_EXTENSION__',
  '__REDUX_DEVTOOLS_EXTENSION_COMPAT__',
  '__VUE_DEVTOOLS_GLOBAL_HOOK__',
  '__MOBX_DEVTOOLS_GLOBAL_HOOK__',
  '__APOLLO_DEVTOOLS_GLOBAL_HOOK__',
  '__RECOIL_DEVTOOLS_EXTENSION__',
  'Debug', // window.Debug — common debugging handle (e.g. WhatsApp Web)
]);

const DEV_EDGE_REASONS: ReadonlyMap<string, string> = new Map([
  ['_debugOwner', 'React DEV fiber owner (_debugOwner)'],
  ['_debugStack', 'React DEV owner stack (_debugStack)'],
  ['_debugTask', 'React DEV console task (_debugTask)'],
  ['_debugInfo', 'React DEV debug info (_debugInfo)'],
  ['_debugHookTypes', 'React DEV hook list (_debugHookTypes)'],
  ['$RefreshSig$', 'React Fast Refresh ($RefreshSig$)'],
  ['$RefreshReg$', 'React Fast Refresh ($RefreshReg$)'],
  ['__ReactRefresh', 'React Fast Refresh runtime (__ReactRefresh)'],
  ['allSignaturesByType', 'React Fast Refresh registry (allSignaturesByType)'],
  ['allFamiliesByID', 'React Fast Refresh registry (allFamiliesByID)'],
  ['allFamiliesByType', 'React Fast Refresh registry (allFamiliesByType)'],
  [
    'updatedFamiliesByType',
    'React Fast Refresh registry (updatedFamiliesByType)',
  ],
  // The react-refresh runtime's own root bookkeeping. Measured on WhatsApp
  // Web: `helpersByRoot -> FiberRootNode` was the shortest path for File,
  // AbortController and Konva `Stage`, hiding the production retainer.
  ['helpersByRoot', 'React Fast Refresh runtime (helpersByRoot)'],
  ['helpersByRendererID', 'React Fast Refresh runtime (helpersByRendererID)'],
  ['mountedRoots', 'React Fast Refresh runtime (mountedRoots)'],
  ['failedRoots', 'React Fast Refresh runtime (failedRoots)'],
]);

// Markers present on a React DEV element and absent from a production one.
const DEV_ELEMENT_MARKERS = new Set([
  '_store',
  '_debugInfo',
  '_debugStack',
  '_debugTask',
]);

const CONSOLE_HANDLE_EDGE_RE = /DevTools console/i;
const MODULE_NAME_SHAPE = /^[A-Z][A-Za-z0-9_$]{3,}$/;
const moduleReasonCache = new Map<string, string | null>();

function moduleReason(name: string): string | null {
  const cached = moduleReasonCache.get(name);
  if (cached !== undefined) return cached;
  let reason: string | null = null;
  if (MODULE_NAME_SHAPE.test(name)) {
    const byName = classifyModuleName(name);
    if (byName.dev) reason = `dev-only module ${name} (${byName.why})`;
  }
  if (moduleReasonCache.size < 100_000) moduleReasonCache.set(name, reason);
  return reason;
}

function isGlobalObject(node: IHeapNode): boolean {
  return (
    node.name.startsWith('Window') ||
    node.name === 'global' ||
    node.name === 'globalThis'
  );
}

function hasDevElementMarker(holder: IHeapNode): boolean {
  for (const e of holder.references) {
    if (DEV_ELEMENT_MARKERS.has(String(e.name_or_index))) return true;
  }
  return false;
}

/**
 * Why an edge exists only in a DEV build / with devtools attached, or null.
 *
 * `_owner` is the one name that needs its holder: React 18 production elements
 * carry it too, so it only counts when the element also has a DEV marker.
 */
export function devEdgeReason(
  edgeName: string | number | undefined,
  holder: IHeapNode | null,
): string | null {
  if (typeof edgeName !== 'string' || edgeName === '') return null;
  const fixed = DEV_EDGE_REASONS.get(edgeName);
  if (fixed != null) return fixed;
  if (
    DEV_GLOBAL_EDGE_NAMES.has(edgeName) &&
    holder != null &&
    isGlobalObject(holder)
  ) {
    return `dev/extension global ${edgeName}`;
  }
  if (edgeName === '_owner') {
    return holder != null && hasDevElementMarker(holder)
      ? 'React DEV element owner (_owner)'
      : null;
  }
  if (CONSOLE_HANDLE_EDGE_RE.test(edgeName)) {
    return 'DevTools console handle';
  }
  const c = edgeName.charCodeAt(0);
  if (c >= 65 && c <= 90) return moduleReason(edgeName);
  return null;
}

const MODULE_FACTORY_PREFIX = '$module_';
const devModuleCache = new WeakMap<IHeapSnapshot, Map<number, string>>();

/**
 * Module records, factories, exports and top-level scopes of dev-only
 * modules, by node index.
 *
 * The registry does not always name its entries: a dictionary-mode
 * `modulesMap` reaches a module through `.properties -> (object properties)
 * .166078`, so the edge-name check never sees `BrowserToolsInteractionTracing
 * Interop` and a Map in that module read as production-reachable. The record
 * is found from its factory closure, `$module_<Name>`, through the `factory`
 * edge, or — on a minified build, where the factory is anonymous — by the
 * record's `id` string. Computed once per snapshot.
 */
export function devModuleNodes(snapshot: IHeapSnapshot): Map<number, string> {
  const cached = devModuleCache.get(snapshot);
  if (cached != null) return cached;
  const out = new Map<number, string>();
  snapshot.nodes.forEach(node => {
    if (node.type !== 'closure') return;
    if (!node.name.startsWith(MODULE_FACTORY_PREFIX)) return;
    const name = node.name.slice(MODULE_FACTORY_PREFIX.length);
    const reason = moduleReason(name);
    if (reason == null) return;
    out.set(node.nodeIndex, reason);
    for (const e of node.referrers) {
      if (String(e.name_or_index) !== 'factory') continue;
      const record = e.fromNode;
      out.set(record.nodeIndex, reason);
      // The module's exports and the scope its exported closures share.
      // Production code that ends up holding a closure from that scope — a
      // dev module subscribing a callback to a production observer — only
      // does so because the dev module ran.
      for (const re of record.references) {
        const key = String(re.name_or_index);
        if (key !== 'exports' && key !== 'defaultExport') continue;
        const exp = re.toNode;
        if (exp.id <= 3 || exp.type !== 'object') continue;
        out.set(exp.nodeIndex, reason);
        for (const pe of exp.references) {
          if (pe.type !== 'property' || pe.toNode.type !== 'closure') continue;
          for (const ce of pe.toNode.references) {
            // A builtin or script-level function closes over the realm's
            // NativeContext, which is not this module's scope: marking it
            // made the whole realm dev-only.
            if (
              String(ce.name_or_index) === 'context' &&
              ce.toNode.name.startsWith('system / Context')
            ) {
              out.set(ce.toNode.nodeIndex, reason);
            }
          }
        }
      }
    }
  });
  // A minified build has no `$module_<Name>` factory names, but every record
  // keeps its `id` string: the same devtools module, found by name.
  for (const rec of moduleRecords(snapshot).values()) {
    if (out.has(rec.record.nodeIndex)) continue;
    const reason = moduleReason(rec.name);
    if (reason == null) continue;
    out.set(rec.record.nodeIndex, reason);
    for (const exp of [rec.exports, rec.defaultExport]) {
      if (exp != null && exp.id > 3) out.set(exp.nodeIndex, reason);
    }
    for (const scope of moduleScopes(rec)) out.set(scope.nodeIndex, reason);
  }
  devModuleCache.set(snapshot, out);
  return out;
}

/**
 * A dictionary-mode global object (Window, Node's `global`) holds each global
 * in a `system / PropertyCell` whose `value` edge is the real retention path;
 * the named `$RefreshSig$` edge is only a shortcut. The cell names its global
 * through a hidden edge to the key string.
 */
function propertyCellReason(edge: IHeapEdge, holder: IHeapNode): string | null {
  if (holder.name !== 'system / PropertyCell') return null;
  if (String(edge.name_or_index) !== 'value') return null;
  for (const e of holder.references) {
    if (e.type !== 'hidden' || e.toNode.type !== 'string') continue;
    const name = e.toNode.name;
    const fixed = DEV_EDGE_REASONS.get(name);
    if (fixed != null) return fixed;
    if (DEV_GLOBAL_EDGE_NAMES.has(name)) return `dev/extension global ${name}`;
  }
  return null;
}

const COMPILER_TEMP_EDGE = /^t\d+$/;

function scopeInfoOf(node: IHeapNode): IHeapNode | null {
  for (const e of node.references) {
    if (e.name_or_index === 'scope_info') return e.toNode;
  }
  return null;
}

/**
 * A React Compiler DEV hook-guard link: a context variable named like a
 * compiler temporary (`t0`..`tN`) holding a closure whose own context has the
 * SAME scope as the holder. The dev compile wraps each hook call in a guard
 * that context-allocates these temporaries, so every render's scope pins the
 * previous render's through one of them; a production compile keeps them in
 * registers and cannot form the chain. Measured: 2,355 linked contexts on a
 * dev ladder, 0 on the production capture of the same interaction.
 */
function hookGuardLinkReason(
  edge: IHeapEdge,
  holder: IHeapNode,
): string | null {
  if (edge.type !== 'context') return null;
  if (!COMPILER_TEMP_EDGE.test(String(edge.name_or_index))) return null;
  const closure = edge.toNode;
  if (closure.type !== 'closure') return null;
  let next: IHeapNode | null = null;
  for (const e of closure.references) {
    if (e.name_or_index === 'context') {
      next = e.toNode;
      break;
    }
  }
  if (next == null || next.id === holder.id) return null;
  const a = scopeInfoOf(holder);
  return a != null && scopeInfoOf(next)?.id === a.id
    ? 'React Compiler DEV hook-guard link (compiler temporary into a context of the same scope)'
    : null;
}

const REFRESH_SIGNATURE_VAR = /^_s\d*$/;

/**
 * A Fast Refresh signature function a scope holds: `var _s = $RefreshSig$()`,
 * which the refresh transform adds to a dev build only. Its own scope keeps
 * `savedType`, the component it signed, so a scope holding `_sN` chains to
 * another signed component; through each signature's `getCustomHooks`
 * closure, the WeakMap entries of `allSignaturesByType` keep one another
 * alive with no production root.
 */
function refreshSignatureLinkReason(edge: IHeapEdge): string | null {
  if (edge.type !== 'context') return null;
  if (!REFRESH_SIGNATURE_VAR.test(String(edge.name_or_index))) return null;
  const fn = edge.toNode;
  if (fn.type !== 'closure') return null;
  for (const e of fn.references) {
    if (e.name_or_index !== 'context') continue;
    for (const v of e.toNode.references) {
      if (v.type === 'context' && v.name_or_index === 'savedType') {
        return `React Fast Refresh signature (${String(edge.name_or_index)} = $RefreshSig$())`;
      }
    }
    return null;
  }
  return null;
}

const PROPERTY_STORE_NAMES = new Set([
  'system / PropertyArray',
  '(object properties)',
]);

// Edge walks visit one holder's edges back to back, so remembering the last
// property store's dev slots makes the check one scan per store, not per edge.
let lastPropertyStore: {
  holder: IHeapNode;
  devSlots: Map<number, string>;
} | null = null;

/**
 * V8 keeps out-of-object properties in a property store that the snapshot
 * shows twice: as the named edge on the object (`_debugStack`) and as an
 * unnamed slot of the store (`properties -> system / PropertyArray .3`).
 * Refusing only the named edge left the slot open, so a React DEV owner stack
 * read as a production path.
 */
function propertyStoreShadowReason(
  edge: IHeapEdge,
  holder: IHeapNode,
): string | null {
  if (!PROPERTY_STORE_NAMES.has(holder.name)) return null;
  const last = lastPropertyStore?.holder;
  const same =
    last === holder ||
    (last != null &&
      last.snapshot != null &&
      last.snapshot === holder.snapshot &&
      last.nodeIndex === holder.nodeIndex);
  if (!same || lastPropertyStore == null) {
    const devSlots = new Map<number, string>();
    for (const r of holder.referrers) {
      if (String(r.name_or_index) !== 'properties') continue;
      const owner = r.fromNode;
      for (const e of owner.references) {
        if (e.type !== 'property') continue;
        const reason = devEdgeReason(e.name_or_index, owner);
        if (reason != null) devSlots.set(e.toNode.nodeIndex, reason);
      }
    }
    lastPropertyStore = {holder, devSlots};
  }
  return lastPropertyStore.devSlots.get(edge.toNode.nodeIndex) ?? null;
}

/** Why following `edge` from `holder` leaves production, or null. */
export function devStepReason(
  edge: IHeapEdge,
  holder: IHeapNode,
  devModules: Map<number, string>,
): string | null {
  return (
    devEdgeReason(edge.name_or_index, holder) ??
    devModules.get(edge.toNode.nodeIndex) ??
    propertyCellReason(edge, holder) ??
    hookGuardLinkReason(edge, holder) ??
    refreshSignatureLinkReason(edge) ??
    propertyStoreShadowReason(edge, holder) ??
    null
  );
}

/**
 * The first step of `node`'s SHORTEST retainer path that a production build
 * does not have, or null when that path is production-clean. Target-first
 * walk of the `pathEdge` chain.
 */
export function shortestPathDevHop(
  snapshot: IHeapSnapshot,
  node: IHeapNode,
): {holder: IHeapNode; edgeName: string; reason: string} | null {
  return firstDevHop(snapshot, pathEdgeChain(node));
}

function* pathEdgeChain(node: IHeapNode): Generator<IHeapEdge> {
  const seen = new Set<number>([node.id]);
  let cur: IHeapNode | null = node;
  while (cur != null && cur.hasPathEdge) {
    const edge: IHeapEdge | null = cur.pathEdge;
    if (edge == null) break;
    yield edge;
    const from: IHeapNode = edge.fromNode;
    if (seen.has(from.id)) break;
    seen.add(from.id);
    cur = from;
  }
}

/** The first of `edges` that a production build does not have, or null. */
export function firstDevHop(
  snapshot: IHeapSnapshot,
  edges: Iterable<IHeapEdge>,
): {holder: IHeapNode; edgeName: string; reason: string} | null {
  const devModules = devModuleNodes(snapshot);
  for (const edge of edges) {
    const from = edge.fromNode;
    const reason = devStepReason(edge, from, devModules);
    if (reason != null) {
      return {holder: from, edgeName: String(edge.name_or_index), reason};
    }
  }
  return null;
}

interface CutPathStep {
  node: IHeapNode;
  edgeName: string;
  edgeType?: string;
}

export type ProductionPath =
  {kind: 'found'; steps: CutPathStep[]} | {kind: 'none'} | {kind: 'undecided'};

/**
 * Dev/automation objects to treat as sinks on the cut graph: reached, but not
 * expanded. Structural so this module does not import the root collector.
 */
export interface DevCutRoots {
  byId: ReadonlyMap<number, string>;
  categoryById?: ReadonlyMap<number, string>;
  /** Nodes a harness wrapper passes through to: seeded as production. */
  passThrough?: ReadonlySet<number>;
}

/**
 * Whether the cut graph stops at `id`. A dev root that the dev build CREATED
 * (a Fast Refresh record, a React DEV owner stack, a devtools hook) is a sink:
 * nothing exists below it in production. An object the DevTools console holds
 * is usually an app object that was logged, so only the console's own edge is
 * cut (a dev edge), and the object stays production when the app holds it too.
 */
export function isDevCutSink(roots: DevCutRoots, id: number): boolean {
  return roots.byId.has(id) && roots.categoryById?.get(id) !== 'console';
}

/** `flags` bits of a `DevCutGraph`. */
export const CUT_VIA_WEAK = 1;
export const CUT_MODULE_SCOPE = 2;

export interface DevCutGraph {
  /**
   * 1 = reachable from a GC root or a module scope once every dev edge is
   * cut (production-reachable), 0 = reachable only through dev edges or dev
   * roots. Indexed by `nodeIndex`.
   */
  reached: Uint8Array;
  /** BFS parent `nodeIndex` on the cut graph; a seed is its own parent; -1 = unreached. */
  parent: Int32Array;
  /** `CUT_VIA_WEAK`: first reached across a weak edge; `CUT_MODULE_SCOPE`: seeded as a module scope. */
  flags: Uint8Array;
}

const MODULE_SCOPE_NAME = 'system / Context';

/**
 * Top-level scopes of production modules. A module scope lives as long as the
 * module system does, so what it holds is production memory even when the
 * snapshot's only explicit route into it runs through Fast Refresh (a hook
 * signature's `getCustomHooks` closure closes over every module that defines
 * hooks). Found through the module records and through `$module_<Name>`
 * factories, whose ScopeInfo every run of the factory shares.
 */
function moduleScopeSeeds(
  snapshot: IHeapSnapshot,
  devModules: Map<number, string>,
): IHeapNode[] {
  const out: IHeapNode[] = [];
  for (const rec of moduleRecords(snapshot).values()) {
    if (devModules.has(rec.record.nodeIndex)) continue;
    for (const scope of moduleScopes(rec)) {
      if (!devModules.has(scope.nodeIndex)) out.push(scope);
    }
  }
  const scopeInfos: IHeapNode[] = [];
  snapshot.nodes.forEach(node => {
    if (node.type !== 'closure') return;
    if (!node.name.startsWith(MODULE_FACTORY_PREFIX)) return;
    if (devModules.has(node.nodeIndex)) return;
    if (moduleReason(node.name.slice(MODULE_FACTORY_PREFIX.length)) != null) {
      return;
    }
    for (const e of node.references) {
      if (String(e.name_or_index) !== 'shared') continue;
      for (const se of e.toNode.references) {
        const k = String(se.name_or_index);
        if (k === 'name_or_scope_info' || k === 'scope_info') {
          scopeInfos.push(se.toNode);
        }
      }
    }
  });
  for (const info of scopeInfos) {
    for (const r of info.referrers) {
      if (String(r.name_or_index) !== 'scope_info') continue;
      const ctx = r.fromNode;
      if (!ctx.name.startsWith(MODULE_SCOPE_NAME)) continue;
      if (!devModules.has(ctx.nodeIndex)) out.push(ctx);
    }
  }
  return out;
}

const EPHEMERON_MARK = ' pair in WeakMap';
const EPHEMERON_KEY_RE = /part of key \([^@()]*@(\d+)\)/;
const EPHEMERON_TABLE_RE = /pair in WeakMap \(table @(\d+)\)/;

/**
 * The key and table ids of a WeakMap ephemeron edge, or null for an ordinary
 * edge. V8 emits the edge twice, from the table and from the key, so the key's
 * copy alone does not say the WeakMap is alive.
 */
function ephemeronIds(
  edge: IHeapEdge,
): {key: number; table: number | null} | null {
  const name = edge.name_or_index;
  if (typeof name !== 'string' || !name.includes(EPHEMERON_MARK)) return null;
  const m = EPHEMERON_KEY_RE.exec(name);
  if (m == null) return null;
  const t = EPHEMERON_TABLE_RE.exec(name);
  return {key: Number(m[1]), table: t == null ? null : Number(t[1])};
}

/**
 * A synthetic detached-DOM group: the browser's listing of detached nodes,
 * not a root. It holds its members whether or not anything else does, so it
 * neither seeds the walk nor is walked through.
 */
function isDetachedGroup(node: IHeapNode): boolean {
  return node.type === 'synthetic' && node.name.includes('Detached');
}

/**
 * Reachability from the GC roots with every dev edge CUT: the question a
 * dev-only label has to answer ("does this exist without the dev build?"),
 * rather than "is the shortest path a dev one?", which on a dev build is true
 * for almost everything once Fast Refresh closes over every hook's module.
 *
 * One breadth-first pass per snapshot, recording BFS parents so any node's
 * surviving production path is read back without another walk. Refused:
 * every `devStepReason` edge (React `_owner`/`_debug*`, Fast Refresh, devtools
 * globals and modules, console handles, and their property-store shadows);
 * the outgoing edges of dev-created sinks (`isDevCutSink`); WeakMap values
 * until their key is reached; detached-DOM groups. Seeded from the synthetic
 * roots, harness pass-throughs and production module scopes.
 * Weak edges are followed last and flagged, so an object only a weak
 * reference reaches is not called dev-only (it is GC-eligible in either
 * build). The strong-only variant skips both weak and conditional edges.
 */
export function buildDevCutGraph(
  snapshot: IHeapSnapshot,
  roots: DevCutRoots,
  strongOnly = false,
): DevCutGraph {
  const n = snapshot.nodes.length;
  const devModules = devModuleNodes(snapshot);
  const reached = new Uint8Array(n);
  const parent = new Int32Array(n).fill(-1);
  const flags = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  const reach = (idx: number, from: number, flag: number, id: number) => {
    reached[idx] = 1;
    parent[idx] = from;
    flags[idx] |= flag;
    if (!isDevCutSink(roots, id)) queue[tail++] = idx;
  };
  snapshot.nodes.forEach(node => {
    if (node.type !== 'synthetic' && node.id > 3) return;
    if (isDetachedGroup(node)) return;
    if (reached[node.nodeIndex] === 0) {
      reach(node.nodeIndex, node.nodeIndex, 0, node.id);
    }
  });
  for (const id of roots.passThrough ?? []) {
    const node = snapshot.getNodeById(id);
    if (node != null && reached[node.nodeIndex] === 0) {
      reach(node.nodeIndex, node.nodeIndex, 0, node.id);
    }
  }
  for (const scope of moduleScopeSeeds(snapshot, devModules)) {
    if (reached[scope.nodeIndex] === 0) {
      reach(scope.nodeIndex, scope.nodeIndex, CUT_MODULE_SCOPE, scope.id);
    }
  }
  const weak: number[] = [];
  let deferred: number[] = [];
  let flag = 0;
  const visit = (from: IHeapNode, edge: IHeapEdge): void => {
    const to = edge.toNode;
    if (reached[to.nodeIndex] !== 0) return;
    if (isDetachedGroup(to)) return;
    if (strongOnly && !isStrongEdge(edge, from.nodeIndex)) return;
    if (devStepReason(edge, from, devModules) != null) return;
    if (edge.type === 'weak') {
      weak.push(from.nodeIndex, to.nodeIndex);
      return;
    }
    const eph = edge.type === 'internal' ? ephemeronIds(edge) : null;
    if (eph != null) {
      // A WeakMap value is live while its key AND its table are: the copy of
      // the edge from a production key does not keep a dev-only WeakMap's
      // value (a Fast Refresh signature) alive.
      const key = snapshot.getNodeById(eph.key);
      const table = eph.table != null ? snapshot.getNodeById(eph.table) : null;
      const k = key?.nodeIndex ?? -1;
      const tb = table?.nodeIndex ?? -1;
      if ((k >= 0 && reached[k] === 0) || (tb >= 0 && reached[tb] === 0)) {
        deferred.push(from.nodeIndex, to.nodeIndex, k, tb);
        return;
      }
    }
    reach(to.nodeIndex, from.nodeIndex, flag, to.id);
  };
  const drain = (): void => {
    for (;;) {
      while (head < tail) {
        const from = snapshot.nodes.get(queue[head++]);
        if (from != null) from.forEachReference(e => visit(from, e));
      }
      // A WeakMap value is live once its key and table are: replay the
      // deferred entries whose key and table the walk has reached since.
      const pending = deferred;
      deferred = [];
      for (let i = 0; i < pending.length; i += 4) {
        const [f, t, k, tb] = [
          pending[i],
          pending[i + 1],
          pending[i + 2],
          pending[i + 3],
        ];
        if (reached[t] !== 0) continue;
        if ((k >= 0 && reached[k] === 0) || (tb >= 0 && reached[tb] === 0)) {
          deferred.push(f, t, k, tb);
          continue;
        }
        const to = snapshot.nodes.get(t);
        if (to != null) reach(t, f, flag, to.id);
      }
      if (head >= tail) return;
    }
  };
  drain();
  // Weak edges last: what they reach is flagged rather than called dev-only.
  flag = CUT_VIA_WEAK;
  for (let i = 0; i < weak.length;) {
    for (const end = weak.length; i < end; i += 2) {
      const t = weak[i + 1];
      if (reached[t] !== 0) continue;
      const to = snapshot.nodes.get(t);
      if (to != null) reach(t, weak[i], CUT_VIA_WEAK, to.id);
    }
    drain();
  }
  return {reached, parent, flags};
}

/**
 * Supplies the cut graph for a snapshot, with that snapshot's dev roots as
 * sinks. The artifact classifier registers one that shares its own cached
 * graph, so a dev-only label and a printed production path always come from
 * the same walk; without it (a caller that loads only this module) dev edges
 * are still cut but no dev root is a sink.
 */
type GraphProvider = (
  snapshot: IHeapSnapshot,
  strongOnly: boolean,
) => DevCutGraph;
let graphProvider: GraphProvider | null = null;
const bareGraphs = new WeakMap<IHeapSnapshot, DevCutGraph>();
const bareStrongGraphs = new WeakMap<IHeapSnapshot, DevCutGraph>();

export function setDevCutGraphProvider(fn: GraphProvider): void {
  graphProvider = fn;
}

export function devCutGraph(
  snapshot: IHeapSnapshot,
  strongOnly = false,
): DevCutGraph {
  if (graphProvider != null) return graphProvider(snapshot, strongOnly);
  const graphs = strongOnly ? bareStrongGraphs : bareGraphs;
  let g = graphs.get(snapshot);
  if (g == null) {
    g = buildDevCutGraph(snapshot, {byId: new Map()}, strongOnly);
    graphs.set(snapshot, g);
  }
  return g;
}

/** The edge `from -> to` takes on the cut graph. */
function cutEdge(
  from: IHeapNode,
  to: IHeapNode,
  devModules: Map<number, string>,
  strongOnly: boolean,
): IHeapEdge | null {
  let weak: IHeapEdge | null = null;
  for (const e of from.references) {
    if (e.toNode.nodeIndex !== to.nodeIndex) continue;
    if (strongOnly && !isStrongEdge(e, from.nodeIndex)) continue;
    if (devStepReason(e, from, devModules) != null) continue;
    if (e.type !== 'weak') return e;
    weak ??= e;
  }
  return weak;
}

/** Root-first steps of `target`'s path on `graph`, or null when unreached. */
export function cutGraphPath(
  snapshot: IHeapSnapshot,
  graph: DevCutGraph,
  target: IHeapNode,
  strongOnly = false,
): CutPathStep[] | null {
  if (graph.reached[target.nodeIndex] === 0) return null;
  const devModules = devModuleNodes(snapshot);
  const chain: IHeapNode[] = [];
  for (let idx = target.nodeIndex; chain.length < 100_000;) {
    const node = snapshot.nodes.get(idx);
    if (node == null) break;
    chain.push(node);
    const p = graph.parent[idx];
    if (p === idx || p < 0) break;
    idx = p;
  }
  chain.reverse();
  const steps: CutPathStep[] = [];
  for (const [i, node] of chain.entries()) {
    const next = chain[i + 1];
    const edge =
      next != null ? cutEdge(node, next, devModules, strongOnly) : null;
    if (strongOnly && next != null && edge == null) return null;
    const edgeName =
      edge != null ? String(edge.name_or_index) : next != null ? '?' : '';
    steps.push({
      node,
      edgeName: edge?.type === 'weak' ? `${edgeName} (weak)` : edgeName,
      ...(edge != null ? {edgeType: edge.type} : {}),
    });
  }
  return steps;
}

/**
 * Shortest GC-root path to `target` on the cut graph (`buildDevCutGraph`):
 * no dev edge, no dev-created root, no WeakMap value whose key is dev-only.
 * `none` means every path runs through dev bookkeeping: the object does not
 * exist in production. A path that starts at a module scope begins with that
 * scope (see `CUT_MODULE_SCOPE`). Root-first order, each step's `edgeName`
 * being the edge out of that node. `undecided` is kept for callers; the walk
 * is one pass per snapshot and does not stop on the analysis budget.
 */
export function shortestPathAvoidingDevEdges(
  snapshot: IHeapSnapshot,
  target: IHeapNode,
  strongOnly = false,
): ProductionPath {
  const steps = cutGraphPath(
    snapshot,
    devCutGraph(snapshot, strongOnly),
    target,
    strongOnly,
  );
  return steps == null ? {kind: 'none'} : {kind: 'found', steps};
}

export type DevRoute =
  /** The shortest path uses no dev edge. */
  | {kind: 'production'}
  /** The shortest path crosses a dev edge, but the cut graph still reaches the node. */
  | {
      kind: 'production-dev-shortest';
      devHop: {holder: IHeapNode; edgeName: string; reason: string};
      steps: Array<{node: IHeapNode; edgeName: string}>;
    }
  /** Unreachable once dev edges are cut. */
  | {
      kind: 'dev-only';
      devHop: {holder: IHeapNode; edgeName: string; reason: string} | null;
    };

/**
 * The dev-only verdict for one node, from the cut graph, with the evidence a
 * reader needs to check it: the dev hop on the shortest path and, when the
 * node survives the cut, the production path that survives.
 */
export function devRouteOf(snapshot: IHeapSnapshot, node: IHeapNode): DevRoute {
  const graph = devCutGraph(snapshot);
  const devHop = shortestPathDevHop(snapshot, node);
  if (graph.reached[node.nodeIndex] === 0) return {kind: 'dev-only', devHop};
  if (devHop == null) return {kind: 'production'};
  const steps = cutGraphPath(snapshot, graph, node) ?? [];
  return {kind: 'production-dev-shortest', devHop, steps};
}

/** The label a dev-shortest but production-reachable node gets everywhere. */
export const DEV_SHORTEST_LABEL =
  'production-reachable (dev path is only the shortest)';

/**
 * Two lines for a node whose shortest path crosses a dev edge: that path's
 * dev hop and the verdict with its evidence. Null when the shortest path is
 * production-clean.
 */
export function formatDevRoute(
  snapshot: IHeapSnapshot,
  node: IHeapNode,
  maxHops = 10,
): string | null {
  const route = devRouteOf(snapshot, node);
  if (route.kind === 'production') return null;
  const hop =
    route.devHop != null
      ? `shortest path crosses \`${clampLabel(route.devHop.holder.name, PATH_NAME_MAX)}\` → \`.${route.devHop.edgeName}\` (${route.devHop.reason})`
      : 'every path crosses a dev edge or dev root';
  if (route.kind === 'dev-only') {
    return (
      `@${node.id} is **dev-only**: ${hop}, and no path from a GC root or a module scope survives once every ` +
      'dev edge is cut (React `_owner`/`_debug*`, Fast Refresh, devtools, console handles).'
    );
  }
  return (
    `@${node.id} is **${DEV_SHORTEST_LABEL}**: ${hop}; ` +
    `production path with dev edges cut: ${formatProductionPath(route.steps, maxHops)}`
  );
}

/** `root .edge → Name @id …`, eliding the middle of a long path. */
const PATH_NAME_MAX = 60;

export function formatProductionPath(
  steps: Array<{node: IHeapNode; edgeName: string}>,
  maxHops = 12,
): string {
  // A C++ root or a frame symbol can be hundreds of characters long, and one
  // leak-report bullet reached 1,127 of them.
  const name = (node: IHeapNode) => clampLabel(node.name, PATH_NAME_MAX);
  const hops = steps.map((st, i) =>
    i === 0
      ? name(st.node)
      : `.${steps[i - 1].edgeName} → ${name(st.node)} @${st.node.id}`,
  );
  if (hops.length <= maxHops) return hops.join(' ');
  const head = Math.floor(maxHops / 3);
  const tail = maxHops - head;
  return [
    ...hops.slice(0, head),
    `… ${hops.length - maxHops} more …`,
    ...hops.slice(-tail),
  ].join(' ');
}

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
import memlabCore from '@memlab/core';
const {utils, NumericSet} = memlabCore;
import {z} from 'zod';
import {scopeChains} from './scope-chains.js';
import {sizeInput, withSizeHint} from '../byte-size.js';
import {getSnapshot, getSnapshotMetadata} from '../heap-state.js';
import {
  describeSkipped,
  formatBytes,
  formatNumber,
  markdownTable,
  truncateNodeName,
  errorResult,
  toolResult,
} from '../utils.js';
import {
  isReactRefreshSignatureShape,
  REACT_REFRESH_REGISTRY_EDGE_NAMES,
  REACT_REFRESH_SIGNATURE_GATE_PROP,
} from '../artifact-classes.js';
import {
  buildDevCutGraph,
  DEV_GLOBAL_EDGE_NAMES,
  type DevCutGraph,
  devEdgeReason,
  devModuleNodes,
  devStepReason,
  DEV_SHORTEST_LABEL,
  setDevCutGraphProvider,
  shortestPathDevHop,
} from '../dev-edges.js';
import {
  harnessClassifyEnabled,
  harnessWrappers,
  isHarnessGlobalName,
} from '../harness-marks.js';
import {scopedDevRoots} from '../dev-root-scope.js';

// React Fast Refresh (react-refresh) bookkeeping, installed on the global by the
// DEV-only runtime. `$RefreshSig$` / `$RefreshReg$` close over the refresh
// runtime's module-scope registries — `allFamiliesByID`, `allSignaturesByType`,
// and the family/signature maps behind them — which hold every component type
// and hook signature the page has ever compiled, plus the fibers and DOM those
// types transitively reach.
//
// Neither the globals nor the registries exist in a production build, but the
// chain roots at the real Window (not at a devtools hook or the inspector), so
// every earlier check classified the whole family `production`. Measured cost of
// getting this wrong: on one WA Web round ~93 MB of a 137.7 MB "detached DOM
// leak" was Fast Refresh retention, and a later round reported a 16,375-entry /
// 1.2 MB `allFamiliesByID` Map as a production cache-like collection. Both were
// dev-build-only.
const REACT_REFRESH_GLOBAL_EDGE_NAMES = new Set([
  '$RefreshSig$',
  '$RefreshReg$',
  // The runtime's own namespace. Its module scope retained 118.7 MB on one
  // large app's dev build, and a path through it read as production.
  '__ReactRefresh',
]);

// Detecting Fast Refresh by its GLOBALS alone is not enough, and the gap is
// large rather than marginal. `$RefreshSig$` / `$RefreshReg$` are thin wrappers;
// the registries they talk to live in the refresh runtime's module scope and are
// reachable only through compiled-code constant pools
// (`system/TrustedWeakFixedArray`, `system/InstructionStream`), so the globals
// DOMINATE almost nothing and the registries stay classified `production`.
//
// Measured on a WhatsApp Web round: dev_artifacts reported
// `React Fast Refresh registry ($RefreshSig$) x2` and attributed 1.4 KB, while
// in the same snapshot the `allSignaturesByType` WeakMap's backing table alone
// was 4,096 KB and `allFamiliesByID` held 16,367 entries / 1.2 MB. The 4 MB was
// filed as a production optimization opportunity before being withdrawn.
//
// So match the registries by CONTENT as well, independent of retainer path:
//
//   1. the registry container, by the edge name that binds it in module scope;
//   2. the per-type signature record react-refresh stores via
//      `setSignature(type, key, forceReset, getCustomHooks)`.
//
// Both signatures live in `artifact-classes`, which is where every
// content-matched non-production family is registered.

/**
 * True when `node` is a react-refresh signature record. Callers gate on the
 * rare property first; this confirms the rest.
 */
function isReactRefreshSignatureRecord(node: IHeapNode): boolean {
  const propNames: string[] = [];
  for (const edge of node.references) {
    if (edge.type !== 'property') continue;
    propNames.push(String(edge.name_or_index));
  }
  return isReactRefreshSignatureShape(propNames);
}

// The automation/devtools *bridge* injected into the page by a CDP-driven
// harness (the browser MCP plugin, a browser-tools extension, Puppeteer helper
// bundles). This is the harness observing the app, not the app.
//
// Two independent signatures, both observed on real hunts:
//   - `TOOL_DEFINITIONS`: the bridge's tool manifest, reached through its
//     listener closure's scope chain. On one run it held 64 `.description`
//     strings that `intern_opportunities` then reported as the single largest
//     interning opportunity in the heap.
//   - bridge entry points by name (`getDevToolBridge`,
//     `BrowserToolsSuspenseInterop`), which show up as multi-MB `production`
//     retainers in `dev_artifacts`' own table.
//
// Like `_debugStack` this is found by scanning edges rather than global roots,
// because the bridge is reached from ordinary app-side listeners.
const HARNESS_EDGE_NAMES = new Set(['TOOL_DEFINITIONS']);
const HARNESS_NODE_NAME_RE =
  /getDevToolBridge|BrowserToolsSuspenseInterop|__BROWSER_TOOLS_|__PUPPETEER_/;

const DEV_NODE_NAME_RE = /__REACT_DEVTOOLS|DEVTOOLS_GLOBAL_HOOK|ReactDevTools/;

/**
 * The Next.js dev server's debug channel: `getOrCreateDebugChannelReadableWriterPair`
 * keeps one readable/writer pair per request in a `pairs` Map in its scope,
 * reached from the dev runtime's module cache. Only `next dev` has it, and on
 * a streaming page each pair can hold hundreds of KB.
 */
const FRAMEWORK_DEV_CLOSURE_RE = /^getOrCreateDebugChannel\w*$/;
const FRAMEWORK_DEV_SCOPE_VARS = new Set(['pairs']);

// Dev-tools BRIDGES are not reached through a window global, so none of the
// checks above see them: the bridge module sits in the app's own module
// registry and the objects it accumulates (stanza logs, route history, command
// registries) root at the real Window. A dev-build bridge that records one
// entry per network message accumulates for as long as the tab is open — on one
// measured session 15,582 records / 3.05 MB, still growing while idle — and was
// reported as production memory.
const DEV_BRIDGE_NODE_NAME_RE =
  /DevToolsBridge|DevToolBridge|__DEVTOOLS_BRIDGE__/i;

/**
 * Deployment-specific artifact roots, so a repo can teach this tool about a
 * dev-only global or module the OSS package cannot know about, instead of the
 * family being silently counted as production memory.
 *
 *   MEMLAB_DEV_ARTIFACT_GLOBALS=myDebugHook,__MY_DEVTOOLS__
 *   MEMLAB_DEV_ARTIFACT_NODE_PATTERN=MyAppDebugBridge|MyProfiler
 */
function extraDevGlobalNames(): Set<string> {
  const raw = process.env.MEMLAB_DEV_ARTIFACT_GLOBALS;
  if (raw == null || raw.trim() === '') return new Set();
  return new Set(
    raw
      .split(',')
      .map(n => n.trim())
      .filter(n => n.length > 0),
  );
}

/**
 * A call's `dev_roots`: node-name regexes for dev-only tools the app keeps on
 * ordinary objects (an auditor or profiler that only a dev build runs), which
 * no built-in family can know about. Invalid patterns are dropped here; the
 * tools reject them before they get this far.
 */
function declaredDevRootPatterns(patterns: readonly string[] = []): RegExp[] {
  const out: RegExp[] = [];
  for (const p of patterns) {
    try {
      out.push(new RegExp(p));
    } catch {
      // Reported by `invalidDevRootPattern`.
    }
  }
  return out;
}

/** The first of `patterns` that is not a valid regex, or null. */
export function invalidDevRootPattern(
  patterns: readonly string[] = [],
): string | null {
  for (const p of patterns) {
    try {
      new RegExp(p);
    } catch {
      return p;
    }
  }
  return null;
}

function extraDevNodePattern(): RegExp | null {
  const raw = process.env.MEMLAB_DEV_ARTIFACT_NODE_PATTERN;
  if (raw == null || raw.trim() === '') return null;
  try {
    return new RegExp(raw, 'i');
  } catch {
    // A malformed pattern must not take the whole tool down; it is reported by
    // the explain output instead.
    return null;
  }
}

// Blink accessibility caches. Under CDP-driven automation the a11y tree is
// materialized (and browser_take_snapshot inflates it further), so this native
// cache balloons and co-retains detached DOM — automation-inflated retention
// that is not present at that scale in a normal user session, so it should not
// be counted toward a production leak total (Feedback: WA Web hunts §A).
const AX_NODE_NAME_RE =
  /AXObjectCache|AXNodeObject|AXDirtyObject|AXComputedObject|blink::AX/;

// CDP / DevTools inspector retention. When DevTools — or a CDP-driven
// automation session (Puppeteer / the browser MCP) — is attached, any object
// passed to console.log (or a dev-build devConsole) is held by the inspector
// via edges on the "(Global handles)" synthetic node named ".../ DevTools
// console". Such an object, and any subtree it pins (e.g. a logged
// `{node}` keeping a detached DOM tree alive), would be garbage-collected in a
// real user session with DevTools closed, so retention ONLY through them is a
// measurement artifact, not a production leak. `dev_artifacts` previously
// missed this because it only knew about dev globals and the a11y cache, which
// caused console-retained detached DOM to be mis-reported as production-real
// (Feedback round 3 §A).
const GLOBAL_HANDLES_NODE_NAME = '(Global handles)';
const CONSOLE_HANDLE_EDGE_RE = /DevTools console/i;

// React DEV-build owner stacks. In a development build React attaches
// `_debugStack` (a captured `Error`) to fibers. That Error's `ErrorStackData`
// holds the captured stack-frame array, which holds whatever closures were on
// the stack — commonly the `batchedUpdates` closure whose scope still refers to
// the handler's `nativeEvent`, which in turn pins the DOM subtree that was being
// unmounted. The result is a detached subtree retained entirely by DEV-only
// bookkeeping.
//
// This family is invisible to the checks above because the chain is rooted at a
// LIVE DOM element's fiber, not at a dev global or the inspector — so it was
// classified `production` and read as a genuine unmount leak. It is production-
// safe (`_debugStack` does not exist in a production React build) and, because
// it hangs off whatever handler was running, it fires on ANY synthetic-click
// hammer that unmounts a subtree.
//
// Marking the Error itself as a dev root is enough: the existing dev-only
// reachability pass then attributes the whole ErrorStackData -> frames ->
// closure -> nativeEvent -> detached-subtree chain to it.
const REACT_DEBUG_STACK_EDGE_NAMES = new Set(['_debugStack', '_debugTask']);

export interface DevRoots {
  // dev-root node id -> the global name it is installed under
  byId: Map<number, string>;
  // dev-root node id -> which family of artifact it belongs to, for the
  // per-source breakdown in the summary.
  categoryById: Map<number, DevRootCategory>;
  /**
   * Node ids a harness wrapper passes through to: what the binding would hold
   * without the harness, so it stays production-reachable even when its only
   * path runs through the wrapper.
   */
  passThrough?: Set<number>;
  /** The roots `dev_roots` declared (see `cutDeclaredDominated`). */
  declared?: Set<number>;
}

export interface DevRootOptions {
  /**
   * Treat harness wrappers and `__memlab*` globals as dev roots. Default on;
   * `MEMLAB_HARNESS_AS_APP=1` turns it off.
   */
  harness?: boolean;
  /**
   * Node-name regexes whose matching objects are dev roots too (`dev_roots`):
   * what they alone retain is Dev/automation-retained.
   */
  devRoots?: readonly string[];
}

export type DevRootCategory =
  | 'console'
  | 'a11y'
  | 'devGlobal'
  | 'reactDebugStack'
  | 'reactFastRefresh'
  | 'harness'
  | 'devEdge'
  | 'frameworkDev';

const CATEGORY_LABEL: Record<DevRootCategory, string> = {
  console: 'DevTools console (CDP inspector)',
  a11y: 'a11y / CDP automation cache',
  devGlobal: 'dev/extension global or declared dev root',
  reactDebugStack: 'React DEV owner stack (_debugStack)',
  reactFastRefresh: 'React Fast Refresh registry ($RefreshSig$)',
  harness: 'automation/devtools bridge (test harness)',
  devEdge: 'React DEV / devtools edge (_owner, _debug*, dev module)',
  frameworkDev: 'framework dev-server state (Next.js dev debug channel)',
};

/**
 * One-line summary of the dev/automation roots present, as counts per family.
 *
 * The full list was printed on every call and is unbounded: each Blink a11y
 * object and each bridge export is its own root, so a measured WhatsApp Web run
 * spent ~1,500 tokens per call on a single comma-separated line of names, and an
 * Ads Manager run repeated an entire multi-sentence React warning inside it.
 * Nothing downstream keyed on the individual names — the reader needs to know
 * WHICH FAMILIES are present, which is what the categories already encode.
 * `show_roots: true` restores the full list for the rare case of chasing one
 * specific root.
 */
export function summarizeDevRoots(devRoots: DevRoots, showAll = false): string {
  if (devRoots.byId.size === 0) return 'none';
  if (showAll) {
    return [...new Set(devRoots.byId.values())].join(', ');
  }
  const byCat = new Map<DevRootCategory, number>();
  let uncategorized = 0;
  for (const id of devRoots.byId.keys()) {
    const cat = devRoots.categoryById.get(id);
    if (cat == null) {
      uncategorized++;
      continue;
    }
    byCat.set(cat, (byCat.get(cat) ?? 0) + 1);
  }
  const parts = [...byCat.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([cat, n]) => `${CATEGORY_LABEL[cat]} ×${n}`);
  if (uncategorized > 0) parts.push(`other ×${uncategorized}`);
  return `${devRoots.byId.size} root(s) — ${parts.join(', ')}`;
}

const STRING_NODE_TYPES: ReadonlySet<string> = new Set([
  'string',
  'concatenated string',
  'sliced string',
]);

function isStringNodeType(type: string): boolean {
  return STRING_NODE_TYPES.has(type);
}

const ROOT_LABEL_MAX = 80;

/** A node name short enough to print as a root label. */
function rootLabel(name: string): string {
  return name.length > ROOT_LABEL_MAX
    ? `${name.slice(0, ROOT_LABEL_MAX)}…`
    : name;
}

/**
 * Find the dev/extension "root" objects: the targets of dev-global edges on
 * the Window/global object, plus any node whose own name marks it as a
 * devtools hook.
 */
export function collectDevRoots(
  snapshot: IHeapSnapshot,
  opts: DevRootOptions = {},
): DevRoots {
  const byId = new Map<number, string>();
  const categoryById = new Map<number, DevRootCategory>();
  const passThrough = new Set<number>();
  const harness = opts.harness ?? harnessClassifyEnabled();
  if (harness) {
    // Harness wrappers: the wrapper's scope is harness memory, the function it
    // wraps is not.
    for (const w of harnessWrappers(snapshot).values()) {
      byId.set(
        w.fn.id,
        `harness wrapper${w.fn.name !== '' ? ` ${rootLabel(w.fn.name)}` : ''} (${w.by === 'marker' ? 'marked __memlabHarness' : '{self, key, orig} shape'})`,
      );
      categoryById.set(w.fn.id, 'harness');
      if (w.orig != null) passThrough.add(w.orig.id);
    }
  }
  const extraGlobals = extraDevGlobalNames();
  const extraNodeRe = extraDevNodePattern();
  const declaredRes = declaredDevRootPatterns(opts.devRoots);
  const declared = new Set<number>();
  snapshot.nodes.forEach(node => {
    if (node.id <= 3) return;
    // A string node's "name" is its CONTENT, so the node-name patterns below
    // must not see strings: a worker's bundle source mentions
    // `WADevToolsBridge`, matched the bridge pattern, and 13.9 MB of bundle
    // text was reported as a dev root (and printed in full as its label).
    const nameIsContent = isStringNodeType(node.type);
    // Bridges and deployment-specific dev modules are matched by NODE name:
    // they are not hung off a window global, so the edge-name checks below
    // never see them.
    if (
      !nameIsContent &&
      (DEV_BRIDGE_NODE_NAME_RE.test(node.name) ||
        (extraNodeRe != null && extraNodeRe.test(node.name)))
    ) {
      byId.set(
        node.id,
        `${rootLabel(node.name)} (dev-tools bridge; absent in production)`,
      );
      categoryById.set(node.id, 'devGlobal');
    }
    if (
      !nameIsContent &&
      node.type === 'object' &&
      declaredRes.some(re => re.test(node.name))
    ) {
      byId.set(node.id, `${rootLabel(node.name)} (declared dev root)`);
      categoryById.set(node.id, 'devGlobal');
      declared.add(node.id);
    }
    const isGlobal =
      node.name.startsWith('Window ') ||
      node.name === 'global' ||
      node.name === 'globalThis';
    if (isGlobal) {
      for (const edge of node.references) {
        const eName = String(edge.name_or_index);
        if (
          (DEV_GLOBAL_EDGE_NAMES.has(eName) || extraGlobals.has(eName)) &&
          edge.toNode.id > 3
        ) {
          byId.set(edge.toNode.id, eName);
          categoryById.set(edge.toNode.id, 'devGlobal');
        }
        if (
          harness &&
          isHarnessGlobalName(eName) &&
          edge.toNode.id > 3 &&
          (edge.toNode.type === 'object' || edge.toNode.type === 'closure')
        ) {
          byId.set(edge.toNode.id, `${eName} (measurement harness state)`);
          categoryById.set(edge.toNode.id, 'harness');
        }
        if (REACT_REFRESH_GLOBAL_EDGE_NAMES.has(eName) && edge.toNode.id > 3) {
          byId.set(
            edge.toNode.id,
            `${eName} (React Fast Refresh; absent in production builds)`,
          );
          categoryById.set(edge.toNode.id, 'reactFastRefresh');
        }
      }
    }
    // Objects held only by the attached inspector's console (CDP global
    // handles named ".../ DevTools console"). Mark just those targets — NOT the
    // whole (Global handles) node, which also holds legitimate native/global
    // handles for real app objects.
    if (node.name === GLOBAL_HANDLES_NODE_NAME) {
      for (const edge of node.references) {
        if (
          CONSOLE_HANDLE_EDGE_RE.test(String(edge.name_or_index)) &&
          edge.toNode.id > 3
        ) {
          byId.set(
            edge.toNode.id,
            'DevTools console (CDP inspector-retained; GC-eligible with DevTools closed)',
          );
          categoryById.set(edge.toNode.id, 'console');
        }
      }
    }
    // React DEV owner stacks hang off fibers, which are reachable from LIVE
    // DOM nodes — so they are found by scanning edges, not global roots. The
    // automation bridge is reached the same way, from app-side listeners.
    for (const edge of node.references) {
      const eName = String(edge.name_or_index);
      if (REACT_DEBUG_STACK_EDGE_NAMES.has(eName) && edge.toNode.id > 3) {
        byId.set(
          edge.toNode.id,
          'React DEV owner stack (_debugStack; absent in production builds)',
        );
        categoryById.set(edge.toNode.id, 'reactDebugStack');
      }
      if (HARNESS_EDGE_NAMES.has(eName) && edge.toNode.id > 3) {
        byId.set(
          edge.toNode.id,
          `${eName} (automation/devtools bridge injected by the harness)`,
        );
        categoryById.set(edge.toNode.id, 'harness');
      }
      // Fast Refresh registries bound in the refresh runtime's module scope.
      // Matched by edge name rather than by retainer path, because the path
      // runs through compiled-code constant pools that no dev global dominates.
      if (REACT_REFRESH_REGISTRY_EDGE_NAMES.has(eName) && edge.toNode.id > 3) {
        byId.set(
          edge.toNode.id,
          `${eName} (React Fast Refresh registry; absent in production builds)`,
        );
        categoryById.set(edge.toNode.id, 'reactFastRefresh');
      }
      // The signature record itself, so entries survive being read out of a
      // WeakMap whose table is not itself dominated by the registry edge.
      if (
        eName === REACT_REFRESH_SIGNATURE_GATE_PROP &&
        node.id > 3 &&
        isReactRefreshSignatureRecord(node)
      ) {
        byId.set(
          node.id,
          'react-refresh signature record ({forceReset, ownKey, fullKey, getCustomHooks}; absent in production builds)',
        );
        categoryById.set(node.id, 'reactFastRefresh');
      }
    }
    if (nameIsContent) return;
    if (node.type === 'closure' && FRAMEWORK_DEV_CLOSURE_RE.test(node.name)) {
      for (const scope of node.references) {
        if (scope.name_or_index !== 'context') continue;
        for (const v of scope.toNode.references) {
          const vName = String(v.name_or_index);
          if (v.type !== 'context' || !FRAMEWORK_DEV_SCOPE_VARS.has(vName)) {
            continue;
          }
          if (v.toNode.id <= 3 || v.toNode.type !== 'object') continue;
          byId.set(
            v.toNode.id,
            `${node.name} → ${vName} (Next.js dev server debug channel; absent in production builds)`,
          );
          categoryById.set(v.toNode.id, 'frameworkDev');
        }
      }
    }
    if (DEV_NODE_NAME_RE.test(node.name)) {
      byId.set(node.id, rootLabel(node.name));
      categoryById.set(node.id, 'devGlobal');
    }
    if (AX_NODE_NAME_RE.test(node.name)) {
      byId.set(node.id, `${rootLabel(node.name)} (a11y/CDP automation cache)`);
      categoryById.set(node.id, 'a11y');
    }
    if (HARNESS_NODE_NAME_RE.test(node.name)) {
      byId.set(node.id, `${rootLabel(node.name)} (automation/devtools bridge)`);
      categoryById.set(node.id, 'harness');
    }
  });
  for (const id of byId.keys()) passThrough.delete(id);
  return {
    byId,
    categoryById,
    passThrough,
    ...(declared.size > 0 ? {declared} : {}),
  };
}

/**
 * True when the snapshot has anything to subtract: a dev root, or a dev-only
 * module. A minified build often has no dev ROOT at all while a devtools
 * module still sits in the registry, and skipping the walk on "no roots"
 * counted that module as app memory.
 */
export function hasDevSignal(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
): boolean {
  return devRoots.byId.size > 0 || devModuleNodes(snapshot).size > 0;
}

/**
 * Size each Fast Refresh registry container together with its hash-table
 * backing store, and report the table's OCCUPANCY.
 *
 * Occupancy is the part that is not obvious and not otherwise reported. V8 never
 * shrinks an `EphemeronHashTable`, so a WeakMap that ever peaked large keeps
 * that capacity for the lifetime of the isolate. Measured across one sweep, the
 * same `allSignaturesByType` table read:
 *
 *   2,097,172 B / 262,144 slots / 2,989 live entries = 1.14% occupancy
 *   8,388,628 B / 1,048,576 slots / 7,564 live entries = 0.72% occupancy
 *
 * i.e. it quadrupled while the live entry count only 2.5x'd. Printing bytes
 * alone invites "the registry grew"; printing occupancy says "the table is
 * stale capacity", which is the true statement and a different fix.
 *
 * A hash table's slot count is derived from the backing store's byte size
 * (8 bytes per slot on 64-bit V8) rather than from `edge_count`, because
 * `edge_count` counts only the non-hole entries — which is the numerator, not
 * the denominator.
 */
function describeReactRefreshRegistries(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
): string[] {
  const out: string[] = [];
  const seen = new Set<number>();
  snapshot.nodes.forEach((node: IHeapNode) => {
    if (node.id <= 3) return;
    for (const edge of node.references) {
      const eName = String(edge.name_or_index);
      if (!REACT_REFRESH_REGISTRY_EDGE_NAMES.has(eName)) continue;
      const container = edge.toNode;
      if (container == null || container.id <= 3 || seen.has(container.id)) {
        continue;
      }
      seen.add(container.id);
      // The hash table hanging off the Map/Set/WeakMap.
      let tableBytes = 0;
      let liveSlots = 0;
      for (const e2 of container.references) {
        const t = e2.toNode;
        if (t == null || t.type !== 'array') continue;
        if (t.self_size > tableBytes) {
          tableBytes = t.self_size;
          liveSlots = t.edge_count;
        }
      }
      const capacity = tableBytes > 0 ? Math.round(tableBytes / 8) : 0;
      const occupancy =
        capacity > 0 ? ((liveSlots / capacity) * 100).toFixed(2) : null;
      out.push(
        `\`${eName}\` (${container.name}) — table ${formatBytes(tableBytes)}` +
          (capacity > 0
            ? `, ~${formatNumber(capacity)} slots, ${formatNumber(liveSlots)} live` +
              (occupancy != null ? ` (**${occupancy}% occupancy**)` : '')
            : '') +
          (occupancy != null && Number(occupancy) < 25
            ? ' — mostly STALE CAPACITY: V8 never shrinks an EphemeronHashTable, so this is a high-water mark, not live data'
            : ''),
      );
    }
  });
  if (out.length > 0 && devRoots.byId.size > 0) {
    out.push(
      '_These are dev-build only. If an `(unnamed array)` is one of the largest growers in a `memlab_leak_report` on this capture, check these byte figures before attributing it to the app._',
    );
  }
  return out;
}

export interface DevReach {
  devRoots: DevRoots;
  /** `computeReachableWithoutDevRoots`, or null when there is no dev signal. */
  reached: Uint8Array | null;
  /** The cut graph behind `reached`; built on first use when there is no dev signal. */
  graph: DevCutGraph | null;
}

const devReachCache = new WeakMap<IHeapSnapshot, Map<string, DevReach>>();

/**
 * `collectDevRoots` plus, when the snapshot has a dev signal,
 * `computeReachableWithoutDevRoots`: once per snapshot and options, shared by
 * every tool in this process (the leak report, the artifact budget, the
 * cohort-owner vote, the delta and A/B tools all ask the same question of
 * the same rung). Keyed by the snapshot object, so a rung parsed again after
 * an eviction starts empty. Callers must not mutate the result.
 */
export function cachedDevReach(
  snapshot: IHeapSnapshot,
  given: DevRootOptions = {},
): DevReach {
  // A call reading a round cuts that round's declared dev roots too.
  const opts = {...given, devRoots: given.devRoots ?? scopedDevRoots()};
  const key = [
    opts.harness ?? harnessClassifyEnabled(),
    process.env.MEMLAB_DEV_ARTIFACT_GLOBALS ?? '',
    process.env.MEMLAB_DEV_ARTIFACT_NODE_PATTERN ?? '',
    ...(opts.devRoots ?? []),
  ].join('\u0000');
  let bySnap = devReachCache.get(snapshot);
  if (bySnap == null) {
    bySnap = new Map();
    devReachCache.set(snapshot, bySnap);
  }
  const hit = bySnap.get(key);
  if (hit != null) return hit;
  const devRoots = collectDevRoots(snapshot, opts);
  const graph = hasDevSignal(snapshot, devRoots)
    ? buildDevCutGraph(snapshot, devRoots)
    : null;
  if (graph != null) cutDeclaredDominated(snapshot, devRoots, graph.reached);
  const out = {devRoots, reached: graph?.reached ?? null, graph};
  bySnap.set(key, out);
  return out;
}

const strongDevCutGraphs = new WeakMap<DevReach, DevCutGraph>();

/**
 * The cut graph of `snapshot`, built on first use even without a dev signal:
 * a `_debugOwner` or hook-guard edge is cut whether or not the snapshot has a
 * dev root, so a per-node production count must read this, not
 * `cachedDevReach().reached` (null there means "no dev root", not "nothing
 * is dev-only"). The strong graph uses the same roots, without changing the
 * graph that backs the production reachability verdict.
 */
export function cachedDevCutGraph(
  snapshot: IHeapSnapshot,
  strongOnly = false,
): DevCutGraph {
  const reach = cachedDevReach(snapshot);
  if (strongOnly) {
    let graph = strongDevCutGraphs.get(reach);
    if (graph == null) {
      graph = buildDevCutGraph(snapshot, reach.devRoots, true);
      cutDeclaredDominated(snapshot, reach.devRoots, graph.reached);
      strongDevCutGraphs.set(reach, graph);
    }
    return graph;
  }
  reach.graph ??= buildDevCutGraph(snapshot, reach.devRoots);
  return reach.graph;
}

// Production paths printed by any tool come from the same graph as the
// dev-only labels.
setDevCutGraphProvider(cachedDevCutGraph);

/**
 * Reachability from GC roots on the dev-CUT graph (`buildDevCutGraph`).
 * Returns a bitmap indexed by `node.nodeIndex`: 1 = still reachable from a
 * real GC root or a production module scope once every dev edge is cut and
 * every dev-created root stops the walk (production-reachable), 0 = reachable
 * ONLY through dev edges or dev roots (a dev/automation-only artifact).
 *
 * This is stricter and more complete than a dominator walk: when an object is
 * co-retained by SEVERAL different dev roots (e.g. the DevTools console AND the
 * a11y cache both point at the same detached-DOM subtree), no single dev root
 * dominates it, so a dominator walk misses it — but it is still dev-only because
 * every path to it passes through some dev root. This pass catches that case.
 * It is also not a shortest-path test: on a dev build the shortest path runs
 * through Fast Refresh for almost every hook's module, and that alone proves
 * nothing.
 */
export function computeReachableWithoutDevRoots(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
): Uint8Array {
  const {reached} = buildDevCutGraph(snapshot, devRoots);
  cutDeclaredDominated(snapshot, devRoots, reached);
  return reached;
}

/**
 * Marks what a declared dev root dominates as dev-only. The cut graph still
 * reaches it when the only other edges into it are weak: optimized code of
 * the dev tool itself embeds its own collections weakly, and the weak pass
 * calls those production-reachable. Measured, a dev-only auditor's 39,769
 * retained entries were all reached that way and stayed App. A dominated
 * node has no strong path that avoids the root, so it goes with it.
 */
function cutDeclaredDominated(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
  reached: Uint8Array,
): void {
  const declared = devRoots.declared;
  if (declared == null || declared.size === 0) return;
  // -2 unknown, 0 not under a declared root, 1 under one.
  const under = new Int8Array(snapshot.nodes.length).fill(-2);
  const path: number[] = [];
  snapshot.nodes.forEach((node: IHeapNode) => {
    path.length = 0;
    let cur: IHeapNode | null = node.dominatorNode ?? null;
    let answer = 0;
    for (let hops = 0; cur != null && hops < 100_000; hops++) {
      const idx = cur.nodeIndex;
      if (under[idx] !== -2) {
        answer = under[idx];
        break;
      }
      if (declared.has(cur.id)) {
        answer = 1;
        break;
      }
      path.push(idx);
      const dom: IHeapNode | null = cur.dominatorNode ?? null;
      if (dom == null || dom.nodeIndex === idx) break;
      cur = dom;
    }
    for (const p of path) under[p] = answer;
    if (answer === 1) reached[node.nodeIndex] = 0;
  });
}

export interface ToolingSplit {
  node: IHeapNode;
  /** The object itself has a path from a GC root that avoids every dev root. */
  appReachable: boolean;
  /** Self bytes of its dominated subtree reachable only through dev roots. */
  toolingOnly: number;
  /** Self bytes of its dominated subtree still reachable without them. */
  appHeld: number;
  /** A GC-root path that avoids the dev roots, or null. */
  path: string | null;
}

/**
 * For each object, splits its dominated subtree into the bytes held only
 * through DevTools / automation roots and the bytes the app still holds once
 * those roots are removed.
 */
export function toolingSplit(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
  reached: Uint8Array,
  ids: readonly number[],
): ToolingSplit[] {
  const n = snapshot.nodes.length;
  // -2 = not yet resolved, -1 = under no target, k = under target k.
  const owner = new Int32Array(n).fill(-2);
  const targets: IHeapNode[] = [];
  for (const id of ids) {
    const node = snapshot.getNodeById(id);
    if (node == null || owner[node.nodeIndex] !== -2) continue;
    owner[node.nodeIndex] = targets.length;
    targets.push(node);
  }
  const toolingOnly = new Float64Array(targets.length);
  const appHeld = new Float64Array(targets.length);
  const chain: number[] = [];
  snapshot.nodes.forEach(node => {
    let at: IHeapNode | null = node;
    chain.length = 0;
    while (at != null && owner[at.nodeIndex] === -2) {
      chain.push(at.nodeIndex);
      const dom: IHeapNode | null = at.dominatorNode;
      at = dom == null || dom.nodeIndex === at.nodeIndex ? null : dom;
    }
    const k = at == null ? -1 : owner[at.nodeIndex];
    for (const idx of chain) owner[idx] = k;
    const mine = owner[node.nodeIndex];
    if (mine < 0) return;
    if (reached[node.nodeIndex]) appHeld[mine] += node.self_size;
    else toolingOnly[mine] += node.self_size;
  });
  const parentTarget = new Int32Array(targets.length).fill(-1);
  const children = new Uint32Array(targets.length);
  targets.forEach((node, k) => {
    const dom = node.dominatorNode;
    if (dom == null || dom.nodeIndex === node.nodeIndex) return;
    const p = owner[dom.nodeIndex];
    if (p < 0) return;
    parentTarget[k] = p;
    children[p]++;
  });
  const leaves: number[] = [];
  targets.forEach((_, k) => {
    if (children[k] === 0) leaves.push(k);
  });
  for (let head = 0; head < leaves.length; head++) {
    const k = leaves[head];
    const p = parentTarget[k];
    if (p < 0) continue;
    toolingOnly[p] += toolingOnly[k];
    appHeld[p] += appHeld[k];
    if (--children[p] === 0) leaves.push(p);
  }
  const paths = productionPaths(snapshot, devRoots, targets);
  return targets.map((node, k) => ({
    node,
    appReachable: reached[node.nodeIndex] === 1,
    toolingOnly: toolingOnly[k],
    appHeld: appHeld[k],
    path: paths.get(node.nodeIndex) ?? null,
  }));
}

/**
 * Shortest strong GC-root paths to `targets` that avoid every dev root. A path
 * through an accessor of a dev global (`get __REACT_DEVTOOLS_GLOBAL_HOOK__`) is
 * or through React DevTools' console patch is used only when no other path
 * exists, since it reads as tooling.
 */
function productionPaths(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
  targets: readonly IHeapNode[],
): Map<number, string> {
  const out = shortestPaths(snapshot, devRoots, targets, true);
  const rest = targets.filter(t => !out.has(t.nodeIndex));
  if (rest.length > 0) {
    for (const [k, v] of shortestPaths(snapshot, devRoots, rest, false)) {
      out.set(k, v);
    }
  }
  return out;
}

/** Closures React DevTools installs over `console.*`. */
const DEVTOOLS_PATCH_NAMES = new Set(['overrideMethod']);

function namesDevGlobal(edgeName: string, extra: Set<string>): boolean {
  const bare = edgeName.replace(/^[gs]et /, '');
  return DEV_GLOBAL_EDGE_NAMES.has(bare) || extra.has(bare);
}

function shortestPaths(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
  targets: readonly IHeapNode[],
  avoidDevNames: boolean,
): Map<number, string> {
  const out = new Map<number, string>();
  const want = new Set(targets.map(t => t.nodeIndex));
  if (want.size === 0) return out;
  const devModules = devModuleNodes(snapshot);
  const extra = extraDevGlobalNames();
  const parent = new Int32Array(snapshot.nodes.length).fill(-1);
  const follows = (edge: IHeapEdge, from: IHeapNode): boolean => {
    if (edge.type === 'weak') return false;
    const to = edge.toNode;
    if (devStepReason(edge, from, devModules) != null) return false;
    if (devRoots.byId.has(to.id)) return false;
    return !(
      avoidDevNames &&
      (namesDevGlobal(String(edge.name_or_index), extra) ||
        DEVTOOLS_PATCH_NAMES.has(to.name))
    );
  };
  const queue: IHeapNode[] = [];
  snapshot.nodes.forEach(node => {
    if (node.type !== 'synthetic' && node.id > 3) return;
    if (parent[node.nodeIndex] !== -1) return;
    parent[node.nodeIndex] = node.nodeIndex;
    if (!devRoots.byId.has(node.id)) queue.push(node);
  });
  for (let head = 0; head < queue.length && want.size > 0; head++) {
    const node = queue[head];
    node.forEachReference((edge: IHeapEdge) => {
      const to = edge.toNode;
      if (parent[to.nodeIndex] !== -1 || !follows(edge, node)) return;
      parent[to.nodeIndex] = node.nodeIndex;
      if (want.has(to.nodeIndex)) {
        want.delete(to.nodeIndex);
      }
      queue.push(to);
    });
  }
  const nodeAt = (idx: number): IHeapNode =>
    snapshot.nodes.get(idx) as IHeapNode;
  for (const t of targets) {
    if (parent[t.nodeIndex] === -1) continue;
    const hops: string[] = [];
    let idx = t.nodeIndex;
    while (parent[idx] !== idx && hops.length < 12) {
      const from = nodeAt(parent[idx]);
      // The walk took the first followed edge from `from` to this node.
      let name = '?';
      for (const e of from.references) {
        if (e.toNode.nodeIndex === idx && follows(e, from)) {
          name = String(e.name_or_index);
          break;
        }
      }
      const label = from.name
        ? truncateNodeName(from.name, from.type, from.self_size, 40)
        : `(${from.type})`;
      hops.unshift(`${label}.${name}`);
      idx = from.nodeIndex;
    }
    out.set(
      t.nodeIndex,
      `${parent[idx] === idx ? '' : '… → '}${hops.join(' → ')} → @${t.id}`,
    );
  }
  return out;
}

export interface DevOnlyTotals {
  nodes: number;
  retained: number;
  byCategory: Map<DevRootCategory, {nodes: number; selfBytes: number}>;
}

const CATEGORY_BIT: Record<DevRootCategory, number> = {
  console: 1,
  a11y: 2,
  devGlobal: 4,
  reactDebugStack: 8,
  reactFastRefresh: 16,
  harness: 32,
  devEdge: 64,
  frameworkDev: 128,
};

/**
 * Per node index, the OR of `CATEGORY_BIT` of every dev/automation family that
 * reaches it through dev-only nodes (0 for a production-reachable node).
 */
export function devOnlyFamilyMask(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
  reached: Uint8Array,
): Uint8Array {
  const {byId, categoryById} = devRoots;
  const devModules = devModuleNodes(snapshot);
  const mask = new Uint8Array(snapshot.nodes.length);
  const stack: IHeapNode[] = [];
  // Seed: dev-only successors of each dev root, tagged with that root's family,
  // and dev-only targets of refused dev edges.
  snapshot.nodes.forEach(node => {
    const cat = categoryById.get(node.id);
    const isRoot = cat != null && byId.has(node.id);
    node.forEachReference((edge: IHeapEdge) => {
      const to = edge.toNode;
      if (reached[to.nodeIndex]) return; // production-reachable, not an artifact
      let bit = 0;
      if (isRoot) bit = CATEGORY_BIT[cat];
      else if (
        !byId.has(to.id) &&
        devStepReason(edge, node, devModules) != null
      ) {
        bit = CATEGORY_BIT.devEdge;
      }
      if (bit === 0 || (mask[to.nodeIndex] & bit) !== 0) return;
      mask[to.nodeIndex] |= bit;
      stack.push(to);
    });
  });

  while (stack.length > 0) {
    const node = stack.pop() as IHeapNode;
    const bits = mask[node.nodeIndex];
    node.forEachReference((edge: IHeapEdge) => {
      const to = edge.toNode;
      if (reached[to.nodeIndex]) return;
      if ((mask[to.nodeIndex] & bits) === bits) return; // nothing new to add
      mask[to.nodeIndex] |= bits;
      stack.push(to);
    });
  }

  return mask;
}

/** The families set in a `devOnlyFamilyMask` entry, most specific first. */
export function devFamiliesOfBits(bits: number): DevRootCategory[] {
  return (Object.keys(CATEGORY_BIT) as DevRootCategory[]).filter(
    cat => (bits & CATEGORY_BIT[cat]) !== 0,
  );
}

/**
 * Whole-heap total of everything retained ONLY via dev/automation roots, plus a
 * per-source breakdown.
 *
 * This is deliberately independent of any display threshold. The previous
 * implementation accumulated the total inside the same loop that filtered
 * candidates by `min_retained_size`, so the headline number only counted
 * objects above the cutoff. With the 512 KB default that made a heap holding
 * thousands of small console-retained objects report **0 B dev-only** — read by
 * a caller as "this is production-real". Whole classes of artifact (per-event
 * log strings, one logged object per interaction) are individually tiny and
 * collectively large, which is exactly the case that matters.
 *
 * Attribution is a single BFS over the dev-only subgraph, seeded from each dev
 * root's dev-only successors and OR-ing a category bit as it goes, so a subtree
 * co-retained by several artifact families is counted under each.
 */
export function summarizeDevOnly(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
  reached: Uint8Array,
): DevOnlyTotals {
  const mask = devOnlyFamilyMask(snapshot, devRoots, reached);
  const devOnlyIds = new NumericSet();
  let nodes = 0;

  const byCategory = new Map<
    DevRootCategory,
    {nodes: number; selfBytes: number}
  >();
  snapshot.nodes.forEach(node => {
    if (node.id <= 3) return;
    if (reached[node.nodeIndex]) return;
    nodes++;
    devOnlyIds.add(node.id);
    const bits = mask[node.nodeIndex];
    for (const cat of Object.keys(CATEGORY_BIT) as DevRootCategory[]) {
      if ((bits & CATEGORY_BIT[cat]) === 0) continue;
      const cur = byCategory.get(cat) ?? {nodes: 0, selfBytes: 0};
      cur.nodes++;
      cur.selfBytes += node.self_size;
      byCategory.set(cat, cur);
    }
  });

  // Dominator-deduplicated so nested artifacts are not double-counted.
  const retained =
    nodes === 0
      ? 0
      : utils.aggregateDominatorMetrics(
          devOnlyIds,
          snapshot,
          () => true,
          (node: IHeapNode) => node.retainedSize,
        );

  return {nodes, retained, byCategory};
}

/**
 * Find a dev-root name on the node's shortest retainer path, for the "via"
 * label. Best-effort: the shortest path usually runs through the dominant
 * retainer; falls back to a generic label when it does not.
 */
let lastDevModules: {
  snapshot: IHeapSnapshot;
  nodes: Map<number, string>;
} | null = null;

function devModuleReasonOf(node: IHeapNode): string | null {
  const snapshot = getSnapshot();
  if (lastDevModules?.snapshot !== snapshot) {
    lastDevModules = {snapshot, nodes: devModuleNodes(snapshot)};
  }
  return lastDevModules.nodes.get(node.nodeIndex) ?? null;
}

function findDevRootVia(node: IHeapNode, devRoots: DevRoots): string | null {
  let cur: IHeapNode | null = node;
  const seen = new Set<number>();
  let steps = 0;
  while (cur && cur.hasPathEdge && steps < 1000) {
    const edge: IHeapEdge | null = cur.pathEdge;
    if (!edge) break;
    const from: IHeapNode = edge.fromNode;
    const via =
      devRoots.byId.get(from.id) ??
      devEdgeReason(edge.name_or_index, from) ??
      devModuleReasonOf(from);
    if (via != null) return via;
    if (seen.has(from.id)) break;
    seen.add(from.id);
    cur = from;
    steps++;
  }
  return null;
}

/**
 * Classify whether a node is retained ONLY via dev/automation roots. Prefer the
 * reachability bitmap from `computeReachableWithoutDevRoots` (rigorous and
 * complete, including multi-dev-root co-retention). Without a bitmap, fall back
 * to a dominator walk: if a dev root *dominates* the node, every path to it
 * passes through that dev object — conservative, catches only single-dev-root
 * retention.
 */
export function classifyDevOnly(
  node: IHeapNode,
  devRoots: DevRoots,
  reached?: Uint8Array,
  maxWalk = 1000,
): {devOnly: boolean; via: string | null} {
  if (devRoots.byId.size === 0 && reached == null) {
    return {devOnly: false, via: null};
  }
  if (reached != null) {
    if (reached[node.nodeIndex]) return {devOnly: false, via: null};
    return {
      devOnly: true,
      via: findDevRootVia(node, devRoots) ?? 'dev/automation roots',
    };
  }
  let cur: IHeapNode | null = node.dominatorNode ?? null;
  let steps = 0;
  while (cur && steps < maxWalk) {
    const via = devRoots.byId.get(cur.id);
    if (via != null) return {devOnly: true, via};
    if (cur.dominatorNode?.id === cur.id) break;
    cur = cur.dominatorNode ?? null;
    steps++;
  }
  return {devOnly: false, via: null};
}

/**
 * The families this tool knows how to look for, and whether any root for each
 * was found. Printed on demand because the failure mode of a hardcoded family
 * list is silence: a family nobody thought of contributes 0 bytes and reads
 * exactly like "there are no artifacts in this snapshot".
 */
function explainCoverage(
  devRoots: DevRoots,
  declared: readonly string[] = [],
): string {
  const seen = new Map<DevRootCategory, number>();
  for (const cat of devRoots.categoryById.values()) {
    seen.set(cat, (seen.get(cat) ?? 0) + 1);
  }
  const families: Array<[DevRootCategory, string, string]> = [
    [
      'devGlobal',
      'Dev/extension globals + dev-tools bridges',
      [...DEV_GLOBAL_EDGE_NAMES].join(', ') +
        `; node names matching ${DEV_BRIDGE_NODE_NAME_RE}`,
    ],
    [
      'reactFastRefresh',
      'React Fast Refresh registries',
      [...REACT_REFRESH_GLOBAL_EDGE_NAMES].join(', '),
    ],
    [
      'a11y',
      'Blink accessibility caches (CDP-inflated)',
      String(AX_NODE_NAME_RE),
    ],
    [
      'console',
      'Inspector console retention',
      `${GLOBAL_HANDLES_NODE_NAME} edges matching ${CONSOLE_HANDLE_EDGE_RE}`,
    ],
    [
      'harness',
      'Automation/test-harness bundle',
      [...HARNESS_EDGE_NAMES].join(', ') + `; ${HARNESS_NODE_NAME_RE}`,
    ],
    [
      'reactDebugStack',
      'React DEV owner stacks',
      [...REACT_DEBUG_STACK_EDGE_NAMES].join(', '),
    ],
    [
      'frameworkDev',
      'Next.js dev debug channel',
      `${FRAMEWORK_DEV_CLOSURE_RE} scope var ${[...FRAMEWORK_DEV_SCOPE_VARS].join(', ')}`,
    ],
  ];
  const rows = families.map(([cat, name, rule]) => [
    name,
    seen.has(cat) ? `${seen.get(cat)} root(s)` : 'none found',
    rule.length > 90 ? rule.slice(0, 87) + '…' : rule,
  ]);
  const extraGlobals = [...extraDevGlobalNames()];
  const extraPattern = process.env.MEMLAB_DEV_ARTIFACT_NODE_PATTERN;
  const lines = [
    '### Families checked',
    '',
    markdownTable(['Family', 'Found here', 'Match rule'], rows),
    '',
    extraGlobals.length > 0 || extraPattern
      ? `Deployment additions in effect: ${extraGlobals.length > 0 ? `globals [${extraGlobals.join(', ')}]` : ''}${extraGlobals.length > 0 && extraPattern ? '; ' : ''}${extraPattern ? `node pattern /${extraPattern}/` : ''}.`
      : '_No deployment additions configured. If a family below reads "none found" but you know the surface has one, teach it: `MEMLAB_DEV_ARTIFACT_GLOBALS=name1,name2` for a window global, `MEMLAB_DEV_ARTIFACT_NODE_PATTERN=regex` for a module/bridge reached through the app\'s own registry, or `dev_roots` for one app\'s dev-only objects._',
    ...(declared.length > 0
      ? [
          '',
          `Declared dev roots for this call (\`dev_roots\`): ${declared.map(p => `/${p}/`).join(', ')}.`,
        ]
      : []),
    '',
    '_"none found" means no ROOT for that family exists in this capture — it does not mean the family was ruled out for the objects you are looking at._',
  ];
  return lines.join('\n');
}

/**
 * Dev-build patterns with a stable tag each, so a round can say "this is
 * `react-compiler-hook-guard`" instead of re-deriving it: each of these cost
 * at least one round to rule out by hand.
 */
function namedDevPatterns(
  snapshot: IHeapSnapshot,
  devRoots: DevRoots,
  totals: DevOnlyTotals,
): string[] {
  const out: string[] = [];
  const guard = scopeChains(snapshot, 3).filter(g => g.devHookGuard);
  if (guard.length > 0) {
    const contexts = guard.reduce((n, g) => n + g.contexts, 0);
    const longest = Math.max(...guard.map(g => g.maxLength));
    const retained = guard.reduce((n, g) => n + g.retained, 0);
    const modules = [...new Set(guard.map(g => g.module ?? '(no module)'))]
      .slice(0, 3)
      .join(', ');
    out.push(
      `\`react-compiler-hook-guard\` — ${formatNumber(guard.length)} scope(s) chained only through compiler temporaries \`t0\`..\`tN\` (${formatNumber(contexts)} contexts, longest ${formatNumber(longest)}, longest chains retain ${formatBytes(retained)}; ${modules}). The dev compile's \`_sN_$0\` hook guards context-allocate them; a prod compile cannot form these chains. \`memlab_scope_chains\` for detail.`,
    );
  }
  let eventPaths = 0;
  let eventPathBytes = 0;
  snapshot.nodes.forEach((node: IHeapNode) => {
    if (!node.name.includes('EventPath')) return;
    let viaDebug = false;
    let viaEvent = false;
    let cur: IHeapNode = node;
    for (let hop = 0; hop < 40 && cur.pathEdge != null; hop++) {
      const name = String(cur.pathEdge.name_or_index);
      if (name === 'nativeEvent') viaEvent = true;
      if (REACT_DEBUG_STACK_EDGE_NAMES.has(name)) viaDebug = true;
      cur = cur.pathEdge.fromNode;
    }
    if (viaDebug && viaEvent) {
      eventPaths++;
      eventPathBytes += node.retainedSize;
    }
  });
  if (eventPaths > 0) {
    out.push(
      `\`owner-stack-event-path\` — ${formatNumber(eventPaths)} event path(s) retaining ${formatBytes(eventPathBytes)}, held through a React \`_debugStack\` → stack-frame closure → \`nativeEvent\`: the last handled event's DOM path (often a detached menu) pinned by the DEV owner stack.`,
    );
  }
  const count = (cat: DevRootCategory) =>
    [...devRoots.categoryById.values()].filter(c => c === cat).length;
  const consoleRoots = count('console');
  if (consoleRoots > 0) {
    const bytes = totals.byCategory.get('console')?.selfBytes ?? 0;
    out.push(
      `\`devtools-console\` — ${formatNumber(consoleRoots)} object(s) held by the attached DevTools console (\`(Global handles)\`), ${formatBytes(bytes)} self only through it: logged messages and objects a session with DevTools closed would free. \`memlab_console_retention\` for what they are.`,
    );
  }
  const refreshRoots = count('reactFastRefresh');
  if (refreshRoots > 0) {
    const bytes = totals.byCategory.get('reactFastRefresh')?.selfBytes ?? 0;
    out.push(
      `\`fast-refresh-registry\` — ${formatBytes(bytes)} self held only through the Fast Refresh registries (\`allSignaturesByType\`, \`allFamiliesByID\`, …; ${formatNumber(refreshRoots)} roots counting per-component signature records), tables listed above.`,
    );
  }
  return out;
}

export function toolingVerdict(r: ToolingSplit): string {
  if (r.appReachable && r.path == null) {
    return 'weakly held: no strong production path reaches it';
  }
  if (r.appReachable && r.toolingOnly >= 1024) {
    return 'mixed: a production path exists, part of what it dominates is held only via tooling';
  }
  if (r.appReachable) return 'app-held: a production path exists';
  if (r.appHeld < 1024) return 'tooling-only';
  return 'mixed: the object is tooling-only, part of what it dominates is not';
}

function formatToolingSplit(
  rows: readonly ToolingSplit[],
  asked: number,
  rootsLine: string,
): string {
  const lines = [
    '## Held by tooling, or by the app?',
    '',
    `Dev/automation roots present: ${rootsLine}`,
    '',
    markdownTable(
      [
        'Object',
        'Retained',
        'Held only via tooling',
        'App-held remainder',
        'Verdict',
      ],
      rows.map(r => [
        `@${r.node.id} ${truncateNodeName(r.node.name, r.node.type, r.node.self_size, 30)}`,
        formatBytes(r.node.retainedSize),
        formatBytes(r.toolingOnly),
        formatBytes(r.appHeld),
        toolingVerdict(r),
      ]),
      new Set([1, 2, 3]),
    ),
  ];
  if (rows.length < asked) {
    lines.push(
      '',
      `_${formatNumber(asked - rows.length)} id(s) were not found in this snapshot._`,
    );
  }
  const withPath = rows.filter(r => r.path != null);
  if (withPath.length > 0) {
    lines.push(
      '',
      '**Production paths** (shortest strong path from a GC root that avoids every dev root):',
      ...withPath.map(r => `- @${r.node.id}: ${r.path}`),
    );
  }
  lines.push(
    '',
    '_Only the "held only via tooling" bytes may be discounted as a DevTools / automation artifact. The app-held remainder is real in production and needs its own explanation: a bound that caps it, the live code that reads it, or a finding._',
  );
  return lines.join('\n');
}

/** The `dev_roots` parameter `memlab_dev_artifacts` and `memlab_artifact_budget` share. */
export const DEV_ROOTS_PARAM = z
  .array(z.string())
  .optional()
  .describe(
    "Node-name regexes for an app's own dev-only objects (an auditor or profiler that only its dev build runs, kept on an ordinary object no built-in family recognises). Each matching object is a dev root, so what it alone retains is Dev/automation-retained, not App. The analysis battery passes run.json `dev_roots`.",
  );

export function registerDevArtifacts(server: McpServer): void {
  server.tool(
    'memlab_dev_artifacts',
    'Classify large retainers as production-relevant vs. dev/automation-only (browser snapshots). Flags any object retained ONLY through a dev/extension global (__REACT_DEVTOOLS_GLOBAL_HOOK__, __REDUX_DEVTOOLS_EXTENSION__, window.Debug, …), through a Blink accessibility cache (AXObjectCacheImpl/AXNodeObject/AXDirtyObject) inflated by CDP-driven automation building the a11y tree, OR through the attached inspector\'s console — objects passed to console.log / a dev-build devConsole are held by DevTools/CDP via "(Global handles) → … / DevTools console" edges (and can pin a whole detached DOM subtree, e.g. a logged {node} ref), which are GC\'d once DevTools/automation detaches. All three are measurement artifacts that should not be counted as production leaks. Reports total bytes attributable to them so "241 MB leak!" headlines that are really DevTools / a11y-cache / console retention get caught.',
    {
      limit: z
        .number()
        .optional()
        .default(25)
        .describe('Maximum number of objects to classify (default 25).'),
      explain: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'List every artifact family this tool checks and whether roots for it were found in this snapshot (default false). A family that is missing from the built-in set produces a silent zero, which reads as "no artifacts here" — this makes the coverage visible so a miss can be recognised and, if needed, taught with MEMLAB_DEV_ARTIFACT_GLOBALS / MEMLAB_DEV_ARTIFACT_NODE_PATTERN.',
        ),
      min_retained_size: sizeInput()
        .optional()
        .default(65536)
        .describe(
          withSizeHint(
            'Only consider objects retaining at least this (default 64 KB). The default was 512 KB, which reported a measured ~10 KB console-retained string as `0 B dev-only` — the exact shape of an automation artifact is many small records and no large one, so a threshold tuned for single big objects hides the whole family. Objects under the threshold are still counted and aggregated by class below the table.',
          ),
        ),
      only_dev: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Show only the dev-only artifacts (default false: show both, dev-only flagged).',
        ),
      show_roots: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'List every dev/automation root by name instead of summarizing them as counts per family (default false). The full list is unbounded — one root per a11y object and per bridge export — and cost ~1,500 tokens per call on a measured run. Use it only when chasing one specific root.',
        ),
      node_ids: z
        .array(z.number())
        .optional()
        .describe(
          'Ask about specific objects instead of the whole heap: for each, the bytes of its dominated subtree held ONLY through DevTools / automation roots, the app-held remainder once those roots are removed, and a GC-root path that avoids them. This is the evidence an "artifact" verdict needs: only the tooling-only part may be discounted.',
        ),
      summary_only: z
        .boolean()
        .optional()
        .default(true)
        .describe(
          'Headline totals and the per-source breakdown ONLY (DEFAULT TRUE). This is the largest single output of any tool here and the ranked table is re-read for a number that is already in the headline; pass false for the per-object classification table and the below-threshold aggregation',
        ),
      dev_roots: DEV_ROOTS_PARAM,
    },
    async ({
      limit,
      min_retained_size,
      only_dev,
      show_roots,
      explain,
      node_ids,
      summary_only,
      dev_roots,
    }) => {
      try {
        const bad = invalidDevRootPattern(dev_roots);
        if (bad != null) {
          return errorResult(
            new Error(`dev_roots: ${JSON.stringify(bad)} is not a valid regex`),
          );
        }
        const snapshot = getSnapshot();
        const meta = getSnapshotMetadata();
        const totalSize = meta?.totalSize ?? 0;
        const devReach = cachedDevReach(snapshot, {devRoots: dev_roots});
        const {devRoots} = devReach;

        const askedIds = node_ids != null && node_ids.length > 0;
        // The hook-guard pattern needs no dev root, so it is still checked.
        const rootlessPatterns = () =>
          namedDevPatterns(snapshot, devRoots, {
            nodes: 0,
            retained: 0,
            byCategory: new Map(),
          });
        if (devRoots.byId.size === 0 && !askedIds) {
          const patterns = rootlessPatterns();
          return toolResult(
            'No dev/extension globals (__REACT_DEVTOOLS_GLOBAL_HOOK__, __REDUX_DEVTOOLS_EXTENSION__, window.Debug, …) or accessibility caches (AXObjectCacheImpl, …) found in this snapshot. ' +
              'Either this is a production/clean capture, or none were installed — large retainers here are NOT dev/automation artifacts.' +
              (patterns.length > 0
                ? '\n\n**Named dev-build patterns** (tag — what it is):\n' +
                  patterns.map(p => `- ${p}`).join('\n')
                : '') +
              (explain ? '\n\n' + explainCoverage(devRoots, dev_roots) : ''),
          );
        }

        // One cut-graph pass drives every classification below — catches
        // multi-dev-root co-retention that a per-node dominator walk misses —
        // shared with every other tool that labels a node dev-only.
        devReach.graph ??= buildDevCutGraph(snapshot, devRoots);
        const {reached} = devReach.graph;

        if (node_ids != null && node_ids.length > 0) {
          const patterns = devRoots.byId.size === 0 ? rootlessPatterns() : [];
          return toolResult(
            formatToolingSplit(
              toolingSplit(snapshot, devRoots, reached, node_ids),
              new Set(node_ids).size,
              summarizeDevRoots(devRoots, show_roots),
            ) +
              (patterns.length > 0
                ? '\n\n**Named dev-build patterns** (tag — what it is):\n' +
                  patterns.map(p => `- ${p}`).join('\n')
                : ''),
          );
        }

        // Collect the largest inspectable objects, then classify each.
        interface Cand {
          node: IHeapNode;
          devOnly: boolean;
          via: string | null;
        }
        const cands: Cand[] = [];
        // Whole-heap total, independent of `min_retained_size` (see
        // summarizeDevOnly): the headline number must never be filtered by the
        // display threshold.
        const totals = summarizeDevOnly(snapshot, devRoots, reached);
        let examined = 0;
        let skippedBySize = 0;
        // Dev-only objects that fall UNDER the display threshold, aggregated by
        // class. The headline total already counts them, but the table did not
        // show them at any size, so the common shape of an automation artifact —
        // thousands of ~10 KB console-retained records, none individually near
        // the 512 KB default — was invisible: a reader saw "N MB is dev-only",
        // scanned an empty-looking table, and concluded there was nothing to
        // discount. Grouping restores them without lowering the threshold.
        const belowByClass = new Map<string, {count: number; bytes: number}>();
        let belowDevOnlyCount = 0;
        let belowDevOnlyBytes = 0;
        snapshot.nodes.forEach(node => {
          if (node.id <= 3) return;
          if (
            node.type !== 'object' &&
            node.type !== 'closure' &&
            node.type !== 'array'
          )
            return;
          examined++;
          if (node.retainedSize < min_retained_size) {
            skippedBySize++;
            // Test reachability directly rather than via classifyDevOnly: the
            // latter also resolves the "via" label by walking retainers, which
            // is far too expensive to pay per node on the below-threshold tail.
            if (reached[node.nodeIndex] === 0) {
              belowDevOnlyCount++;
              // SELF size, not retained: retained sizes overlap wherever these
              // objects nest, so summing them across a class reports more than
              // exists. Self size is additive, and matches the units the
              // "By source" breakdown above already uses.
              belowDevOnlyBytes += node.self_size;
              const key =
                node.name.length > 0
                  ? truncateNodeName(node.name, node.type, node.self_size, 40)
                  : `(unnamed ${node.type})`;
              const e = belowByClass.get(key);
              if (e) {
                e.count++;
                e.bytes += node.self_size;
              } else {
                belowByClass.set(key, {count: 1, bytes: node.self_size});
              }
            }
            return;
          }
          const {devOnly, via} = classifyDevOnly(node, devRoots, reached);
          if (only_dev && !devOnly) return;
          // keep top-N by retained size
          const size = node.retainedSize;
          let i = 0;
          for (; i < cands.length; i++) {
            if (size > cands[i].node.retainedSize) break;
          }
          cands.splice(i, 0, {node, devOnly, via});
          if (cands.length > limit) cands.length = limit;
        });

        const breakdown = [...totals.byCategory.entries()]
          .sort((a, b) => b[1].selfBytes - a[1].selfBytes)
          .map(
            ([cat, v]) =>
              `${CATEGORY_LABEL[cat]} ${formatBytes(v.selfBytes)} self across ${formatNumber(v.nodes)} objects`,
          );

        const lines: string[] = [
          '## Dev-only artifact classification',
          '',
          `Dev/automation roots present: ${summarizeDevRoots(devRoots, show_roots)}`,
          `Total retained held ONLY via dev/automation artifacts: **${formatBytes(totals.retained)}** across **${formatNumber(totals.nodes)} objects**` +
            (totalSize > 0
              ? ` (${Math.min(100, (totals.retained / totalSize) * 100).toFixed(1)}% of heap — exclude from production leak totals)`
              : ''),
        ];
        if (breakdown.length > 0) {
          lines.push(`By source: ${breakdown.join(' · ')}`);
        }
        // The console total understates the console PROBLEM, and reading the
        // percentage as "negligible" is the mistake this points at. These bytes
        // are only what is retained SOLELY via a dev root; an object with a real
        // production path AND a console-held root is excluded from the figure, yet
        // the console path is the one a retainer trace will surface, because it
        // is short. Bytes are the wrong axis — one held object roots everything
        // it references.
        if (devRoots.categoryById.size > 0) {
          let consoleRootCount = 0;
          for (const [, category] of devRoots.categoryById) {
            if (category === 'console') consoleRootCount++;
          }
          if (consoleRootCount > 0) {
            lines.push(
              `⚠ ${formatNumber(consoleRootCount)} console-held root(s) are present (objects the DevTools ` +
                'console is pinning; the global handle itself is not a node with an identity to count). ' +
                "Do not read the percentage above as the console's impact: it counts only what is retained " +
                'SOLELY via a dev root, while a console-held root can also add a short, convincing path to an ' +
                'object that is otherwise real. Run `memlab_console_retention` for what is being held, and ' +
                '`memlab_console_retention({target_node_id})` to ask whether one object depends on it.',
            );
          }
        }
        // Name the Fast Refresh registries and their BACKING STORES explicitly.
        // The category rollup above already counts these bytes, but it counts
        // them as a number, and the thing an operator actually needs is the
        // sentence "the biggest `(unnamed array)` in your leak report is this".
        // Without it the top grower gets hand-resolved every single round: it
        // presents as an anonymous multi-MB array, `leak_report` can only say
        // "50-70% dev-only" because the CLASS mixes Fast Refresh tables with
        // real ones, and the operator ends up walking to the WeakMap by hand to
        // find `{forceReset, ownKey, fullKey, getCustomHooks}` again.
        const refreshTables = describeReactRefreshRegistries(
          snapshot,
          devRoots,
        );
        if (refreshTables.length > 0) {
          lines.push(
            '',
            '**React Fast Refresh registries (dev-only) — including backing stores:**',
            ...refreshTables.map(t => `- ${t}`),
          );
        }
        const patterns = namedDevPatterns(snapshot, devRoots, totals);
        if (patterns.length > 0) {
          lines.push(
            '',
            '**Named dev-build patterns** (tag — what it is):',
            ...patterns.map(p => `- ${p}`),
            '',
          );
        }
        lines.push(
          '_This total covers the whole heap and is NOT limited by `min_retained_size` — high-count/low-size artifacts (per-event log strings, one logged object per interaction) are included._',
          '',
          "> ⚠️ **This is not the whole artifact bill.** This tool measures RETENTION-BY-A-DEV-ROOT (dev/extension globals, the inspector console, a11y caches, Fast Refresh, the automation bridge). It does NOT count **V8 JIT warmup** — `system/Code`, `InstructionStream`, `BytecodeArray`, `ProtectedFixedArray` — which is a separate and often larger bucket, and which grows simply because a hunt exercises new code paths. On one measured round this tool reported 4.8 MB / 1.5% dev-only while JIT warmup accounted for +5.7 MB of that round's 10.8 MB of growth. For the growth-side view of both, run `memlab_explain_delta` with `include_artifacts: true` against the baseline rung.",
          '',
        );

        if (summary_only) {
          // Say what was withheld and how to get it. A tool that quietly prints
          // less reads as a tool that found less.
          lines.push(
            `_summary_only: the ${formatNumber(cands.length)}-row classification table` +
              (belowDevOnlyCount > 0
                ? ` and the below-threshold aggregation (${formatNumber(belowDevOnlyCount)} objects)`
                : '') +
              ' are withheld. Re-run with `summary_only: false` for them._',
          );
          if (explain) {
            lines.push('', explainCoverage(devRoots, dev_roots));
          }
          return toolResult(lines.join('\n'));
        }

        if (cands.length > 0) {
          const headers = ['ID', 'Name', 'Type', 'Retained', 'Classification'];
          const rightCols = new Set([3]);
          const rows = cands.map(c => [
            `@${c.node.id}`,
            truncateNodeName(c.node.name, c.node.type, c.node.self_size, 40),
            c.node.type,
            formatBytes(c.node.retainedSize),
            c.devOnly
              ? `dev-only (via ${c.via})`
              : shortestPathDevHop(snapshot, c.node) != null
                ? DEV_SHORTEST_LABEL
                : 'production',
          ]);
          lines.push(markdownTable(headers, rows, rightCols));
        } else {
          lines.push('No objects matched the size threshold.');
        }
        lines.push(
          '',
          describeSkipped(
            examined,
            skippedBySize,
            `min_retained_size (${formatBytes(min_retained_size)})`,
          ),
        );

        // Below-threshold dev-only artifacts, grouped so a large aggregate made
        // of small objects is visible in the table rather than only in the
        // headline total.
        if (belowDevOnlyCount > 0) {
          const top = [...belowByClass.entries()]
            .sort((a, b) => b[1].bytes - a[1].bytes)
            .slice(0, 8);
          lines.push(
            '',
            `### Below \`min_retained_size\` — dev-only, aggregated by class`,
            '',
            `**${formatNumber(belowDevOnlyCount)} dev-only object(s) totalling ${formatBytes(belowDevOnlyBytes)} of self size** are individually under the ${formatBytes(min_retained_size)} threshold, so none appears above. This is the usual shape of an automation artifact: many small records, no single large one.`,
            '',
            markdownTable(
              ['Class', 'Count', 'Self (sum)'],
              top.map(([name, v]) => [
                name,
                formatNumber(v.count),
                formatBytes(v.bytes),
              ]),
              new Set([1, 2]),
            ),
          );
          if (belowByClass.size > top.length) {
            lines.push(
              '',
              `_… +${formatNumber(belowByClass.size - top.length)} more class(es). Lower \`min_retained_size\` to list individual objects._`,
            );
          }
        }
        lines.push(
          '',
          '_"dev-only" = the object\'s dominator chain passes through a dev/extension global, a Blink a11y cache, or an inspector "DevTools console" global handle, so every retainer path goes through it. Dev-global-retained objects would be GC\'d in production; a11y-cache and DevTools-console retention are automation/inspector-inflated (the a11y tree is materialized by CDP; console-logged objects are held by the attached inspector) and not present in a normal user session with DevTools closed. Either way, discount from production leak totals. Verify with `memlab_retainer_trace`._',
        );
        if (explain) {
          lines.push('', explainCoverage(devRoots, dev_roots));
        }

        return toolResult(lines.join('\n'));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

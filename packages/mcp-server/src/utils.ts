/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import type {
  IHeapNode,
  IHeapEdge,
  IHeapSnapshot,
  HeapNodeIdSet,
} from '@memlab/core';
import {
  getSnapshotMetadata,
  getSessionConfig,
  isLightSnapshot,
  shouldEmitHeader,
  takeActiveNotice,
} from './heap-state.js';
// ScanTimeoutError / makeScanBudget moved to analysis-budget.ts (shared, no
// import cycle). Re-exported here so existing `from '../utils.js'` imports in
// the tools keep working unchanged.
import {
  ScanTimeoutError,
  makeScanBudget,
  tickAnalysis,
} from './analysis-budget.js';
import {memoryPressureNotice} from './memory-pressure.js';
import {isModuleRegistryGlobal} from './module-registry.js';
import {activeSnapshotUsedInScope, snapshotsReadInScope} from './read-scope.js';
import {scaffoldOn} from './harness-profile.js';
import {compactMarkdownTable} from './terse-output.js';
import {estimatedFullLength, isSnapshotCut} from './string-identity.js';
export {ScanTimeoutError, makeScanBudget};

export interface NodeSummary {
  id: number;
  name: string;
  type: string;
  self_size: number;
  retained_size: number;
}

export interface NodeDetail extends NodeSummary {
  edge_count: number;
  referrer_count: number;
  is_detached: boolean;
  dominator_id: number | null;
  location: {script_id: number; line: number; column: number} | null;
  string_value?: string;
}

function truncateDomClasses(name: string): string {
  const classMatch = name.match(/^(.*?\s)class="([^"]*)"(.*)$/);
  if (!classMatch) return name;

  const [, before, classes, after] = classMatch;
  const classList = classes.split(/\s+/).filter(c => c.length > 0);
  if (classList.length <= 3) return name;

  const kept = classList.slice(0, 3).join(' ');
  return `${before}class="${kept} …(${classList.length - 3} more)"${after}`;
}

function preferUsefulAttributes(name: string, maxLen: number): string {
  const testId = name.match(/data-testid="([^"]*)"/);
  const ariaLabel = name.match(/aria-label="([^"]*)"/);
  const id = name.match(/ id="([^"]*)"/);

  const detached = name.startsWith('Detached ') ? 'Detached ' : '';
  const nameWithoutDetached = detached ? name.slice(9) : name;
  const tag = nameWithoutDetached.match(/^(\w+)/)?.[1] ?? '';
  const preferred = testId?.[0] ?? ariaLabel?.[0] ?? id?.[0] ?? null;

  if (preferred && name.length > maxLen) {
    return `${detached}<${tag} ${preferred}>`;
  }
  return name;
}

export function truncateDomToTag(name: string): string {
  const detached = name.startsWith('Detached ') ? 'Detached ' : '';
  const nameWithoutDetached = detached ? name.slice(9) : name;
  const tag =
    nameWithoutDetached.match(/^<(\w+)/)?.[1] ??
    nameWithoutDetached.match(/^(\w+)/)?.[1] ??
    '';
  if (!tag) return name;

  const testId = name.match(/data-testid="([^"]*)"/);
  if (testId) return `${detached}<${tag} ${testId[0]}>`;

  const id = name.match(/ id="([^"]*)"/);
  if (id) return `${detached}<${tag} ${id[0]}>`;

  const ariaLabel = name.match(/aria-label="([^"]*)"/);
  if (ariaLabel) {
    const label = ariaLabel[1];
    const shortLabel = label.length > 30 ? label.slice(0, 30) + '…' : label;
    return `${detached}<${tag} aria-label="${shortLabel}">`;
  }

  return `${detached}<${tag}>`;
}

// Marker left in place of elided C++ template arguments. Distinctive enough to
// detect when rendering a legend, and short enough to be worth the swap.
export const BLINK_TEMPLATE_ELISION = '<…>';

// A Blink/cppgc type name carries its whole template instantiation, and one hop
// of a retainer trace can be 400+ tokens of
// `blink::HeapHashTableBacking<blink::HashTable<cppgc::internal::BasicMember<…>>>`.
// The information a reader acts on is the OUTER type; the arguments are noise
// that crowds out the rest of the trace. Collapse everything from the first `<`
// to the matching final `>` into one marker, keeping any suffix after it.
//
// Deliberately conservative: only applied to `::`-qualified C++ names (so a JS
// class that happens to contain `<` is untouched), and only when the name is
// long enough for the elision to be worth it — abbreviating
// `blink::Foo<Bar>` into something barely shorter just costs information.
const CPP_TEMPLATE_MIN_LEN = 48;

export function abbreviateBlinkTypeName(name: string): string {
  if (name.length < CPP_TEMPLATE_MIN_LEN) return name;
  if (!name.includes('::') || !name.includes('<')) return name;
  const open = name.indexOf('<');
  const close = name.lastIndexOf('>');
  if (close <= open) return name;
  const head = name.slice(0, open);
  const tail = name.slice(close + 1);
  const abbreviated = `${head}${BLINK_TEMPLATE_ELISION}${tail}`;
  // Never let the "abbreviation" be longer than what it replaced.
  return abbreviated.length < name.length ? abbreviated : name;
}

/**
 * The GraphQL `__typename` this node carries, or null.
 *
 * Exists so every tool selects a typename population the same way
 * `helpers.byTypename` does. Without it, `typename` was an eval-only concept:
 * a Relay/GraphQL population found with `helpers.byTypename("CIXLoggerOutput")`
 * could not be handed to `memlab_unit_cost`, `memlab_what_if` or
 * `memlab_dominator_attribution` at all, and the operator had to fall back to a
 * class name that matches thousands of unrelated `Object`s. In a normalised
 * store — Relay, Apollo, any GraphQL cache — `__typename` IS the class name,
 * so this is the selector those heaps are actually organised by.
 */
export function typenameOf(node: IHeapNode): string | null {
  if (node.type !== 'object') return null;
  for (const e of node.references) {
    if (e.type !== 'property') continue;
    if (String(e.name_or_index) !== '__typename') continue;
    const t = e.toNode;
    return t.isString ? (t.toStringNode()?.stringValue ?? null) : null;
  }
  return null;
}

export function truncateNodeName(
  name: string,
  type: string,
  _selfSize: number,
  defaultLen = 150,
  aggressiveDom = false,
): string {
  // `defaultLen` is the calling tool's column default; a session
  // `max_name_length` replaces it, which is what the session width is for.
  const maxLen = getSessionConfig().maxNameLength ?? defaultLen;
  if (
    type === 'string' ||
    type === 'concatenated string' ||
    type === 'sliced string'
  ) {
    // Source text is full of newlines, which break the line or cell it is
    // printed in. Collapse only a bounded head: the name can be a multi-MB
    // script source, and this runs once per table row.
    const head = name.slice(0, maxLen * 2).replace(/\s+/g, ' ');
    if (name.length <= maxLen * 2 && head.length <= maxLen) return head;
    // Not the self size: for an external, concatenated or sliced string that
    // is a header of a few dozen bytes, and a 6.7 MB script source read as
    // "(52 B total)". The count is of source characters not shown.
    return `${head.slice(0, maxLen)}… (+${formatNumber(Math.max(0, name.length - maxLen))} chars)`;
  }

  if (isDomLikeName(name)) {
    if (aggressiveDom) return truncateDomToTag(name);
    if (name.length > maxLen) {
      let processed = preferUsefulAttributes(name, maxLen);
      processed = truncateDomClasses(processed);
      if (processed.length <= maxLen) return processed;
      return `${processed.slice(0, maxLen)}…`;
    }
    return name;
  }

  const abbreviated = abbreviateBlinkTypeName(name);
  if (abbreviated.length <= maxLen) return abbreviated;
  return `${abbreviated.slice(0, maxLen)}…`;
}

function isDomLikeName(name: string): boolean {
  return (
    name.includes('class="') ||
    name.includes('aria-') ||
    name.startsWith('<') ||
    name.startsWith('Detached <')
  );
}

/**
 * A node name on a retainer path line. A long class, closure or Blink name
 * loses its middle, as an edge name does (`capEdgeName`): two long names on
 * one path share their start and differ at their end. A string keeps its head
 * (its content) and a DOM name its useful attributes, as `truncateNodeName`
 * gives them.
 */
export function pathNodeName(
  name: string,
  type: string,
  selfSize: number,
  defaultLen = 80,
): string {
  const maxLen = getSessionConfig().maxNameLength ?? defaultLen;
  if (
    maxLen < 5 ||
    type === 'string' ||
    type === 'concatenated string' ||
    type === 'sliced string' ||
    isDomLikeName(name)
  ) {
    return truncateNodeName(name, type, selfSize, defaultLen);
  }
  return capEdgeName(abbreviateBlinkTypeName(name), maxLen);
}

export function serializeNodeSummary(node: IHeapNode): NodeSummary {
  return {
    id: node.id,
    name: truncateNodeName(node.name, node.type, node.self_size),
    type: node.type,
    self_size: node.self_size,
    retained_size: node.retainedSize,
  };
}

export function serializeNodeDetail(node: IHeapNode): NodeDetail {
  const detail: NodeDetail = {
    id: node.id,
    name: truncateNodeName(node.name, node.type, node.self_size),
    type: node.type,
    self_size: node.self_size,
    retained_size: node.retainedSize,
    edge_count: node.edge_count,
    referrer_count: node.numOfReferrers,
    is_detached: node.is_detached,
    dominator_id: node.dominatorNode?.id ?? null,
    location: null,
  };

  const loc = node.location;
  if (loc) {
    detail.location = {
      script_id: loc.script_id,
      line: loc.line,
      column: loc.column,
    };
  }

  if (node.isString) {
    const strNode = node.toStringNode();
    if (strNode) {
      const val = strNode.stringValue;
      detail.string_value = val.length > 200 ? val.slice(0, 200) + '...' : val;
    }
  }

  return detail;
}

const NODE_TYPE_BLOCK_LIST = new Set([
  'array',
  'native',
  'code',
  'synthetic',
  'hidden',
]);

const NODE_NAME_BLOCK_LIST = new Set([
  '(Startup object cache)',
  '(Global handles)',
  '(External strings)',
  '(Builtins)',
]);

/**
 * Whether a node is worth showing in a default "interesting objects" listing.
 *
 * `NODE_TYPE_BLOCK_LIST` exists to keep noise out of the DEFAULT view — it is not
 * meant to make those types unreachable. When a caller explicitly asks for one
 * of them (e.g. `largest_objects({node_type: 'array'})`), honour the request:
 * otherwise the filter silently returns zero rows for `array`, `native`, `code`,
 * `synthetic` and `hidden`, which reads as "there are none" on a heap that
 * plainly contains 100k+ of them.
 */
export function isNodeWorthInspecting(
  node: IHeapNode,
  opts?: {allowBlockedTypes?: boolean},
): boolean {
  if (node.id <= 3) {
    return false;
  }
  if (!opts?.allowBlockedTypes && NODE_TYPE_BLOCK_LIST.has(node.type)) {
    return false;
  }
  if (NODE_NAME_BLOCK_LIST.has(node.name)) {
    return false;
  }
  return true;
}

/**
 * Names that make a direct property of the page global almost certainly
 * scaffolding rather than product state: debug handles, test harness globals,
 * and the `__x` convention for "not really part of the app".
 */
const SCAFFOLDING_GLOBAL_RE = /^__|^\$|debug|Debug|harness|Harness|^_?test/;

/**
 * Where does a retainer path actually start?
 *
 * A trace whose second hop is a DIRECT property of `Window [JSGlobalObject]` is
 * rooted on a page global, not on the module registry the application's own
 * state hangs off. That distinction decides whether the trace describes
 * production retention or the measuring apparatus, and nothing else in the
 * output makes it: `dev_artifacts` looks for known DevTools/extension globals
 * and correctly reports "none found" for an ordinary global a harness attached.
 *
 * A real case: a fix's A/B held its instance at `window.__stats`, and the
 * captured trace read `Window -> .global_object -> .__stats -> …`. Pasted into
 * a diff as "the production retainer chain" it would have been wrong, and no
 * tool objected.
 *
 * A path through a module-registry global (`isModuleRegistryGlobal`: `__d`,
 * Haste's and Metro's module define, and the like) gets no note. It IS the
 * module registry, and `__d` also matches the `^__` scaffolding heuristic, so
 * without the exemption every `__d -> modulesMap -> …` trace on a capture
 * that names `Window [JSGlobalObject]` was called debug or test scaffolding.
 *
 * KNOWN LIMITATION, and do not "fix" it by broadening the match. This only
 * fires on captures that name the global `Window [JSGlobalObject]`. Other
 * captures name it `Window / <url>` with no JSGlobalObject node at all
 * (measured: 0 such nodes in an 892k-node internal-app snapshot), and there the
 * check is blind. A quiet miss is the right failure for a warning whose job is
 * to tell you to distrust a trace.
 */
export function classifyRetainerRoot(
  items: ReadonlyArray<{
    node: IHeapNode;
    edgeName?: string;
    edgeType?: string;
  }>,
): string | null {
  for (let i = 0; i < items.length - 1; i++) {
    if (!items[i].node.name.includes('JSGlobalObject')) {
      continue;
    }
    // An item's edgeName is the edge LEAVING it toward its child (the walk
    // records `edge.fromNode` together with that edge), so the property hung off
    // the global is on the global's own item — not the next one. Reading the
    // next item named the grandchild's edge instead: for
    // `Window -> .__stats -> NetworkRequestPipelineStats -> #resourceTimingEntries`
    // it reported `#resourceTimingEntries` as the global's property.
    const hop = items[i];
    if (hop.edgeType !== 'property' || hop.edgeName == null) {
      return null;
    }
    const name = hop.edgeName;
    if (isModuleRegistryGlobal(name)) return null;
    const scaffoldy = SCAFFOLDING_GLOBAL_RE.test(name);
    return (
      `⚠ Rooted on a DIRECT property of the page global (\`${name}\`), not on the ` +
      'module registry. ' +
      (scaffoldy
        ? `\`${name}\` looks like debug or test scaffolding. If a harness, console ` +
          'session or debug diff attached it, this path describes what the ' +
          'MEASURING APPARATUS retains, not what the product retains — do not ' +
          'quote it as the production retainer chain.'
        : 'If the app genuinely owns this global the path is real; if it was ' +
          'attached by a harness or a console session, the path describes the ' +
          'measuring apparatus rather than the product. Confirm which before ' +
          'quoting it as the production retainer chain.')
    );
  }
  return null;
}

/**
 * Does this node carry ALL of `required` as own property/element edges, and
 * none of `exclude`?
 *
 * Shared because two tools now answer "how many objects have this shape" —
 * `find_by_shape` and `verify_fix`'s `shape_count`/`shape_self_bytes` metrics —
 * and a fix-verification that counted a slightly different population than the
 * tool used to find the leak would compare two different things while looking
 * like a clean A/B. Same reasoning as the elements primitives in
 * `heap-shapes.ts`: one definition, so the two cannot drift.
 */
export function matchesPropertyShape(
  node: IHeapNode,
  required: ReadonlySet<string>,
  exclude?: ReadonlySet<string>,
  className?: string,
): boolean {
  if (!isNodeWorthInspecting(node)) {
    return false;
  }
  if (className != null && node.name !== className) {
    return false;
  }
  const found = new Set<string>();
  for (const edge of node.references) {
    if (edge.type !== 'property' && edge.type !== 'element') {
      continue;
    }
    const name = String(edge.name_or_index);
    if (exclude?.has(name)) {
      return false;
    }
    if (required.has(name)) {
      found.add(name);
    }
  }
  return found.size === required.size;
}

/**
 * Property names that mark a "freshness" timestamp on a TTL/warm cache wrapper
 * object (e.g. `{entries, loadedAt}`, `{items, timestamp}`). Their presence next
 * to a large array/Map means the collection was loaded as a point-in-time
 * snapshot, not appended to over time. Shared by cache-analysis (to recognize
 * the cache shape) and growth-signals (to suppress the append-only
 * false-positive on load-once caches). Feedback round 4 §B/§C.
 */
export const FRESHNESS_TIMESTAMP_PROPS: ReadonlySet<string> = new Set([
  'timestamp',
  'loadedAt',
  'loaded_at',
  'ts',
  'cachedAt',
  'cached_at',
  'fetchedAt',
  'fetched_at',
  'lastFetched',
  'lastLoaded',
  'lastUpdated',
  'updatedAt',
  'expiresAt',
  'expiry',
]);

/**
 * True when `node` (typically a large Array/Map) is held by a wrapper object
 * that also carries a freshness-timestamp sibling property — i.e. it is the data
 * side of a `{entries, loadedAt}`-style TTL/warm cache, loaded once rather than
 * grown unboundedly.
 */
export function hasFreshnessTimestampSibling(node: IHeapNode): boolean {
  for (const ref of node.referrers) {
    if (ref.type !== 'property') continue;
    const parent = ref.fromNode;
    if (!parent) continue;
    for (const edge of parent.references) {
      if (
        edge.type === 'property' &&
        FRESHNESS_TIMESTAMP_PROPS.has(String(edge.name_or_index))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Heuristic: does a (JSON-ish) string look like a cached *failure* response?
 * Cached error payloads are both wasted memory and a signal that an upstream
 * dependency is failing — surfacing them links a memory finding to a likely
 * correctness bug. Conservative: requires a JSON-object/array head plus an
 * explicit failure marker. Feedback round 4 §D.
 */
export function looksLikeFailurePayload(value: string): boolean {
  const head = value.length > 4096 ? value.slice(0, 4096) : value;
  const trimmed = head.trimStart();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false;
  return (
    /\bUNKNOWN_FAILURE\b/.test(head) ||
    /"status"\s*:\s*"[^"]*(?:FAILURE|FAILED|ERROR)/i.test(head) ||
    /"error"\s*:\s*"(?!null)[^"]+/i.test(head)
  );
}

export function filterLargestObjects(
  snapshot: IHeapSnapshot,
  filter: (node: IHeapNode) => boolean,
  limit: number,
): IHeapNode[] {
  return filterLargestObjectsCounted(snapshot, filter, limit).nodes;
}

/**
 * As `filterLargestObjects`, but also reports how many nodes MATCHED.
 *
 * The population size is not a nicety. A conclusion drawn from the top 5 of a
 * matching population reads identically whether that population was 5 or 23,918,
 * and the difference decides whether the conclusion is sound: one report stated
 * "all 5 sampled instances share the same retainer pattern — likely a single
 * root cause" where a full-population trace found 1,468 distinct paths, the
 * largest covering 2.2%. The sample fraction has to reach the caller, so the
 * walk that already visits every node returns it.
 */
/**
 * Sample a population ACROSS it, not off the top of it.
 *
 * `filterLargestObjectsCounted` picks the N largest by retained size, which is
 * the right default for "what is big" and the wrong one for "is this one root
 * cause?". A by-size top-5 is drawn from whichever subtree happens to be
 * largest, so it returns a uniform answer routinely — and `retainer_summary`
 * then has to print a warning saying its own sample does not establish the
 * thing it looks like it establishes. The honest alternative it points at
 * (`memlab_trace_all` over the whole population) is too expensive to reach for,
 * so in practice the biased sample is what gets believed.
 *
 * This spreads the sample over the id range (V8 allocates ids monotonically, so
 * that is oldest → newest) AND over retained-size deciles, which is enough to
 * turn "all 5 agreed" into a claim about the population rather than about its
 * largest member.
 */
export function sampleAcrossPopulation(
  snapshot: IHeapSnapshot,
  filter: (node: IHeapNode) => boolean,
  limit: number,
): {nodes: IHeapNode[]; matched: number} {
  const all: IHeapNode[] = [];
  let matched = 0;
  snapshot.nodes.forEach(node => {
    if (!filter(node)) return;
    matched++;
    all.push(node);
  });
  return {nodes: stratifyNodes(all, limit), matched};
}

/**
 * The stratification itself, over a node array a caller already has.
 *
 * Split out so a tool that has already selected its population does not have to
 * walk the heap again to sample it representatively — and so the two axes are
 * chosen in exactly one place.
 */
export function stratifyNodes(all: IHeapNode[], limit: number): IHeapNode[] {
  if (all.length <= limit) return all;

  const picked = new Map<number, IHeapNode>();

  // Half the budget spread evenly over the id range: this is the axis that
  // separates the growth cohort (newest ids) from the static population.
  const byId = [...all].sort((a, b) => a.id - b.id);
  const idPicks = Math.max(1, Math.ceil(limit / 2));
  for (let i = 0; i < idPicks; i++) {
    const idx = Math.min(
      byId.length - 1,
      Math.round((i * (byId.length - 1)) / Math.max(1, idPicks - 1)),
    );
    picked.set(byId[idx].id, byId[idx]);
  }

  // The rest spread over retained-size deciles, so a minority path that only
  // shows up among small instances is still reachable.
  const bySize = [...all].sort((a, b) => b.retainedSize - a.retainedSize);
  for (let i = 0; picked.size < limit && i < bySize.length; i++) {
    const idx = Math.min(
      bySize.length - 1,
      Math.round((i * (bySize.length - 1)) / Math.max(1, limit - 1)),
    );
    picked.set(bySize[idx].id, bySize[idx]);
  }

  return [...picked.values()].slice(0, limit);
}

/**
 * The `n` newest of a population: highest heap-object ids first. V8 hands out
 * odd ids in allocation order, so they rank by age; even (native/synthetic)
 * ids have no age and only fill a sample the odd ones cannot.
 */
export function newestNodes(all: IHeapNode[], n: number): IHeapNode[] {
  if (all.length <= n) return all;
  const odd = all.filter(x => x.id % 2 === 1).sort((a, b) => b.id - a.id);
  if (odd.length >= n) return odd.slice(0, n);
  const even = all.filter(x => x.id % 2 === 0).sort((a, b) => b.id - a.id);
  return [...odd, ...even].slice(0, n);
}

/** `sampleAcrossPopulation`, taking the newest `limit` instead. */
export function newestOfPopulation(
  snapshot: IHeapSnapshot,
  filter: (node: IHeapNode) => boolean,
  limit: number,
): {nodes: IHeapNode[]; matched: number} {
  const all: IHeapNode[] = [];
  snapshot.nodes.forEach(node => {
    if (filter(node)) all.push(node);
  });
  return {nodes: newestNodes(all, limit), matched: all.length};
}

/**
 * The best `k` of a stream, kept in a bounded min-heap: O(log k) per item
 * instead of an O(k) insertion and copy, so asking for a deep page (a large
 * `k`) does not multiply the cost of a full-heap scan by `k`. `cmp(a, b) < 0`
 * means `a` ranks before `b`.
 */
export function topKBy<T>(
  k: number,
  cmp: (a: T, b: T) => number,
): {push(item: T): void; sorted(): T[]} {
  const heap: T[] = [];
  // The heap root is the WORST kept item: the first to give way.
  const worse = (i: number, j: number) => cmp(heap[i], heap[j]) > 0;
  const swap = (i: number, j: number) => {
    const t = heap[i];
    heap[i] = heap[j];
    heap[j] = t;
  };
  const down = (i: number) => {
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && worse(l, m)) m = l;
      if (r < heap.length && worse(r, m)) m = r;
      if (m === i) return;
      swap(i, m);
      i = m;
    }
  };
  return {
    push(item: T) {
      if (k <= 0) return;
      if (heap.length < k) {
        heap.push(item);
        for (let i = heap.length - 1; i > 0;) {
          const p = (i - 1) >> 1;
          if (!worse(i, p)) break;
          swap(i, p);
          i = p;
        }
      } else if (cmp(item, heap[0]) < 0) {
        heap[0] = item;
        down(0);
      }
    },
    sorted() {
      return [...heap].sort(cmp);
    },
  };
}

export function filterLargestObjectsCounted(
  snapshot: IHeapSnapshot,
  filter: (node: IHeapNode) => boolean,
  limit: number,
): {nodes: IHeapNode[]; matched: number} {
  // Largest retained size first; ties keep scan order.
  const top = topKBy<{node: IHeapNode; size: number; order: number}>(
    limit,
    (a, b) => b.size - a.size || a.order - b.order,
  );
  let matched = 0;
  snapshot.nodes.forEach(node => {
    if (!filter(node)) {
      return;
    }
    top.push({node, size: node.retainedSize, order: matched});
    matched++;
  });
  return {nodes: top.sorted().map(e => e.node), matched};
}

/**
 * Collapse heap nodes that are merely different VIEWS of the same dominator
 * subtree (e.g. on a single in-flight request: Client → Request → closure →
 * Promise → Context → Map all reporting the SAME retained size). Without this,
 * `largest_objects` returns ~20 rows that are all one subtree — pure noise and
 * wasted tokens (feedback §A.2).
 *
 * Two nodes are treated as the same subtree ONLY when (a) their retained sizes
 * are within `epsilon` of each other AND (b) one dominates the other within a
 * bounded dominator walk — so unrelated objects that merely share a byte count
 * are never collapsed. `candidates` must be pre-sorted by retained size desc;
 * the highest dominator (ancestor) is kept as the representative, annotated with
 * `mergedCount` = how many views were folded into it.
 *
 * Rows are found through each candidate's dominator chain by node id rather
 * than by scanning earlier rows, so a long run of equal sizes costs no more
 * than a short one, and the state after N candidates is exactly the collapse of
 * the first N: a caller can feed a longer list in steps.
 */
export class SubtreeCollapser {
  readonly rows: Array<{node: IHeapNode; mergedCount: number}> = [];
  // Node id of each row's current representative -> row index.
  private readonly byNode = new Map<number, number>();
  // Near-equal dominator ancestors of each row's current representative ->
  // row index, and the ids each row put there, so a promotion replaces them.
  private readonly byAncestor = new Map<number, number>();
  private readonly ancestorsOfRow: number[][] = [];
  private fed = 0;

  constructor(
    private readonly epsilon = 0.99,
    private readonly maxWalk = 200,
  ) {}

  /** Candidates pushed so far. */
  get count(): number {
    return this.fed;
  }

  push(c: IHeapNode): void {
    this.fed++;
    if (c.retainedSize > 0) {
      // Under a row's node: ancestors only grow, so stop at the first one too
      // large to be near-equal. At most one row can match this way.
      let under = -1;
      let cur = c.dominatorNode ?? null;
      for (let steps = 0; cur != null && steps < this.maxWalk; steps++) {
        if (cur.retainedSize * this.epsilon > c.retainedSize) break;
        const row = this.byNode.get(cur.id);
        if (row != null) {
          under = row;
          break;
        }
        cur = cur.dominatorNode ?? null;
      }
      // Above a row's node: equal sizes can arrive child first. At most one
      // row can match this way too.
      const over = this.byAncestor.get(c.id) ?? -1;
      // When c is both, join the more recent row, as a scan from the newest
      // row back would.
      if (under >= 0 && under > over) {
        this.rows[under].mergedCount++;
        return;
      }
      const below = over >= 0 ? over : null;
      if (below != null) {
        // The ancestor becomes the row's representative. Only a current
        // representative and its own ancestors may attract later candidates.
        this.byNode.delete(this.rows[below].node.id);
        for (const id of this.ancestorsOfRow[below] ?? []) {
          if (this.byAncestor.get(id) === below) this.byAncestor.delete(id);
        }
        this.ancestorsOfRow[below] = [];
        this.rows[below].node = c;
        this.rows[below].mergedCount++;
        this.index(c, below);
        return;
      }
    }
    this.rows.push({node: c, mergedCount: 0});
    this.index(c, this.rows.length - 1);
  }

  private index(n: IHeapNode, row: number): void {
    this.byNode.set(n.id, row);
    if (n.retainedSize <= 0) return;
    let cur = n.dominatorNode ?? null;
    for (let steps = 0; cur != null && steps < this.maxWalk; steps++) {
      if (cur.retainedSize * this.epsilon > n.retainedSize) break;
      if (!this.byAncestor.has(cur.id)) {
        this.byAncestor.set(cur.id, row);
        (this.ancestorsOfRow[row] ??= []).push(cur.id);
      }
      cur = cur.dominatorNode ?? null;
    }
  }
}

/** A list row that sits inside another row's dominator subtree. */
export interface RowContainment {
  /** 1-based position of the containing row in the list. */
  rank: number;
  /** Containing row's node id. */
  id: number;
  /** This row's retained size as a whole percentage of the container's. */
  pct: number;
}

/**
 * For each row of a retained-size list, the row whose dominator subtree holds
 * it, or null. A nested row's retained size is already part of its
 * container's, so the two must not be added up. `nearest` is the innermost
 * containing row, `outermost` the containing row that is itself not nested.
 *
 * Each row walks its own dominator chain and stops once an ancestor is larger
 * than every row (no row can be above that), so the cost is bounded by the
 * chain lengths, not by the number of row pairs.
 */
export function nestedRowContainment(
  nodes: readonly IHeapNode[],
  maxWalk = 100_000,
): Array<{nearest: RowContainment; outermost: RowContainment} | null> {
  const rankOf = new Map<number, number>();
  let largest = 0;
  nodes.forEach((n, i) => {
    if (!rankOf.has(n.id)) rankOf.set(n.id, i);
    largest = Math.max(largest, n.retainedSize);
  });
  const at = (n: IHeapNode, i: number, container: IHeapNode) => ({
    rank: i + 1,
    id: container.id,
    pct:
      container.retainedSize > 0
        ? Math.floor((n.retainedSize / container.retainedSize) * 100)
        : 0,
  });
  return nodes.map(n => {
    let nearest: RowContainment | null = null;
    let outermost: RowContainment | null = null;
    let cur = n.dominatorNode ?? null;
    for (let steps = 0; cur != null && steps < maxWalk; steps++) {
      if (cur.id === n.id || cur.retainedSize > largest) break;
      const i = rankOf.get(cur.id);
      if (i != null) {
        outermost = at(n, i, cur);
        nearest ??= outermost;
      }
      const up: IHeapNode | null = cur.dominatorNode ?? null;
      if (up == null || up.id === cur.id) break;
      cur = up;
    }
    return nearest != null && outermost != null ? {nearest, outermost} : null;
  });
}

/** `inside #k (NN%) · ` for a nested row, '' otherwise. */
export function insideMark(
  inside: {nearest: RowContainment} | null | undefined,
): string {
  if (inside == null) return '';
  return `inside #${inside.nearest.rank} (${inside.nearest.pct}%) · `;
}

/** The note under a list with `n` rows marked `inside #k (NN%)`, or null. */
export function nestedRowsNote(n: number): string | null {
  if (n <= 0) return null;
  return `_${n} row(s) marked \`inside #k (NN%)\` sit in row k's dominator subtree and are NN% of its retained size: count them once, as part of row k._`;
}

export type OutputMode = 'full' | 'count' | 'ids';

export interface QueryNodesResult {
  total_count: number;
  nodes?: NodeSummary[];
  ids?: number[];
  timed_out?: boolean;
}

export function queryNodes(
  snapshot: IHeapSnapshot,
  filter: (node: IHeapNode) => boolean,
  opts: {
    limit: number;
    offset: number;
    outputMode: OutputMode;
    budget?: {tick: () => void};
  },
): QueryNodesResult {
  const {limit, offset, outputMode, budget} = opts;
  let timedOut = false;

  if (outputMode === 'count') {
    let total = 0;
    try {
      snapshot.nodes.forEach(node => {
        budget?.tick();
        if (filter(node)) total++;
      });
    } catch (e) {
      if (e instanceof ScanTimeoutError) timedOut = true;
      else throw e;
    }
    return {total_count: total, timed_out: timedOut || undefined};
  }

  // Largest retained size first; ties keep scan order.
  const start = Math.max(0, offset);
  const top = topKBy<{node: IHeapNode; size: number; order: number}>(
    start + Math.max(0, limit),
    (a, b) => b.size - a.size || a.order - b.order,
  );
  let total_count = 0;
  try {
    snapshot.nodes.forEach(node => {
      budget?.tick();
      if (!filter(node)) return;
      top.push({node, size: node.retainedSize, order: total_count});
      total_count++;
    });
  } catch (e) {
    if (e instanceof ScanTimeoutError) timedOut = true;
    else throw e;
  }

  const sliced = top
    .sorted()
    .slice(start)
    .map(e => e.node);

  if (outputMode === 'ids') {
    return {
      total_count,
      ids: sliced.map(n => n.id),
      timed_out: timedOut || undefined,
    };
  }

  return {
    total_count,
    nodes: sliced.map(serializeNodeSummary),
    timed_out: timedOut || undefined,
  };
}

/**
 * Dominator-deduped retained size for a set of nodes, with a BOUNDED upward
 * dominator walk (default 500 steps, mirroring auto-investigate's
 * `isDominatorAncestor` maxWalk). For each node we walk up its dominator chain
 * looking for another in-set ancestor; if one is found the node is dominated
 * (its bytes are already counted by that ancestor) so we skip it, otherwise we
 * add its retained size.
 *
 * Unlike `@memlab/core`'s `aggregateDominatorMetrics`, the walk is capped and
 * allocates no per-node Set, so a pathological deep dominator chain (e.g. a long
 * PromiseReaction linked list) cannot make this blow up. Trade-off: if a node's
 * nearest in-set dominator is deeper than `maxWalk`, we conservatively KEEP it
 * (treat it as maximal), which can OVER-count — so `exact` is returned `false`
 * whenever any node's walk was truncated, letting callers mark the figure as an
 * upper bound. Calls `tickAnalysis()` per node so it also honors the wall-clock
 * guardrail.
 *
 * Ids that resolve to no node are COUNTED and reported in `unresolved`, and
 * force `exact: false`. They used to be skipped silently, which made the one
 * failure mode that matters indistinguishable from a real answer: a caller who
 * passes node objects where ids are expected (`nodes.map(n => n.id)` over an
 * id array yields `[undefined, …]`) got back `{retained: 0, exact: true}` — a
 * zero asserting its own correctness. Measured on a real hunt: a 31,810-object
 * population sized as 0 bytes, caught only because another tool disagreed.
 */
export function boundedDominatorRetainedSize(
  ids: HeapNodeIdSet,
  snapshot: IHeapSnapshot,
  maxWalk = 500,
): {retained: number; exact: boolean; unresolved: number; resolved: number} {
  let retained = 0;
  let exact = true;
  let unresolved = 0;
  let resolved = 0;
  for (const id of ids) {
    tickAnalysis();
    const node = snapshot.getNodeById(id);
    if (!node) {
      unresolved++;
      exact = false;
      continue;
    }
    resolved++;
    let dominated = false;
    let truncated = false;
    let cur: IHeapNode | null = node.dominatorNode ?? null;
    let steps = 0;
    while (cur) {
      if (steps >= maxWalk) {
        truncated = true;
        break;
      }
      if (cur.id === node.id) break; // reached self
      if (ids.has(cur.id)) {
        dominated = true;
        break;
      }
      const next: IHeapNode | null = cur.dominatorNode ?? null;
      if (next && next.id === cur.id) break; // root self-loop
      cur = next;
      steps++;
    }
    if (!dominated) {
      retained += node.retainedSize;
      if (truncated) exact = false;
    }
  }
  return {retained, exact, unresolved, resolved};
}

/**
 * One backing-store slot of a Map/Set/WeakMap: its true FixedArray index
 * (`name_or_index`) and the heap node it points at.
 */
export interface BackingSlot {
  idx: number;
  node: IHeapNode;
}

/**
 * One enumerated Map/WeakMap entry. `key` or `value` is null when that slot
 * held an inline SMI (no heap edge) — see `enumerateMapEntries`.
 */
export interface CollectionEntry {
  key: IHeapNode | null;
  value: IHeapNode | null;
}

/** A deleted Map/Set entry's slots point at the hole until the next rehash. */
export function isHoleNode(node: IHeapNode): boolean {
  return node.name === 'the_hole' || node.name === 'system / Hole';
}

/**
 * Collect the object-valued slots of a Map/Set/WeakMap backing store, sorted by
 * their true FixedArray slot index.
 *
 * V8 stores entries in an OrderedHashMap/OrderedHashSet reachable via the
 * `table` (or `backing_store`) edge. Browser (Chromium) snapshots type the
 * key/value slot edges as `internal` with a numeric name (the array index);
 * Node snapshots type them `element`. The header counts and hash-chain links are
 * inline SMIs, which emit NO edge at all — so the slot indices are NOT
 * contiguous, and the GAPS are meaningful (they mark SMI-valued or deleted
 * slots). Returning the slots WITH their indices lets callers pair by index
 * instead of by position, which is what makes the pairing correct when some
 * values are SMIs (see `enumerateMapEntries`).
 */
export function collectBackingSlots(node: IHeapNode): BackingSlot[] {
  return readBackingStore(node).slots;
}

/**
 * The backing store's live slots and the indexes of its hole slots (deleted
 * entries awaiting a rehash).
 */
function readBackingStore(node: IHeapNode): {
  slots: BackingSlot[];
  holes: number[];
} {
  const out: BackingSlot[] = [];
  const holes: number[] = [];
  for (const edge of node.references) {
    const eName = String(edge.name_or_index);
    if (eName !== 'table' && eName !== 'backing_store') continue;
    const backing = edge.toNode;
    for (const te of backing.references) {
      // Skip the backing store's hidden-class pointer and any hidden edges; the
      // remaining element/internal edges are the real key/value slots.
      if (te.type === 'hidden' || String(te.name_or_index) === 'map') continue;
      const idx = Number(te.name_or_index);
      if (!Number.isFinite(idx)) continue;
      const target = te.toNode;
      // `the_hole` marks a deleted/empty backing-store slot; oddball roots
      // (id<=3) are not real entries. Do NOT skip `undefined`: an explicit
      // `undefined` value/element is a real entry, and dropping it would make it
      // indistinguishable from an inline-primitive gap (mis-reported as absent).
      if (isHoleNode(target)) {
        holes.push(idx);
        continue;
      }
      if (target.id <= 3) continue;
      out.push({idx, node: target});
    }
    break;
  }
  out.sort((a, b) => a.idx - b.idx);
  return {slots: out, holes};
}

/**
 * Index mod 3 of an OrderedHashMap's key slots, or null when it cannot be told.
 *
 * The table is `[elements, deleted, buckets, bucket heads…, entries…]` with
 * `[key, value, chain]` entries, and only heap-valued slots emit an edge. Two
 * adjacent indexes are always a key and its value, since a chain link is an
 * SMI. Without such a pair, the entries start at `3 + buckets` and end by
 * `3 + 7 × buckets` (a power of two), which often leaves one answer.
 */
export function mapKeyResidue(indexes: readonly number[]): number | null {
  const sorted = [...indexes].sort((a, b) => a - b);
  const votes = [0, 0, 0];
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (sorted[i + 1] === sorted[i] + 1) votes[sorted[i] % 3]++;
  }
  const best = votes.indexOf(Math.max(...votes));
  if (votes[best] > 0) return best;
  if (sorted.length === 0) return null;
  const lo = sorted[0];
  const hi = sorted[sorted.length - 1];
  const residues = new Set<number>();
  for (let buckets = 1; 3 + buckets <= lo; buckets *= 2) {
    if (2 + 7 * buckets >= hi) residues.add((3 + buckets) % 3);
  }
  return residues.size === 1 ? [...residues][0] : null;
}

/** Whether a Map's key and value slots can be told apart by index. */
export function mapSlotsAligned(node: IHeapNode): boolean {
  const {slots, holes} = readBackingStore(node);
  return mapKeyResidue([...slots.map(x => x.idx), ...holes]) != null;
}

/** Live and deleted entries of a Map/WeakMap/Set/WeakSet backing store. */
export function collectionSlotCounts(node: IHeapNode): {
  live: number;
  deleted: number;
} {
  const isMap = node.name === 'Map' || node.name === 'WeakMap';
  const store = readBackingStore(node);
  const {slots, holes} = store;
  if (!isMap) return {live: slots.length, deleted: holes.length};
  const r = mapResidueOf(node, store);
  const live = pairMapSlots(slots, r).length;
  if (node.name === 'WeakMap') {
    return {live, deleted: Math.round(holes.length / 2)};
  }
  const deleted =
    r == null
      ? Math.round(holes.length / 2)
      : holes.filter(i => i % 3 === r).length;
  return {live, deleted};
}

/**
 * The text of any string node: flat, concatenated (cons rope) or sliced.
 *
 * `toStringNode().stringValue` from @memlab/core throws on a rope with a
 * non-string child and returns `<sliced string of @id>` for a sliced string,
 * so a stack trace stored as a rope of slices could not be read: the 9.4 MB
 * `Error: Converting to a string…` family kept its caller frame unknown.
 *
 * A snapshot records a sliced string's parent but not its offset or length, so
 * a slice is rendered as its WHOLE parent and `approximate` is set. With
 * `slices: 'marker'` it is rendered as `‹slice›` instead, which keeps two stack
 * frames that differ only in their sliced URL apart when grouping. The walk
 * stops at `maxLen` characters rather than flattening a multi-megabyte rope.
 *
 * `cutParts` counts the flat parts the SNAPSHOT cut at 1,024 characters and
 * `missingChars` estimates what they lost (from their self sizes): with
 * either non-zero the text is not the whole value, whatever `maxLen` allows.
 */
export const SLICE_MARKER = '‹slice›';

export function flattenString(
  node: IHeapNode,
  maxLen = 10_000,
  maxSteps = 1_000_000,
  slices: 'parent' | 'marker' = 'parent',
): {
  value: string;
  truncated: boolean;
  approximate: boolean;
  slicedParents: number[];
  broken: boolean;
  cutParts: number;
  missingChars: number;
} {
  let value = '';
  let truncated = false;
  let broken = false;
  let cutParts = 0;
  let missingChars = 0;
  const slicedParents: number[] = [];
  const stack: IHeapNode[] = [node];
  let steps = 0;
  while (stack.length > 0) {
    if (value.length >= maxLen) {
      truncated = true;
      break;
    }
    if (++steps > maxSteps) {
      truncated = true;
      break;
    }
    const n = stack.pop() as IHeapNode;
    if (
      n.type === 'concatenated string' ||
      (n.type !== 'string' &&
        (n.name === '(concatenated string)' || n.name === '(cons string)'))
    ) {
      let first: IHeapNode | null = null;
      let second: IHeapNode | null = null;
      for (const e of n.references) {
        const name = String(e.name_or_index);
        if (name === 'first') first = e.toNode;
        else if (name === 'second') second = e.toNode;
      }
      if (first == null && second == null) broken = true;
      if (second != null) stack.push(second);
      if (first != null) stack.push(first);
      continue;
    }
    if (
      n.type === 'sliced string' ||
      (n.type !== 'string' && n.name === '(sliced string)')
    ) {
      let parent: IHeapNode | null = null;
      for (const e of n.references) {
        if (String(e.name_or_index) === 'parent') parent = e.toNode;
      }
      if (parent == null) {
        broken = true;
        continue;
      }
      if (!slicedParents.includes(parent.id)) slicedParents.push(parent.id);
      if (slices === 'marker') {
        if (value.length + SLICE_MARKER.length > maxLen) {
          truncated = true;
          break;
        }
        value += SLICE_MARKER;
      } else stack.push(parent);
      continue;
    }
    if (n.type === 'string') {
      if (isSnapshotCut(n)) {
        cutParts++;
        missingChars +=
          estimatedFullLength(n.name, n.self_size) - n.name.length;
      }
      const room = maxLen - value.length;
      if (n.name.length > room) {
        value += n.name.slice(0, room);
        truncated = true;
        break;
      }
      value += n.name;
      continue;
    }
    broken = true;
  }
  if (value.length > maxLen) {
    value = value.slice(0, maxLen);
    truncated = true;
  }
  return {
    value,
    truncated,
    approximate: slicedParents.length > 0,
    slicedParents,
    broken,
    cutParts,
    missingChars,
  };
}

/**
 * Enumerate a Map/WeakMap's (key, value) entries.
 *
 * Keys and values are told apart by slot index (`mapKeyResidue`), so a Map
 * with small-integer KEYS lists its values as values with a null key, not as
 * keys. WeakMap's two-slot entries and Maps whose alignment cannot be told
 * are paired by adjacency.
 *
 * V8 lays each Map entry out as consecutive slots `[key, value, chain]` (the chain
 * link is an inline SMI, so it emits no edge). We therefore pair a key with the
 * value in the immediately-following slot INDEX (`key.idx + 1`). When no slot
 * exists at `key.idx + 1`, the value was an inline SMI/primitive and we emit
 * `value: null` — instead of mispairing the key with the NEXT entry's key, which
 * is what naive "consecutive object edges = key,value" pairing does whenever a
 * Map has SMI values (a real correctness bug on browser heaps).
 */
export function enumerateMapEntries(node: IHeapNode): CollectionEntry[] {
  const store = readBackingStore(node);
  return pairMapSlots(store.slots, mapResidueOf(node, store));
}

/** The key-slot residue `enumerateMapEntries` pairs by; null for a WeakMap. */
function mapResidueOf(
  node: IHeapNode,
  {slots, holes}: {slots: BackingSlot[]; holes: number[]},
): number | null {
  return node.name === 'WeakMap'
    ? null
    : mapKeyResidue([...slots.map(x => x.idx), ...holes]);
}

function pairMapSlots(
  slots: BackingSlot[],
  r: number | null,
): CollectionEntry[] {
  const entries: CollectionEntry[] = [];
  if (r != null) {
    const at = new Map(slots.map(x => [x.idx, x.node]));
    for (const {idx, node: n} of slots) {
      if (idx % 3 === r) {
        entries.push({key: n, value: at.get(idx + 1) ?? null});
      } else if ((idx + 2) % 3 === r && !at.has(idx - 1)) {
        entries.push({key: null, value: n});
      }
    }
    return entries;
  }
  let i = 0;
  while (i < slots.length) {
    const key = slots[i];
    const next = slots[i + 1];
    if (next && next.idx === key.idx + 1) {
      entries.push({key: key.node, value: next.node});
      i += 2;
    } else {
      // Value slot absent at key.idx+1 → the value was an inline SMI/primitive.
      entries.push({key: key.node, value: null});
      i += 1;
    }
  }
  return entries;
}

/** Enumerate a Set's elements (every occupied backing-store slot). */
export function enumerateSetElements(node: IHeapNode): IHeapNode[] {
  return collectBackingSlots(node).map(s => s.node);
}

/**
 * Property names that identify an individual record rather than describe its
 * content — always unique per instance, so INCLUDING them in a content
 * signature defeats duplicate detection (every record looks distinct). Excluded
 * by default from `objectContentSignature`. `id`/`__id`/`__ref` are Relay/GraphQL
 * data-id fields; `key`/`clientMutationId` are common per-instance keys.
 */
export const IDENTITY_PROPS: ReadonlySet<string> = new Set([
  'id',
  '__id',
  '__ref',
  'key',
  'clientMutationId',
]);

/**
 * A stable, shallow content signature for an object: the sorted set of property
 * names, each annotated with its scalar value (strings capped) or a marker for
 * object/array-valued properties. Two objects with the same signature are
 * structurally identical at one level — the basis for duplicate-record
 * detection (`memlab_duplicate_objects`) and ad-hoc dedup checks in eval.
 *
 * By default per-instance identity fields (`IDENTITY_PROPS`: id/__id/__ref/…) are
 * EXCLUDED so records that differ only by their data-id still collapse together
 * — pass `ignoreProps` to override the set (e.g. `new Set()` to include them).
 *
 * String, boolean, null and object-valued properties are captured (objects
 * generically as `o`, so nested content is not compared).
 *
 * Caveat — numeric values are NOT captured: the V8 heap-snapshot format does not
 * store the actual value of a number field (SMI nodes are `smi number`,
 * heap-numbers are `heap number` — the IEEE-754/int value is not accessible; see
 * `tools/get-value.ts`). A numeric property therefore contributes only a generic
 * `<name>=n` marker, so two objects differing ONLY in a numeric field hash to the
 * same signature and are reported as duplicates. Treat numeric-heavy records
 * accordingly (or compare their values via another tool).
 */
export function objectContentSignature(
  node: IHeapNode,
  opts: {maxStringLen?: number; ignoreProps?: ReadonlySet<string>} = {},
): string {
  const maxLen = opts.maxStringLen ?? 40;
  const ignore = opts.ignoreProps ?? IDENTITY_PROPS;
  const parts: string[] = [];
  for (const edge of node.references) {
    // Hidden-class ("map") and other internal edges are already excluded by the
    // `edge.type !== 'property'` guard above, so no explicit `map` name skip is
    // needed (it would only hide a legitimate user property literally named "map").
    if (edge.type !== 'property') continue;
    const name = String(edge.name_or_index);
    if (name === '__proto__') continue;
    if (ignore.has(name)) continue;
    const t = edge.toNode;
    if (t.isString) {
      const v = t.toStringNode()?.stringValue ?? '';
      parts.push(`${name}=s:${v.length > maxLen ? v.slice(0, maxLen) : v}`);
    } else if (t.type === 'number' || t.name === 'heap number') {
      // Numeric values are NOT recoverable from the snapshot format (SMI /
      // heap-number nodes carry no value — see get-value.ts), so we can only
      // record that the property is a number, not distinguish by value.
      parts.push(`${name}=n`);
    } else if (
      t.name === 'true' ||
      t.name === 'false' ||
      t.name === 'null' ||
      t.name === 'undefined'
    ) {
      parts.push(`${name}=${t.name}`);
    } else {
      parts.push(`${name}=o`);
    }
  }
  parts.sort();
  return parts.join('|');
}

/**
 * Keyed by the snapshot object, so an entry is dropped when the snapshot is.
 */
const appNameCache = new WeakMap<IHeapSnapshot, {name: string | null}>();

/**
 * Best-effort detection of which app a Node snapshot came from, by tallying the
 * `/app(s)/<name>/` segment in bundle paths embedded throughout the heap (string
 * node values, function/script names). Returns the most common segment, or null
 * if nothing decisive is found (Feedback round 3 §3d).
 *
 * Memoised per snapshot: the tally is a full `nodes.forEach` over a graph the
 * caller has usually just walked twice already, and the answer is a stable
 * property of the capture — so a second caller in the same load (a summary
 * and a standing-note key, say) should not pay for it again.
 */
export function detectAppName(snapshot: IHeapSnapshot): string | null {
  const cached = appNameCache.get(snapshot);
  if (cached != null) return cached.name;
  const name = computeAppName(snapshot);
  appNameCache.set(snapshot, {name});
  return name;
}

/** The uncached tally. See `detectAppName`. */
function computeAppName(snapshot: IHeapSnapshot): string | null {
  // Stops once the answer is settled. This is a whole extra `nodes.forEach`
  // on top of the indexing walk, the diagnosis walk and the env walk, run
  // on every load that has standing notes — and it only needs enough hits
  // to pick a winner, not a census. A heap with a detectable app name
  // reaches that in the first few thousand matches; one with no matches at
  // all (a browser heap) still costs a full pass, which is the price of
  // proving the absence.
  const HITS_ENOUGH = 5000;
  let hits = 0;
  const counts = new Map<string, number>();
  const re = /\/apps?\/([A-Za-z0-9_.-]{2,40})\//;
  const skip = new Set([
    'node_modules',
    'dist',
    'src',
    'build',
    'lib',
    'packages',
    'common',
    'shared',
  ]);
  snapshot.nodes.forEach(node => {
    const name = node.name;
    if (!name || name.indexOf('/app') === -1) return;
    const m = re.exec(name);
    if (!m) return;
    const seg = m[1];
    if (skip.has(seg)) return;
    counts.set(seg, (counts.get(seg) ?? 0) + 1);
    // `IHeapNodes.forEach` stops only on an explicit `false`; a bare
    // `return` just skips the node and walks the whole graph anyway.
    if (++hits >= HITS_ENOUGH) return false;
    return undefined;
  });
  let best: string | null = null;
  let bestN = 0;
  for (const [k, v] of counts) {
    if (v > bestN) {
      best = k;
      bestN = v;
    }
  }
  return bestN >= 3 ? best : null;
}

/**
 * Recognize retainer paths that route through runtime instrumentation — a
 * patched global `console`, OpenTelemetry context chains, structured loggers,
 * etc. Such paths are frequently reported as the GC owner even though the
 * *logical* owner (a module cache, an OTel logger, a source-map cache) lives
 * elsewhere and is only incidentally reachable via the instrumentation's
 * captured-closure → `context` → `previous` → `Context` chain. Returns a short
 * annotation when the path looks instrumentation-routed, else null
 * (Feedback round 3 §3a).
 */
export function instrumentationRetainerNote(
  steps: Array<{name: string; edgeName?: string}>,
): string | null {
  let viaConsole = false;
  let viaOtel = false;
  for (const s of steps) {
    const n = s.name ?? '';
    const e = s.edgeName ?? '';
    if (n === 'console' || e === 'console') viaConsole = true;
    if (/Logger|loggerConfigurator|DiagConsole/i.test(n)) viaConsole = true;
    if (/opentelemetry|@opentelemetry|otel/i.test(n) || /otel/i.test(e)) {
      viaOtel = true;
    }
  }
  // The misleading shape is console/logger → captured closure → Context chain
  // linked by `previous` pointers.
  const hasContextChain = steps.some(
    s => s.name === 'system / Context' || s.edgeName === 'previous',
  );
  if (viaConsole && hasContextChain) {
    return '(reached via patched `console` / instrumentation context chain — likely NOT the logical owner; the real owner is usually a module cache or logger reached another way)';
  }
  if (viaOtel && hasContextChain) {
    return '(reached via OpenTelemetry instrumentation context chain — likely NOT the logical owner)';
  }
  return null;
}

/**
 * The nearest owner reachable by a NAMED property, plus HOW the target hangs
 * off it. `Owner.prop` alone is not an address — the anchor is frequently an
 * ancestor, and reading it as the object's own location is wrong for a large
 * fraction of a real heap.
 *
 * Measured over 3,009 candidate objects on one browser capture: 1,815 hung
 * directly off a named property, 1,084 were entries inside a Map or array, and
 * 105 were variables captured in a closure. For the closure cases the bare
 * anchor also DISCARDED the local variable name — `EMOJI_LIST`,
 * `fbTop50Emojis`, `specialTags` were each reported under an unrelated
 * sibling's property name, which is the single most greppable thing about them.
 *
 * Grouping by the immediate referrer edge does not work either: objects held in
 * a Map are keyed by a numeric slot index in the backing table, so 552
 * identical objects fragment into 552 groups of one. And in a minified bundle
 * the class name is `Object` for all of them.
 */
export interface NamedOwner {
  /** `<OwnerClass>.<property>` — the greppable part. */
  anchor: string;
  /**
   * `null` when the anchor IS the target's own property slot; otherwise how the
   * target sits under it (`entry`, `closure var caches`, ...).
   */
  relation: string | null;
  /** `anchor`, or `anchor ▸ relation` — what to show a reader. */
  label: string;
  ownerNode: IHeapNode;
  hops: number;
}

/** Describe a non-property edge in the terms a reader can act on. */
function describeOwnerRelation(edge: IHeapEdge): string | null {
  const name = String(edge.name_or_index);
  if (edge.type === 'property' && !/^\d+$/.test(name)) return null;
  // A captured variable keeps its source name even after minification, which
  // makes it more useful than the anchor it hangs under.
  if (edge.type === 'context') return `closure var ${name}`;
  if (/^\d+$/.test(name)) return 'entry';
  return name;
}

export function nearestNamedOwner(
  node: IHeapNode,
  opts?: {maxHops?: number},
): NamedOwner | null {
  const maxHops = opts?.maxHops ?? 6;
  let relation: string | null = null;
  let current = node;
  for (let hop = 0; hop < maxHops; hop++) {
    // A named property wins over any other referrer at the same hop: it is the
    // only edge that names the object rather than merely containing it.
    let chosen: IHeapEdge | null = null;
    for (const edge of current.referrers) {
      const name = String(edge.name_or_index);
      if (edge.type === 'property' && !/^\d+$/.test(name)) {
        chosen = edge;
        break;
      }
      if (!chosen) chosen = edge;
    }
    if (!chosen) return null;
    // Only the FIRST hop describes how the target itself is held; hops above it
    // are the anchor's own retention and not the caller's concern.
    if (hop === 0) relation = describeOwnerRelation(chosen);
    const name = String(chosen.name_or_index);
    if (chosen.type === 'property' && !/^\d+$/.test(name)) {
      const anchor = `${chosen.fromNode.name}.${name}`;
      return {
        anchor,
        relation,
        label: relation == null ? anchor : `${anchor} ▸ ${relation}`,
        ownerNode: chosen.fromNode,
        hops: hop + 1,
      };
    }
    current = chosen.fromNode;
  }
  return null;
}

/**
 * What holds a row of a top-by-retained-size table, as a short greppable label.
 *
 * Those rows used to show only the object's own property names, so the module
 * timing map read as `Object {CometMetaManager.react, …}`: the node was on
 * screen, but nothing said it was `modulesTimeMap`.
 *
 * - The edge from the node's immediate dominator keeps the retained bytes
 *   alive, so it wins: `Owner.prop`, or `closure var x` for a variable
 *   captured in a closure.
 * - A node with no single owner (dominated by the root) names its first strong
 *   holder and counts the others, e.g. `closure var interaction (+4)`; a
 *   closure scope names a closure that shares it (`closure log (+1)`), and a
 *   script's source string names its file (`source of server.js`).
 * - Otherwise, the nearest named owner a few hops up, or `-`.
 */
export function heldByLabel(node: IHeapNode, maxLen = 48): string {
  const dom = node.dominatorNode;
  const cut = (l: string, room: number) =>
    l.length > room ? l.slice(0, room - 1) + '…' : l;
  const labels: string[] = [];
  for (const edge of node.referrers) {
    if (edge.type === 'weak' || edge.type === 'shortcut') continue;
    const from = edge.fromNode;
    // Snapshot parsers can leave a node's name unset; never let that throw.
    const fromName = from.name ?? '';
    const name = String(edge.name_or_index);
    let label: string | null = null;
    if (edge.type === 'property' && !/^\d+$/.test(name)) {
      label = `${fromName || '(anonymous)'}.${name}`;
    } else if (edge.type === 'context') {
      label = `closure var ${name}`;
    } else if (
      edge.type === 'internal' &&
      name === 'context' &&
      from.type === 'closure'
    ) {
      label = `closure ${fromName || '(anonymous)'}`;
    } else if (edge.type === 'internal' && name === 'source') {
      // A script's source text: the file name is what the reader can act on.
      label = `source of ${fromName.split(/[\\/]/).pop() || 'script'}`;
    }
    if (label == null) continue;
    if (dom != null && from.id === dom.id) return cut(label, maxLen);
    if (!labels.includes(label)) labels.push(label);
  }
  if (labels.length > 0) {
    const more = labels.length > 1 ? ` (+${labels.length - 1})` : '';
    return cut(labels[0], maxLen - more.length) + more;
  }
  return cut(nearestNamedOwner(node, {maxHops: 4})?.label ?? '-', maxLen);
}

/**
 * V8 emits a WeakMap entry as one synthetic edge on the backing table:
 *
 *   `26 / part of key (Foo @644221) -> value (Bar @644219) pair in WeakMap (table @3212981)`
 *
 * A retainer path that ENDS on such an edge proves nothing. The WeakMap holds
 * the value only for as long as something else holds the KEY, and V8 collects
 * value→key cycles, so "retained by a WeakMap" is not a reason an object is
 * alive — the reason is whatever retains the key. Acting on the path as printed
 * produces a fix for a leak that is not there.
 */
const EPHEMERON_EDGE_RE =
  /part of key \(([^@()]*)@(\d+)\)\s*->\s*value \(([^@()]*)@(\d+)\) pair in WeakMap/;

export interface EphemeronEdge {
  keyName: string;
  keyId: number;
  valueName: string;
  valueId: number;
}

/** Parse a WeakMap ephemeron edge name, or `null` if it is an ordinary edge. */
export function parseEphemeronEdge(
  edgeName: string | undefined | null,
): EphemeronEdge | null {
  if (edgeName == null) return null;
  const m = EPHEMERON_EDGE_RE.exec(edgeName);
  if (!m) return null;
  return {
    keyName: m[1].trim(),
    keyId: Number(m[2]),
    valueName: m[3].trim(),
    valueId: Number(m[4]),
  };
}

/**
 * The caveat to print when a path traverses an ephemeron edge. `atTarget` marks
 * the case where it is the LAST hop, which is the one that invalidates the
 * conclusion outright rather than merely complicating it.
 */
export function ephemeronCaveat(eph: EphemeronEdge, atTarget: boolean): string {
  return (
    `⚠ **This path crosses a WeakMap key→value pair${atTarget ? ' as its FINAL hop' : ''}, so it does not explain retention.** ` +
    `A WeakMap holds \`${eph.valueName || 'the value'}\` only while something else holds the KEY ` +
    `\`${eph.keyName || 'key'}\` @${eph.keyId}, and V8 collects value→key cycles — so "retained by a WeakMap" is never the reason an object is alive. ` +
    `Re-trace from the key to find the real retainer: \`memlab_retainer_trace({node_id: ${eph.keyId}})\`.` +
    (atTarget
      ? ' Until you do, treat this object as UNEXPLAINED, not as a confirmed leak.'
      : '')
  );
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'N/A';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

/**
 * A one-line, length-capped rendering of a name that may be arbitrary content.
 *
 * For a `string`-typed node the class NAME is the string's value, so anything
 * that interpolates a class name into output is interpolating unbounded
 * payload. Measured: `memlab_leak_report` produced a 42,682,152-byte file on
 * one round against a 6,440-byte median, from a handful of multi-megabyte
 * string names reaching the un-truncated parts of the report.
 *
 * Whitespace is collapsed first, and that matters as much as the length: an
 * embedded newline breaks out of the markdown cell or bullet it sits in. The
 * omitted length is reported so a clipped name is never mistaken for a short
 * one.
 *
 * `defaultLen` is the calling tool's column default, and a session
 * `max_name_length` replaces it. A width the user asked for in this call, or a
 * hard cap that must not shrink, goes through `clampLabelTo` instead.
 */
export function clampLabel(name: string, defaultLen?: number): string {
  return clampLabelTo(
    name,
    getSessionConfig().maxNameLength ?? defaultLen ?? 120,
  );
}

/** Cut tool output at `max` characters and say that it was cut, and at what size. */
export function truncateOutput(str: string, max: number): string {
  if (str.length <= max) return str;
  return (
    str.slice(0, max) +
    `\n... [truncated, output exceeded ${Math.round(max / 1024)}KB]`
  );
}

/** Keep a value on one markdown table row: no line breaks, no `|`. */
export function sanitizeForTable(s: string): string {
  return s.replace(/[\n\r\t]/g, ' ').replace(/\|/g, '¦');
}

/** Escape every RegExp metacharacter in `s`, so it matches only itself. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A one-cell preview of a node: the start of a string's value (up to
 * `maxChars`), or the names of an object's first `maxProps` properties and
 * elements.
 */
export function getContentPreview(
  node: IHeapNode,
  maxChars: number,
  maxProps: number,
): string {
  if (node.isString) {
    const strNode = node.toStringNode();
    if (strNode) {
      const val = strNode.stringValue;
      const preview =
        val.length > maxChars ? val.slice(0, maxChars) + '…' : val;
      return sanitizeForTable(preview);
    }
  }
  const props: string[] = [];
  for (const edge of node.references) {
    if (
      edge.type === 'property' ||
      edge.type === 'element' ||
      edge.type === 'shortcut'
    ) {
      props.push(String(edge.name_or_index));
      if (props.length >= maxProps) break;
    }
  }
  if (props.length > 0) {
    const more = node.edge_count > props.length ? ', …' : '';
    return `{${props.join(', ')}${more}}`;
  }
  return '';
}

/** `clampLabel` at exactly `maxLen`, ignoring the session width. */
export function clampLabelTo(name: string, maxLen: number): string {
  const flat = name.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 1)}… (+${formatNumber(
    flat.length - maxLen + 1,
  )} chars)`;
}

/**
 * Last-resort size cap on an assembled report.
 *
 * Every individual field is clamped at the point of formatting; this is the
 * backstop for the field nobody clamped yet. Cut on a LINE boundary — a
 * markdown table sliced mid-row renders as garbage — and say what was dropped,
 * because a silently short report reads as a complete one.
 */
export function capReportSize(text: string, maxBytes = 512 * 1024): string {
  const total = Buffer.byteLength(text, 'utf8');
  if (total <= maxBytes) return text;
  const lines = text.split('\n');
  const footerFor = (omitted: number) =>
    `\n\n… TRUNCATED — the report was ${formatBytes(
      total,
    )}, over the ${formatBytes(maxBytes)} cap; ${formatNumber(
      omitted,
    )} line(s) omitted. This is a formatting backstop, not a data limit: a report this large almost always means an un-clamped name field carrying a multi-megabyte string value. Narrow with \`limit\`, or report it.`;
  // The footer is part of the output, so it comes out of the same budget — a
  // cap that the notice announcing the cap pushes you over is not a cap. The
  // count in it is not known until the loop ends, so the allowance uses the
  // widest it could be (every line omitted) and the real one is rendered
  // after.
  const reserve = Buffer.byteLength(footerFor(lines.length), 'utf8');
  const budget = Math.max(0, maxBytes - reserve);
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = Buffer.byteLength(line, 'utf8') + 1;
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  // A report whose FIRST line is already over budget — one un-clamped name
  // field carrying a megabyte string value, which is the case this whole
  // function exists for — would otherwise keep nothing and return a bare
  // footer. The reader then cannot see what the report was even about. Keep
  // a prefix of it instead, cut on a character boundary so the output is
  // still valid UTF-8.
  if (kept.length === 0 && lines.length > 0) {
    // Less the ellipsis it is about to carry. Slicing to the full budget and
    // then appending three more bytes puts the result over the cap this
    // function exists to enforce.
    const head = Buffer.from(lines[0], 'utf8').subarray(
      0,
      Math.max(0, budget - Buffer.byteLength('…', 'utf8')),
    );
    // A cut landing mid-character decodes to U+FFFD, which is both visible
    // noise and three bytes wide where the truncated one was fewer.
    kept.push(
      new TextDecoder('utf-8', {fatal: false})
        .decode(head)
        .replace(/\uFFFD$/, '') + '…',
    );
  }
  return kept.join('\n') + footerFor(lines.length - kept.length);
}

/**
 * Clip one column of table rows to `max` characters and return the full values
 * of the clipped cells as footnote lines. A string's class name IS its content,
 * so one long string row (a serialized record, a chat stanza) widened every
 * row of the table to hundreds of characters.
 */
export function clipTableColumn(
  rows: string[][],
  col = 0,
  max = 40,
): {rows: string[][]; footnotes: string[]} {
  // Every clipped cell gets a footnote, keyed by its row number: two names
  // sharing their first characters clip to the same text, so the clipped
  // text alone could not tell them apart.
  const footnotes: string[] = [];
  const clipped = rows.map((r, i) => {
    const cell = r[col];
    if (cell == null || cell.length <= max) return r;
    // The footnote carries the full value: a session width must not clip it.
    footnotes.push(`- row ${i + 1}: ${clampLabelTo(cell, 300)}`);
    const copy = [...r];
    copy[col] = `${cell.slice(0, max - 1)}…`;
    return copy;
  });
  return {rows: clipped, footnotes};
}

function csvCell(cell: string): string {
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/**
 * A table as compact CSV in a fenced block: no padding, no separator row.
 * Markdown pads every cell to its column width, which on a 50-row ranking of
 * long names is most of the tokens.
 */
function csvTable(headers: string[], rows: string[][]): string {
  const lines = [
    headers.map(csvCell).join(','),
    // One field per header, as the markdown table has, even for a short row.
    ...rows.map(r => headers.map((_, i) => csvCell(r[i] ?? '')).join(',')),
  ];
  // A quoted cell can span lines, and a line of backticks inside it would
  // close a ``` fence; a fence longer than any backtick run cannot be closed.
  let longest = 0;
  for (const run of lines.join('\n').match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [`${fence}csv`, ...lines, fence].join('\n');
}

export function markdownTable(
  headers: string[],
  rows: string[][],
  alignRight?: Set<number>,
): string {
  if (getSessionConfig().tableFormat === 'csv') return csvTable(headers, rows);
  if (getSessionConfig().terse) {
    return compactMarkdownTable(headers, rows, alignRight);
  }
  // Compute column widths
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map(r => (r[i] ?? '').length)),
  );

  const pad = (s: string, w: number, right?: boolean) =>
    right ? s.padStart(w) : s.padEnd(w);

  const headerLine =
    '| ' +
    headers.map((h, i) => pad(h, widths[i], alignRight?.has(i))).join(' | ') +
    ' |';
  const separatorLine =
    '|' +
    widths
      .map((w, i) =>
        alignRight?.has(i) ? '-'.repeat(w + 1) + ':' : '-'.repeat(w + 2),
      )
      .map(s => (s.length < 3 ? s + '-' : s))
      .join('|') +
    '|';
  const dataLines = rows.map(
    row =>
      '| ' +
      row
        .map((cell, i) => pad(cell, widths[i], alignRight?.has(i)))
        .join(' | ') +
      ' |',
  );

  return [headerLine, separatorLine, ...dataLines].join('\n');
}

export function formatNodeInline(
  id: number,
  name: string,
  type: string,
  selfSize?: number,
): string {
  const displayName =
    selfSize != null ? truncateNodeName(name, type, selfSize, 80) : name;
  return `@${id} ${displayName} (${type})`;
}

/**
 * One step of a retainer path, root-first. `edgeName` is the name of the edge
 * that points INTO this node from its retainer (i.e. parent → this node, the
 * property / element / context slot through which the parent holds this node).
 * The GC root (first step) has no incoming edge. `collapsedBefore` records how
 * many uninteresting internal nodes were elided immediately above this node.
 */
export interface RetainerTreeStep {
  id: number;
  /** On the first step: what to call it instead of "GC root". */
  rootLabel?: string;
  name: string;
  type: string;
  retainedSize?: number;
  selfSize?: number;
  edgeName?: string;
  /** `[weak]` / `[ephemeron key=@id]`, printed after the (clipped) edge name. */
  edgeTag?: string;
  collapsedBefore?: number;
  // Overrides the default "… N internal node(s) …" elision note. Used to label a
  // collapsed run of repeating async-continuation frames distinctly.
  collapsedNote?: string;
  // Set by `collapseRepeatedRuns`: this step stands in for N consecutive hops
  // through the same class (a linked list / intrusive chain), rendered as "×N".
  repeatCount?: number;
}

/**
 * Collapse runs of consecutive same-class hops in a retainer path into a single
 * step tagged with `repeatCount`.
 *
 * Linked structures (a React hook update queue's `pending → .next → .next → …`,
 * intrusive lists, promise chains) produce paths that are hundreds of identical
 * `Object → Object → Object` hops long. Rendering every hop costs thousands of
 * tokens and tells the reader nothing the count doesn't: the interesting part is
 * the chain's head, its length, and where it attaches. This keeps the first hop
 * of each run (so the edge into the run is preserved) and folds the rest.
 *
 * Only runs of at least `minRun` are collapsed, so ordinary short paths render
 * exactly as before.
 */
export function collapseRepeatedRuns(
  steps: RetainerTreeStep[],
  minRun = 3,
): RetainerTreeStep[] {
  if (steps.length < minRun) return steps;
  const key = (s: RetainerTreeStep) => `${s.type}::${s.name}`;
  const out: RetainerTreeStep[] = [];
  // The final step is the node the caller asked about. Never fold it into a
  // run, or the trace stops showing the object under investigation and the
  // "← retained object" marker lands on a summarised run instead.
  const foldLimit = steps.length - 1;
  let i = 0;
  while (i < foldLimit) {
    let j = i + 1;
    while (j < foldLimit && key(steps[j]) === key(steps[i])) j++;
    const run = j - i;
    if (run >= minRun) {
      // Keep the first hop (carries the edge into the run) and the last hop's
      // identity is the same class, so one step with a count is lossless enough.
      out.push({...steps[i], repeatCount: run});
    } else {
      for (let k = i; k < j; k++) out.push(steps[k]);
    }
    i = j;
  }
  out.push(steps[foldLimit]);
  return out;
}

/**
 * Fold a REPEATING multi-hop pattern into one copy plus a count.
 *
 * `collapseRepeatedRuns` folds `A → A → A`. A scope chain alternates —
 * `closure → context → closure → context`, or a four-hop cycle through two
 * compiler temporaries — so no two consecutive hops are alike and a
 * 1,739-hop path was printed hop by hop, 190 KB of output. This keeps the
 * first period, then notes the elided repeats on the hop after the run, which
 * is the first hop OUTSIDE the chain: usually the holder a fix acts on.
 */
export function collapsePeriodicRuns(
  steps: RetainerTreeStep[],
  maxPeriod = 6,
  minRepeats = 3,
): RetainerTreeStep[] {
  // The note is written onto the hop after a run; never onto the caller's.
  steps = [...steps];
  const key = (s: RetainerTreeStep) =>
    `${s.type}::${s.name}::${s.edgeName ?? ''}`;
  const out: RetainerTreeStep[] = [];
  const foldLimit = steps.length - 1;
  let i = 0;
  while (i < foldLimit) {
    let best: {period: number; repeats: number} | null = null;
    for (let p = 2; p <= maxPeriod && i + p * minRepeats <= foldLimit; p++) {
      let repeats = 1;
      while (i + (repeats + 1) * p <= foldLimit) {
        let same = true;
        for (let k = 0; k < p && same; k++) {
          same = key(steps[i + k]) === key(steps[i + repeats * p + k]);
        }
        if (!same) break;
        repeats++;
      }
      if (
        repeats >= minRepeats &&
        (best == null || repeats * p > best.repeats * best.period)
      ) {
        best = {period: p, repeats};
      }
    }
    if (best == null) {
      out.push(steps[i]);
      i++;
      continue;
    }
    const {period, repeats} = best;
    out.push(...steps.slice(i, i + period));
    const end = i + period * repeats;
    const elided = steps
      .slice(i + period, end)
      .reduce((n, s) => n + 1 + (s.collapsedBefore ?? 0), 0);
    const pattern = steps
      .slice(i, i + period)
      .map(
        s =>
          `${s.name.length > 30 ? `${s.name.slice(0, 29)}…` : s.name}${s.edgeName != null ? ` .${s.edgeName}` : ''}`,
      )
      .join(' → ');
    const next = steps[end];
    const note = `${elided} hop(s): the ${period}-hop pattern [${pattern}] repeats ×${repeats} in all`;
    steps[end] = {
      ...next,
      collapsedBefore: (next.collapsedBefore ?? 0) + elided,
      collapsedNote:
        next.collapsedNote != null ? `${note}; ${next.collapsedNote}` : note,
    };
    i = end;
  }
  out.push(steps[foldLimit]);
  return out;
}

/**
 * Keep the first `head` and last `tail` steps of a long path and elide the
 * middle, counting what was cut. A path still this long after folding has no
 * repeating structure left to compress.
 */
export function capPathMiddle(
  steps: RetainerTreeStep[],
  head = 20,
  tail = 20,
): RetainerTreeStep[] {
  if (steps.length <= head + tail + 1) return steps;
  const cut = steps.slice(head, steps.length - tail);
  const elided = cut.reduce(
    (n, s) => n + (s.repeatCount ?? 1) + (s.collapsedBefore ?? 0),
    0,
  );
  const first = steps[steps.length - tail];
  return [
    ...steps.slice(0, head),
    {
      ...first,
      collapsedBefore: (first.collapsedBefore ?? 0) + elided,
      collapsedNote: `${elided} hop(s) elided (pass \`expand: true\` for all)`,
    },
    ...steps.slice(steps.length - tail + 1),
  ];
}

/**
 * Collapse runs of an identical rendered label, for formatters that have already
 * reduced each hop to a string. Mirrors `collapseRepeatedRuns` for chain-style
 * (`A → B → C`) renderers.
 */
export function collapseRepeatedLabels(labels: string[], minRun = 3): string[] {
  if (labels.length < minRun) return labels;
  const out: string[] = [];
  // Mirror collapseRepeatedRuns: the last label is the target, keep it intact.
  const foldLimit = labels.length - 1;
  let i = 0;
  while (i < foldLimit) {
    let j = i + 1;
    while (j < foldLimit && labels[j] === labels[i]) j++;
    const run = j - i;
    out.push(run >= minRun ? `${labels[i]} ×${run}` : labels[i]);
    for (let k = i + 1; k < j && run < minRun; k++) out.push(labels[k]);
    i = j;
  }
  out.push(labels[foldLimit]);
  return out;
}

/**
 * One-line note describing what a tool's thresholds excluded from its own
 * output. Printing this everywhere a default threshold exists prevents the
 * failure mode where a tool reports "0" or "none found" and the reader takes it
 * as "there is nothing there", when in fact everything interesting was below the
 * cutoff. (A `dev_artifacts` run reporting `0 B` dev-only — because every
 * console-retained string was under the 512 KB default — nearly landed a
 * measurement artifact in a diff as a production leak.)
 */
export function describeSkipped(
  examined: number,
  skipped: number,
  thresholdLabel: string,
): string {
  if (skipped <= 0) {
    return `_Examined all ${formatNumber(examined)} candidates; no ${thresholdLabel} filter excluded anything._`;
  }
  return `_Examined ${formatNumber(examined)} candidates; **${formatNumber(skipped)} were skipped by ${thresholdLabel}** and are NOT reflected in the rows above. Lower it if you expect something smaller._`;
}

/** Characters one edge name may take on a printed retainer path. */
export const EDGE_NAME_MAX = 40;

/**
 * One edge name clipped for a path line. A string-keyed map entry or a
 * WeakMap pair is named by hundreds of characters, repeated on every path
 * through it. The middle goes: a URL or cache key shares its start with its
 * siblings and differs at its end, and a WeakMap pair names its table last.
 */
export function capEdgeName(name: string, max = EDGE_NAME_MAX): string {
  if (name.length <= max) return name;
  const tail = Math.floor((max - 1) / 2);
  return `${name.slice(0, max - 1 - tail)}…${name.slice(-tail)}`;
}

function formatEdgeLabel(name: string, tag?: string): string {
  const trimmed = capEdgeName(name);
  const suffix = tag ? ` ${tag}` : '';
  if (/^\d+$/.test(trimmed)) return `[${trimmed}]${suffix}`; // array / element index
  if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) return `.${trimmed}${suffix}`; // property
  return trimmed + suffix; // synthetic edge (e.g. "[entry]", "<symbol>")
}

function pathNodeInline(s: RetainerTreeStep): string {
  const name =
    s.selfSize != null ? pathNodeName(s.name, s.type, s.selfSize) : s.name;
  return `@${s.id} ${name} (${s.type})`;
}

function retainerMarker(
  i: number,
  len: number,
  rootLabel: string | undefined,
): string {
  if (i === 0) return `   ← ${rootLabel ?? 'GC root'}`;
  if (i === len - 1) return '   ← retained object';
  return '';
}

/**
 * Deep-trace fallback: a flat "ladder" with a constant left margin. Each node
 * sits at column 0 and a `↓` connector line carries the edge label / elision
 * note between nodes. Reads top→down = "retains", same as the indented tree, but
 * the indentation never grows — so a 20-hop chain still fits an 80-column
 * terminal where the nested tree would push the leaf off the right edge.
 */
function formatRetainerLadder(
  steps: RetainerTreeStep[],
  showSizes: boolean,
): string {
  const lines: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (i > 0) {
      // The connector carries the elision note (if any) and the edge that the
      // parent holds this node through — always show the edge when we have it.
      const parts = ['  ↓'];
      if (s.collapsedBefore && s.collapsedBefore > 0) {
        parts.push(
          `… ${s.collapsedNote ?? `${s.collapsedBefore} internal node(s)`} …`,
        );
      }
      if (s.edgeName != null) {
        parts.push(formatEdgeLabel(s.edgeName, s.edgeTag));
      }
      lines.push(parts.join(' '));
    }
    const size =
      showSizes && s.retainedSize != null
        ? `  — ${formatBytes(s.retainedSize)}`
        : '';
    const nodeStr = pathNodeInline(s);
    const repeat =
      s.repeatCount && s.repeatCount > 1
        ? `  ×${s.repeatCount} (chain of identical hops)`
        : '';
    lines.push(
      `${nodeStr}${repeat}${size}${retainerMarker(i, steps.length, steps[0]?.rootLabel)}`,
    );
  }
  return lines.join('\n');
}

/**
 * Render a retainer path so it reads in a single, unambiguous direction: the GC
 * root is at the top, and **every node is retained by the one above it**. The
 * edge that connects a parent to its child is embedded in the connector
 * (`└─ .prop →` / `└─ [2] →`, ladder: `↓ .prop`), and sizes as `— <bytes>`.
 *
 * Shallow chains use a nested indented tree (one indent level = one hop).
 * **Deep chains automatically switch to a flat `↓` ladder** (controlled by
 * `maxTreeDepth`, default 8) so growing indentation never pushes the leaf node
 * off the right edge of a narrow terminal.
 *
 * This deliberately avoids the older inline style that mixed `←` (retained-by)
 * and `→` (references) arrows on the same line, which made the direction of a
 * trace genuinely hard to read in analysis output and diff summaries. Always
 * prefer this renderer when presenting a retainer chain to a human.
 */
export function formatRetainerTree(
  steps: RetainerTreeStep[],
  opts: {showSizes?: boolean; maxTreeDepth?: number} = {},
): string {
  const {showSizes = true, maxTreeDepth = 8} = opts;
  if (steps.length === 0) return '';
  // Past this depth the nested indentation gets too wide for a narrow terminal,
  // so fall back to the constant-margin ladder (user feedback).
  if (steps.length > maxTreeDepth) {
    return formatRetainerLadder(steps, showSizes);
  }
  const lines: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const isRoot = i === 0;
    const pad = isRoot ? '' : ' '.repeat(2 + 3 * (i - 1));
    if (s.collapsedBefore && s.collapsedBefore > 0) {
      lines.push(
        `${pad}└─ … ${s.collapsedNote ?? `${s.collapsedBefore} internal node(s)`} …`,
      );
    }
    // Embed the edge the parent holds this node through directly in the
    // connector (`└─ .prop →`, `└─ [2] →`) — it's the most actionable part of
    // the trace, and keeping it on the connector reads as "parent --edge--> child".
    const connector = isRoot
      ? ''
      : s.edgeName != null
        ? `└─ ${formatEdgeLabel(s.edgeName, s.edgeTag)} → `
        : '└─ ';
    const size =
      showSizes && s.retainedSize != null
        ? `  — ${formatBytes(s.retainedSize)}`
        : '';
    const nodeStr = pathNodeInline(s);
    const repeat =
      s.repeatCount && s.repeatCount > 1
        ? `  ×${s.repeatCount} (chain of identical hops)`
        : '';
    lines.push(
      `${pad}${connector}${nodeStr}${repeat}${size}${retainerMarker(i, steps.length, steps[0]?.rootLabel)}`,
    );
  }
  return lines.join('\n');
}

export function formatNodeSummaryTable(nodes: NodeSummary[]): string {
  // On a light load there is no dominator pass, so every `retainedSize` reads
  // 0. Printing "0 B" in a Retained Size column is a wrong answer wearing the
  // costume of a right one; say the number does not exist instead.
  const light = isLightSnapshot();
  const headers = ['ID', 'Name', 'Type', 'Self Size', 'Retained Size'];
  const rightCols = new Set([3, 4]);
  const rows = nodes.map(n => [
    `@${n.id}`,
    n.name,
    n.type,
    formatBytes(n.self_size),
    light ? 'n/a (light)' : formatBytes(n.retained_size),
  ]);
  return markdownTable(headers, rows, rightCols) + blinkLegend(rows.flat());
}

/**
 * Legend for elided C++ template arguments, emitted only when something in the
 * rendered output actually carries the marker — an unconditional legend is the
 * same token tax the abbreviation exists to remove.
 */
export function blinkLegend(rendered: Iterable<string>): string {
  for (const cell of rendered) {
    if (typeof cell === 'string' && cell.includes(BLINK_TEMPLATE_ELISION)) {
      return `\n\n_\`${BLINK_TEMPLATE_ELISION}\` = C++ template arguments elided; the outer type is what identifies the object. Use \`memlab_get_node\` for the full instantiated name._`;
    }
  }
  return '';
}

export function formatQueryNodesResult(
  result: QueryNodesResult,
  offset?: number,
  limit?: number,
): string {
  // The standard footer, when the caller pages: the next offset, and a
  // notice if the requested one was past the end.
  const footer = (shown: number): string => {
    if (offset == null || limit == null) return '';
    const start = Math.max(0, offset);
    if (shown === 0 && start > 0 && result.total_count > 0) {
      return `\n\n\`offset\` ${formatNumber(start)} is past the last of ${formatNumber(result.total_count)}; use a smaller offset.`;
    }
    if (shown === 0) return '';
    const end = start + shown;
    // A timed-out scan counted only what it reached: the total is a lower
    // bound, and there may be more past this page.
    if (result.timed_out) {
      return `\n\nShowing ${formatNumber(start + 1)}–${formatNumber(end)} of at least ${formatNumber(result.total_count)}. Next page: \`offset: ${end}\`.`;
    }
    const pages = Math.ceil(result.total_count / Math.max(1, limit));
    // As in `pageFooter`: a page number only on the page grid.
    const onGrid = start % Math.max(1, limit) === 0;
    return (
      `\n\nShowing ${formatNumber(start + 1)}–${formatNumber(end)} of ${formatNumber(result.total_count)}` +
      (pages > 1 && onGrid
        ? ` (page ${Math.floor(start / Math.max(1, limit)) + 1} of ${formatNumber(pages)})`
        : '') +
      '.' +
      (end < result.total_count ? ` Next page: \`offset: ${end}\`.` : '')
    );
  };
  const partial = result.timed_out
    ? '\n\n⚠ Scan hit its time budget and returned PARTIAL results (counts shown are a lower bound). Raise timeout_ms, add filters, or use an indexed tool — large browser heaps are slow to full-scan.'
    : '';
  const total =
    (result.timed_out ? 'at least ' : '') + formatNumber(result.total_count);
  if (result.nodes != null) {
    if (result.nodes.length === 0) {
      return `No matching nodes found (total: ${total})${partial}`;
    }
    const lines = [`Total: ${total} nodes\n`];
    lines.push(formatNodeSummaryTable(result.nodes));
    return lines.join('\n') + footer(result.nodes.length) + partial;
  }
  if (result.ids != null) {
    const lines = [
      `Total: ${total} | Showing ${formatNumber(result.ids.length)} (offset ${offset ?? 0})`,
    ];
    lines.push(`IDs: ${result.ids.join(', ')}`);
    return lines.join('\n') + footer(result.ids.length) + partial;
  }
  return `Total matching nodes: ${total}${partial}`;
}

/**
 * Build a name filter from a caller-supplied pattern.
 *
 * Interpreted as a case-insensitive regular expression, falling back to a plain
 * case-insensitive substring test when the pattern is not valid regex — so a
 * literal like `blink::UndoStep` works without escaping and a real pattern
 * still works. An empty/absent pattern matches everything.
 *
 * Why this exists: answering "is `blink::UndoStep` present?" previously meant
 * `class_histogram({node_type: "native", limit: 200})` and reading ~4 KB of
 * table for one row. Filtering at the source is the difference between a
 * yes/no answer and a page of output.
 */
export function makeNamePatternTest(
  pattern: string | undefined,
): (name: string) => boolean {
  if (pattern == null || pattern.length === 0) return () => true;
  try {
    const re = new RegExp(pattern, 'i');
    return (name: string) => re.test(name);
  } catch {
    const needle = pattern.toLowerCase();
    return (name: string) => name.toLowerCase().includes(needle);
  }
}

/** `Browser`, `Browser worker: <title>`, `Node.js` or `Unknown`. */
export function envLabelOf(
  meta: {env: string; realm?: string | null} | null | undefined,
): string {
  if (meta == null) return 'Unknown';
  if (meta.env === 'browser') {
    if (meta.realm != null && meta.realm !== '') {
      // Split on the FIRST separator only: a title may contain ': ' itself.
      const cut = meta.realm.indexOf(': ');
      const kind = cut < 0 ? meta.realm : meta.realm.slice(0, cut);
      const title = cut < 0 ? '' : meta.realm.slice(cut + 2);
      const prefix =
        kind === 'dedicated worker' ? 'Browser worker' : `Browser ${kind}`;
      return title ? `${prefix}: ${title}` : prefix;
    }
    return 'Browser';
  }
  return meta.env === 'node' ? 'Node.js' : 'Unknown';
}

export function snapshotHeader(): string {
  const meta = getSnapshotMetadata();
  if (!meta) return '';
  return `> Snapshot: ${meta.fileName} (${formatBytes(meta.totalSize)}, ${formatNumber(meta.nodeCount)} nodes, ${envLabelOf(meta)})`;
}

/**
 * The header for a tool that read snapshots given as PATHS.
 *
 * `snapshotHeader()` can only ever describe the RESIDENT snapshot, because that
 * is the only one the session knows about. For a path-taking tool that is the
 * wrong file by construction whenever the caller has something else loaded —
 * and these tools restore the caller's active snapshot before they build their
 * result (see `withSnapshotAt`), so by the time the header is rendered the
 * snapshot it names is never the one that was measured.
 *
 * Measured across a 12-round investigation: every path-based call printed a
 * header naming a capture from an earlier round. A ladder result labelled with
 * another round's rung is a cross-round misattribution hazard in exactly the
 * workflow these tools exist for, so name what was actually read.
 */
export function pathsHeader(labels: readonly string[]): string {
  const seen = labels.filter(l => l.length > 0);
  if (seen.length === 0) return '';
  if (seen.length === 1) return `> Snapshot: ${seen[0]}`;
  if (seen.length === 2) return `> Snapshots: ${seen[0]} → ${seen[1]}`;
  return `> Snapshots: ${seen.length} rungs, ${seen[0]} … ${seen[seen.length - 1]}`;
}

export function textResult(text: string) {
  return {content: [{type: 'text' as const, text}]};
}

/**
 * @param headerOverride Pass `pathsHeader([...])` when the tool read snapshots
 * by PATH rather than operating on the resident one. Passing `null` suppresses
 * the header entirely. Omitting it keeps the session-header behaviour, which is
 * correct only for tools that genuinely act on the active snapshot.
 */
export function toolResult(text: string, headerOverride?: string | null) {
  // A call that loaded rungs by path is described by those files, not by the
  // resident snapshot (see read-scope.ts). Not subject to `quietHeader`: which
  // files a call read is per-call provenance, not a repeated session header.
  const read = snapshotsReadInScope();
  const header =
    headerOverride !== undefined
      ? (headerOverride ?? '')
      : read.length > 0
        ? pathsHeader(read)
        : activeSnapshotUsedInScope() && shouldEmitHeader()
          ? snapshotHeader()
          : '';
  const notice = takeActiveNotice();
  const body = [notice, memoryPressureNotice(), header, text]
    .filter(Boolean)
    .join('\n\n');
  return {content: [{type: 'text' as const, text: body}]};
}

/**
 * After this many suggestion trailers in one server process, the rest are
 * suppressed automatically.
 *
 * The trailer is genuinely useful the first time and pure cost thereafter: it
 * is the same text on every call, and a long investigation makes dozens of
 * calls. `suppressSuggestions` already existed but has to be set deliberately,
 * which means it is set — if at all — only after the tokens have been spent.
 * Auto-suppressing keeps the onboarding value and drops the repetition without
 * anyone having to notice.
 */
const SUGGESTION_TRAILER_BUDGET = 12;
let suggestionTrailersEmitted = 0;

/**
 * How many trailers ONE tool may emit before it repeats itself.
 *
 * A tool's trailer is the same text every time that tool runs, so its second
 * printing is already pure cost. One is the whole value.
 */
const PER_TOOL_TRAILER_BUDGET = 1;
const perToolTrailersEmitted = new Map<string, number>();

/**
 * Whether tools should omit "Suggested next steps" / "How to fix" trailers.
 *
 * Honors the session-level `suppressSuggestions` config, and self-suppresses on
 * two budgets at once.
 *
 * The two budgets exist because a single global one spends itself on whichever
 * tool happens to run first. With a global budget of 5, five `class_histogram`
 * calls at the start of a session exhausted it, and every tool reached later —
 * with a DIFFERENT and still-unread trailer — was silently suppressed. The
 * budget was capping repetition of the useful text rather than of the
 * boilerplate.
 *
 * So the per-tool budget carries the onboarding value (each distinct tool gets
 * to say its piece once) and the global ceiling bounds the total, since a
 * per-tool budget alone would scale with the ~100 registered tools and be worse
 * than what it replaced.
 *
 * NOTE: this both reads and ADVANCES the budgets, so call it once per decision.
 * Pass `toolKey` — without it the caller falls back to the global budget only,
 * which is the pre-existing behaviour and gets no per-tool allowance.
 */
export function suggestionsSuppressed(toolKey?: string): boolean {
  const cfg = getSessionConfig();
  if (cfg.suppressSuggestions || cfg.terse) return true;
  if (!scaffoldOn('pointers')) return true;
  if (suggestionTrailersEmitted >= SUGGESTION_TRAILER_BUDGET) return true;
  if (toolKey != null) {
    const emitted = perToolTrailersEmitted.get(toolKey) ?? 0;
    if (emitted >= PER_TOOL_TRAILER_BUDGET) return true;
    perToolTrailersEmitted.set(toolKey, emitted + 1);
  }
  suggestionTrailersEmitted++;
  return false;
}

/** Test seam; also reset when the session config is changed explicitly. */
export function resetSuggestionBudget(): void {
  suggestionTrailersEmitted = 0;
  perToolTrailersEmitted.clear();
}

export function errorResult(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    content: [{type: 'text' as const, text: `Error: ${msg}`}],
    isError: true,
  };
}

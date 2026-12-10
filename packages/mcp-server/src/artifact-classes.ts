/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall memory_lab
 */

import {boundedBuffer} from './bounded-buffers.js';

/**
 * Registry of heap classes whose growth is a MEASUREMENT artifact rather than an
 * application leak.
 *
 * Motivation: across a six-round leak hunt, every single class reported at the
 * top of `sequence_analysis` as "↑ every step (LEAK signal)" belonged to one of
 * the families below — CDP inspector bookkeeping, V8 JIT warmup, or captured
 * error stacks. None was ever a leak. An agent that does not already know this
 * list reads the label and reports a false leak, which is exactly what happened
 * repeatedly before the families were catalogued.
 *
 * These are deliberately matched on CLASS NAME only. Name matching cannot prove
 * that a given instance is an artifact, so the classification is used to
 * annotate and down-rank rows — never to hide them outright (callers can always
 * pass `include_artifacts: true`). Anything that is genuinely ambiguous is left
 * unclassified on purpose: a false "this is an artifact" is far more damaging
 * than a false "this might be a leak".
 */

export type ArtifactKind =
  | 'warmup'
  | 'ax'
  | 'cdp-network'
  | 'cdp-perf'
  | 'cdp-console'
  | 'stack-capture'
  | 'perf-buffer';

/**
 * V8 internal structures emitted while JIT-compiling and warming up code paths.
 * Exercising NEW interactions during a hunt compiles new functions, so this
 * whole family climbs "every step" without being an app leak.
 *
 * Note what is deliberately NOT here: `PropertyArray`, `DescriptorArray`,
 * `(object elements)`, `(object properties)`, `Context`. Those grow with real
 * application objects and suppressing them would hide genuine leaks.
 */
const WARMUP_CLASS_NAMES: ReadonlySet<string> = new Set([
  'InstructionStream',
  'Code',
  'CodeDataContainer',
  'CodeWrapper',
  'BytecodeArray',
  'BytecodeWrapper',
  'FeedbackVector',
  'FeedbackMetadata',
  'FeedbackCell',
  'ClosureFeedbackCellArray',
  'ScopeInfo',
  'SharedFunctionInfo',
  'SharedFunctionInfoWrapper',
  'UncompiledDataWithoutPreparseData',
  'UncompiledDataWithPreparseData',
  'InterpreterData',
  'TrustedByteArray',
  'ProtectedFixedArray',
  'TrustedWeakFixedArray',
  'WeakArrayList',
  'LoadHandler',
  'StoreHandler',
  'AllocationSite',
  'ConstantPool',
  '(constant pool)',
  'ObjectBoilerplateDescription',
]);

/**
 * Blink accessibility caches, materialized by CDP-driven automation.
 */
const AX_NAME_RE =
  /AXObjectCache|AXNodeObject|AXDirtyObject|AXComputedObject|blink::AX/;

/**
 * The attached inspector's network log. Every request the page makes while CDP
 * is attached is retained by `blink::InspectorNetworkAgent` for the lifetime of
 * the session, so on a dev build that polls (hot reload, long-poll transports)
 * this climbs forever. Retained by the DevToolsSession, not by the app.
 */
const CDP_NETWORK_NAME_RE =
  /NetworkResourcesData|XHRReplayData|InspectorNetworkAgent|PerformanceResourceTiming|^URI$/;

/**
 * The inspector's performance timeline. Long-task/layout-shift/script-timing
 * entries accumulate only because something is observing them.
 */
const CDP_PERF_NAME_RE =
  /PerformanceLongTaskTiming|PerformanceLongAnimationFrameTiming|PerformanceScriptTiming|TaskAttributionTiming|ScriptTimingInfo|^LayoutShift$|LayoutShiftAttribution/;

/**
 * Console message storage held by the inspector. Distinct from
 * `dev_artifacts`' console detection, which works on retainer edges: this
 * catches the native message objects by class name.
 */
const CDP_CONSOLE_NAME_RE = /ConsoleMessage/;

/**
 * Captured error stacks. `StackFrameInfo` / `ErrorStackData` balloon when
 * something constructs `Error`s at high frequency — most often React's DEV-only
 * `_debugStack` owner stacks (see the `reactDebugStack` detector in
 * `dev-artifacts`), or dev-build logging that captures a stack per record.
 *
 * Flagged as `stack-capture` rather than asserted dev-only: a production build
 * can legitimately grow these, so the annotation points at the likely cause
 * instead of dismissing the row.
 */
const STACK_CAPTURE_NAME_RE = /StackFrameInfo|ErrorStackData/;

const KIND_LABEL: Record<ArtifactKind, string> = {
  warmup: '⚙ JIT/compile warmup (not a leak)',
  ax: '♿ a11y/CDP cache (automation artifact)',
  'cdp-network': '🔌 CDP network-inspector retention (artifact)',
  'cdp-perf': '🔌 CDP performance-timeline retention (artifact)',
  'cdp-console': '🔌 CDP console retention (artifact)',
  'stack-capture': '🧵 captured Error stacks (often React DEV _debugStack)',
  'perf-buffer': '⏱ browser performance buffer under its cap (bounded)',
};

const KIND_NOTE: Record<ArtifactKind, string> = {
  warmup:
    '⚙️ V8 **compilation-warmup** structures (`Code`, `BytecodeArray`, `FeedbackVector`, `ScopeInfo`, `InstructionStream`, …) are growing. Exercising new code paths during a hunt JIT-compiles them, so they climb every step without being an app leak.',
  ax: '♿ Blink **accessibility caches** (`AXObjectCacheImpl` / `AXNodeObject` / `AXDirtyObject`) are growing. These are inflated by CDP-driven automation building the a11y tree, and they co-retain detached DOM, so retainer traces can route through them and mislead.',
  'cdp-network':
    '🔌 The attached inspector is retaining the **network log** (`blink::NetworkResourcesData` / `XHRReplayData` / `PerformanceResourceTiming`). Every request made while CDP is attached is held by `blink::DevToolsSession → InspectorNetworkAgent` for the session, so a dev build that polls (hot reload, long-poll transports) grows this forever. Not app memory.',
  'cdp-perf':
    '🔌 The attached inspector is retaining the **performance timeline** (long-task / layout-shift / script-timing entries). These accumulate because something is observing them, not because the app leaks.',
  'cdp-console':
    '🔌 The attached inspector is retaining **console messages**. Cross-check with `memlab_dev_artifacts`, which also detects console retention by retainer edge.',
  'stack-capture':
    '🧵 **Captured Error stacks** (`StackFrameInfo` / `ErrorStackData`) are growing. The usual cause is React DEV `_debugStack` owner stacks or dev-build logging that captures a stack per record — both dev-build-only. `memlab_dev_artifacts` reports the `React DEV owner stack` category when that is the source.',
  'perf-buffer':
    "⏱ The browser's **performance-timeline buffers** (`PerformanceEventTiming`, `LayoutShift` with its `LayoutShiftAttribution` → `DOMRectReadOnly` sources, `LargestContentfulPaint`) are filling. Each document keeps at most a fixed number of entries (150 event timings, 150 layout shifts), so growth that stops at the cap is the buffer filling, not a leak. A count past the cap means something else holds the entries, and the row is then not labelled.",
};

export function artifactLabel(kind: ArtifactKind): string {
  return KIND_LABEL[kind];
}

export function artifactNote(kind: ArtifactKind): string {
  return KIND_NOTE[kind];
}

/**
 * Where a non-production string came from. Both kinds are equally unshippable,
 * but they call for different follow-up: `harness` means re-run without the
 * bridge attached to measure the app cleanly, `dev-build` means measure a
 * production build.
 */
export type NonProductionStringKind = 'harness' | 'dev-build';

/**
 * Content signatures of strings that do NOT ship: the CDP-driven bridge the
 * agent injects to observe the page (browser MCP plugin, browser-tools
 * extension, Puppeteer helpers), and DEV-build-only framework machinery.
 *
 * Why this needs its own classifier, separate from `classifyArtifact`: these are
 * matched on string CONTENT, not on a class name, and they are not reachable
 * from a dev *global*, so neither the class-name registry above nor
 * `dev_artifacts`' root scan sees them.
 *
 * Why it matters: on a measured WA Web round the injected bridge bundle appeared
 * as 64 copies of one 235.6 KB string — 14.7 MB total, the single largest entry
 * in `duplicated_strings` and the single largest "opportunity" in
 * `intern_opportunities`. Interning it would save the application nothing,
 * because none of it ships. Reporting it as a win is worse than not reporting it
 * at all: it sends a fix author after the test rig. The React DEV entries below
 * were the same story a round later: 4,529 `_debugStack` Error stacks, 3.0 MB,
 * none of which exist in a production build.
 *
 * Every pattern here has to be specific enough that application source cannot
 * match it — a false "this doesn't ship" hides a real win, which is the more
 * expensive direction to be wrong in for THIS classifier (the opposite of
 * `classifyArtifact`, where a false artifact hides a real leak).
 */
const NON_PRODUCTION_STRING_SIGNATURES: ReadonlyArray<{
  re: RegExp;
  kind: NonProductionStringKind;
  what: string;
}> = [
  {
    // The UMD/CommonJS prologue every bundled bridge is wrapped in. Anchored at
    // the start and required to reach `commonjsGlobal` within the prologue, so
    // ordinary application source strings do not match.
    re: /^\(function\s*\(exports\)\s*\{[\s\S]{0,400}commonjsGlobal/,
    kind: 'harness',
    what: 'injected CommonJS bundle (automation/devtools bridge)',
  },
  {
    re: /^\s*at (?:Object\.)?__PUPPETEER|puppeteer_evaluation_script/,
    kind: 'harness',
    what: 'Puppeteer evaluation frame',
  },
  {
    // react-dom DEV names the frames it inserts into owner stacks
    // `react-stack-top-frame` / `react-stack-bottom-frame`, in hyphenated and
    // underscored spellings depending on the build. BOTH ends must be matched:
    // measured on one 2.5M-node capture, `react-stack-top-frame` appears 56
    // times and `react_stack_bottom_frame` twice, so a bottom-only pattern
    // misses the dominant form and classifies most DEV owner stacks as
    // production. The hyphenated spelling cannot be a JS identifier, so it only
    // ever appears inside a captured stack string.
    re: /react[-_]stack[-_](?:top|bottom)[-_]frame/,
    kind: 'dev-build',
    what: 'React DEV owner stack (_debugStack) — not captured in production',
  },
  {
    // A compiled DEV module's Fast Refresh epilogue. Requires the call form, so
    // a string that merely mentions the identifier does not match.
    re: /\$RefreshReg\$\(|\$RefreshSig\$\(/,
    kind: 'dev-build',
    what: 'React Fast Refresh instrumentation in compiled source (DEV bundle only)',
  },
];

/**
 * Classify a string VALUE as non-production (harness-injected or DEV-build
 * only), or null when it is app content that really does ship.
 */
export function classifyNonProductionString(
  value: string,
): {kind: NonProductionStringKind; what: string} | null {
  for (const {re, kind, what} of NON_PRODUCTION_STRING_SIGNATURES) {
    if (re.test(value)) return {kind, what};
  }
  return null;
}

/**
 * React Fast Refresh module-scope registries, by the edge name that binds each
 * one. These live in the refresh runtime's closure and are reachable only
 * through compiled-code constant pools, so a retainer-root scan does not find
 * them and they classify as `production` unless matched by name here. See
 * `tools/dev-artifacts` for the measured cost of missing them.
 */
export const REACT_REFRESH_REGISTRY_EDGE_NAMES: ReadonlySet<string> = new Set([
  'allFamiliesByID',
  'allFamiliesByType',
  'allSignaturesByType',
  'updatedFamiliesByType',
  'pendingUpdates',
  'helpersByRendererID',
  'helpersByRoot',
  'mountedRoots',
  'failedRoots',
  'rootElements',
]);

/**
 * The rarest property of the react-refresh signature record. Callers gate on
 * this before confirming the full shape, so a scan stays one name compare per
 * edge on everything else.
 */
export const REACT_REFRESH_SIGNATURE_GATE_PROP = 'getCustomHooks';

const REACT_REFRESH_SIGNATURE_PROPS = [
  'forceReset',
  'ownKey',
  'fullKey',
  'getCustomHooks',
];

/**
 * Recognize the per-type signature record react-refresh stores via
 * `setSignature(type, key, forceReset, getCustomHooks)` — the value side of
 * `allSignaturesByType`, shaped `{forceReset, ownKey, fullKey, getCustomHooks}`.
 */
export function isReactRefreshSignatureShape(
  propNames: Iterable<string>,
): boolean {
  const seen = new Set<string>();
  for (const name of propNames) {
    if (REACT_REFRESH_SIGNATURE_PROPS.includes(name)) seen.add(name);
    if (seen.size === REACT_REFRESH_SIGNATURE_PROPS.length) return true;
  }
  return false;
}

/**
 * Recognize the parent object SHAPE of an MCP/devtools tool manifest entry.
 *
 * The bridge's tool definitions carry long `.description` strings — one per tool
 * — and a per-load intern pool would happily "save" them. The shape is
 * distinctive enough to match directly, and matching the shape (rather than the
 * description text) keeps app strings that merely have a `description` property
 * out of it.
 */
export function isHarnessToolManifestShape(
  propNames: ReadonlyArray<string>,
): boolean {
  const props = new Set(propNames);
  return (
    props.has('description') &&
    props.has('inputSchema') &&
    (props.has('call') || props.has('handler')) &&
    props.has('name')
  );
}

/**
 * Classify a class NAME as a known measurement artifact, or null when it is a
 * genuine leak candidate.
 */
/**
 * Code that V8 FLUSHES (drops) when a function goes cold, so these shrink on
 * their own between rungs. Like the warmup families, an app fix never moves
 * them.
 */
const FLUSHED_CLASS_NAMES: ReadonlySet<string> = new Set([
  'ArrayBoilerplateDescription',
  '(constant elements)',
  'PreparseData',
]);

/**
 * V8 engine memory: compiled code, bytecode, feedback and inline caches (JIT
 * tier-up) and what code flushing drops. `type` is the heap node type when
 * known; every `code` node counts. Engine rows outnumber app rows at the top
 * of a delta, and no application fix changes them.
 */
export function isEngineClass(name: string, type?: string): boolean {
  if (type === 'code') return true;
  const bare = name.replace(/^system \/ /, '');
  return (
    WARMUP_CLASS_NAMES.has(bare) ||
    FLUSHED_CLASS_NAMES.has(bare) ||
    /^SharedFunctionInfo( \/ |$)/.test(bare)
  );
}

// Performance-timeline entries the document buffers up to a fixed count.
const PERF_TIMELINE_BUFFERS = new Set([
  'PerformanceEventTiming',
  'LayoutShift',
  'LayoutShiftAttribution',
  'LargestContentfulPaint',
]);

/**
 * `classifyArtifact` for a population whose instance count is known: a
 * performance-timeline entry class at or under its buffer cap is
 * `perf-buffer`; past the cap, something else holds it and only the
 * name-based class applies.
 */
export function classifyArtifactAt(
  name: string,
  count: number,
): ArtifactKind | null {
  const bare = name.trim();
  if (PERF_TIMELINE_BUFFERS.has(bare)) {
    const buf = boundedBuffer(bare);
    if (buf != null && count <= buf.cap * 1.1) return 'perf-buffer';
  }
  return classifyArtifact(name);
}

export function classifyArtifact(name: string): ArtifactKind | null {
  const bare = name.replace(/^system \/ /, '');
  if (WARMUP_CLASS_NAMES.has(bare)) return 'warmup';
  if (AX_NAME_RE.test(name)) return 'ax';
  if (CDP_NETWORK_NAME_RE.test(bare)) return 'cdp-network';
  if (CDP_PERF_NAME_RE.test(bare)) return 'cdp-perf';
  if (CDP_CONSOLE_NAME_RE.test(bare)) return 'cdp-console';
  if (STACK_CAPTURE_NAME_RE.test(bare)) return 'stack-capture';
  return null;
}

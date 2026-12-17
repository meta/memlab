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
 * Is this collection reachable in PRODUCTION, or only because devtools are
 * attached?
 *
 * `memlab_dev_artifacts` answers a narrower question: what is retained SOLELY
 * through a dev ROOT — a DevTools console global handle, a Fast Refresh
 * registry, the automation bridge. That misses the case where dev-only code is
 * loaded as an ordinary module and holds ordinary references.
 *
 * Measured: the largest collection in one capture was a 12.7 MB, 1,771-entry,
 * 98.8%-occupancy non-weak Map that `memlab_cache_analysis` ranked first and
 * `dev_artifacts` did not flag at all. It was declared in a devtools interop
 * module and reachable only through the devtools' module list: devtools-only,
 * absent from production. A session came one step from writing a production
 * fix for it, and only caught it by grepping the owning file by hand.
 *
 * The signal is the MODULE the retainer path runs through. Every Haste/CommonJS
 * app in these captures reaches its module instances through a registry keyed by
 * module name (`requireDynamic.context -> modulesMap -> <ModuleName>`), so the
 * name is on the path and can be matched.
 */

import type {IHeapEdge, IHeapNode} from '@memlab/core';
import fs from 'fs';
import path from 'path';
import {appPriorsEnabled} from './app-priors.js';
import {formatBytes, formatNumber} from './utils.js';

/**
 * Module names that exist only in a dev or instrumented build.
 *
 * Conservative on purpose: a false "dev-only" would tell someone to ignore a
 * real production leak, which is far worse than an unflagged dev artifact. Each
 * pattern below names a component that is either devtools plumbing or a build
 * shim, never product code.
 */
const DEV_MODULE_PATTERNS: ReadonlyArray<{re: RegExp; why: string}> = [
  {re: /^BrowserTools/, why: 'browser-tools devtools interop'},
  {re: /BrowserToolsInterop/, why: 'browser-tools devtools interop'},
  {re: /DevToolsInterop/i, why: 'devtools interop'},
  {re: /^ReactDevTools|react-devtools/i, why: 'React DevTools'},
  {
    re: /\$RefreshSig\$|\$RefreshReg\$|RefreshRuntime|ReactFreshRuntime/,
    why: 'React Fast Refresh',
  },
  {re: /^__REACT_DEVTOOLS/, why: 'React DevTools hook'},
  {re: /^MemLab|memlab-/i, why: 'the measurement harness itself'},
  {re: /webdriver|puppeteer|playwright/i, why: 'automation harness'},
];

/**
 * Modules that ARE production code but only RUN behind a flag that is off for
 * approximately all production traffic.
 *
 * This is a third state, not a shade of the two above, and the distinction is
 * load-bearing in both directions. Calling these "dev-only" would be wrong —
 * they ship, they are product code, and a ramp makes them live for real users,
 * so a leak in one is worth fixing. Calling them "production" is what actually
 * went wrong: a round attributed **+316 MB of app_delta** to a leak that no
 * production user could experience.
 *
 * They are invisible to every artifact check available. `memlab_dev_artifacts`
 * reports what is retained through a dev ROOT; these hold ordinary references
 * from ordinary app objects. `memlab_artifact_budget` buckets them as `App`,
 * correctly by its own definition. The code is dev-ENABLED but app-RETAINED,
 * and nothing else separates those.
 *
 * Measured: an accessibility auditor's `Map<Element, …>` dominated **318,852
 * detached nodes / 116.4 MB after 400 interactions**, growing +7.000 detached
 * canvases per cycle at r² = 1.0000. Its flag passes for **0.0000%** of
 * production traffic; on a dev build it runs because `__DEV__` is true.
 * Everything about the measurement was right except who it applied to.
 *
 * Conservative on purpose, same as above: each entry is an auditor, overlay or
 * debug console that a product does not need in order to function.
 */
const GATED_MODULE_PATTERNS: ReadonlyArray<{re: RegExp; why: string}> = [
  {re: /AccessibilityAudit|A11yAudit/i, why: 'accessibility auditing overlay'},
  {re: /DebugConsole/, why: 'in-page debug console'},
  {re: /DebugOverlay|^DebugRenderer/, why: 'debug overlay'},
];

export interface ModuleProvenance {
  /** The nearest module name on the retainer path, when one was found. */
  module: string | null;
  /**
   * `no` when the owning module is dev-only, `gated` when it is production
   * code that only runs behind a flag which is off for approximately all
   * production traffic, `yes` when it is ordinary app code.
   */
  prodReachable: 'yes' | 'no' | 'gated' | 'unknown';
  /** Human-readable reason, present unless `prodReachable === 'yes'`. */
  why?: string;
}

const envPatterns = new Map<string, {raw: string; re: RegExp | null}>();

/** The regex in env var `name`, or null when unset or malformed. */
function envPattern(name: string): RegExp | null {
  const raw = process.env[name] ?? '';
  const cached = envPatterns.get(name);
  if (cached?.raw === raw) return cached.re;
  let re: RegExp | null = null;
  if (raw.trim() !== '') {
    try {
      re = new RegExp(raw);
    } catch {
      re = null;
    }
  }
  envPatterns.set(name, {raw, re});
  return re;
}

/**
 * A deployment's own module names, as regexes:
 * - `MEMLAB_DEV_MODULE_PATTERN='^MyDevtools|Interop$'`: dev-only modules (a
 *   devtools interop a dev or internal build loads that the patterns above do
 *   not name);
 * - `MEMLAB_APP_DEV_MODULE_PATTERN` and `MEMLAB_APP_GATED_MODULE_PATTERN`: an
 *   app family's dev-only and flag-gated modules, which follow the app
 *   priors and are off with `MEMLAB_NO_APP_PRIORS=1`.
 * A malformed pattern is ignored.
 */
const DEV_MODULE_ENV = 'MEMLAB_DEV_MODULE_PATTERN';
const APP_DEV_MODULE_ENV = 'MEMLAB_APP_DEV_MODULE_PATTERN';
const APP_GATED_MODULE_ENV = 'MEMLAB_APP_GATED_MODULE_PATTERN';

/** Does this module name belong to a dev-only or flag-gated component? */
export function classifyModuleName(name: string): {
  dev: boolean;
  gated?: boolean;
  why?: string;
} {
  if (envPattern(DEV_MODULE_ENV)?.test(name) === true) {
    return {dev: true, why: `configured dev module (${DEV_MODULE_ENV})`};
  }
  const priors = appPriorsEnabled();
  if (priors && envPattern(APP_DEV_MODULE_ENV)?.test(name) === true) {
    return {dev: true, why: `app dev module (${APP_DEV_MODULE_ENV})`};
  }
  for (const {re, why} of DEV_MODULE_PATTERNS) {
    if (re.test(name)) return {dev: true, why};
  }
  if (priors && envPattern(APP_GATED_MODULE_ENV)?.test(name) === true) {
    return {
      dev: false,
      gated: true,
      why: `app flag-gated module (${APP_GATED_MODULE_ENV})`,
    };
  }
  for (const {re, why} of GATED_MODULE_PATTERNS) {
    if (re.test(name)) return {dev: false, gated: true, why};
  }
  return {dev: false};
}

/**
 * Test-only state a feature gate turns on for test users and that sits in a
 * production registry, so neither its module name nor its root is on the
 * path. A video debug overlay registers its keyboard shortcuts (d, e, f, m,
 * p, LEFT, RIGHT) in the shortcut registry's `_tokenLayers` on every player
 * mount and never removes them: one measured session grew 6-8 MB per cycle,
 * attributed to the registry.
 */
const DEBUG_SHORTCUT_KEYS = ['d', 'e', 'f', 'm', 'p', 'LEFT', 'RIGHT'];
const DEBUG_SHORTCUT_EDGE = '_tokenLayers';
const DEBUG_OWNER_RE = /DebugOverlay/;
/** More edges than a shortcut layer or token has: not one, and not scanned. */
const DEBUG_SHORTCUT_MAX_EDGES = 64;

/**
 * Why a node is a debug overlay's shortcut layer, or null: a layer under
 * `_tokenLayers` keyed by every one of the overlay's keys, or (`own`: the
 * node itself, not a holder on its path) a token whose callback property is
 * a debug overlay's closure.
 */
export function debugShortcutReason(
  node: IHeapNode,
  own = true,
): string | null {
  if (node.edge_count > DEBUG_SHORTCUT_MAX_EDGES) return null;
  let overlay: string | null = null;
  let keys = 0;
  node.forEachReference(e => {
    if (e.type !== 'property') return;
    if (
      own &&
      e.toNode.type === 'closure' &&
      DEBUG_OWNER_RE.test(e.toNode.name ?? '')
    ) {
      overlay = e.toNode.name;
      return {stop: true};
    }
    const k = DEBUG_SHORTCUT_KEYS.indexOf(String(e.name_or_index));
    if (k >= 0) keys |= 1 << k;
  });
  if (overlay != null) {
    return `debug overlay shortcut (${overlay}; test-user gated)`;
  }
  if (keys !== (1 << DEBUG_SHORTCUT_KEYS.length) - 1) return null;
  let cur: IHeapNode | null = node;
  for (let hop = 0; hop < 3 && cur != null; hop++) {
    const edge: IHeapEdge | null = cur.pathEdge ?? null;
    if (edge == null) return null;
    if (edge.name_or_index === DEBUG_SHORTCUT_EDGE) {
      return `debug overlay shortcuts (${DEBUG_SHORTCUT_KEYS.join(', ')} under ${DEBUG_SHORTCUT_EDGE}; test-user gated)`;
    }
    cur = edge.fromNode ?? null;
  }
  return null;
}

/**
 * What a module identifier looks like as an edge name: a CamelCase-ish token,
 * which is what a Haste module registry key is. Filters out ordinary property
 * names so the walk does not classify `timeout` or `data` as a module.
 */
const MODULE_NAME_SHAPE = /^[A-Z][A-Za-z0-9_$]{3,}$/;

/**
 * Walk up from a node toward the GC root and name the nearest module it is
 * reached through.
 *
 * Bounded: a retainer walk here is a diagnostic garnish on tools that already
 * did the expensive work, so it must never become the expensive part. `maxHops`
 * stops the walk well before it can matter, and an unresolved walk returns
 * `unknown` rather than guessing.
 */
export function moduleProvenanceOf(
  node: IHeapNode | null,
  maxHops = 12,
): ModuleProvenance {
  if (!node) return {module: null, prodReachable: 'unknown'};

  let current: IHeapNode | null = node;
  for (let hop = 0; hop < maxHops && current != null; hop++) {
    // The class name carries the signal directly for a `$RefreshSig$` closure
    // or a `BrowserTools*` instance.
    const byName = classifyModuleName(current.name ?? '');
    if (byName.dev) {
      return {module: current.name, prodReachable: 'no', why: byName.why};
    }
    if (byName.gated === true) {
      return {module: current.name, prodReachable: 'gated', why: byName.why};
    }
    // Near the node only: a holder higher up that also references a debug
    // overlay's closure says nothing about this node.
    const signature = hop <= 2 ? debugShortcutReason(current, hop === 0) : null;
    if (signature != null) {
      return {module: current.name, prodReachable: 'gated', why: signature};
    }

    // `pathEdge` is the edge that reached this node on its shortest path from a
    // GC root. In a Haste/CommonJS app the module registry hop looks like
    // `modulesMap -> <ModuleName>`, so the edge NAME is the module identifier.
    const edge: IHeapEdge | null = current.pathEdge ?? null;
    if (edge == null) break;
    const edgeName =
      typeof edge.name_or_index === 'string' ? edge.name_or_index : '';
    if (edgeName !== '' && MODULE_NAME_SHAPE.test(edgeName)) {
      const byEdge = classifyModuleName(edgeName);
      if (byEdge.dev) {
        return {module: edgeName, prodReachable: 'no', why: byEdge.why};
      }
      if (byEdge.gated === true) {
        return {module: edgeName, prodReachable: 'gated', why: byEdge.why};
      }
    }
    current = edge.fromNode ?? null;
  }
  return {module: null, prodReachable: 'unknown'};
}

/** A short cell for a report table. */
export function provenanceCell(p: ModuleProvenance): string {
  if (p.prodReachable === 'no') {
    return `⚠️ dev-only (${p.why ?? p.module ?? 'dev module'})`;
  }
  if (p.prodReachable === 'gated') {
    return `⚠️ flag-gated (${p.why ?? p.module ?? 'gated module'})`;
  }
  return '';
}

/** The footnote a report needs when it flagged at least one dev-only row. */
export const DEV_ONLY_FOOTNOTE =
  '_A row marked **dev-only** is reached through a devtools or build-shim module and does ' +
  'NOT exist in a production build — do not write a product fix for it. This is a different ' +
  'check from `memlab_dev_artifacts`, which only catches memory retained through a dev ROOT ' +
  '(console handles, Fast Refresh registries); a dev-only module holding ordinary references ' +
  'passes that check. Measured: a 12.7 MB non-weak Map that ranked first here was ' +
  'declared in a devtools interop module that only the devtools loaded._';

/** The footnote a report needs when it flagged at least one flag-gated row. */
export const GATED_FOOTNOTE =
  '_A row marked **flag-gated** IS production code, but it only runs behind a flag that is off ' +
  'for approximately all production traffic — so the leak is real and worth fixing, and the bytes ' +
  "are NOT what a production user carries. Check the gate's actual pass rate before quoting the " +
  'number as production impact, and before treating it as a dev artifact either. Neither ' +
  '`memlab_dev_artifacts` nor `memlab_artifact_budget` can see this: the memory is held by an ' +
  "ordinary app-side reference, so it is bucketed as `App`. Measured: an accessibility auditor's `Map<Element, …>` " +
  'dominating 318,852 detached nodes / 116.4 MB after 400 interactions, behind a gate passing ' +
  '0.0000% of production._';

/** One growing row: its net bytes and the share of its instances held only through dev tooling. */
export interface DevShareRow {
  netBytes: number;
  /** 0..1, or null when the row's dev share was not measured. */
  devShare: number | null;
  /** The row is tagged dev-only or flag-gated MODULE (its instances run only behind one). */
  nonProdModule?: boolean;
}

/** Past this share of the growth, the headline says the round is mostly a dev-build artifact. */
const DEV_SHARE_WARN = 0.5;

/** The headline `devShareLine` prints; a report that quotes another's matches it. */
export const DEV_SHARE_LINE_RE = /^\*\*Dev-only share of growth:.*$/m;

/** Growth of the rows that grew in bytes, and the part only dev tooling holds. */
export function devShareOf(rows: readonly DevShareRow[]): {
  devBytes: number;
  growthBytes: number;
  rows: number;
  /** `devBytes` plus the whole growth of the rows tagged dev-only or flag-gated MODULE. */
  nonProdBytes: number;
  /** Growing rows tagged dev-only or flag-gated MODULE. */
  moduleRows: number;
} {
  let growthBytes = 0;
  let devBytes = 0;
  let nonProdBytes = 0;
  let counted = 0;
  let moduleRows = 0;
  for (const r of rows) {
    if (!(r.netBytes > 0)) continue;
    growthBytes += r.netBytes;
    counted++;
    const dev = r.netBytes * Math.min(1, Math.max(0, r.devShare ?? 0));
    devBytes += dev;
    if (r.nonProdModule === true) moduleRows++;
    nonProdBytes += r.nonProdModule === true ? r.netBytes : dev;
  }
  return {
    devBytes: Math.round(devBytes),
    growthBytes,
    rows: counted,
    nonProdBytes: Math.round(nonProdBytes),
    moduleRows,
  };
}

/**
 * Rows tagged dev-only or flag-gated MODULE are held by ordinary references,
 * so the dev-ROOT share does not count them, though a production user does
 * not carry them either. Their share goes inside the bold headline, which a
 * terse reader keeps whole, and the explanation after it.
 */
function nonProdParts(
  nonProd: number,
  growth: number,
  moduleRows: number,
): {head: string; tail: string} {
  if (moduleRows === 0) return {head: '', tail: ''};
  const share = nonProd / growth;
  return {
    head: `; ${formatBytes(nonProd)} (${(share * 100).toFixed(0)}%) counting ${formatNumber(moduleRows)} dev-only or flag-gated MODULE row(s)`,
    tail:
      ' Those rows are counted whole: their instances run only behind a dev-only module or a flag that is off in production.' +
      (share >= DEV_SHARE_WARN
        ? ' Most of this growth is not what a production user runs: set those rows aside (or replicate with the module or flag off) before quoting the total.'
        : ''),
  };
}

/**
 * One headline for a report: how much of the listed rows' growth only dev
 * tooling holds. Each row contributes its net bytes times its dev-only
 * instance share. `measured` is false when no dev or automation root was
 * found, which makes the share zero rather than unknown.
 */
export function devShareLine(
  rows: readonly DevShareRow[],
  measured: boolean,
  limit?: number,
): string {
  const {
    devBytes: dev,
    growthBytes: growth,
    rows: counted,
    nonProdBytes,
    moduleRows,
  } = devShareOf(rows);
  if (counted === 0) {
    return '**Dev-only share of growth: 0 B** — no listed class grew in bytes.';
  }
  const share = dev / growth;
  // Over the classes listed: another `limit` gives another share.
  const listed = limit != null ? ` listed (\`limit: ${limit}\`)` : '';
  const of = `of +${formatBytes(growth)} across ${formatNumber(counted)} growing class(es)${listed}`;
  const np = nonProdParts(nonProdBytes, growth, moduleRows);
  if (!measured) {
    return `**Dev-only share of growth: 0 B (0%)${np.head}** ${of} — no dev or automation root in the final snapshot.${np.tail}`;
  }
  return (
    `**Dev-only share of growth: ${formatBytes(dev)} (${(share * 100).toFixed(0)}%)${np.head}** ${of}, held only through dev tooling (each class's net bytes × its dev-only instance share); a production build does not carry it.` +
    (share >= DEV_SHARE_WARN
      ? ' Most of this growth is a development-build artifact: replicate on a production-like build before filing.'
      : '') +
    np.tail
  );
}

/**
 * The dev-share headline of a round's leak report, as the analysis battery
 * wrote it (`<run_dir>/analysis/memlab_leak_report.txt`), or null. An A/B
 * round's battery writes one report per arm (`memlab_leak_report.off.txt`,
 * `.on.txt`, `.off2.txt`); each arm's headline is then given, labelled.
 */
export function devShareLineOfRound(runDir: string): string | null {
  const read = (file: string): string | null => {
    for (const sub of ['analysis', 'analysis-x', '.']) {
      try {
        return fs.readFileSync(path.join(runDir, sub, file), 'utf8');
      } catch {
        // not in this directory
      }
    }
    return null;
  };
  const whole = read('memlab_leak_report.txt');
  if (whole != null) return DEV_SHARE_LINE_RE.exec(whole)?.[0] ?? null;
  const arms = ['off', 'on', 'off2'].flatMap(arm => {
    const line = DEV_SHARE_LINE_RE.exec(
      read(`memlab_leak_report.${arm}.txt`) ?? '',
    )?.[0];
    return line != null ? [`${arm.toUpperCase()} arm: ${line}`] : [];
  });
  return arms.length > 0 ? arms.join('\n\n') : null;
}

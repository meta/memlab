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
 * The dev-only verdict comes from reachability on the graph with every dev
 * edge cut (`buildDevCutGraph`), not from the shortest path.
 *
 *   npm run build-pkg && node scripts/check-dev-cut-graph.mjs
 *
 * Runs against the BUILT dist/. The page fixture is a real V8 heap snapshot of
 * this process: a module keeps an open-menu Map in its top-level scope, whose
 * close callback holds a ref to a button; the only explicit route into that
 * scope runs through a Fast Refresh signature WeakMap, which is also the
 * shortest path. The button must be production-reachable, with both paths
 * printed.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'dev-edges.js'))) {
  console.error(
    'check-dev-cut-graph: dist/dev-edges.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {cachedDevReach, collectDevRoots, computeReachableWithoutDevRoots} =
  await load('tools/dev-artifacts.js');
const {
  DEV_SHORTEST_LABEL,
  buildDevCutGraph,
  devRouteOf,
  formatDevRoute,
  shortestPathAvoidingDevEdges,
} = await load('dev-edges.js');
const {artifactFamilyOf} = await load('heap-budget.js');
const {census} = await load('tools/dev-subtracted-delta.js');
const {detachedDevReach, devOnlyEvidence} = await load('tools/detached-dom.js');
const {classifyDevOnly} = await load('tools/dev-artifacts.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const {helperHelp, runEval} = await load('tools/eval.js');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

class StatusButtonFixture {}
class DebugChildFixture {}

/**
 * A react-refresh-like runtime: `$RefreshSig$` on the global, registries in
 * its closure. `allFamiliesByID` keeps the component type alive (as the real
 * runtime does), so the signature WeakMap entry survives.
 */
function installRefreshRuntime() {
  const allSignaturesByType = new WeakMap();
  const allFamiliesByID = new Map();
  globalThis.$RefreshSig$ = function $RefreshSig$() {
    return function (type, key, forceReset, getCustomHooks) {
      allFamiliesByID.set(key, {current: type});
      allSignaturesByType.set(type, {
        forceReset,
        ownKey: key,
        fullKey: null,
        getCustomHooks,
      });
      return type;
    };
  };
}

/**
 * A module factory in the `$module_<Name>` convention. Its exports hold no
 * closure, so nothing production-side names the top-level scope: only the
 * module system's factory and the Fast Refresh signature lead into it.
 */
function $module_StatusComposerFixture(module) {
  const currentOpenMenus = new Map();
  function useStatusMenuFixture() {
    return currentOpenMenus.size;
  }
  (function openMenu() {
    const focusOnEscapeRef = {current: new StatusButtonFixture()};
    currentOpenMenus.set('status', function closeMenuFixture() {
      return focusOnEscapeRef.current;
    });
  })();
  const _s = globalThis.$RefreshSig$();
  _s(useStatusMenuFixture, 'useStatusMenuFixture', false, () => [
    useStatusMenuFixture,
  ]);
  module.exports = {version: 1};
}

/**
 * A DEV element whose `_debugStack` slot sits out of object (in its
 * PropertyArray), past the in-object slack, so the snapshot shows the slot
 * twice: the named edge and the store's unnamed one.
 */
function makeDevElement() {
  const element = {$$typeof: 1, type: 'div', key: null, props: {}};
  for (let i = 0; i < 12; i++) element[`extra${i}`] = i;
  element._store = {};
  element._debugStack = {frames: [new DebugChildFixture()]};
  return element;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-cut-graph-'));
installRefreshRuntime();
const module = {exports: null};
$module_StatusComposerFixture(module);
globalThis.__fixtureModules = [
  {
    id: 'StatusComposerFixture',
    factory: $module_StatusComposerFixture,
    exports: module.exports,
  },
];
globalThis.__fixtureElement = makeDevElement();
const file = v8.writeHeapSnapshot(path.join(dir, 'page.heapsnapshot'));
delete globalThis.$RefreshSig$;
delete globalThis.__fixtureModules;
delete globalThis.__fixtureElement;

function byName(snap, name, type = 'object') {
  const out = [];
  snap.nodes.forEach(n => {
    if (n.name === name && n.type === type) out.push(n);
  });
  return out;
}

function shortestPathText(node) {
  const hops = [];
  for (let cur = node, i = 0; cur?.hasPathEdge && i < 100; i++) {
    hops.push(String(cur.pathEdge.name_or_index));
    cur = cur.pathEdge.fromNode;
  }
  return hops.reverse().join(' > ');
}

test('a module-scope Map is production even when Fast Refresh is the only explicit and shortest path', async () => {
  await withSnapshotAt(file, snap => {
    const [button] = byName(snap, 'StatusButtonFixture');
    assert.ok(button != null, 'the fixture button is in the snapshot');
    assert.match(
      shortestPathText(button),
      /\$RefreshSig\$/,
      'the shortest path runs through Fast Refresh',
    );
    const {reached} = cachedDevReach(snap);
    assert.equal(reached[button.nodeIndex], 1, 'not dev-only');
    assert.equal(artifactFamilyOf(snap, button), null, 'isArtifact: app');
    const route = devRouteOf(snap, button);
    assert.equal(route.kind, 'production-dev-shortest');
    const text = formatDevRoute(snap, button);
    assert.ok(text.includes(DEV_SHORTEST_LABEL), text);
    assert.match(text, /currentOpenMenus/, 'prints the surviving path');
    assert.match(text, /focusOnEscapeRef/);
    const prod = shortestPathAvoidingDevEdges(snap, button);
    assert.equal(prod.kind, 'found');
    assert.ok(
      prod.steps.every(
        st => !/\$RefreshSig\$|allSignaturesByType/.test(st.edgeName),
      ),
      'the production path crosses no Fast Refresh edge',
    );
  });
});

test('a dev-only object stays dev-only; its property-store slot is cut too', async () => {
  await withSnapshotAt(file, snap => {
    const [child] = byName(snap, 'DebugChildFixture');
    assert.ok(child != null);
    const {reached} = cachedDevReach(snap);
    assert.equal(reached[child.nodeIndex], 0, 'held only via _debugStack');
    assert.equal(shortestPathAvoidingDevEdges(snap, child).kind, 'none');
    assert.equal(devRouteOf(snap, child).kind, 'dev-only');
    assert.match(formatDevRoute(snap, child), /dev-only/);
  });
});

test('helpers.prodReachable reads the same cut graph, with the path on request', async () => {
  let value;
  const r = await withSnapshotAt(file, () =>
    runEval({
      code:
        "const b = helpers.byClass('StatusButtonFixture')[0]; const c = helpers.byClass('DebugChildFixture')[0]; " +
        'const bp = helpers.prodReachable(b, {path: true}); const cp = helpers.prodReachable(c, {path: true}); ' +
        'result = {b: helpers.prodReachable(b), c: helpers.prodReachable(c), bRoute: bp.route, bHop: bp.devHop != null, ' +
        "bPath: bp.path.map(s => s.edge).join(' > '), cRoute: cp.route, cPath: cp.path, sameAsArtifact: helpers.isArtifact(c) != null && helpers.isArtifact(b) == null};",
      onResult: x => {
        value = x;
      },
    }),
  );
  const text = r.content.map(x => x.text).join('\n');
  assert.equal(value.b, true, text);
  assert.equal(value.c, false, text);
  assert.equal(value.bRoute, 'production-dev-shortest', text);
  assert.equal(value.bHop, true, text);
  assert.match(value.bPath, /currentOpenMenus/, text);
  assert.doesNotMatch(value.bPath, /\$RefreshSig\$|allSignaturesByType/, text);
  assert.equal(value.cRoute, 'dev-only', text);
  assert.equal(value.cPath, null, text);
  assert.equal(value.sameAsArtifact, true, text);
  assert.match(
    helperHelp('prodReachable'),
    /^helpers\.prodReachable\(nodeOrId, \{path\?\}\) -> boolean/,
  );
});

test('label and printed path come from one walk', async () => {
  await withSnapshotAt(file, snap => {
    const {reached} = cachedDevReach(snap);
    const again = computeReachableWithoutDevRoots(snap, collectDevRoots(snap));
    let differ = 0;
    snap.nodes.forEach(n => {
      if (reached[n.nodeIndex] !== again[n.nodeIndex]) differ++;
    });
    assert.equal(differ, 0);
    for (const name of ['StatusButtonFixture', 'DebugChildFixture']) {
      const [n] = byName(snap, name);
      const found = shortestPathAvoidingDevEdges(snap, n).kind === 'found';
      assert.equal(found, reached[n.nodeIndex] === 1, name);
    }
  });
});

function graph() {
  const list = [];
  const byId = new Map();
  const node = (id, name, type = 'object') => {
    const n = {
      id,
      name,
      type,
      self_size: 10,
      retainedSize: 10,
      nodeIndex: list.length,
      references: [],
      referrers: [],
      dominatorNode: null,
      hasPathEdge: false,
      forEachReference(cb) {
        for (const e of this.references) cb(e);
      },
    };
    list.push(n);
    byId.set(id, n);
    return n;
  };
  const edge = (from, to, name, type = 'property') => {
    const e = {type, name_or_index: name, fromNode: from, toNode: to};
    from.references.push(e);
    to.referrers.push(e);
  };
  const nodes = {
    length: 0,
    forEach(cb) {
      list.forEach(cb);
    },
    get: i => list[i] ?? null,
  };
  const snapshot = {nodes, getNodeById: id => byId.get(id) ?? null};
  return {node, edge, snapshot, finish: () => (nodes.length = list.length)};
}

test('an app object the DevTools console also holds keeps its subtree', () => {
  const g = graph();
  const root = g.node(1, '(GC roots)', 'synthetic');
  const handles = g.node(33, '(Global handles)', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const logged = g.node(7, 'Object');
  const child = g.node(9, 'Object');
  const consoleOnly = g.node(11, 'Object');
  const consoleChild = g.node(13, 'Object');
  g.edge(root, handles, '1', 'element');
  g.edge(root, win, '2', 'element');
  g.edge(handles, logged, '1 / DevTools console', 'hidden');
  g.edge(handles, consoleOnly, '2 / DevTools console', 'hidden');
  g.edge(win, logged, 'store');
  g.edge(logged, child, 'items');
  g.edge(consoleOnly, consoleChild, 'items');
  g.finish();
  const roots = collectDevRoots(g.snapshot);
  assert.equal(roots.categoryById.get(7), 'console');
  const {reached} = buildDevCutGraph(g.snapshot, roots);
  assert.equal(reached[child.nodeIndex], 1, 'app-held logged object expands');
  assert.equal(reached[consoleOnly.nodeIndex], 0, 'console-only is dev-only');
  assert.equal(reached[consoleChild.nodeIndex], 0);
});

test('a WeakMap value is reached only once its key is', () => {
  const g = graph();
  const root = g.node(1, '(GC roots)', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const map = g.node(7, 'WeakMap');
  const table = g.node(9, 'system / EphemeronHashTable', 'array');
  const key = g.node(11, 'Key');
  const value = g.node(13, 'Value');
  const deadKey = g.node(15, 'Key');
  const deadValue = g.node(17, 'Value');
  g.edge(root, win, '1', 'element');
  g.edge(win, map, 'cache');
  g.edge(map, table, 'table', 'internal');
  g.edge(table, key, '0', 'weak');
  g.edge(
    table,
    value,
    'part of key (Key @11) -> value (Value @13) pair in WeakMap (table @9)',
    'internal',
  );
  g.edge(table, deadKey, '2', 'weak');
  g.edge(
    table,
    deadValue,
    'part of key (Key @15) -> value (Value @17) pair in WeakMap (table @9)',
    'internal',
  );
  // The live key is reached later in the walk than the table.
  const deep = g.node(19, 'Holder');
  g.edge(win, deep, 'a');
  const deeper = g.node(21, 'Holder');
  g.edge(deep, deeper, 'b');
  g.edge(deeper, key, 'c');
  // The dead key only through a dev edge.
  const el = g.node(23, 'Object');
  g.edge(win, el, 'el');
  g.edge(el, deadKey, '_debugOwner');
  g.finish();
  const {reached, flags} = buildDevCutGraph(g.snapshot, {byId: new Map()});
  assert.equal(reached[value.nodeIndex], 1);
  assert.equal(reached[deadValue.nodeIndex], 1, 'weak-only is not dev-only');
  assert.equal(flags[deadValue.nodeIndex] & 1, 1, 'flagged as weak-reached');
  const strong = buildDevCutGraph(g.snapshot, {byId: new Map()}, true);
  assert.equal(strong.reached[key.nodeIndex], 1);
  assert.equal(
    strong.reached[value.nodeIndex],
    0,
    'ephemerons are conditional',
  );
  assert.equal(
    strong.reached[deadKey.nodeIndex],
    0,
    'weak edges are not strong',
  );
  assert.equal(strong.reached[deadValue.nodeIndex], 0);
});

test('a detached-DOM group is not a root: a member held only via a dev edge is dev-only', () => {
  const g = graph();
  const root = g.node(1, '', 'synthetic');
  const group = g.node(7, 'Detached DOM tree / 1 entries', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const el = g.node(9, 'Object');
  const div = g.node(11, 'Detached HTMLDivElement', 'native');
  g.edge(root, group, '1', 'element');
  g.edge(root, win, '2', 'element');
  g.edge(group, div, '1', 'element');
  g.edge(win, el, 'el');
  g.edge(el, div, '_debugOwner');
  g.finish();
  const {reached} = buildDevCutGraph(g.snapshot, {byId: new Map()});
  assert.equal(reached[group.nodeIndex], 0, 'the group is not a seed');
  assert.equal(reached[div.nodeIndex], 0, 'held only via _debugOwner');
  assert.equal(reached[el.nodeIndex], 1);
});

test('dev_subtracted_delta cuts dev edges on a snapshot with no dev root', () => {
  const g = graph();
  const root = g.node(1, '', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const app = g.node(7, 'AppHolderFixture');
  const held = g.node(9, 'HeldByDebugOwnerFixture');
  g.edge(root, win, '1', 'element');
  g.edge(win, app, 'app');
  g.edge(app, held, '_debugOwner');
  g.finish();
  assert.equal(cachedDevReach(g.snapshot).reached, null, 'no dev signal');
  const t = census(g.snapshot);
  assert.ok(t.all.has('object::HeldByDebugOwnerFixture'));
  assert.ok(!t.prod.has('object::HeldByDebugOwnerFixture'), 'not production');
  assert.ok(t.prod.has('object::AppHolderFixture'));
  assert.equal(devRouteOf(g.snapshot, held).kind, 'dev-only');
});

test('detached_dom classifies a member held only via _debugOwner as dev-only without a dev root', () => {
  const g = graph();
  const root = g.node(1, '', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const el = g.node(7, 'Object');
  const devDiv = g.node(9, 'Detached HTMLDivElement', 'native');
  const prodDiv = g.node(11, 'Detached HTMLDivElement', 'native');
  g.edge(root, win, '1', 'element');
  g.edge(win, el, 'el');
  g.edge(el, devDiv, '_debugOwner');
  g.edge(win, prodDiv, 'kept');
  g.finish();
  assert.equal(cachedDevReach(g.snapshot).reached, null, 'no dev signal');
  const {devRoots, reached} = detachedDevReach(g.snapshot);
  assert.equal(classifyDevOnly(devDiv, devRoots, reached).devOnly, true);
  assert.equal(classifyDevOnly(prodDiv, devRoots, reached).devOnly, false);
  assert.equal(devRouteOf(g.snapshot, devDiv).kind, 'dev-only');
});

test('detached-DOM evidence counts only the pinned production members', () => {
  const g = graph();
  const root = g.node(1, '', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const prodDiv = g.node(7, 'Detached HTMLDivElement', 'native');
  const devDiv = g.node(9, 'Detached HTMLDivElement', 'native');
  const el = g.node(11, 'Object');
  g.edge(root, win, '1', 'element');
  g.edge(win, prodDiv, 'kept');
  g.edge(win, el, 'el');
  g.edge(el, devDiv, '_debugOwner');
  g.finish();
  // 2 dev-only, 1 pinned production and 7 unpinned members.
  const lines = devOnlyEvidence(g.snapshot, [
    [
      'Detached HTMLDivElement',
      {
        count: 10,
        devOnlyCount: 2,
        prodPinnedCount: 1,
        devExampleId: devDiv.id,
        prodExampleId: prodDiv.id,
      },
    ],
  ]).join('\n');
  assert.match(lines, /\(2\/10 dev-only\)/, lines);
  assert.match(lines, /The row also holds 1 production-reachable node\(s\)/);
});

test("a WeakMap value is not reached through its key's copy of the edge while the table is dev-only", () => {
  const g = graph();
  const root = g.node(1, '(GC roots)', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const scope = g.node(7, 'system / Context');
  const map = g.node(9, 'WeakMap');
  const table = g.node(11, 'system / EphemeronHashTable', 'array');
  const type = g.node(13, 'ChatRowFixture', 'closure');
  const record = g.node(15, 'Object');
  g.edge(root, win, '1', 'element');
  g.edge(win, scope, 'refresh');
  g.edge(scope, map, 'allSignaturesByType', 'context');
  g.edge(map, table, 'table', 'internal');
  g.edge(win, type, 'ChatRowFixture');
  g.edge(table, type, '0', 'weak');
  const pair =
    'part of key (ChatRowFixture @13) -> value (Object @15) pair in WeakMap (table @11)';
  g.edge(table, record, pair, 'internal');
  g.edge(type, record, pair, 'internal');
  g.finish();
  const {reached} = buildDevCutGraph(g.snapshot, {byId: new Map()});
  assert.equal(reached[type.nodeIndex], 1, 'the component is production');
  assert.equal(reached[table.nodeIndex], 0, 'the table is dev-only');
  assert.equal(reached[record.nodeIndex], 0, 'so is its value');
  assert.equal(devRouteOf(g.snapshot, record).kind, 'dev-only');
});

test('a scope holding a Fast Refresh signature function (`_sN`) is cut there', () => {
  const g = graph();
  const root = g.node(1, '(GC roots)', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const scope = g.node(7, 'system / Context');
  const sig = g.node(9, '', 'closure');
  const sigScope = g.node(11, 'system / Context');
  const signed = g.node(13, 'InlineRowFixture', 'closure');
  const plain = g.node(15, 'helper', 'closure');
  g.edge(root, win, '1', 'element');
  g.edge(win, scope, 'app');
  g.edge(scope, sig, '_s3', 'context');
  g.edge(sig, sigScope, 'context', 'internal');
  g.edge(sigScope, signed, 'savedType', 'context');
  // A `_s` variable that is not a signature function stays a production edge.
  g.edge(scope, plain, '_s', 'context');
  g.finish();
  const {reached} = buildDevCutGraph(g.snapshot, {byId: new Map()});
  assert.equal(reached[sig.nodeIndex], 0);
  assert.equal(reached[signed.nodeIndex], 0);
  assert.equal(reached[plain.nodeIndex], 1);
});

test("the Next.js dev debug channel's pairs Map is a dev root", () => {
  const g = graph();
  const root = g.node(1, '(GC roots)', 'synthetic');
  const win = g.node(5, 'Window / https://example.test');
  const cache = g.node(7, 'Object');
  const fn = g.node(9, 'getOrCreateDebugChannelReadableWriterPair', 'closure');
  const scope = g.node(11, 'system / Context');
  const pairs = g.node(13, 'Map');
  const pair = g.node(15, 'Object');
  const other = g.node(17, 'Map');
  g.edge(root, win, '1', 'element');
  g.edge(win, cache, 'TURBOPACK_CHUNK_LISTS');
  g.edge(cache, fn, 'devModuleCache');
  g.edge(fn, scope, 'context', 'internal');
  g.edge(scope, pairs, 'pairs', 'context');
  g.edge(scope, other, 'listeners', 'context');
  g.edge(pairs, pair, 'table', 'internal');
  g.finish();
  const roots = collectDevRoots(g.snapshot);
  assert.equal(roots.categoryById.get(pairs.id), 'frameworkDev');
  assert.equal(roots.categoryById.get(other.id), undefined);
  const {reached} = buildDevCutGraph(g.snapshot, roots);
  assert.equal(reached[pair.nodeIndex], 0, 'a pair is dev-server only');
  assert.equal(reached[other.nodeIndex], 1);
});

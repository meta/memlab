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
 * Unit tests for closure source positions (source-position.ts) and their use
 * where a minified build leaves no module name: `memlab_scope_chains`'
 * "(no module)" rows and the `pathLabel` fallback.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
for (const f of [
  'source-position.js',
  'path-source-label.js',
  'tools/scope-chains.js',
]) {
  if (!fs.existsSync(path.join(dist, f))) {
    console.error(`check-source-position: dist/${f} is missing; build first.`);
    process.exit(1);
  }
}
const load = f => import(pathToFileURL(path.join(dist, f)).href);
const {closurePosition, scriptFileLabel, scriptNameOf} =
  await load('source-position.js');
const {pathLabelWithSource} = await load('path-source-label.js');
const {scopeChains, scopeLabel} = await load('tools/scope-chains.js');

/** A tiny heap graph: node(name, type, extra) and link(from, to, name, type). */
function graph() {
  const nodes = [];
  let nextId = 11;
  const g = {
    nodes,
    node(name, type = 'object', extra = {}) {
      const n = {
        id: nextId,
        nodeIndex: nodes.length,
        name,
        type,
        location: null,
        is_detached: false,
        references: [],
        referrers: [],
        pathEdge: null,
        dominatorNode: null,
        retainedSize: 0,
        self_size: 16,
        getReferenceNode(edgeName) {
          return (
            this.references.find(e => String(e.name_or_index) === edgeName)
              ?.toNode ?? null
          );
        },
        ...extra,
      };
      nextId += 2;
      nodes.push(n);
      return n;
    },
    link(from, to, name, type = 'property') {
      const e = {type, name_or_index: name, fromNode: from, toNode: to};
      from.references.push(e);
      to.referrers.push(e);
      return e;
    },
    closure(name, script, location = null) {
      const c = g.node(name, 'closure', {location});
      const sfi = g.node('system / SharedFunctionInfo', 'code');
      g.link(c, sfi, 'shared', 'internal');
      if (script != null) {
        g.link(
          sfi,
          g.node(`system / Script / ${script}`, 'code'),
          'script',
          'internal',
        );
      }
      return c;
    },
    snapshot() {
      return {
        nodes: {length: nodes.length, forEach: cb => nodes.forEach(cb)},
        getNodeById: id => nodes.find(n => n.id === id) ?? null,
      };
    },
  };
  return g;
}

const URL = 'https://cdn.example.com/static/app.min.js?v=3#x';

test('a closure names its script file and 1-based position', () => {
  const g = graph();
  const c = g.closure('yr', URL, {script_id: 7, line: 0, column: 4811});
  assert.equal(scriptNameOf(c), URL);
  assert.equal(scriptFileLabel(URL), 'app.min.js');
  assert.equal(closurePosition(c), 'app.min.js:1:4812');
  assert.equal(closurePosition(g.closure('q', URL)), 'app.min.js');
  assert.equal(
    closurePosition(g.closure('q', null, {script_id: 7, line: 2, column: 0})),
    'script 7:3:1',
  );
  assert.equal(closurePosition(g.closure('q', null)), null);
  assert.equal(closurePosition(null), null);
  // Node's name for the edge.
  const n = g.node('fn', 'closure');
  const sfi = g.node('system / SharedFunctionInfo', 'code');
  g.link(n, sfi, 'shared', 'internal');
  g.link(
    sfi,
    g.node('system / Script / /srv/app/server.js', 'code'),
    'script_or_debug_info',
    'internal',
  );
  assert.equal(closurePosition(n), 'server.js');
  assert.equal(scriptFileLabel(`https://x/${'a'.repeat(80)}.js`).length, 60);
});

test('a same-scope chain with no module is labelled by its closure code', () => {
  const g = graph();
  const info = g.node('system / ScopeInfo', 'hidden');
  const ctx = [0, 1, 2, 3].map(() => {
    const c = g.node('system / Context', 'object');
    g.link(c, info, 'scope_info', 'internal');
    return c;
  });
  for (let i = 0; i < 3; i++) {
    const fn = g.closure('yr', URL, {script_id: 7, line: 0, column: 4811});
    g.link(ctx[i], fn, 'Q', 'context');
    g.link(fn, ctx[i + 1], 'context', 'internal');
  }
  const groups = scopeChains(g.snapshot(), 3);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].module, null);
  assert.equal(groups[0].source, 'app.min.js:1:4812');
  // The cross-rung label keeps the file only: the top closure's position can
  // change between rungs.
  assert.equal(scopeLabel(groups[0]), '(no module) app.min.js via `Q`');
  assert.equal(
    scopeLabel({...groups[0], source: 'app.min.js:1:900'}),
    scopeLabel(groups[0]),
  );
  assert.equal(scopeLabel({...groups[0], source: null}), '(no module) via `Q`');
});

test("a scope's source is the anonymous function with the most links", () => {
  const g = graph();
  const info = g.node('system / ScopeInfo', 'hidden');
  const ctx = [0, 1, 2, 3, 4].map(() => {
    const c = g.node('system / Context', 'object');
    g.link(c, info, 'scope_info', 'internal');
    return c;
  });
  // One link by a closure at :1:100, seen first, then three by closures of
  // one function at :1:900 (one SharedFunctionInfo).
  const once = g.closure('', URL, {script_id: 7, line: 0, column: 99});
  g.link(ctx[0], once, 'Q', 'context');
  g.link(once, ctx[1], 'context', 'internal');
  const many = g.closure('', URL, {script_id: 7, line: 0, column: 899});
  const sfi = many.getReferenceNode('shared');
  for (let i = 1; i < 4; i++) {
    const fn =
      i === 1 ? many : g.node('', 'closure', {location: many.location});
    if (i > 1) g.link(fn, sfi, 'shared', 'internal');
    g.link(ctx[i], fn, 'Q', 'context');
    g.link(fn, ctx[i + 1], 'context', 'internal');
  }
  const groups = scopeChains(g.snapshot(), 3);
  assert.equal(groups[0].source, 'app.min.js:1:900');
});

test('an object with a `script` property has no script of its own', () => {
  const g = graph();
  const o = g.node('Object', 'object', {
    location: {script_id: 7, line: 1, column: 2},
  });
  g.link(o, g.node('HTMLScriptElement', 'native'), 'script');
  assert.equal(scriptNameOf(o), null);
  assert.equal(closurePosition(o), 'script 7:2:3');
});

test('pathLabel falls back to the nearest closure code when no owner is found', () => {
  const g = graph();
  const root = g.node('(GC roots)', 'synthetic');
  const fn = g.closure('yr', URL, {script_id: 7, line: 9, column: 0});
  const held = g.node('Object');
  fn.pathEdge = g.link(root, fn, 'x', 'element');
  held.pathEdge = g.link(fn, held, 'cache', 'property');
  assert.equal(
    pathLabelWithSource(g.snapshot(), held),
    'script:app.min.js:10:1',
  );
  const g2 = graph();
  const lone = g2.node('Object');
  assert.equal(pathLabelWithSource(g2.snapshot(), lone), 'root');
});

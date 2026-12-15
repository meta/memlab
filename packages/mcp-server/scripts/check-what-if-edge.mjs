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
 * Unit tests for `memlab_what_if({edge})` (tools/what-if.ts): cutting one
 * reference frees what only it reaches, and a co-held target frees nothing.
 *
 *   npm run build-pkg && node scripts/check-what-if-edge.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'what-if.js'))) {
  console.error(
    'check-what-if-edge: dist/tools/what-if.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  freedByCuttingEdge,
  otherHolders,
  parseEdgeRef,
  reachabilityOf,
  registerWhatIf,
} = await load('tools/what-if.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

function graph() {
  const nodes = new Map();
  const node = (id, name, self_size = 0, type = 'object') => {
    const n = {
      id,
      name,
      type,
      self_size,
      retainedSize: 0,
      references: [],
      referrers: [],
    };
    nodes.set(id, n);
    return n;
  };
  const edge = (from, to, name, type = 'property') => {
    const e = {type, name_or_index: name, fromNode: from, toNode: to};
    from.references.push(e);
    to.referrers.push(e);
  };
  return {
    node,
    edge,
    snapshot: {
      getNodeById: id => nodes.get(id) ?? null,
      nodes: {forEach: fn => nodes.forEach(n => fn(n))},
    },
  };
}

test('edge specs: object, id.name, @id[index] and a retainer-trace hop', () => {
  assert.deepEqual(parseEdgeRef({from: 9, name: 3}), {from: 9, name: '3'});
  assert.deepEqual(parseEdgeRef('123.items'), {from: 123, name: 'items'});
  assert.deepEqual(parseEdgeRef('@123[3]'), {from: 123, name: '3'});
  assert.deepEqual(parseEdgeRef('Registry @123 .items'), {
    from: 123,
    name: 'items',
  });
  assert.equal(parseEdgeRef('items'), null);
  assert.deepEqual(
    parseEdgeRef('Window / http://localhost/app.v2.js @123 .foo'),
    {from: 123, name: 'foo'},
  );
  assert.deepEqual(parseEdgeRef('a.v2 @77[4]'), {from: 77, name: '4'});
});

function fixture() {
  const g = graph();
  const root = g.node(1, '(GC roots)', 0, 'synthetic');
  const app = g.node(5, 'App', 10);
  const cache = g.node(7, 'Cache', 10);
  const entry = g.node(11, 'Entry', 100);
  const payload = g.node(13, 'Payload', 1_000);
  const shared = g.node(15, 'Shared', 2_000);
  const weakRef = g.node(17, 'WeakRef', 10);
  g.edge(root, app, 'app');
  g.edge(root, cache, 'cache');
  g.edge(app, entry, 'entry');
  g.edge(entry, payload, 'data');
  g.edge(entry, shared, 'shared');
  g.edge(cache, shared, '0');
  g.edge(root, weakRef, 'ref');
  g.edge(weakRef, entry, 'target', 'weak');
  return g;
}

test('a sole door frees its target and everything only it reaches', () => {
  const g = fixture();
  const cut = freedByCuttingEdge(
    g.snapshot,
    {from: 5, name: 'entry'},
    reachabilityOf(g.snapshot),
  );
  assert.equal(cut.edges.length, 1);
  assert.equal(cut.stillHeld.length, 0);
  // Entry and Payload; Shared stays, the cache holds it; a weak ref holds nothing.
  assert.equal(cut.nodes, 2);
  assert.equal(cut.bytes, 1_100);
});

test('a co-held edge frees nothing and reports the target as still held', () => {
  const g = fixture();
  const cut = freedByCuttingEdge(g.snapshot, {from: 11, name: 'shared'});
  assert.equal(cut.bytes, 0);
  assert.deepEqual(
    cut.stillHeld.map(n => n.id),
    [15],
  );
  assert.equal(freedByCuttingEdge(g.snapshot, {from: 11, name: 'nope'}), null);
});

test('other holders are reachable after the cut and outside the target', () => {
  const g = fixture();
  const shared = g.snapshot.getNodeById(15);
  const child = g.node(19, 'Child', 10);
  g.edge(shared, child, 'child');
  g.edge(child, shared, 'parent');
  child.dominatorNode = shared;
  const orphan = g.node(21, 'Orphan', 10);
  g.edge(orphan, shared, 'stale');
  const ref = {from: 11, name: 'shared'};
  const cut = freedByCuttingEdge(g.snapshot, ref);
  assert.deepEqual(
    otherHolders(shared, ref, cut.reachableAfter).map(o => o.id),
    [7],
  );
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'what-if-edge-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));
class EdgeCutHolderFixture {}
class EdgeCutPayloadFixture {
  constructor() {
    this.rows = Array.from({length: 200}, (_, i) => ({i}));
  }
}
globalThis.__edgeCutFixture = (() => {
  const holder = new EdgeCutHolderFixture();
  const shared = new EdgeCutPayloadFixture();
  holder.sole = new EdgeCutPayloadFixture();
  holder.coHeld = shared;
  return {holder, otherOwner: {keep: shared}};
})();
const file = v8.writeHeapSnapshot(path.join(dir, 'edge.heapsnapshot'));
delete globalThis.__edgeCutFixture;

async function whatIf(args) {
  let cb;
  registerWhatIf({tool: (...a) => (cb = a.at(-1))});
  const r = await cb({breakdown: true, limit: 12, cascade: false, ...args});
  return r.content.map(c => c.text).join('\n');
}

test('memlab_what_if({edge}) names a sole door and a co-held edge', async () => {
  await withSnapshotAt(file, async snap => {
    let holder = null;
    snap.nodes.forEach(n => {
      if (
        holder == null &&
        n.name === 'EdgeCutHolderFixture' &&
        n.type === 'object'
      ) {
        holder = n;
      }
    });
    assert.ok(holder != null);
    const sole = await whatIf({
      edge: `EdgeCutHolderFixture @${holder.id} .sole`,
    });
    assert.match(sole, /\*\*Sole door: cutting it frees [\d.]+ KB\*\*/, sole);
    const co = await whatIf({edge: {from: holder.id, name: 'coHeld'}});
    assert.match(co, /\*\*Co-held: cutting it frees 0 B\.\*\*/, co);
    assert.match(
      co,
      /stays reachable through other references, e\.g\. `Object\.(otherOwner\.)?keep` \(@\d+\)/,
      co,
    );
    const missing = await whatIf({edge: `${holder.id}.absent`});
    assert.match(missing, /has no reference named `absent`/, missing);
    const both = await whatIf({edge: `${holder.id}.sole`, class_name: 'X'});
    assert.match(both, /Pass edge on its own/);
  });
});

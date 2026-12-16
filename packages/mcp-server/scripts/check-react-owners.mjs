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
 * Unit tests for `memlab_react_owners`' population (tools/react-owners.ts):
 * with no population argument it defaults to the React update records; and
 * its single-node mode (`node_id`): a hook's component and position, a DOM
 * node's host fiber and the component that rendered it.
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
const built = path.join(here, '..', 'dist', 'tools', 'react-owners.js');
if (!fs.existsSync(built)) {
  console.error(
    'check-react-owners: dist/tools/react-owners.js is missing; build first.',
  );
  process.exit(1);
}
const {resolvePopulation, ownerOfNode, formatNodeOwner} = await import(
  pathToFileURL(built).href
);

function fakeSnapshot() {
  const nodes = [];
  let nextId = 1;
  const node = (props, type = 'object') => {
    const n = {
      id: nextId++,
      name: 'Object',
      type,
      references: [],
      referrers: [],
    };
    for (const p of props) {
      n.references.push({type: 'property', name_or_index: p, fromNode: n});
    }
    nodes.push(n);
    return n;
  };
  const records = [
    node(['action', 'lane', 'next', 'hasEagerState', 'eagerState']),
    node(['action', 'lane', 'next', 'eagerState']),
  ];
  const other = node(['foo', 'bar']);
  return {
    records,
    other,
    snapshot: {
      nodes: {length: nodes.length, forEach: cb => nodes.forEach(cb)},
      getNodeById: id => nodes.find(n => n.id === id) ?? null,
    },
  };
}

test('no population argument defaults to the update records and says so', () => {
  const {snapshot, records} = fakeSnapshot();
  const got = resolvePopulation(snapshot, undefined, undefined, false);
  assert.equal(got.defaulted, true);
  assert.deepEqual(
    got.nodes.map(n => n.id),
    records.map(n => n.id),
  );
  assert.match(got.how, /React update records/);
  const empty = resolvePopulation(snapshot, [], [], false);
  assert.equal(empty.defaulted, true);
  assert.equal(empty.nodes.length, 2);
});

test('an explicit population is not a default', () => {
  const {snapshot, other} = fakeSnapshot();
  const byShape = resolvePopulation(snapshot, undefined, ['foo', 'bar'], false);
  assert.equal(byShape.defaulted, false);
  assert.deepEqual(
    byShape.nodes.map(n => n.id),
    [other.id],
  );
  const byIds = resolvePopulation(snapshot, [other.id], undefined, false);
  assert.equal(byIds.defaulted, false);
  assert.equal(byIds.nodes.length, 1);
  const asked = resolvePopulation(snapshot, undefined, undefined, true);
  assert.equal(asked.defaulted, false);
  assert.equal(asked.nodes.length, 2);
});

function reactGraph() {
  let nextId = 11;
  const node = (name, type = 'object') => {
    const n = {
      id: nextId,
      name,
      type,
      self_size: 16,
      retainedSize: 16,
      references: [],
      referrers: [],
      toStringNode: () => null,
    };
    nextId += 2;
    return n;
  };
  const edge = (from, to, name, type = 'property') => {
    const e = {type, name_or_index: name, fromNode: from, toNode: to};
    from.references.push(e);
    to.referrers.push(e);
  };
  const fiber = (elementType, ret) => {
    const f = node('Object');
    edge(f, elementType, 'elementType');
    edge(f, node('Object'), 'memoizedProps');
    edge(f, node('Object'), 'pendingProps');
    if (ret != null) edge(f, ret, 'return');
    return f;
  };
  const comp = fiber(node('ProfileCardFixture', 'closure'));
  const host = fiber(node('div', 'string'), comp);
  edge(comp, host, 'child');
  const div = node('HTMLDivElement', 'native');
  edge(div, host, '__reactFiber$abc123');
  edge(host, div, 'stateNode');
  const span = node('HTMLSpanElement', 'native');
  edge(div, span, 'firstChild');
  // Hooks: an effect, a useState with one pending update, a useReducer.
  const hook = () => node('Object');
  const [h0, h1, h2] = [hook(), hook(), hook()];
  edge(comp, h0, 'memoizedState');
  edge(h0, h1, 'next');
  edge(h1, h2, 'next');
  edge(h0, node('Object'), 'memoizedState');
  const value = node('Object');
  edge(h1, value, 'memoizedState');
  const q1 = node('Object');
  edge(h1, q1, 'queue');
  edge(q1, node('basicStateReducer', 'closure'), 'lastRenderedReducer');
  const rec = node('Object');
  for (const f of ['action', 'lane', 'hasEagerState']) {
    edge(rec, node('Object'), f);
  }
  edge(rec, rec, 'next');
  edge(q1, rec, 'pending');
  const q2 = node('Object');
  edge(h2, q2, 'queue');
  edge(q2, node('listReducer', 'closure'), 'lastRenderedReducer');
  const stray = node('Object');
  // A rendered update moved to baseQueue, pending emptied.
  const based = node('Object');
  for (const f of ['action', 'lane', 'hasEagerState']) {
    edge(based, node('Object'), f);
  }
  edge(based, based, 'next');
  edge(h1, based, 'baseQueue');
  // A detached canvas kept in useState: hook #3's value.
  const h3 = hook();
  edge(h2, h3, 'next');
  const q3 = node('Object');
  edge(h3, q3, 'queue');
  edge(q3, node('basicStateReducer', 'closure'), 'lastRenderedReducer');
  const canvas = node('HTMLCanvasElement', 'native');
  edge(h3, canvas, 'memoizedState');
  return {comp, host, div, span, h0, h1, value, q2, rec, stray, based, canvas};
}

test('node mode: a hook, its value, queue or pending update names component and position', () => {
  const g = reactGraph();
  for (const n of [g.h1, g.value, g.rec]) {
    const owner = ownerOfNode(n, 12);
    assert.equal(owner.via, 'referrers');
    assert.equal(owner.fiber.id, g.comp.id);
    assert.equal(owner.hook.index, 1);
    assert.equal(owner.hook.statefulOrdinal, 1);
    assert.match(
      formatNodeOwner(n, owner),
      /\*\*`ProfileCardFixture` › hook #1 \(useState #1\)\*\*/,
    );
  }
  assert.match(
    formatNodeOwner(g.q2, ownerOfNode(g.q2, 12)),
    /› hook #2 \(useReducer #2\)/,
  );
  assert.match(
    formatNodeOwner(g.h0, ownerOfNode(g.h0, 12)),
    /› hook #0 \(not a state hook/,
  );
});

test('node mode: a DOM node names its host fiber and the component that rendered it', () => {
  const g = reactGraph();
  const owner = ownerOfNode(g.div, 12);
  assert.equal(owner.via, 'dom');
  assert.equal(owner.fiber.id, g.host.id);
  assert.equal(owner.component.id, g.comp.id);
  assert.match(
    formatNodeOwner(g.div, owner),
    new RegExp(
      `host fiber @${g.host.id} \`<div>\`, rendered by \`ProfileCardFixture\` \\(fiber @${g.comp.id}\\)`,
    ),
  );
  const below = ownerOfNode(g.span, 12);
  assert.equal(below.via, 'dom-ancestor');
  assert.equal(below.element.id, g.div.id);
  assert.match(
    formatNodeOwner(g.span, below),
    /has no fiber of its own\. \*\*Its nearest React-rendered ancestor/,
  );
  assert.equal(ownerOfNode(g.stray, 12), null);
});

test('node mode: a baseQueue update record and a DOM node kept in state name their hook', () => {
  const g = reactGraph();
  const based = ownerOfNode(g.based, 12);
  assert.equal(based.via, 'referrers');
  assert.equal(based.hook?.index, 1, formatNodeOwner(g.based, based));
  const canvas = ownerOfNode(g.canvas, 12);
  assert.equal(canvas.via, 'referrers', formatNodeOwner(g.canvas, canvas));
  assert.equal(canvas.hook?.index, 3);
  assert.match(
    formatNodeOwner(g.canvas, canvas),
    /`ProfileCardFixture` › hook #3 \(useState #3\)/,
  );
});

test('a record deep in a pending ring still reaches its fiber', async () => {
  const {nearestFiber} = await import(
    pathToFileURL(path.join(here, '..', 'dist', 'react-shapes.js')).href
  );
  let id = 1;
  const mk = props => {
    const n = {
      id: id++ + 10,
      name: 'Object',
      type: 'object',
      references: [],
      referrers: [],
    };
    for (const p of props) {
      n.references.push({type: 'property', name_or_index: p, fromNode: n});
    }
    return n;
  };
  const link = (from, name, to) => {
    const e = {
      type: 'property',
      name_or_index: name,
      fromNode: from,
      toNode: to,
    };
    from.references.push(e);
    to.referrers.push(e);
  };
  const fiber = mk(['elementType', 'memoizedProps', 'return', 'child']);
  const hook = mk(['baseState']);
  const queue = mk(['lanes']);
  link(fiber, 'memoizedState', hook);
  link(hook, 'queue', queue);
  const ring = Array.from({length: 300}, () => mk(['action', 'lane']));
  ring.forEach((r, i) => link(r, 'next', ring[(i + 1) % ring.length]));
  link(queue, 'pending', ring[0]);
  assert.equal(nearestFiber(ring[150], 12)?.id, fiber.id);
  assert.equal(nearestFiber(ring[1], 12)?.id, fiber.id);
});

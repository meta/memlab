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
 * with no population argument it defaults to the React update records.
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
const {resolvePopulation} = await import(pathToFileURL(built).href);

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

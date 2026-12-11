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
 * memlab_largest_objects (tools/largest-objects.ts) marks a row that sits in
 * an earlier row's dominator subtree (`inside #k (NN%)`, `contained_in`), and
 * `dedupe_nested` moves such rows to a footer. `nestedRowContainment`
 * (utils.ts) finds the containing rows.
 *
 *   npm run build-pkg && node scripts/check-largest-containment.mjs
 *
 * Runs against the BUILT dist/, on a hand-written heap snapshot.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import {writeTinySnapshot as writeSnapshot} from './fixtures/tiny-snapshot.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'largest-objects.js'))) {
  console.error('check-largest-containment: dist is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {nestedRowContainment} = await load('utils.js');
const {registerLargestObjects} = await load('tools/largest-objects.js');
const hs = await load('heap-state.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;
const {z} = await import('zod');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'largest-containment-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

// Retained: Session 1,000 + 100 + 18,000 = 19,100; Render 18,100 (94% of
// Session, a separate row); Payload 18,000 (99% of Render, folded into it by
// collapse mode); Other 5,000, outside both.
const file = writeSnapshot(path.join(dir, 'nested.heapsnapshot'), [
  {
    name: '(root)',
    type: 'synthetic',
    self: 0,
    edges: [
      ['session', 1],
      ['other', 4],
    ],
  },
  {name: 'FixtureSession', type: 'object', self: 1_000, edges: [['r', 2]]},
  {name: 'FixtureRender', type: 'object', self: 100, edges: [['p', 3]]},
  {name: 'FixturePayload', type: 'object', self: 18_000, edges: []},
  {name: 'FixtureOther', type: 'object', self: 5_000, edges: []},
]);
const snap = await heapAnalysis.getFullHeapFromFile(file);
hs.setSnapshot(snap, file, {
  fileName: path.basename(file),
  nodeCount: snap.nodes.length,
  edgeCount: snap.edges.length,
  totalSize: 24_100,
  env: 'unknown',
});
const idOf = name => {
  let id = null;
  snap.nodes.forEach(n => {
    if (n.name === name) id = n.id;
  });
  return id;
};

async function largest(input) {
  let shape;
  let handler;
  registerLargestObjects({
    tool: (...a) => {
      shape = a[2];
      handler = a.at(-1);
    },
  });
  const res = await handler(z.object(shape).parse(input), {});
  const text = res.content.map(c => c.text).join('\n');
  assert.notEqual(res.isError, true, text);
  return {text, data: res.structuredContent};
}

const rowOf = (text, name) =>
  text.split('\n').find(l => l.startsWith('| @') && l.includes(name));

test('a row inside an earlier row says which and how much', async () => {
  const {text, data} = await largest({});
  assert.match(rowOf(text, 'FixtureRender'), /inside #1 \(94%\)/, text);
  assert.doesNotMatch(rowOf(text, 'FixtureSession'), /inside #/, text);
  assert.doesNotMatch(rowOf(text, 'FixtureOther'), /inside #/, text);
  const render = data.objects.find(o => o.name === 'FixtureRender');
  assert.deepEqual(render.contained_in, {
    rank: 1,
    id: idOf('FixtureSession'),
    pct: 94,
  });
  assert.equal(render.rank, 2);
  const other = data.objects.find(o => o.name === 'FixtureOther');
  assert.equal(other.contained_in, null);
  assert.match(text, /count them once/, text);
});

test('the nearest earlier row, also on a later page', async () => {
  const {text, data} = await largest({collapse_subtrees: false, offset: 2});
  // Payload is row 3, inside Render (#2), not only Session (#1).
  assert.match(rowOf(text, 'FixturePayload'), /inside #2 \(99%\)/, text);
  assert.equal(data.objects[0].contained_in.rank, 2);
});

test('dedupe_nested drops nested rows and names their top-level row', async () => {
  const {text, data} = await largest({
    collapse_subtrees: false,
    dedupe_nested: true,
  });
  assert.equal(rowOf(text, 'FixtureRender'), undefined, text);
  assert.equal(rowOf(text, 'FixturePayload'), undefined, text);
  assert.ok(rowOf(text, 'FixtureSession'), text);
  assert.ok(rowOf(text, 'FixtureOther'), text);
  assert.match(text, /Dropped 2 nested row\(s\)/, text);
  const sessionId = idOf('FixtureSession');
  assert.match(
    text,
    new RegExp(`FixturePayload [^;]*inside #1 \`@${sessionId}\` \\(94%\\)`),
    text,
  );
  assert.deepEqual(
    data.nested_dropped.map(o => [o.name, o.contained_in.rank]),
    [
      ['FixtureRender', 1],
      ['FixturePayload', 1],
    ],
  );
  assert.equal(data.pagination.next_offset, null);
});

test('nestedRowContainment: siblings are not nested, ties are', () => {
  let next = 1;
  const node = (size, dom) => ({
    id: (next += 2),
    retainedSize: size,
    dominatorNode: dom,
  });
  const root = node(1000, null);
  root.dominatorNode = root;
  const a = node(500, root);
  const b = node(400, root);
  const a1 = node(300, a);
  const a1x = node(300, a1);
  const deep = node(10, a1x);
  // a1x before its equal-size parent a1: still inside it.
  const got = nestedRowContainment([a, b, a1x, a1, deep]);
  assert.equal(got[0], null);
  assert.equal(got[1], null);
  assert.deepEqual(got[2].nearest, {rank: 4, id: a1.id, pct: 100});
  assert.deepEqual(got[2].outermost, {rank: 1, id: a.id, pct: 60});
  assert.deepEqual(got[3].nearest, {rank: 1, id: a.id, pct: 60});
  assert.deepEqual(got[4].nearest, {rank: 3, id: a1x.id, pct: 3});
  assert.deepEqual(got[4].outermost, {rank: 1, id: a.id, pct: 2});
});

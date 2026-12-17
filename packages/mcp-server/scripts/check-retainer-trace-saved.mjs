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
 * `memlab_retainer_trace` takes a saved set (`from_result` / `population`,
 * as `memlab_retainer_summary` does) and traces its newest node, saying so;
 * a node it cannot trace points at `memlab_get_referrers` by `node_id`.
 *
 *   npm run build-pkg && node scripts/check-retainer-trace-saved.mjs
 *
 * Runs against the BUILT dist/, on a heap snapshot of this process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerRetainerTrace} = await load('tools/retainer-trace.js');
const {savePopulationAcross} = await load('result-handles.js');
const hs = await load('heap-state.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retainer-trace-saved-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class TraceSavedFixture {}
globalThis.__traceSavedFixture = [
  new TraceSavedFixture(),
  new TraceSavedFixture(),
];
const file = v8.writeHeapSnapshot(path.join(dir, 'one.heapsnapshot'));
delete globalThis.__traceSavedFixture;

const snap = await heapAnalysis.getFullHeapFromFile(file);
const handle = hs.setSnapshot(snap, file, {
  fileName: path.basename(file),
  nodeCount: snap.nodes.length,
  edgeCount: snap.edges.length,
  totalSize: 0,
  env: 'node',
}).handle;
hs.setCurrentSnapshot(handle);
const ids = [];
snap.nodes.forEach(n => {
  if (n.name === 'TraceSavedFixture' && n.type === 'object') ids.push(n.id);
});
savePopulationAcross('fixtures', [
  {label: path.basename(file), handle, file, ids},
]);

let shape;
let handler;
registerRetainerTrace({
  tool: (_n, _d, s, cb) => {
    shape = s;
    handler = cb;
  },
});
const call = async args =>
  (await handler(z.object(shape).parse(args), {})).content
    .map(c => c.text ?? '')
    .join('\n');

test('a saved set traces its newest node and says which', async () => {
  assert.equal(ids.length, 2);
  const newest = Math.max(...ids);
  const text = await call({from_result: 'fixtures'});
  assert.match(
    text,
    new RegExp(
      `^_Tracing @${newest}, the newest of 2 node\\(s\\) in \`fixtures\``,
    ),
  );
  assert.match(text, /__traceSavedFixture/);
  assert.match(await call({population: 'saved:fixtures'}), /the newest of 2/);
});

test('nothing to trace, or an unknown set, is refused', async () => {
  assert.match(await call({}), /Pass `node_id`, or a saved set/);
  assert.match(
    await call({from_result: 'nope'}),
    /No saved result named "nope"/,
  );
});

test('a node with referrers but no path points at get_referrers by node_id', async () => {
  const real = snap.getNodeById.bind(snap);
  snap.getNodeById = id =>
    id === 987654321
      ? {
          id,
          name: 'Unpathed',
          type: 'object',
          hasPathEdge: false,
          numOfReferrers: 2,
        }
      : real(id);
  try {
    const text = await call({node_id: 987654321});
    assert.match(text, /`memlab_get_referrers` with node_id 987654321/);
    assert.doesNotMatch(text, /with traced/);
  } finally {
    snap.getNodeById = real;
  }
});

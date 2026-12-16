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
 * `memlab_sweep`'s top-retained rows and `memlab_quick_diagnosis`'s largest
 * objects mark a row inside an earlier row's dominator subtree
 * `inside #k (NN%)`, as `memlab_largest_objects` does, so the two are not
 * added up.
 *
 *   npm run build-pkg && node scripts/check-nested-row-marks.mjs
 *
 * Runs against the BUILT dist/. The snapshot is a real heap snapshot of this
 * process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {insideMark, nestedRowsNote} = await load('utils.js');
const {registerSweep} = await load('tools/sweep.js');
const {registerQuickDiagnosis} = await load('tools/quick-diagnosis.js');
const {installAnalysisGuardrail} = await load('guardrail.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-rows-'));

class NestedOuterFixture {
  constructor() {
    this.inner = new NestedInnerFixture();
    this.extra = Array.from({length: 40000}, (_, i) => ({i}));
  }
}
class NestedInnerFixture {
  constructor() {
    this.items = Array.from({length: 60000}, (_, i) => ({i, s: `v${i}`}));
  }
}
globalThis.__nestedFixture = new NestedOuterFixture();
const file = v8.writeHeapSnapshot(path.join(dir, 'nested.heapsnapshot'));
delete globalThis.__nestedFixture;

test('insideMark and nestedRowsNote', () => {
  assert.equal(insideMark(null), '');
  assert.equal(
    insideMark({nearest: {rank: 2, id: 9, pct: 41}}),
    'inside #2 (41%) · ',
  );
  assert.equal(
    insideMark({nearest: {rank: 2, id: 9, pct: 41}}, 'id'),
    'inside @9 (41%) · ',
  );
  assert.equal(nestedRowsNote(0), null);
  assert.match(nestedRowsNote(3), /^_3 row\(s\) marked `inside #k \(NN%\)`/);
  assert.match(
    nestedRowsNote(3, 'id'),
    /^_3 row\(s\) marked `inside @id \(NN%\)`/,
  );
});

function fakeServer() {
  const handlers = new Map();
  let wrapped = null;
  const server = {
    server: {
      setRequestHandler: (_s, h) => {
        wrapped = h;
      },
    },
    tool: (...a) => {
      handlers.set(a[0], {shape: a[2], handler: a[a.length - 1]});
      return {};
    },
  };
  installAnalysisGuardrail(server);
  server.server.setRequestHandler({}, async req => {
    const {shape, handler} = handlers.get(req.params.name);
    return handler(z.object(shape).parse(req.params.arguments ?? {}), {});
  });
  const call = (name, args) =>
    wrapped({method: 'tools/call', params: {name, arguments: args}}, {});
  return {server, call};
}

// Resident, as after a load.
const hs = await load('heap-state.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;
const snap = await heapAnalysis.getFullHeapFromFile(file);
hs.setSnapshot(
  snap,
  file,
  {
    fileName: 'nested.heapsnapshot',
    nodeCount: snap.nodes.length,
    edgeCount: snap.edges.length,
    totalSize: 0,
    env: 'browser',
  },
  {replace: false},
);

const {server, call} = fakeServer();
registerSweep(server);
registerQuickDiagnosis(server);
const text = r => r.content.map(c => c.text).join('\n');
const rowOf = (t, name) =>
  t.split('\n').find(l => new RegExp(`\\| ${name}\\s+\\|`).test(l)) ?? '';

test('sweep marks the inner object inside the outer one', async () => {
  const t = text(await call('memlab_sweep', {paths: [file], detail: 'full'}));
  const inner = rowOf(t, 'NestedInnerFixture');
  assert.ok(inner !== '', t.slice(0, 3000));
  assert.match(inner, /inside #1 \(\d+%\) · NestedOuterFixture\.inner/);
  // The first row is inside nothing.
  assert.doesNotMatch(
    t.split('\n').find(l => /^\| 1 /.test(l)) ?? '',
    /inside #/,
  );
  assert.match(t, /row\(s\) marked `inside #k \(NN%\)`/);
});

test('quick_diagnosis marks it by the ID it shows, having no row numbers', async () => {
  const t = text(await call('memlab_quick_diagnosis', {top_objects: 20}));
  const inner = rowOf(t, 'NestedInnerFixture');
  assert.ok(inner !== '', t.slice(0, 3000));
  const outer = rowOf(t, 'NestedOuterFixture');
  const outerId = /^\| (@\d+) /.exec(outer)?.[1];
  assert.ok(outerId != null, t.slice(0, 3000));
  assert.ok(inner.includes(`inside ${outerId} (`), inner);
  assert.doesNotMatch(t, /inside #/);
  assert.match(t, /row\(s\) marked `inside @id \(NN%\)`/);
});

test('cleanup', () => {
  fs.rmSync(dir, {recursive: true, force: true});
});

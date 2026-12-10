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
 * `memlab_retainer_trace` always prints the node it was asked about and its
 * direct holder, even when both are V8-internal or native nodes, and its
 * header says how many hops were folded.
 *
 *   npm run build-pkg && node scripts/check-retainer-trace-hops.mjs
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
if (!fs.existsSync(path.join(dist, 'tools/retainer-trace.js'))) {
  console.error('check-retainer-trace-hops: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerRetainerTrace} = await load('tools/retainer-trace.js');
const {registerLoadSnapshot} = await load('tools/load-snapshot.js');
const {getSnapshot} = await load('heap-state.js');

async function callTool(register, input) {
  let reg;
  register({tool: (...args) => (reg = args)});
  const shape = reg.find(
    a =>
      a != null &&
      typeof a === 'object' &&
      Object.values(a).some(v => v?._def != null),
  );
  const res = await reg.at(-1)(z.object(shape ?? {}).parse(input));
  return res.content.map(c => c.text).join('\n');
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retainer-trace-hops-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class TraceHolderFixture {
  constructor() {
    this.entries = Array.from({length: 40}, (_, i) => ({i}));
    this.nested = new Map([[1, new Map([[1, new NestedLeafFixture()]])]]);
  }
}
class NestedLeafFixture {}
globalThis.__traceHolderFixture = new TraceHolderFixture();
const file = v8.writeHeapSnapshot(path.join(dir, 'hops.heapsnapshot'));
delete globalThis.__traceHolderFixture;

test('a trace to an internal node ends at that node, not a hop above it', async () => {
  await callTool(registerLoadSnapshot, {file_path: file, quiet: true});
  // The backing store of `entries`: an `array` node, which the default view
  // folds as internal.
  let target = null;
  getSnapshot().nodes.forEach(node => {
    if (target != null || node.name !== 'Array' || node.type !== 'object') {
      return;
    }
    const holder = node.referrers.find(
      e =>
        e.name_or_index === 'entries' &&
        e.fromNode.name === 'TraceHolderFixture',
    );
    if (holder == null) return;
    const store = node.references.find(e => e.name_or_index === 'elements');
    if (store != null && store.toNode.type === 'array') target = store.toNode;
  });
  assert.ok(target != null, 'found the backing store');
  const text = await callTool(registerRetainerTrace, {node_id: target.id});
  const tree = text.slice(text.indexOf('(top = GC root'));
  assert.match(tree, new RegExp(`@${target.id}\\b`), text);
  assert.match(tree, /\.elements/, text);
});

test('a folded internal hop is counted in the header', async () => {
  let leaf = null;
  getSnapshot().nodes.forEach(node => {
    if (
      leaf == null &&
      node.name === 'NestedLeafFixture' &&
      node.type === 'object'
    ) {
      leaf = node;
    }
  });
  assert.ok(leaf != null);
  const text = await callTool(registerRetainerTrace, {node_id: leaf.id});
  assert.match(
    text,
    /\(\d+ nodes; \d+ shown, 1 internal folded where marked, `expand: true` prints every hop\)/,
    text,
  );
  assert.match(text, new RegExp(`@${leaf.id} NestedLeafFixture`), text);
});

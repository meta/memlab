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
 * header says how many hops were folded. `compact: true` prints only the
 * app-meaningful hops on one line and a "Fix: cut …" sentence.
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
const {
  registerRetainerTrace,
  compactRetainerHops,
  formatCompactHops,
  retainerFixSentence,
} = await load('tools/retainer-trace.js');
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
class ClosureHeldFixture {}
globalThis.__traceHolderFixture = new TraceHolderFixture();
globalThis.__traceClosureFixture = (() => {
  const heldByClosure = new ClosureHeldFixture();
  return () => heldByClosure;
})();
globalThis.__traceBufferFixture = {view: new Uint8Array(32 * 1024)};
// Two objects share one view: cutting either `.view` frees nothing.
globalThis.__traceSharedViewFixture = (() => {
  const view = new Uint8Array(48 * 1024);
  return {a: {view}, b: {view}};
})();
const file = v8.writeHeapSnapshot(path.join(dir, 'hops.heapsnapshot'));
delete globalThis.__traceHolderFixture;
delete globalThis.__traceClosureFixture;
delete globalThis.__traceBufferFixture;
delete globalThis.__traceSharedViewFixture;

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

function findNode(pred) {
  let found = null;
  getSnapshot().nodes.forEach(node => {
    if (found == null && pred(node)) found = node;
  });
  assert.ok(found != null, 'fixture node found');
  return found;
}

test('compact: app-meaningful hops on one line, and the holder and edge to cut', async () => {
  const entry = findNode(
    n =>
      n.type === 'object' &&
      n.referrers.some(
        e =>
          String(e.name_or_index) === '3' &&
          e.fromNode.type === 'array' &&
          e.fromNode.referrers.some(r =>
            r.fromNode.referrers.some(
              rr =>
                rr.name_or_index === 'entries' &&
                rr.fromNode.name === 'TraceHolderFixture',
            ),
          ),
      ),
  );
  const text = await callTool(registerRetainerTrace, {
    node_id: entry.id,
    compact: true,
  });
  const chain = text.split('\n').find(l => l.startsWith('root → '));
  assert.ok(chain, text);
  assert.match(
    chain,
    new RegExp(
      `\\.__traceHolderFixture → TraceHolderFixture @\\d+ \\.entries\\[3\\] → Object @${entry.id}$`,
    ),
    text,
  );
  assert.doesNotMatch(chain, /system \/|\(object elements\)|→ Array @/);
  assert.match(text, /compact \(\d+ of \d+ nodes; internals skipped/);
  assert.match(
    text,
    /> \*\*Fix: cut `TraceHolderFixture\.entries\[3\]` \(@\d+\)\.\*\*/,
    text,
  );
  // One line of path, one fix sentence: far shorter than the full trace.
  const full = await callTool(registerRetainerTrace, {node_id: entry.id});
  assert.ok(text.length < full.length, `${text.length} vs ${full.length}`);
});

test('compact: a closure variable is named as one', async () => {
  const held = findNode(
    n => n.name === 'ClosureHeldFixture' && n.type === 'object',
  );
  const text = await callTool(registerRetainerTrace, {
    node_id: held.id,
    compact: true,
  });
  assert.match(text, /\.heldByClosure → ClosureHeldFixture @\d+/, text);
  assert.match(text, /Fix: cut closure variable `heldByClosure`/, text);
});

test('compact: a native backing store target is kept, its holder named', async () => {
  const store = findNode(
    n =>
      n.name === 'system / JSArrayBufferData' &&
      n.self_size === 32 * 1024 &&
      n.hasPathEdge,
  );
  const text = await callTool(registerRetainerTrace, {
    node_id: store.id,
    compact: true,
  });
  const chain = text.split('\n').find(l => l.startsWith('root → '));
  assert.match(chain, new RegExp(`system / JSArrayBufferData @${store.id}$`));
  assert.match(chain, /\.view → Uint8Array @\d+/, text);
  assert.match(
    text,
    /Fix: cut `Object\.view` \(@\d+\)\.\*\* It holds @\d+ `Uint8Array`, which keeps @\d+ `system \/ JSArrayBufferData`/,
    text,
  );
});

test('compact: the other-references warning counts holders of the node whose edge is cut', async () => {
  const store = findNode(
    n =>
      n.name === 'system / JSArrayBufferData' &&
      n.self_size === 48 * 1024 &&
      n.hasPathEdge,
  );
  const text = await callTool(registerRetainerTrace, {
    node_id: store.id,
    compact: true,
  });
  const view =
    /Fix: cut `Object\.view` \(@\d+\)\.\*\* It holds @(\d+) `Uint8Array`/.exec(
      text,
    );
  assert.ok(view, text);
  assert.match(
    text,
    new RegExp(
      `This is one of 2 references to @${view[1]}: .*seed_node_ids: \\[${view[1]}\\]`,
    ),
    text,
  );
});

test('the default trace has no compact line or fix sentence', async () => {
  const leaf = findNode(
    n => n.name === 'NestedLeafFixture' && n.type === 'object',
  );
  const text = await callTool(registerRetainerTrace, {node_id: leaf.id});
  assert.doesNotMatch(text, /^root → /m);
  assert.doesNotMatch(text, /Fix: cut/);
  assert.doesNotMatch(text, /compact \(/);
});

test('compact: a root or V8 internal is never forced in as the holder to cut', () => {
  const fake = (id, name, type) => ({
    id,
    name,
    type,
    self_size: 40,
    retainedSize: 40,
    forEachReference: () => {},
  });
  const target = fake(901, 'TargetFixture', 'object');
  const holders = [
    fake(9, '(Global handles)', 'synthetic'),
    fake(11, 'system / Context', 'object'),
    fake(13, '', 'array'),
  ];
  for (const holder of holders) {
    const hops = compactRetainerHops([
      {node: fake(1, '', 'synthetic'), edgeName: 4, edgeType: 'element'},
      {node: holder, edgeName: 12, edgeType: 'element'},
      {node: target},
    ]);
    assert.deepEqual(
      hops.map(h => h.node.id),
      [901],
      holder.name || holder.type,
    );
    const fix = retainerFixSentence(hops);
    assert.match(
      fix,
      /No holder on this path\.\*\* @901 .* hangs directly off a root/,
    );
    assert.doesNotMatch(fix, /Fix: cut/);
  }
  // A plain `Array` is an object the app can clear, so it is still kept.
  const hops = compactRetainerHops([
    {node: fake(1, '', 'synthetic'), edgeName: 4, edgeType: 'element'},
    {node: fake(15, 'Array', 'object'), edgeName: 3, edgeType: 'element'},
    {node: target},
  ]);
  assert.deepEqual(
    hops.map(h => h.node.id),
    [15, 901],
  );
  assert.match(retainerFixSentence(hops), /Fix: cut `Array\[3\]` \(@15\)/);
});

test('compact: a cuttable holder above a storage node is kept', () => {
  const fake = (id, name, type) => ({
    id,
    name,
    type,
    self_size: 40,
    retainedSize: 40,
    forEachReference: () => {},
  });
  const hops = compactRetainerHops([
    {node: fake(1, '', 'synthetic'), edgeName: 4, edgeType: 'element'},
    {
      node: fake(15, 'Array', 'object'),
      edgeName: 'elements',
      edgeType: 'internal',
    },
    {
      node: fake(17, '(object elements)', 'array'),
      edgeName: 3,
      edgeType: 'element',
    },
    {node: fake(901, 'TargetFixture', 'object')},
  ]);
  assert.deepEqual(
    hops.map(h => h.node.id),
    [15, 901],
  );
  const fix = retainerFixSentence(hops);
  assert.match(fix, /Fix: cut `Array\[3\]` \(@15\)/, fix);
  assert.doesNotMatch(fix, /No holder on this path/);
});

test('compact: a long edge name is cut whole in the fix sentence, clipped only on the path line', () => {
  const fake = (id, name, type) => ({
    id,
    name,
    type,
    self_size: 40,
    retainedSize: 40,
    forEachReference: () => {},
  });
  const long = 'registeredSubscriptionCallbacksByChannelFixture';
  const hops = compactRetainerHops([
    {node: fake(1, '', 'synthetic'), edgeName: 2, edgeType: 'element'},
    {
      node: fake(15, 'subscribeFixture', 'closure'),
      edgeName: 'context',
      edgeType: 'internal',
    },
    {
      node: fake(17, 'system / Context', 'object'),
      edgeName: long,
      edgeType: 'context',
    },
    {node: fake(901, 'TargetFixture', 'object')},
  ]);
  assert.deepEqual(
    hops.map(h => h.node.id),
    [15, 901],
  );
  assert.equal(hops[1].via, `.${long}`);
  assert.match(
    retainerFixSentence(hops),
    new RegExp(`Fix: cut closure variable \`${long}\` of \`subscribeFixture\``),
  );
  assert.match(
    formatCompactHops(hops),
    /\.registeredSubscriptionCallbacksBy\w*… → /,
  );
});

test('compact: a long edge name with dots or brackets is clipped on the path line too', () => {
  const fake = (id, name, type) => ({
    id,
    name,
    type,
    self_size: 40,
    retainedSize: 40,
    forEachReference: () => {},
  });
  const url = 'cdn.example.com/static/js/bundles/app.main.chunk.v2.min.js';
  const hops = compactRetainerHops([
    {node: fake(1, '', 'synthetic'), edgeName: 2, edgeType: 'element'},
    {
      node: fake(15, 'ModuleCacheFixture', 'object'),
      edgeName: url,
      edgeType: 'property',
    },
    {node: fake(901, 'TargetFixture', 'object')},
  ]);
  assert.equal(hops[1].via, `.${url}`);
  assert.match(
    retainerFixSentence(hops),
    /`ModuleCacheFixture\.cdn\.example\.com\/static\/js\/bundles\/app\.main\.chunk\.v2\.min\.js`/,
  );
  const line = formatCompactHops(hops);
  assert.ok(line.includes(`.${url.slice(0, 39)}… → `), line);
  assert.ok(!line.includes(url), line);
});

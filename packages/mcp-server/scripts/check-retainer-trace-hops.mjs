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
  productionPathItems,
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
class EphemeronKeyFixture {}
class EphemeronOnlyFixture {}
class EphemeronBothFixture {}
class EphemeronNestedFixture {}
// `only` is held only through a WeakMap entry; `both` through one as well as
// through a longer chain of strong references; `nested` through an entry whose
// key is itself held only through another WeakMap entry.
globalThis.__traceEphemeronFixture = (() => {
  const map = new WeakMap();
  const key = new EphemeronKeyFixture();
  map.set(key, new EphemeronOnlyFixture());
  const both = new EphemeronBothFixture();
  const bothKey = new EphemeronKeyFixture();
  map.set(bothKey, both);
  const outerKey = new EphemeronKeyFixture();
  const innerKey = new EphemeronKeyFixture();
  const outer = new WeakMap([[outerKey, innerKey]]);
  map.set(innerKey, new EphemeronNestedFixture());
  return {key, bothKey, outerKey, map, outer, deep: {a: {b: {c: {both}}}}};
})();
class DevRerouteFixture {}
class DevStrongOnlyFixture {}
class MultiKeyValueFixture {}
class DevKeyValueFixture {}
class DevOnlyKeyValueFixture {}
globalThis.__traceDevEphemeronFixture = (() => {
  const map = new WeakMap();
  const key = new EphemeronKeyFixture();
  const otherKey = new EphemeronKeyFixture();
  const rerouted = new DevRerouteFixture();
  const devStrongOnly = new DevStrongOnlyFixture();
  const multi = new MultiKeyValueFixture();
  const devKey = new EphemeronKeyFixture();
  const devOnlyKey = new EphemeronKeyFixture();
  map.set(key, rerouted);
  map.set(otherKey, devStrongOnly);
  map.set(devKey, new DevKeyValueFixture());
  map.set(devOnlyKey, new DevOnlyKeyValueFixture());
  const multiMap = new WeakMap([
    [key, multi],
    [otherKey, multi],
  ]);
  return {
    map,
    multiMap,
    key,
    otherKey,
    dev: {nested: {_debugStack: {rerouted, devStrongOnly}}},
    keys: [{_debugStack: devKey}, {_debugStack: devOnlyKey}],
    production: {a: {b: {c: {d: {rerouted, devKey}}}}},
  };
})();
const file = v8.writeHeapSnapshot(path.join(dir, 'hops.heapsnapshot'));
delete globalThis.__traceDevEphemeronFixture;
delete globalThis.__traceEphemeronFixture;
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

test('expand: true overrides compact: true and prints every hop', async () => {
  const leaf = findNode(
    n => n.name === 'NestedLeafFixture' && n.type === 'object',
  );
  const expanded = await callTool(registerRetainerTrace, {
    node_id: leaf.id,
    expand: true,
  });
  const both = await callTool(registerRetainerTrace, {
    node_id: leaf.id,
    expand: true,
    compact: true,
  });
  assert.doesNotMatch(both, /compact \(/);
  assert.doesNotMatch(both, /^root → /m);
  assert.doesNotMatch(both, /internal folded where marked/);
  assert.equal(both, expanded);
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
    /\.registeredSubscripti…\w*ChannelFixture → /,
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
  // Clipped in the middle: the file name at its end survives.
  assert.ok(line.includes(`.${url.slice(0, 20)}…${url.slice(-19)} → `), line);
  assert.ok(!line.includes(url), line);
});

const keyHolding = (target, prop) =>
  findNode(
    n =>
      n.name === 'EphemeronKeyFixture' &&
      n.referrers.some(e => e.name_or_index === prop) &&
      n.references.some(e => e.toNode.id === target.id),
  );

test('a node held only through a WeakMap entry: retained only via ephemeron, and why the key is alive', async () => {
  const only = findNode(
    n => n.name === 'EphemeronOnlyFixture' && n.type === 'object',
  );
  const key = keyHolding(only, 'key');
  const text = await callTool(registerRetainerTrace, {node_id: only.id});
  assert.match(
    text,
    new RegExp(
      `it is retained only via ephemeron\\*\\* \\(the \`\\[ephemeron key=@${key.id}\\]\``,
    ),
    text,
  );
  const lines = text.split('\n');
  const at = lines.findIndex(l =>
    l.startsWith(
      `retained only via ephemeron; key @${key.id} \`EphemeronKeyFixture\` alive because:`,
    ),
  );
  assert.ok(at >= 0, text);
  assert.match(
    lines[at + 1],
    new RegExp(`\\.key → EphemeronKeyFixture @${key.id}$`),
  );
  assert.match(text, new RegExp(`\\[ephemeron key=@${key.id}\\]`));
  // The generic "re-trace from the key" caveat is answered, not repeated.
  assert.doesNotMatch(text, /Re-trace from the key/);
});

test('a node also held strongly: the strong path is shown by default, the ephemeron one on request', async () => {
  const both = findNode(
    n => n.name === 'EphemeronBothFixture' && n.type === 'object',
  );
  const text = await callTool(registerRetainerTrace, {node_id: both.id});
  assert.match(
    text,
    /Strong references only: the shortest path \(\d+ nodes\) crosses a WeakMap key→value \(ephemeron\) hop/,
    text,
  );
  assert.match(
    text,
    new RegExp(`\\.both → @${both.id} EphemeronBothFixture`),
    text,
  );
  assert.doesNotMatch(text, /\[ephemeron key=/, text);
  assert.doesNotMatch(text, /retained only via ephemeron/, text);
  const raw = await callTool(registerRetainerTrace, {
    node_id: both.id,
    strong_only: false,
  });
  assert.doesNotMatch(raw, /Strong references only/);
  assert.match(raw, /\[ephemeron key=@\d+\]/, raw);
  const compact = await callTool(registerRetainerTrace, {
    node_id: both.id,
    compact: true,
  });
  assert.match(
    compact,
    /\.deep → .* \.c → Object @\d+ \.both → EphemeronBothFixture/,
    compact,
  );
});

test('a key that is itself held only through a WeakMap entry is explained in turn', async () => {
  const nested = findNode(
    n => n.name === 'EphemeronNestedFixture' && n.type === 'object',
  );
  const inner = findNode(
    n =>
      n.name === 'EphemeronKeyFixture' &&
      n.references.some(e => e.toNode.id === nested.id),
  );
  const outerKey = findNode(
    n =>
      n.name === 'EphemeronKeyFixture' &&
      n.referrers.some(e => e.name_or_index === 'outerKey'),
  );
  const text = await callTool(registerRetainerTrace, {node_id: nested.id});
  const lines = text.split('\n');
  const at = lines.findIndex(l =>
    l.startsWith(`retained only via ephemeron; key @${inner.id} `),
  );
  assert.ok(at >= 0, text);
  assert.ok(
    lines[at + 1].startsWith(
      `  retained only via ephemeron; key @${outerKey.id} \`EphemeronKeyFixture\` alive because:`,
    ),
    text,
  );
  assert.match(
    lines[at + 2],
    new RegExp(`^    .*\\.outerKey → EphemeronKeyFixture @${outerKey.id}$`),
  );
});

test('production rerouting prefers a longer strong path to a WeakMap shortcut', async () => {
  const target = findNode(
    n => n.name === 'DevRerouteFixture' && n.type === 'object',
  );
  const text = await callTool(registerRetainerTrace, {
    node_id: target.id,
    compact: true,
  });
  assert.match(text, /^Production retainer trace/);
  assert.match(text, /\.production → .* \.rerouted → DevRerouteFixture/);
  assert.doesNotMatch(text, /\[weak\]|\[ephemeron key=/);
});

test('a dev-only strong path is not replaced by a WeakMap path or offered as a production fix', async () => {
  const target = findNode(
    n => n.name === 'DevStrongOnlyFixture' && n.type === 'object',
  );
  for (const compact of [false, true]) {
    const text = await callTool(registerRetainerTrace, {
      node_id: target.id,
      compact,
    });
    assert.match(text, /^Retainer trace/);
    assert.match(text, /No strong path avoids DEV edges/);
    assert.doesNotMatch(text, /\[weak\]|\[ephemeron key=|Fix: cut/);
  }
});

test('ephemeron-only trace warns once per other key and does not suggest a cut', async () => {
  const target = findNode(
    n => n.name === 'MultiKeyValueFixture' && n.type === 'object',
  );
  for (const compact of [false, true]) {
    const text = await callTool(registerRetainerTrace, {
      node_id: target.id,
      compact,
    });
    assert.match(text, new RegExp(`Other possible holders of @${target.id}:`));
    assert.match(text, /WeakMap entries with 1 other key\(s\)/);
    assert.doesNotMatch(text, /Fix: cut/);
  }
});

test('the ephemeron key trace follows exclude_dev and labels a dev-only strong path', async () => {
  const target = findNode(
    n => n.name === 'DevKeyValueFixture' && n.type === 'object',
  );
  const targetWithDevOnlyKey = findNode(
    n => n.name === 'DevOnlyKeyValueFixture' && n.type === 'object',
  );
  const keyPath = text => {
    const lines = text.split('\n');
    const at = lines.findIndex(line =>
      line.startsWith('retained only via ephemeron; key @'),
    );
    assert.ok(at >= 0, text);
    return lines[at + 1];
  };
  const production = await callTool(registerRetainerTrace, {
    node_id: target.id,
  });
  assert.match(
    keyPath(production),
    /\.production → .+\.devKey → EphemeronKeyFixture @\d+/,
  );
  assert.doesNotMatch(keyPath(production), /_debugStack/);
  const raw = await callTool(registerRetainerTrace, {
    node_id: target.id,
    exclude_dev: false,
  });
  assert.match(
    keyPath(raw),
    /\._debugStack → EphemeronKeyFixture @\d+.*DEV edge/,
  );
  const fallback = await callTool(registerRetainerTrace, {
    node_id: targetWithDevOnlyKey.id,
  });
  assert.match(
    keyPath(fallback),
    /\._debugStack → EphemeronKeyFixture @\d+.*No strong path avoids DEV edges/,
  );
});

test('a rerouted weak hop is tagged once, by its edge type', () => {
  const a = {id: 1, name: 'A'};
  const b = {id: 2, name: 'B'};
  const c = {id: 3, name: 'C'};
  const items = productionPathItems([
    {node: a, edgeName: 'ref (weak)', edgeType: 'weak'},
    {node: b, edgeName: 'keep', edgeType: 'property'},
    {node: c, edgeName: ''},
  ]);
  assert.deepEqual(
    items.map(i => [i.edgeName, i.edgeType]),
    [
      ['ref', 'weak'],
      ['keep', 'property'],
      [undefined, undefined],
    ],
  );
});

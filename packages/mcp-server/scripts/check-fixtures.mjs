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
 * Fixture checks: drive the BUILT server over stdio against snapshots this
 * script makes itself, and assert invariants every report must keep.
 *
 *   npm run build-pkg && node scripts/check-fixtures.mjs
 *
 * Fixtures: the hand-built scope-tree snapshots in fixtures/ (exact expected
 * answers) and a real Node.js snapshot of this process (shape invariants:
 * shares never exceed 100%, partitions add up, paging is complete and
 * deterministic, structured results carry their snapshot).
 */
/* global globalThis */
import './test-isolation.mjs';
import {spawn} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import v8 from 'v8';
import {fileURLToPath, pathToFileURL} from 'url';
import {writeScopeFixtures} from './fixtures/scope-snapshots.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, '..', 'dist', 'index.js');
if (!fs.existsSync(server)) {
  console.error('check-fixtures: dist/index.js is missing; build first.');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memlab-fixtures-'));
const scope = writeScopeFixtures(path.join(tmp, 'scope'));
// Something recognizable to find in the Node.js snapshot.
globalThis.__fixtureRecords = Array.from({length: 500}, (_, i) => ({
  id: i,
  label: `record-${i}`,
}));
// A chain of near-equal retained sizes that collapse mode folds into one
// group, then distinct arrays: the largest-objects candidate list stays
// capped while its groups run out, the case its paging has to get right.
let chainTail = {payload: new Array(200_000).fill(1.5)};
for (let i = 0; i < 100; i++) chainTail = {next: chainTail, i};
globalThis.__fixtureChain = chainTail;
globalThis.__fixtureArrays = Array.from({length: 60}, (_, i) =>
  new Array(20_000 - i * 100).fill(2.5),
);
// A class with an exact, small instance count.
class FixtureWidget {}
globalThis.__fixtureWidgets = [
  new FixtureWidget(),
  new FixtureWidget(),
  new FixtureWidget(),
];
// The widgets again, in a Map one property away from a findable class.
class FixtureWidgetIndex {
  constructor(widgets) {
    this.byName = new Map(widgets.map((w, i) => [`w${i}`, w]));
  }
}
globalThis.__fixtureWidgetIndex = new FixtureWidgetIndex(
  globalThis.__fixtureWidgets,
);
// A class that is reachable but has no instances.
class FixtureUnusedWidget {}
globalThis.__fixtureUnusedWidget = FixtureUnusedWidget;
// A function-style class with no instances, and two handlers named alike.
function FixtureFnUnused() {}
globalThis.__fixtureFnUnused = FixtureFnUnused;
globalThis.__fixtureHandlers = [0, 1].map(() => function fixtureHandler() {});
globalThis.__fixtureLoneHandler = function fixtureLoneHandler() {};
// Two views of one subtree (a holder and its payload) with more equal-size
// arrays than any fixed look-back window between them in size-then-scan order:
// collapse mode must still fold the payload into its holder.
function makePlateauArray() {
  const a = [];
  for (let i = 0; i < 30_000; i++) a.push(i + 0.5);
  return a;
}
globalThis.__fixturePlateau = Array.from({length: 70}, makePlateauArray);
globalThis.__fixturePlateauHolder = {plateauPayload: makePlateauArray()};
// Enough instances of one class to page past the bounded-heap threshold.
class FixtureMany {
  constructor(n) {
    this.n = n;
  }
}
globalThis.__fixtureMany = Array.from(
  {length: 12_000},
  (_, i) => new FixtureMany(i),
);
// A long class name, to check the session name width against a per-call one.
class FixtureWidthProbeWithAVeryLongClassNameForNameWidthChecks {}
globalThis.__fixtureWidthProbe =
  new FixtureWidthProbeWithAVeryLongClassNameForNameWidthChecks();
// Models keyed by `fid`: a contact and a chat per user share an id (two
// types, not a copy); one message exists twice (a copy).
class FixtureContact {
  constructor(fid) {
    this.fid = fid;
  }
}
class FixtureChat {
  constructor(fid) {
    this.fid = fid;
  }
}
class FixtureMsg {
  constructor(fid) {
    this.fid = fid;
  }
}
globalThis.__fixtureModels = [
  new FixtureContact('fixture-u1'),
  new FixtureChat('fixture-u1'),
  new FixtureContact('fixture-u2'),
  new FixtureChat('fixture-u2'),
  new FixtureMsg('fixture-m1'),
  new FixtureMsg('fixture-m1'),
  // Not given an id yet: not copies of each other.
  new FixtureMsg(''),
  new FixtureMsg(''),
];
// Fiber-shaped records: a row whose text lost both of its parameters.
class FiberNode {
  constructor(type, props, elementType = type) {
    this.elementType = elementType;
    this.type = type;
    this.memoizedProps = props;
    this.pendingProps = props;
    this.return = null;
    this.child = null;
    this.sibling = null;
    this.stateNode = null;
  }
}
function FixtureChatRow() {}
{
  const owner = new FiberNode(FixtureChatRow, {});
  const span = new FiberNode('span', {});
  span.return = owner;
  const parts = ['You added ', '', ' & ', ''].map(t => new FiberNode(null, t));
  span.child = parts[0];
  parts.forEach((p, i) => {
    p.return = span;
    p.sibling = parts[i + 1] ?? null;
  });
  const ok = new FiberNode('span', {children: 'You added Alice & Bob'});
  ok.return = owner;
  owner.child = span;
  span.sibling = ok;
  globalThis.__fixtureFibers = [owner, span, ok, ...parts];
}
// Rows that read fine: names in <b> between text fibers, a lone separator
// span, and two rows sharing a text and a title placeholder.
function FixtureMixedRow() {}
{
  const owner = new FiberNode(FixtureMixedRow, {});
  const mixed = new FiberNode('span', {});
  const kids = [
    new FiberNode(null, 'You added '),
    new FiberNode('b', {children: 'Brian'}),
    new FiberNode(null, ' & '),
    new FiberNode('b', {children: 'Alice'}),
  ];
  mixed.child = kids[0];
  kids.forEach((k, i) => {
    k.return = mixed;
    k.sibling = kids[i + 1] ?? null;
  });
  const sep = new FiberNode('span', {children: ' · '});
  const rows = [0, 1].map(
    () => new FiberNode('span', {children: '{count} items', title: '{name}'}),
  );
  const top = [mixed, sep, ...rows];
  owner.child = mixed;
  top.forEach((f, i) => {
    f.return = owner;
    f.sibling = top[i + 1] ?? null;
  });
  globalThis.__fixtureMixedFibers = [owner, ...top, ...kids];
}
// A component that passes its string `children` to a host element.
function FixtureLabelRow() {}
function FixtureLabel() {}
{
  const row = new FiberNode(FixtureLabelRow, {});
  const label = new FiberNode(FixtureLabel, {children: 'Send now'});
  const span = new FiberNode('span', {children: 'Send now'});
  row.child = label;
  label.return = row;
  label.child = span;
  span.return = label;
  globalThis.__fixtureLabelFibers = [row, label, span];
}
// A promise that never settles, gaining `.then` reactions between snapshots.
function fixturePendingHandler() {}
globalThis.__fixturePending = new Promise(() => {});
for (let i = 0; i < 5; i++) {
  globalThis.__fixturePending.then(fixturePendingHandler);
}
// Retained errors: one template held twice, plus error text in a string.
globalThis.__fixtureErrors = [
  new Error('fixture-error id=1'),
  new Error('fixture-error id=2'),
  JSON.parse(JSON.stringify('TypeError: fixture text failed at step 7')),
];
// An Error whose `.stack` was read, and a logged header + stack: one string
// whose first part is itself error text.
function fixtureRaiseReadStack() {
  const e = new Error('fixture-read-stack');
  void e.stack;
  return e;
}
// Built at run time and in a function: a source literal of the header, or an
// intermediate left on the stack, would be counted too.
function fixtureLoggedHeader() {
  return JSON.parse(
    JSON.stringify('TypeError'.concat(': fixture logged at step 9')),
  );
}
globalThis.__fixtureErrors.push(
  fixtureRaiseReadStack(),
  fixtureLoggedHeader() + '\n    at fixtureLogger (fixture.js:1:1)',
);
// Arrays a snapshot records no element edges for, and one it does.
globalThis.__fixtureSmis = Array.from({length: 1000}, (_, i) => i);
globalThis.__fixtureDoubles = Array.from({length: 1000}, (_, i) => i + 0.5);
// eslint-disable-next-line no-sparse-arrays
globalThis.__fixtureHoley = [1.5, , 3.5];
globalThis.__fixtureDict = [];
globalThis.__fixtureDict[1e5] = 1;
globalThis.__fixtureDictObj = [];
globalThis.__fixtureDictObj[1e5] = {};
globalThis.__fixtureObjArray = Array.from({length: 7}, () => ({}));
// A Map, read through its own node, its backing store and its hidden class.
globalThis.__fixtureMap = new Map([
  ['a', {}],
  ['b', {}],
]);
const nodeSnapshot = v8.writeHeapSnapshot(path.join(tmp, 'node.heapsnapshot'));
// Distinct long strings that exist only in the second snapshot. A flat
// string's class name is its content, so each is a "class" that grew.
// `padEnd` alone makes a concatenated string, which is not named by content.
globalThis.__fixtureLongStrings = Array.from({length: 5}, (_, i) =>
  JSON.parse(JSON.stringify(`fixture-long-string-${i}-`.padEnd(400, 'z'))),
);
for (let i = 0; i < 3; i++) {
  globalThis.__fixturePending.then(fixturePendingHandler);
}
// A message first seen, already copied, after the first rung.
globalThis.__fixtureModels.push(
  new FixtureMsg('fixture-m2'),
  new FixtureMsg('fixture-m2'),
  // An id made of an invisible character must not print as an empty cell.
  new FixtureMsg('fixture-\u200d'),
  new FixtureMsg('fixture-\u200d'),
  new FixtureMsg('fixture-\uf44d'),
  new FixtureMsg('fixture-\uf44d'),
);
globalThis.__fixtureErrors.push(
  new Error('fixture-error id=3'),
  new RangeError('fixture-late 5'),
);
const nodeSnapshotLater = v8.writeHeapSnapshot(
  path.join(tmp, 'node-later.heapsnapshot'),
);

const stateDir = path.join(tmp, 'state');
const child = spawn(process.execPath, [server], {
  stdio: ['pipe', 'pipe', 'ignore'],
  env: {...process.env, MEMLAB_STATE_DIR: stateDir},
});
// However the run ends, do not leave the server or the fixtures behind.
process.on('exit', () => {
  child.kill();
  fs.rmSync(tmp, {recursive: true, force: true});
});
let buf = '';
let nextId = 0;
const pending = new Map();
child.stdout.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});
// A crashed or wedged server must fail the run, not hang it.
const RPC_TIMEOUT_MS = 5 * 60 * 1000;
let exited = null;
child.on('exit', code => {
  // Keep the first reason: a timeout kills the child, which then exits.
  exited ??= `the server exited (code ${code})`;
  for (const resolve of pending.values()) {
    resolve({error: {message: exited}});
  }
  pending.clear();
});
// Writing to a server that already exited must not throw asynchronously.
child.stdin.on('error', () => {});
const rpc = (method, params) =>
  new Promise(resolve => {
    if (exited != null) {
      resolve({error: {message: exited}});
      return;
    }
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      // A server that stopped answering is wedged: fail every later call at
      // once instead of letting each wait out its own timeout.
      exited = `${method} got no reply in ${RPC_TIMEOUT_MS / 1000}s`;
      child.kill();
      resolve({error: {message: exited}});
    }, RPC_TIMEOUT_MS);
    pending.set(id, msg => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(
      JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n',
    );
  });
async function call(name, args = {}) {
  const r = await rpc('tools/call', {name, arguments: args});
  if (r.error) throw new Error(`${name}: ${r.error.message}`);
  const text = (r.result.content ?? []).map(c => c.text).join('\n');
  if (r.result.isError) throw new Error(`${name}: ${text.slice(0, 300)}`);
  return {text, data: r.result.structuredContent};
}

const results = [];
async function check(label, fn) {
  try {
    await fn();
    results.push([label, null]);
  } catch (err) {
    results.push([label, err instanceof Error ? err.message : String(err)]);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const init = await rpc('initialize', {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: {name: 'check-fixtures', version: '0'},
});
if (init.error) {
  console.error(`check-fixtures: ${init.error.message}`);
  process.exit(1);
}
child.stdin.write(
  JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n',
);

// Dead captured variables: exact answers on the scope-tree fixtures.
const deadExpected = {
  base: ['deadVar'],
  block: ['deadVar', 'blockDead'],
  missingVar: ['deadVar'],
  mixed: ['deadVar'],
  nested: ['y'],
  generators: ['done'],
  shared: ['deadVar'],
  aliased: ['deadVar'],
  deadShared: ['deadTwin', 'deadVar', 'deadVar'],
  selfHeld: ['deadVar'],
  ranked: ['deadSmall', 'deadVar', 'deadVar'],
};
for (const [name, expected] of Object.entries(deadExpected)) {
  await check(`dead_context_variables: ${name}`, async () => {
    const {data} = await call('memlab_dead_context_variables', {
      snapshot: scope[name].file,
    });
    const dead = data.scopes
      .flatMap(s => s.contexts.flatMap(c => c.dead_fields.map(f => f.name)))
      .sort();
    assert(
      JSON.stringify(dead) === JSON.stringify([...expected].sort()),
      `expected ${expected.join(', ')}, got ${dead.join(', ') || 'none'}`,
    );
  });
}
await check(
  'dead_context_variables: a value held elsewhere frees nothing',
  async () => {
    const {data} = await call('memlab_dead_context_variables', {
      snapshot: scope.shared.file,
      include_shared: true,
    });
    const fields = data.scopes.flatMap(s =>
      s.contexts.flatMap(c => c.dead_fields),
    );
    const byName = Object.fromEntries(fields.map(f => [f.name, f]));
    assert(
      byName.sharedDead?.released_size === 0 &&
        byName.sharedDead.retained_size > 9000 &&
        byName.deadVar?.released_size === byName.deadVar.retained_size &&
        byName.deadVar.released_size > 5000,
      `released: ${JSON.stringify(fields)}`,
    );
    const plain = await call('memlab_dead_context_variables', {
      snapshot: scope.shared.file,
    });
    assert(
      /1 dead variable\(s\) whose value something other than a dead slot also holds/.test(
        plain.text,
      ),
      `note: ${plain.text.slice(0, 400)}`,
    );
  },
);
await check(
  'dead_context_variables: a value a live slot of the same context holds frees nothing',
  async () => {
    const {data} = await call('memlab_dead_context_variables', {
      snapshot: scope.aliased.file,
      include_shared: true,
    });
    const fields = data.scopes.flatMap(s =>
      s.contexts.flatMap(c => c.dead_fields),
    );
    const byName = Object.fromEntries(fields.map(f => [f.name, f]));
    assert(
      byName.deadAlias?.released_size === 0 &&
        byName.deadAlias.dead_holders === 0 &&
        byName.deadVar?.released_size === byName.deadVar.retained_size,
      `released: ${JSON.stringify(fields)}`,
    );
  },
);
await check(
  'dead_context_variables: a value held only by several dead slots is listed once per slot, freed by none alone',
  async () => {
    const {data, text} = await call('memlab_dead_context_variables', {
      snapshot: scope.deadShared.file,
    });
    const contexts = data.scopes.flatMap(s => s.contexts);
    const fields = contexts.flatMap(c => c.dead_fields);
    assert(
      fields.length === 3 &&
        fields.every(f => f.released_size === 0 && f.dead_holders === 3) &&
        contexts.every(c => c.released_size === 0) &&
        data.held_only_by_dead_slots.values === 1,
      `fields: ${JSON.stringify(data)}`,
    );
    assert(
      /held only by 3 dead slots/.test(text) && !/something other/.test(text),
      `text: ${text.slice(0, 600)}`,
    );
  },
);
await check(
  'dead_context_variables: a slot inside its own value is not one of its holders',
  async () => {
    const {data} = await call('memlab_dead_context_variables', {
      snapshot: scope.selfHeld.file,
      include_shared: true,
    });
    const fields = data.scopes.flatMap(s =>
      s.contexts.flatMap(c => c.dead_fields),
    );
    const byName = Object.fromEntries(fields.map(f => [f.name, f]));
    assert(
      byName.deadVar?.released_size === byName.deadVar.retained_size &&
        byName.deadVar.dead_holders === 0 &&
        byName.selfRef?.released_size === 0 &&
        byName.selfRef.dead_holders === 0 &&
        data.held_only_by_dead_slots.values === 0,
      `fields: ${JSON.stringify(data)}`,
    );
  },
);
await check(
  'dead_context_variables: contexts are re-ranked after filtering',
  async () => {
    const {data} = await call('memlab_dead_context_variables', {
      snapshot: scope.ranked.file,
      min_retained_size: 3000,
    });
    const ids = data.scopes[0]?.contexts.map(c => c.context_id);
    assert(
      ids?.[0] === scope.ranked.ids.fnCall2 && ids.length === 2,
      `order: ${JSON.stringify(data.scopes[0]?.contexts)}`,
    );
  },
);
await check('dead_context_variables: no scope metadata', async () => {
  const {data} = await call('memlab_dead_context_variables', {
    snapshot: scope.noMetadata.file,
  });
  assert(
    data.has_scope_metadata === false,
    'expected has_scope_metadata false',
  );
  assert(
    data.scripts_without_scopes.length === 2,
    'expected 2 unchecked scripts',
  );
});

// Shape invariants on a real snapshot.
// A failed load is a FAIL like any other, and the checks that need the
// snapshot report as skipped rather than crashing the run.
let nodeLoaded = false;
await check('load a Node.js snapshot', async () => {
  await call('memlab_load_snapshot', {file_path: nodeSnapshot});
  nodeLoaded = true;
});
const shapeCheck = (label, fn) =>
  check(label, async () => {
    if (!nodeLoaded)
      throw new Error('skipped: the Node.js snapshot did not load');
    await fn();
  });

await shapeCheck('class_histogram: no row above 100% of the heap', async () => {
  const {text} = await call('memlab_class_histogram', {
    include_retained_size: true,
    limit: 25,
    suppress_suggestions: true,
  });
  const pcts = [...text.matchAll(/\|\s*([\d.]+)%\s*\|/g)].map(m =>
    Number(m[1]),
  );
  assert(pcts.length > 0, 'no % column found');
  assert(
    pcts.every(p => p <= 100),
    `a row reads ${Math.max(...pcts)}%`,
  );
});

await shapeCheck('snapshot_summary: native + V8 heap = total', async () => {
  const {data} = await call('memlab_snapshot_summary');
  const s = data.statistics;
  assert(
    Math.abs(s.native.total + s.v8_heap.total - s.total) <= 1,
    `${s.native.total} + ${s.v8_heap.total} != ${s.total}`,
  );
});

await shapeCheck(
  'artifact_budget: a bad families file is a warning, not an error',
  async () => {
    const bad = path.join(tmp, 'bad-families.json');
    fs.writeFileSync(
      bad,
      JSON.stringify({families: [{id: 'a', label: 'A', kind: 'leaky'}]}),
    );
    const {text} = await call('memlab_artifact_budget', {
      target: nodeSnapshot,
      families: bad,
    });
    assert(
      text.includes('Known families not read from') &&
        text.includes('## Artifact budget'),
      `budget: ${text.slice(0, 600)}`,
    );
  },
);

await shapeCheck(
  'native_contexts: owned + shared + unattributed = total',
  async () => {
    const {data} = await call('memlab_native_contexts');
    const owned = data.contexts.reduce((s, c) => s + c.owned_size, 0);
    const sum = owned + data.shared.size + data.unattributed.size;
    assert(sum === data.total_self_size, `${sum} != ${data.total_self_size}`);
  },
);

await shapeCheck(
  'query_objects: pages are complete, disjoint and repeatable',
  async () => {
    const args = {class_name: '^Object$', node_type: 'object', page_size: 40};
    const ids = [];
    let offset = 0;
    let total = null;
    for (let pages = 0; offset != null && pages < 1000; pages++) {
      const {data} = await call('memlab_query_objects', {...args, offset});
      total ??= data.total;
      ids.push(...data.objects.map(o => o.id));
      offset = data.pagination.next_offset;
    }
    assert(ids.length === total, `paged ${ids.length} of ${total}`);
    assert(new Set(ids).size === ids.length, 'a node appeared on two pages');
    const again = await call('memlab_query_objects', {...args, offset: 0});
    assert(
      JSON.stringify(again.data.objects.map(o => o.id)) ===
        JSON.stringify(ids.slice(0, 40)),
      'the first page changed between two calls',
    );
  },
);

await shapeCheck('query_objects: finds the fixture records', async () => {
  const {data} = await call('memlab_query_objects', {
    property_name: '^label$',
    node_type: 'object',
    page_size: 1,
  });
  assert(data.total >= 500, `found ${data.total} objects with a label`);
});

await shapeCheck('structured results carry their snapshot', async () => {
  const calls = [
    ['memlab_largest_objects', {limit: 1}],
    ['memlab_class_histogram', {limit: 1, suppress_suggestions: true}],
    ['memlab_get_node', {node_id: 1}],
  ];
  for (const [name, args] of calls) {
    const {data} = await call(name, args);
    assert(typeof data?.snapshot === 'string', `${name} has no snapshot`);
  }
});

await shapeCheck('retained_by: every kind within the heap', async () => {
  const {data} = await call('memlab_retained_by', {top_classes: 0});
  for (const k of data.kinds) {
    assert(k.self_size <= data.heap_self_size, `${k.kind} exceeds the heap`);
  }
});

await shapeCheck(
  'largest_objects: every advertised next page has rows',
  async () => {
    let offset = 0;
    let pages = 0;
    for (; offset != null && pages < 60; pages++) {
      const {text} = await call('memlab_largest_objects', {limit: 5, offset});
      const rows = (text.match(/^\| @/gm) ?? []).length;
      assert(rows > 0, `the page at offset ${offset} came back empty`);
      const next = text.match(/Next page: `offset: (\d+)`/);
      offset = next != null ? Number(next[1]) : null;
    }
    assert(pages > 1, 'expected more than one page');
  },
);

await shapeCheck(
  'find_nodes_by_class: a short page and a past-end offset give the exact count',
  async () => {
    const args = {class_name: 'FixtureWidget', node_type: 'object'};
    const page = await call('memlab_find_nodes_by_class', {...args, limit: 5});
    assert(
      page.text.includes('Showing 1–3 of 3 instances'),
      `short page footer: ${page.text.slice(-120)}`,
    );
    const past = await call('memlab_find_nodes_by_class', {
      ...args,
      limit: 5,
      offset: 7,
    });
    assert(
      past.text.includes('past the last of 3'),
      `past-end message: ${past.text.slice(0, 120)}`,
    );
  },
);

await shapeCheck(
  'eval iterByClass: instances only, never the class name string',
  async () => {
    const {text} = await call('memlab_eval', {
      code: "result = [helpers.iterByClass('FixtureWidget').map(n => n.type), helpers.iterByClass('FixtureUnusedWidget').length, helpers.iterByClass('FixtureFnUnused').length, helpers.iterByClass('fixtureHandler').length, helpers.iterByClass('FixtureFnUnused', {type: 'closure'}).length, helpers.iterByClass('fixtureLoneHandler').length]",
    });
    const [types, unused, fnUnused, handlers, ctor, lone] = JSON.parse(
      text.match(/^\[[\s\S]*?^\]$/m)[0],
    );
    assert(fnUnused === 0, `FixtureFnUnused: ${fnUnused}`);
    assert(handlers === 2, `fixtureHandler: ${handlers}`);
    assert(ctor === 1, `FixtureFnUnused as a closure: ${ctor}`);
    assert(lone === 1, `fixtureLoneHandler: ${lone}`);
    assert(
      types.length === 3 && types.every(t => t === 'object'),
      `FixtureWidget: ${JSON.stringify(types)}`,
    );
    assert(unused === 0, `FixtureUnusedWidget: ${unused}`);
  },
);

await shapeCheck(
  'eval over 8 KB: summarized, and the whole result spilled to a file',
  async () => {
    const {text} = await call('memlab_eval', {
      code: 'result = Array.from({length: 20000}, (_, i) => ({i, size: i % 97}))',
    });
    const printed = text.match(/^\{[\s\S]*?^\}$/m)[0];
    assert(Buffer.byteLength(printed) <= 8192, `${printed.length} chars`);
    const json = JSON.parse(printed);
    assert(
      json.__count === 20000 &&
        json.__top_by === 'size' &&
        json.__top[0].size === 96 &&
        json.__sample[0].i === 0,
      `summary: ${text.slice(0, 300)}`,
    );
    const file = text.match(/The full result \([^)]*\) is in `([^`]+)`/)?.[1];
    assert(
      file != null && file.startsWith(path.join(stateDir, 'results')),
      `spill path: ${text.slice(-500)}`,
    );
    const full = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert(full.length === 20000, `spilled ${full.length}`);
  },
);

await shapeCheck(
  'eval restrict_to_ids and helpers.byIds take a saved name',
  async () => {
    await call('memlab_eval', {
      code: "result = helpers.byClass('FixtureWidget')",
      save_as: 'fixtureWidgets',
    });
    const walked = await call('memlab_eval', {
      code: 'let n = 0; snapshot.nodes.forEach(() => { n++; }); result = n',
      restrict_to_ids: 'fixtureWidgets',
    });
    assert(/^3$/m.test(walked.text), `restricted walk: ${walked.text}`);
    await call('memlab_eval', {
      code: "result = new Set(helpers.byClass('FixtureWidget'))",
      save_as: 'fixtureWidgetSet',
    });
    const fromSet = await call('memlab_eval', {
      code: "result = helpers.byIds('fixtureWidgetSet').length",
    });
    assert(
      /^3$/m.test(fromSet.text),
      `byIds of a sandbox Set: ${fromSet.text}`,
    );
    const nodes = await call('memlab_eval', {
      code: "const ns = helpers.byIds('fixtureWidgets'); const more = helpers.byIds([ns[0].id, -1]); result = {names: ns.map(n => n.name), missing: more.missing, kept: more.length}",
    });
    const json = JSON.parse(nodes.text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      json.names.length === 3 &&
        json.names.every(n => n === 'FixtureWidget') &&
        json.missing === 1 &&
        json.kept === 1,
      `byIds: ${JSON.stringify(json)}`,
    );
    let refused = null;
    try {
      await call('memlab_eval', {
        code: 'result = 1',
        restrict_to_ids: 'noSuchName',
      });
    } catch (e) {
      refused = e.message;
    }
    assert(
      /restrict_to_ids: No saved result named "noSuchName"/.test(refused ?? ''),
      `unknown name: ${refused}`,
    );
  },
);

await shapeCheck(
  'eval save_as is a named population other tools take as population',
  async () => {
    const saved = await call('memlab_eval', {
      code: "result = helpers.byClass('FixtureWidget')",
      save_as: 'widgetPop',
    });
    assert(
      /\*\*Population `widgetPop`: 3 node id\(s\) on `[^`]+`\*\*/.test(
        saved.text,
      ),
      `save_as reply: ${saved.text.slice(-600)}`,
    );
    const summary = await call('memlab_retainer_summary', {
      population: 'widgetPop',
    });
    assert(/FixtureWidget/.test(summary.text), summary.text.slice(0, 400));
    const traced = await call('memlab_trace_all', {
      population: 'saved:widgetPop',
    });
    assert(
      /\*\*3 of 3 traced\*\*/.test(traced.text),
      traced.text.slice(0, 400),
    );
    const freed = await call('memlab_what_if', {population: 'widgetPop'});
    assert(/3/.test(freed.text), freed.text.slice(0, 400));
    const doors = await call('memlab_island_doors', {
      population: 'widgetPop',
      island_mode: 'dominated',
    });
    assert(!/No seed nodes found/.test(doors.text), doors.text.slice(0, 400));
    const status = await call('memlab_server_status');
    assert(
      /Saved populations \(`population: "<name>"`\): \d+[\s\S]*`widgetPop` \(memlab_eval\): 3 on/.test(
        status.text,
      ),
      status.text,
    );
    let refused = null;
    try {
      await call('memlab_trace_all', {population: 'noSuchPop'});
    } catch (e) {
      refused = e.message;
    }
    assert(
      /No saved result named "noSuchPop"\. Saved: .*widgetPop/.test(
        refused ?? '',
      ),
      `unknown population: ${refused}`,
    );
  },
);

await shapeCheck(
  'eval byClass: every id resolves through getNodeById, natives included',
  async () => {
    const {text} = await call('memlab_eval', {
      code: [
        "const natives = helpers.classCounts({type: 'native'}).map(c => c.name);",
        'let victim = null;',
        'snapshot.nodes.forEach(n => {',
        "  if (victim == null && n.type === 'native' && n.name === natives[0]) victim = n.id;",
        '});',
        // The case the class index exists for: an id the snapshot's own id
        // index does not map.
        'const dict = snapshot._nodeId2NodeIdx;',
        'const at = dict.get(victim);',
        'dict.fastStore.delete(victim);',
        'const missingBefore = snapshot.getNodeById(victim) == null;',
        'const ids = helpers.byClass(natives[0], {instancesOnly: false});',
        'const strayResolves = snapshot.getNodeById(victim)?.name === natives[0];',
        'const strayInIter = helpers.iterByClass(natives[0], {instancesOnly: false}).some(n => n.id === victim);',
        'dict.set(victim, at);',
        'let total = 0, resolved = 0;',
        'for (const name of natives) {',
        '  for (const id of helpers.byClass(name, {instancesOnly: false})) {',
        '    total++;',
        '    if (snapshot.getNodeById(id)?.name === name) resolved++;',
        '  }',
        '}',
        'result = {classes: natives.length, total, resolved, missingBefore, listed: ids.includes(victim), strayResolves, strayInIter};',
      ].join('\n'),
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      json.classes > 0 && json.total > 0,
      `natives: ${text.slice(0, 300)}`,
    );
    assert(
      json.resolved === json.total,
      `resolved ${json.resolved}/${json.total}`,
    );
    assert(
      json.missingBefore &&
        json.listed &&
        json.strayResolves &&
        json.strayInIter,
      `stray id: ${JSON.stringify(json)}`,
    );
    assert(
      text.includes("1 id(s) the snapshot's id index does not map"),
      `footer: ${text.slice(-600)}`,
    );
    // A later eval reads the cached check, and must still get the footer.
    const again = await call('memlab_eval', {
      code: [
        "const natives = helpers.classCounts({type: 'native'}).map(c => c.name);",
        'const n = helpers.byClass(natives[0], {instancesOnly: false}).length;',
        'result = n;',
      ].join('\n'),
    });
    assert(
      again.text.includes("1 id(s) the snapshot's id index does not map"),
      `second eval footer: ${again.text.slice(-600)}`,
    );
  },
);

await shapeCheck(
  'model_duplicates: same id on two model types is not a copy',
  async () => {
    const {text} = await call('memlab_model_duplicates', {
      identity_path: 'fid',
    });
    assert(
      /\*\*1 \(class, identity\) pair\(s\) have copies: 1 extra/.test(text),
      `headline: ${text.slice(0, 400)}`,
    );
    assert(
      /`FixtureMsg` +\| `fixture-m1` +\| +2 \|/.test(text),
      `top copy: ${text.slice(0, 900)}`,
    );
    assert(
      /2 record\(s\) with an empty identity are left out/.test(text),
      `empty identity: ${text.slice(0, 600)}`,
    );
    assert(
      /Same id, different model types.*: 2 identit/.test(text) &&
        /`FixtureChat` \+ `FixtureContact` +\| +2 /.test(text),
      `cross-type: ${text.slice(-700)}`,
    );
    const ladder = await call('memlab_model_duplicates', {
      identity_path: 'fid',
      paths: [nodeSnapshot, nodeSnapshotLater],
    });
    assert(
      /Δ extras vs first/.test(ladder.text) &&
        /`FixtureMsg` +\| `fixture-m1` +\| +2 \| +2 \|/.test(ladder.text),
      `ladder: ${ladder.text.slice(0, 1200)}`,
    );
    assert(
      /`FixtureMsg` +\| `fixture-m2` +\| +0 \| +2 \|/.test(ladder.text),
      `absent at the first rung: ${ladder.text.slice(0, 1200)}`,
    );
    assert(
      ladder.text.includes('`fixture-\\u{200d}`') &&
        ladder.text.includes('`fixture-\\u{f44d}`'),
      `invisible identity escaped: ${ladder.text.slice(0, 1500)}`,
    );
  },
);

await check(
  'eval_across compare growth: one per-key table across the rungs',
  async () => {
    const {text} = await call('memlab_eval_across', {
      paths: [nodeSnapshot, nodeSnapshotLater],
      code: "result = {msgs: helpers.byClass('FixtureMsg').length, errors: helpers.byClass('Error').length + helpers.byClass('RangeError').length, widgets: helpers.byClass('FixtureWidget').length, label: 'n/a'}",
      compare: 'growth',
    });
    assert(
      /## eval across 2 snapshot\(s\): growth/.test(text) &&
        /3 key\(s\): 2 grew, 0 shrank, 1 unchanged/.test(text),
      `summary: ${text.slice(0, 600)}`,
    );
    const row = key => text.split('\n').find(l => l.startsWith(`| \`${key}\``));
    assert(/\| \+[1-9]/.test(row('msgs') ?? ''), `msgs: ${row('msgs')}`);
    assert(/\| \+[1-9]/.test(row('errors') ?? ''), `errors: ${row('errors')}`);
    assert(/\| \+0 /.test(row('widgets') ?? ''), `widgets: ${row('widgets')}`);
    assert(!/^### /m.test(text), `per-rung sections: ${text.slice(0, 600)}`);
    assert(
      /Not ranked, not a number at a rung: `label`/.test(text) && !row('label'),
      `non-numeric key: ${text.slice(0, 900)}`,
    );
  },
);

await check(
  'eval_across run_dir: helpers.rung / helpers.isSettle per rung, format json',
  async () => {
    const dir = path.join(tmp, 'across-round');
    fs.mkdirSync(path.join(dir, 'snapshots'), {recursive: true});
    const rungFile = (name, src) => {
      const p = path.join(dir, 'snapshots', `${name}.heapsnapshot`);
      fs.copyFileSync(src, p);
      return p;
    };
    const r0 = rungFile('rung_00_c0', nodeSnapshot);
    const r1 = rungFile('rung_01_c40', nodeSnapshotLater);
    const settle = rungFile('rung_99_settle', nodeSnapshotLater);
    fs.writeFileSync(
      path.join(dir, 'run.json'),
      JSON.stringify({
        rungs: [
          {index: 0, path: r0, cycles: 0},
          {index: 1, path: r1, cycles: 40},
        ],
        settle_rung: {path: settle},
      }),
    );
    const {text} = await call('memlab_eval_across', {
      run_dir: dir,
      include_settle: true,
      format: 'json',
      code: 'result = {rung: helpers.rung, settle: helpers.isSettle, msgs: helpers.byClass("FixtureMsg").length}',
    });
    const json = JSON.parse(
      /```json\n([\s\S]*?)\n```/.exec(text)?.[1] ?? 'null',
    );
    assert(json != null, `no json block: ${text.slice(0, 800)}`);
    assert(
      Object.keys(json).join() === 'rung_00_c0,rung_01_c40,rung_99_settle',
      `keys: ${Object.keys(json)}`,
    );
    assert(
      JSON.stringify(json.rung_01_c40.rung) ===
        '{"label":"rung_01_c40","index":1,"of":3,"cycles":40,"isSettle":false}',
      `rung: ${JSON.stringify(json.rung_01_c40.rung)}`,
    );
    assert(
      json.rung_99_settle.settle === true &&
        json.rung_99_settle.rung.isSettle === true &&
        json.rung_00_c0.settle === false,
      `settle flags: ${JSON.stringify(json)}`,
    );
    assert(
      json.rung_01_c40.msgs > json.rung_00_c0.msgs,
      `msgs: ${JSON.stringify(json)}`,
    );
    assert(!/^### /m.test(text), `per-rung sections: ${text.slice(0, 600)}`);
    // Two files of one name keep both keys; an unset result is null.
    fs.mkdirSync(path.join(dir, 'other'));
    const twin = path.join(dir, 'other', 'rung_00_c0.heapsnapshot');
    fs.copyFileSync(r0, twin);
    const pair = await call('memlab_eval_across', {
      paths: [r0, twin],
      format: 'json',
      code: 'if (helpers.isSettle) result = 1; console.log("ran")',
    });
    const pairJson = JSON.parse(
      /```json\n([\s\S]*?)\n```/.exec(pair.text)?.[1] ?? 'null',
    );
    assert(
      JSON.stringify(pairJson) === '{"rung_00_c0":null,"rung_00_c0 (2)":null}',
      `same-name rungs / unset result: ${pair.text.slice(0, 600)}`,
    );
    // Over the budget: per-rung sections, cut, and nothing claims a spill.
    const big = await call('memlab_eval_across', {
      run_dir: dir,
      format: 'json',
      code: "result = 'x'.repeat(200000)",
    });
    assert(
      /is over [\d,]+ bytes; showing each rung instead, each cut to/.test(
        big.text,
      ) && !/spilled/.test(big.text),
      `over-budget json: ${big.text.slice(0, 600)}`,
    );
    // memlab_eval reads the rung off the active snapshot's file name.
    await call('memlab_load_snapshot', {file_path: settle, light: true});
    const one = await call('memlab_eval', {
      code: 'result = [helpers.isSettle, helpers.rung.label, helpers.rung.index]',
    });
    assert(
      /\[\s*true,\s*"rung_99_settle",\s*null\s*\]/.test(one.text),
      `memlab_eval rung: ${one.text.slice(0, 400)}`,
    );
  },
);

await check(
  'load_snapshot: standing notes once per app, placeholder once, verbose prints them',
  async () => {
    const dir = path.join(tmp, 'notes-app');
    fs.mkdirSync(dir, {recursive: true});
    const copies = ['a', 'b', 'c', 'd'].map(n => {
      const p = path.join(dir, `${n}.heapsnapshot`);
      fs.copyFileSync(nodeSnapshot, p);
      return p;
    });
    const load = (file_path, extra = {}) =>
      call('memlab_load_snapshot', {file_path, light: true, ...extra});
    const standing = text =>
      (text.match(/^⚠ .*(duplicated \d|× `)/gm) ?? []).length;
    const first = await load(copies[0]);
    assert(
      standing(first.text) > 0,
      `no standing notes: ${first.text.slice(0, 600)}`,
    );
    const second = await load(copies[1]);
    assert(
      standing(second.text) === 0 &&
        /standing note\(s\) about this app .*`verbose: true`/.test(
          second.text,
        ) &&
        // The advice was given earlier this session; the eviction note
        // already names what this load replaced, so no line repeats it.
        /Replacing previously loaded snapshot/.test(second.text) === false &&
        /This replace-mode load unloaded `a`/.test(second.text) &&
        !/^Replaced "/m.test(second.text),
      `second load: ${second.text.slice(0, 900)}`,
    );
    const third = await load(copies[2]);
    assert(
      standing(third.text) === 0 && !/standing note\(s\)/.test(third.text),
      `third load: ${third.text.slice(0, 900)}`,
    );
    const verbose = await load(copies[3], {verbose: true});
    assert(
      standing(verbose.text) === standing(first.text) &&
        /Replacing previously loaded snapshot "c\.heapsnapshot"/.test(
          verbose.text,
        ),
      `verbose load: ${verbose.text.slice(0, 900)}`,
    );
    // A verbose load that gives the advice first marks it given.
    await load(copies[0], {repeat_notes: true, verbose: true});
    const after = await load(copies[1]);
    assert(
      !/Replacing previously loaded snapshot/.test(after.text),
      `load after a verbose first advice: ${after.text.slice(0, 900)}`,
    );
  },
);

await check(
  'model_duplicates: identity escaping preserves character boundaries',
  async () => {
    const {showIdentity} = await import(
      pathToFileURL(
        path.join(here, '..', 'dist', 'tools', 'model-duplicates.js'),
      ).href
    );
    for (const n of [
      0x0, 0x1f, 0x7f, 0x9f, 0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x17b4, 0x17b5,
      0x180e, 0x200b, 0x200f, 0x202a, 0x202e, 0x2060, 0x206f, 0x3164, 0xe000,
      0xf44d, 0xf8ff, 0xfe00, 0xfe0f, 0xfeff, 0xffa0,
    ]) {
      const text = `a${String.fromCharCode(n)}b`;
      assert(
        showIdentity(text) === `a\\u{${n.toString(16)}}b`,
        `code point ${n.toString(16)} was not escaped`,
      );
    }
    const visible =
      'visible \u0020\u007e\u00a0\u034e\u0350\u115e\u1161\u17b3\u17b6\u200a\u2010\u2029\u202f\u205f\u2070\udfff\uf900\ufdff\ufe10\uffa1👍';
    assert(showIdentity(visible) === visible, 'visible characters changed');
    assert(showIdentity('') === '', 'empty identity changed');
  },
);

await shapeCheck(
  'retained_errors: templates with counts at both ends, new ones marked',
  async () => {
    const {text} = await call('memlab_retained_errors', {
      paths: [nodeSnapshot, nodeSnapshotLater],
      limit: 50,
    });
    assert(
      /`Error: fixture-error id=<n>` +\| +2 \| +3 \|/.test(text),
      `grown template: ${text.slice(0, 1500)}`,
    );
    assert(
      /🆕 `RangeError: fixture-late <n>` +\| +0 \| +1 \|/.test(text),
      `new template: ${text.slice(0, 1500)}`,
    );
    assert(
      /`TypeError: fixture text failed at step <n>` +\| +(\d) \| +\1 \|/.test(
        text,
      ),
      `string template: ${text.slice(0, 1500)}`,
    );
    assert(
      /`TypeError: fixture logged at step <n>` +\| +1 \| +1 \|/.test(text),
      `a logged header + stack counts once: ${text.slice(0, 1500)}`,
    );
    assert(
      /`Error: fixture-read-stack` .*`fixtureRaiseReadStack`/.test(text),
      `frame from a read stack: ${text.slice(0, 1500)}`,
    );
  },
);

await check('retained_errors: templates and first app frames', async () => {
  const {errorTemplate, pickFirstAppFrames} = await import(
    pathToFileURL(path.join(here, '..', 'dist', 'tools', 'retained-errors.js'))
      .href
  );
  const a = errorTemplate("Error: Can't load A, it isn't ready");
  const b = errorTemplate("Error: Can't save B, it isn't ready");
  assert(a !== b, `apostrophes merged two templates: ${a}`);
  assert(
    errorTemplate("TypeError: Cannot read 'foo' of undefined") ===
      'TypeError: Cannot read "…" of undefined',
    'a quoted part is still replaced',
  );
  const groups = [
    {frames: ['X', 'Y'], frame: null},
    {frames: ['Z', 'X'], frame: null},
    {frames: ['W'], frame: null},
  ];
  pickFirstAppFrames(groups);
  assert(
    groups[0].frame === 'X',
    `a frame deeper in another stack is not a wrapper: ${groups[0].frame}`,
  );
  const wrapped = [
    {frames: ['log', 'logWrap', 'A'], frame: null},
    {frames: ['log', 'logWrap', 'B'], frame: null},
    {frames: ['log', 'C'], frame: null},
  ];
  pickFirstAppFrames(wrapped);
  assert(
    wrapped.map(g => g.frame).join() === 'A,B,C',
    `wrapper chain: ${wrapped.map(g => g.frame).join()}`,
  );
});

await shapeCheck(
  'a ladder call promoted to a job keeps the foreground output shape',
  async () => {
    const started = await call('memlab_retained_errors', {
      paths: [nodeSnapshot, nodeSnapshotLater],
      background: true,
    });
    const id = started.text.match(/job_id: "([0-9a-f]+)"/)?.[1];
    assert(id != null, `no job id: ${started.text.slice(0, 300)}`);
    const {text} = await call('memlab_job_status', {
      job_id: id,
      wait_ms: 100_000,
    });
    assert(
      /## Retained errors/.test(text) &&
        /_rungs: \d+ cached \/ \d+ parsed · server RSS [\d.]+ GB/.test(text),
      `job result: ${text.slice(-400)}`,
    );
  },
);

await shapeCheck(
  'pending_promises: reactions per creator across rungs, and handlers in eval',
  async () => {
    const {text} = await call('memlab_pending_promises', {
      paths: [nodeSnapshot, nodeSnapshotLater],
      group_by: 'creator',
    });
    assert(
      /`?fixturePendingHandler — [^|]*\| +5 \| +8 \| +\+3\.000 \|/.test(text),
      `creator row: ${text.slice(0, 1200)}`,
    );
    const byPromise = await call('memlab_pending_promises', {
      paths: [nodeSnapshot, nodeSnapshotLater],
    });
    assert(
      /First handler/.test(byPromise.text) &&
        /fixturePendingHandler — /.test(byPromise.text),
      `first handler column: ${byPromise.text.slice(0, 1200)}`,
    );
    await call('memlab_load_snapshot', {file_path: nodeSnapshotLater});
    const ev = await call('memlab_eval', {
      code: [
        "const p = helpers.allByEdgeName('__fixturePending')[0].target;",
        'const r = helpers.promiseReactions(p);',
        'const notPromise = helpers.promiseReactions(r.handlers[0].id).state;',
        'result = {count: r.count, state: r.state, fns: r.handlers.map(h => h.fn), notPromise};',
      ].join('\n'),
    });
    const json = JSON.parse(ev.text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      json.count === 8 &&
        json.state === 'pending' &&
        json.notPromise === 'not a promise' &&
        json.fns.includes('fixturePendingHandler'),
      `promiseReactions: ${JSON.stringify(json)}`,
    );
    let oneRung = null;
    try {
      await call('memlab_pending_promises', {paths: [nodeSnapshot]});
    } catch (err) {
      oneRung = err.message;
    }
    assert(
      oneRung != null && /Need at least two rungs/.test(oneRung),
      `one rung is an error: ${oneRung}`,
    );
    await call('memlab_load_snapshot', {file_path: nodeSnapshot});
  },
);

await shapeCheck(
  'rendered_text_audit: an empty parameter, by component',
  async () => {
    const {text} = await call('memlab_rendered_text_audit', {});
    assert(
      /empty parameter +\| FixtureChatRow +\| text +\| `You·added··&·` +\| +1 /.test(
        text,
      ),
      `finding: ${text.slice(0, 1200)}`,
    );
    assert(
      !/Alice·&·Bob/.test(text),
      `clean row flagged: ${text.slice(0, 1200)}`,
    );
    assert(
      !/empty parameter +\| FixtureMixedRow /.test(text),
      `element children or a separator span flagged: ${text.slice(0, 1500)}`,
    );
    assert(
      /unreplaced placeholder +\| FixtureMixedRow +\| title +\| `\{name\}` +\| +2 /.test(
        text,
      ),
      `title placeholder counted on both rows: ${text.slice(0, 1500)}`,
    );
  },
);

await shapeCheck(
  'eval result: nodes, Maps and Sets come back as JSON, not [object Object]',
  async () => {
    const {text} = await call('memlab_eval', {
      code: "result = {n: 1, widget: helpers.iterByClass('FixtureWidget')[0], m: new Map([['k', 2]]), s: new Set([3])}",
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(json.n === 1, `n: ${text.slice(0, 200)}`);
    assert(
      json.widget.name === 'FixtureWidget',
      `widget: ${JSON.stringify(json.widget)}`,
    );
    assert(
      json.m.k === 2 && json.s[0] === 3,
      `m/s: ${JSON.stringify([json.m, json.s])}`,
    );
  },
);

await shapeCheck(
  'eval: a BigInt never breaks the output, in result or in JSON.stringify',
  async () => {
    const {text} = await call('memlab_eval', {
      code: [
        "const w = helpers.iterByClass('FixtureWidget')[0];",
        'result = {own: JSON.stringify({a: 1n, w}), big: 2n,',
        "  kept: JSON.stringify({a: 3n, b: 4}, ['a']), replaced: JSON.stringify({a: 5n}, (k, v) => (k === 'a' ? v * 2n : v)),",
        '  parsed: JSON.parse(\'{"x": 1}\').x};',
      ].join('\n'),
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      /^\{"a":"1","w":\{"id":\d+,"name":"FixtureWidget"/.test(json.own),
      `own: ${json.own}`,
    );
    assert(json.big === '2', `big: ${json.big}`);
    assert(json.kept === '{"a":"3"}', `kept: ${json.kept}`);
    assert(json.replaced === '{"a":"10"}', `replaced: ${json.replaced}`);
    assert(json.parsed === 1, `parsed: ${json.parsed}`);
  },
);

await shapeCheck(
  'eval: returning nodes prints their briefs, with no implausible-total footer',
  async () => {
    const {text} = await call('memlab_eval', {
      code: "result = {nodes: helpers.iterByClass('FixtureWidget').slice(0, 2)};",
    });
    assert(/"name": "FixtureWidget"/.test(text), text.slice(0, 400));
    assert(!/IMPLAUSIBLE/.test(text), text.slice(-600));
  },
);

await shapeCheck(
  'eval: nodes and edges iterate with for-of, ownProps pairs, a Map read from its backing store',
  async () => {
    const {text} = await call('memlab_eval', {
      code: [
        'let viaOf = 0;',
        'for (const n of snapshot.nodes) viaOf++;',
        'let viaEach = 0;',
        'helpers.forEachNode(() => { viaEach++; });',
        'const viaNodes = [...helpers.nodes()].length;',
        'let viaEdges = 0;',
        'for (const e of helpers.edges()) if (e.toNode) viaEdges++;',
        "const w = helpers.iterByClass('FixtureWidgetIndex')[0];",
        'const pairs = [];',
        'for (const [k] of helpers.ownProps(w)) pairs.push(k);',
        "const map = snapshot.getNodeById(helpers.targets('__fixtureMap')[0]);",
        "const table = [...map.references].find(e => e.name_or_index === 'table').toNode;",
        "const shape = [...map.references].find(e => e.name_or_index === 'map').toNode;",
        'let shapeError = null;',
        'try { helpers.mapEntryNodes(shape); } catch (e) { shapeError = String(e.message); }',
        'result = {',
        '  total: snapshot.nodes.length, edges: snapshot.edges.length,',
        '  viaOf, viaEach, viaNodes, viaEdges,',
        '  keys: Object.keys(helpers.ownProps(w)).length, pairs: pairs.length,',
        '  propNodes: helpers.ownPropNodes(w).filter(([, n]) => n && n.id > 0).length,',
        '  fromMap: helpers.mapEntryNodes(map).length,',
        '  fromTable: helpers.mapEntryNodes(table).length,',
        '  shapeError,',
        '};',
      ].join('\n'),
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      json.viaOf === json.total &&
        json.viaEach === json.total &&
        json.viaNodes === json.total,
      `node walks: ${JSON.stringify(json)}`,
    );
    assert(json.viaEdges === json.edges, `edges: ${JSON.stringify(json)}`);
    assert(
      json.keys > 0 && json.pairs === json.keys && json.propNodes > 0,
      `ownProps: ${JSON.stringify(json)}`,
    );
    assert(
      json.fromMap === 2 && json.fromTable === 2,
      `map: ${JSON.stringify(json)}`,
    );
    assert(
      /hidden class/.test(json.shapeError ?? ''),
      `shape: ${json.shapeError}`,
    );
    assert(/backing store/.test(text), `note: ${text.slice(-600)}`);
  },
);

await shapeCheck(
  'eval: arrayLen and arrayInfo read number arrays from their store, not 0',
  async () => {
    const {text} = await call('memlab_eval', {
      code: [
        'const at = k => snapshot.getNodeById(helpers.targets(k)[0]);',
        'result = {};',
        "for (const k of ['__fixtureSmis', '__fixtureDoubles', '__fixtureHoley', '__fixtureDict', '__fixtureDictObj', '__fixtureObjArray']) {",
        '  const i = helpers.arrayInfo(at(k));',
        '  result[k] = {len: helpers.arrayLen(at(k)), length: i.length, exact: i.exact, method: i.method, upper: i.upper};',
        '}',
        "for (let i = 0; i < 3; i++) helpers.arrayLen(at('__fixtureDict'));",
      ].join('\n'),
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    const row = k => JSON.stringify(json[k]);
    for (const k of ['__fixtureSmis', '__fixtureDoubles']) {
      assert(
        json[k].len === 1000 &&
          json[k].length === 1000 &&
          json[k].method === 'store-capacity' &&
          json[k].exact === false,
        `${k}: ${row(k)}`,
      );
    }
    assert(json.__fixtureHoley.len === 3, `holey: ${row('__fixtureHoley')}`);
    // Its store names no entry and the capture no elements kind: the store's
    // map (number_dictionary_map) says it is a dictionary, not a double store.
    // Its length is unknown, so arrayLen gives null, not a silent 0.
    assert(
      json.__fixtureDict.exact === false &&
        json.__fixtureDict.method === 'dictionary' &&
        json.__fixtureDict.len === null,
      `dict: ${row('__fixtureDict')}`,
    );
    // A sparse array with one object entry: arrayLen gives arrayInfo's lower
    // bound (highest index + 1), not its 1 visible entry.
    assert(
      json.__fixtureDictObj.method === 'dictionary' &&
        json.__fixtureDictObj.length === 100001 &&
        json.__fixtureDictObj.len === 100001,
      `dict with an object: ${row('__fixtureDictObj')}`,
    );
    assert(
      json.__fixtureObjArray.len === 7 &&
        json.__fixtureObjArray.length === 7 &&
        json.__fixtureObjArray.method === 'element-edges',
      `objects: ${row('__fixtureObjArray')}`,
    );
    assert(
      /\[note\] helpers\.arrayLen/.test(text),
      `note: ${text.slice(-500)}`,
    );
    assert(
      (text.match(/with no entry holding an object/g) ?? []).length === 1,
      `one unknown-length note per call: ${text.slice(-800)}`,
    );
  },
);

await shapeCheck(
  'eval helpers: newest takes ids, nodes or a predicate and returns ids',
  async () => {
    const {text} = await call('memlab_eval', {
      code: [
        "const ids = helpers.byClass('FixtureWidget', {type: 'object'});",
        'result = {',
        '  fromIds: helpers.newest(ids, 2),',
        "  fromNodes: helpers.newest(helpers.iterByClass('FixtureWidget'), 2),",
        "  fromPred: helpers.newest(n => n.name === 'FixtureWidget' && n.type === 'object', 2),",
        '};',
      ].join('\n'),
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      Array.isArray(json.fromPred) &&
        json.fromPred.length === 2 &&
        JSON.stringify(json.fromPred) === JSON.stringify(json.fromIds) &&
        JSON.stringify(json.fromNodes) === JSON.stringify(json.fromIds),
      `newest: ${text.slice(0, 300)}`,
    );
    const refusal = await call('memlab_eval', {
      code: "result = helpers.pathAll(helpers.byClass('FixtureWidget'), 'x').map(n => n);",
    }).then(
      r => r.text,
      err => String(err),
    );
    assert(
      /Refused before the scan[\s\S]*`pathAll` returns object \{ids, hops\}/.test(
        refusal,
      ),
      `refusal: ${refusal.slice(0, 300)}`,
    );
    const env = await call('memlab_eval', {
      mode: 'describe_env',
      section: 'return shapes',
    });
    assert(
      /ids\[\]: .*`newest`/.test(env.text),
      `describe_env: ${env.text.slice(0, 300)}`,
    );
  },
);

await shapeCheck(
  'eval helpers: fiberText, countStrings with maxLen, moduleState off a module system',
  async () => {
    const {text} = await call('memlab_eval', {
      code: [
        'result = {',
        "  rows: helpers.fiberText('FixtureChatRow'),",
        "  label: helpers.fiberText('FixtureLabelRow'),",
        '  short: helpers.countStrings(/^You added/, {maxLen: 15}),',
        '  all: helpers.countStrings(/^You added/),',
        '  again: helpers.countStrings(/^You added/),',
        "  mod: helpers.moduleState('NoSuchModule'),",
        '};',
      ].join('\n'),
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      json.rows.length === 1 &&
        json.rows[0].text === 'You added  & You added Alice & Bob' &&
        json.label[0]?.text === 'Send now',
      `fiberText: ${JSON.stringify([json.rows, json.label])}`,
    );
    assert(
      json.all >= 2 &&
        json.short >= 1 &&
        json.short < json.all &&
        json.again === json.all &&
        json.mod === null,
      `countStrings/moduleState: ${JSON.stringify(json)}`,
    );
  },
);

await shapeCheck(
  'eval helpers: a node works where an id is expected',
  async () => {
    const {text} = await call('memlab_eval', {
      code: [
        "const m = helpers.getProp(helpers.iterByClass('FixtureWidgetIndex')[0], 'byName');",
        'const node = snapshot.getNodeById(m);',
        'result = {',
        '  fromRef: helpers.mapEntryNodes(m).length,',
        '  fromNode: helpers.mapEntryNodes(node).length,',
        '  sameNode: snapshot.getNodeById(node).id === node.id,',
        '  retained: helpers.retainedSize(node) > 0,',
        '  field: node.retainedSize === helpers.retainedSize(node.id) && node.retained_size > 0,',
        "  h: helpers.histogram(helpers.byClass('FixtureWidget'), id => snapshot.getNodeById(id).type),",
        '};',
      ].join('\n'),
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      json.fromRef === 3 &&
        json.fromNode === 3 &&
        json.sameNode &&
        json.retained &&
        json.field,
      `map: ${text.slice(0, 300)}`,
    );
    assert(
      json.h.length === 1 &&
        json.h[0].key === 'object' &&
        json.h[0].count === 3,
      `histogram: ${JSON.stringify(json.h)}`,
    );
  },
);

await shapeCheck(
  "eval code: JSON.stringify of a node or edge gives a brief, it doesn't throw",
  async () => {
    const {text} = await call('memlab_eval', {
      code: [
        "const w = helpers.iterByClass('FixtureWidget')[0];",
        'result = JSON.parse(JSON.stringify({w, e: [...w.references][0]}));',
      ].join('\n'),
    });
    const json = JSON.parse(text.match(/^\{[\s\S]*?^\}$/m)[0]);
    assert(
      json.w.name === 'FixtureWidget' && typeof json.w.id === 'number',
      `node: ${text.slice(0, 300)}`,
    );
    assert(
      typeof json.e.edge === 'string' && json.e.from.id === json.w.id,
      `edge: ${JSON.stringify(json.e)}`,
    );
  },
);

await shapeCheck(
  'diff_snapshots: a long string class does not widen every row',
  async () => {
    const {text} = await call('memlab_diff_snapshots', {
      before: nodeSnapshot,
      after: nodeSnapshotLater,
      set_active: false,
      limit: 5000,
    });
    assert(
      text.includes('fixture-long-string-0'),
      'the long strings are not in the diff',
    );
    const widest = Math.max(
      ...text
        .split('\n')
        .filter(l => l.startsWith('|'))
        .map(l => l.length),
    );
    assert(widest <= 200, `a table row is ${widest} characters wide`);
    assert(
      text.includes('Full class names of clipped rows'),
      'no footnotes for the clipped names',
    );
  },
);

await shapeCheck(
  'detail rows: one verdict row per finding, smaller than the full report',
  async () => {
    const both = async (tool, args) => {
      const full = await call(tool, args);
      const rows = await call(tool, {...args, detail: 'rows'});
      assert(
        rows.text.length < full.text.length,
        `${tool}: rows ${rows.text.length} >= full ${full.text.length}`,
      );
      assert(
        new RegExp(
          `\`detail: "rows"\` leaves out[\\s\\S]*${tool}\\(\\{\\.\\.\\., detail: "full"\\}\\)`,
        ).test(rows.text),
        `${tool} footer: ${rows.text.slice(-400)}`,
      );
      assert(
        /^\|Kind\|Key\|/m.test(rows.text),
        `${tool} table: ${rows.text.slice(0, 600)}`,
      );
      return rows.text;
    };
    const diff = await both('memlab_diff_snapshots', {
      before: nodeSnapshot,
      after: nodeSnapshotLater,
      set_active: false,
    });
    assert(
      /^\|class\|FixtureMsg\|4 → 10 \(\+6 new/m.test(diff),
      diff.slice(0, 800),
    );
    const coll = await both('memlab_collection_diff', {
      paths: [nodeSnapshot, nodeSnapshotLater],
      min_growth: 1,
    });
    assert(/leak candidates/.test(coll), coll.slice(0, 600));
    const quick = await both('memlab_quick_diagnosis', {});
    assert(/^\|object\|#\d+ @\d+ /m.test(quick), quick.slice(0, 600));
    const sweep = await both('memlab_sweep', {});
    assert(/^\|§1 top retained\|@\d+ /m.test(sweep), sweep.slice(0, 800));
    // The added drill values still work.
    const drill = await call('memlab_diff_snapshots', {
      before: nodeSnapshot,
      after: nodeSnapshotLater,
      set_active: false,
      class_name: 'FixtureMsg',
      detail: 'added',
    });
    assert(!/^\|Kind\|Key\|/m.test(drill.text), drill.text.slice(0, 400));
  },
);

await shapeCheck(
  'name width: the session width replaces defaults, a per-call width wins',
  async () => {
    const longName =
      'FixtureWidthProbeWithAVeryLongClassNameForNameWidthChecks';
    const args = {class_name: `^${longName}$`, node_type: 'object'};
    await call('memlab_snapshots', {action: 'list', max_name_length: 12});
    try {
      const session = await call('memlab_query_objects', args);
      assert(
        !session.text.includes(longName),
        'the session width did not clip the name',
      );
      const perCall = await call('memlab_query_objects', {
        ...args,
        max_name_length: 60,
      });
      assert(
        perCall.text.includes(longName),
        'a per-call max_name_length did not win over the session width',
      );
    } finally {
      await call('memlab_snapshots', {action: 'list', max_name_length: 0});
    }
  },
);

await shapeCheck(
  'largest_objects: a payload folds into its holder past a long equal-size run',
  async () => {
    const holder = await call('memlab_query_objects', {
      property_name: '^plateauPayload$',
      node_type: 'object',
      page_size: 1,
    });
    const holderId = holder.data.objects[0]?.id;
    assert(holderId != null, 'the plateau holder was not found');
    const refs = await call('memlab_get_references', {
      node_id: holderId,
      edge_filter: 'plateauPayload',
    });
    const payloadId = refs.data.references[0]?.node.id;
    assert(payloadId != null, 'the plateau payload was not found');
    const {text} = await call('memlab_largest_objects', {limit: 300});
    const row = text.split('\n').find(l => l.startsWith(`| @${holderId} `));
    assert(row != null, `holder @${holderId} is not in the top 300`);
    assert(
      /more views? of this subtree/.test(row),
      'the holder folded nothing',
    );
    assert(
      !text.includes(`| @${payloadId} `),
      `payload @${payloadId} has a row of its own`,
    );
  },
);

await shapeCheck(
  'ladder_probe: segment "all" on an A/B round fits each arm in one pass',
  async () => {
    // OFF arm: node, node-later; ON arm: node, node (no growth).
    const run = path.join(tmp, 'ab-round');
    fs.mkdirSync(run, {recursive: true});
    const files = [nodeSnapshot, nodeSnapshotLater, nodeSnapshot, nodeSnapshot];
    const rungs = files.map((f, i) => ({
      index: i,
      path: f,
      cycles: i % 2 === 0 ? 0 : 10,
      isolate_restarted: i === 2,
    }));
    fs.writeFileSync(
      path.join(run, 'run.json'),
      JSON.stringify({
        rungs,
        ladder_splits_after_rung: [1],
        ab: {
          off: {prop: 'p', value: false, rungs: [0, 1]},
          on: {prop: 'p', value: true, rungs: [2, 3]},
        },
      }),
    );
    const {text} = await call('memlab_ladder_probe', {
      run_dir: run,
      segment: 'all',
      metrics: {
        long_strings:
          "result = helpers.stringsWithPrefix('fixture-long-string-').length",
      },
      code: "result = helpers.byClass('Object').length",
      label: 'objects',
    });
    assert(
      /An A\/B round with `segment: "all"`/.test(text) &&
        /\| objects\s*\|/.test(text) &&
        /\| long_strings\s*\| 0 → \d+\s*\| \+0\.\d+ [^|]*\| 0 → 0 /.test(
          text,
        ) &&
        /OFF arm: 2 rungs.*ON arm: 2 rungs/.test(text),
      `ladder_probe all: ${text.slice(0, 900)}`,
    );
  },
);

await shapeCheck(
  'analyze_run: a run.json rung without `index` is numbered by its position',
  async () => {
    const run = path.join(tmp, 'no-index-round');
    fs.mkdirSync(run, {recursive: true});
    fs.writeFileSync(
      path.join(run, 'run.json'),
      JSON.stringify({
        rungs: [nodeSnapshot, nodeSnapshotLater].map((f, i) => ({
          path: f,
          cycles: i * 10,
        })),
      }),
    );
    const {text} = await call('memlab_analyze_run', {
      run_json: run,
      skip_deep_dive: true,
    });
    assert(!/undefined/.test(text), `undefined in: ${text.slice(0, 900)}`);
    assert(
      /^\|\s*0 \|\s*0 \|/m.test(text) && /^\|\s*1 \|\s*10 \|/m.test(text),
      `rung column: ${text.slice(0, 900)}`,
    );
    assert(/for rung 0 or 1\./.test(text), `heap note: ${text.slice(0, 900)}`);
  },
);

await shapeCheck(
  'snapshot_header: a local file is not described as a cached download',
  async () => {
    const {text} = await call('memlab_snapshot_header', {
      file_path: nodeSnapshot,
    });
    assert(/Loadable/.test(text), text);
    assert(!/re-download|fetched file/.test(text), text);
  },
);

await shapeCheck(
  "explain_delta: run_dir reads that round's rungs, not another round's of the same name",
  async () => {
    const round = (name, files) => {
      const run = path.join(tmp, 'rounds', name);
      fs.mkdirSync(path.join(run, 'snapshots'), {recursive: true});
      const rungs = files.map((f, i) => {
        const p = path.join(
          run,
          'snapshots',
          `rung_0${i}_c${i * 10}.heapsnapshot`,
        );
        fs.copyFileSync(f, p);
        return {index: i, path: p, cycles: i * 10};
      });
      fs.writeFileSync(path.join(run, 'run.json'), JSON.stringify({rungs}));
      return run;
    };
    const r494 = round('r494', [nodeSnapshot, nodeSnapshotLater]);
    const r495 = round('r495', [nodeSnapshotLater, nodeSnapshotLater]);
    const delta = text => {
      const m = text.match(/size (?:grew|shrank) by \*\*([^*]+)\*\*/);
      assert(m != null, `no delta in: ${text.slice(0, 400)}`);
      return m[1];
    };
    const first = delta(
      (await call('memlab_explain_delta', {run_dir: r494})).text,
    );
    assert(first !== '0 B', `r494's rungs differ, yet it reports ${first}`);
    const second = delta(
      (await call('memlab_explain_delta', {run_dir: r495})).text,
    );
    assert(
      second === '0 B',
      `r495's two rungs are one capture, yet it reports ${second} (r494 reported ${first})`,
    );
  },
);

await shapeCheck(
  'finished_state and diagnostic_buffers: `paths` makes the last rung active when it is in the rung cache',
  async () => {
    const dir = path.join(tmp, 'cached-rungs');
    fs.mkdirSync(dir, {recursive: true});
    const paths = [nodeSnapshot, nodeSnapshotLater].map((f, i) => {
      const p = path.join(dir, `cached_${i}.heapsnapshot`);
      fs.copyFileSync(f, p);
      return p;
    });
    for (const tool of ['memlab_finished_state', 'memlab_diagnostic_buffers']) {
      await call('memlab_load_snapshot', {file_path: nodeSnapshot});
      const {text: walk} = await call('memlab_bound_functions', {paths});
      assert(/_rungs: 0 cached \/ 2 parsed/.test(walk), walk.slice(-300));
      await call(tool, {paths});
      const {text} = await call('memlab_snapshots', {});
      assert(
        /^→ \S+ — cached_1\.heapsnapshot,/m.test(text),
        `${tool}: the last of \`paths\` is not active: ${text}`,
      );
    }
  },
);

await shapeCheck(
  'find_nodes_by_class: deep pages continue the shallow order exactly',
  async () => {
    const ids = text => (text.match(/IDs: (.*)/)?.[1] ?? '').split(', ');
    for (const order of ['retained_size', 'newest']) {
      const args = {
        class_name: 'FixtureMany',
        node_type: 'object',
        order,
        offset: 9_990,
        output_mode: 'ids',
      };
      // limit 10 stays on the bounded heap; limit 11 crosses to the sort.
      const shallow = await call('memlab_find_nodes_by_class', {
        ...args,
        limit: 10,
      });
      const deep = await call('memlab_find_nodes_by_class', {
        ...args,
        limit: 11,
      });
      assert(
        JSON.stringify(ids(deep.text).slice(0, 10)) ===
          JSON.stringify(ids(shallow.text)),
        `${order}: rows 9,991-10,000 differ between the two paths`,
      );
    }
  },
);

await shapeCheck(
  'a background eval saves its metric only once the job succeeds',
  async () => {
    const saved = () => {
      try {
        return fs.readFileSync(path.join(stateDir, 'probes.json'), 'utf8');
      } catch {
        return '';
      }
    };
    // A timeout_ms over 90 s forces the job path on any heap.
    const job = (code, metric) =>
      rpc('tools/call', {
        name: 'memlab_eval',
        arguments: {
          code,
          async: true,
          timeout_ms: 200_000,
          save_metric: metric,
        },
      });
    const bad = await job('result = (', 'fx_bad');
    assert(bad.result?.isError === true, 'an uncompilable eval started a job');
    for (const [code, metric] of [
      ['result = null.x;', 'fx_bad'],
      ['result = 42;', 'fx_good'],
    ]) {
      // Each job's metric must be checked before the next one starts.
      // eslint-disable-next-line no-await-in-loop
      const {text} = (await job(code, metric)).result.content[0];
      const id = /job `([^`]+)`/.exec(text)?.[1];
      assert(id != null, `no job id: ${text}`);
      let status = '';
      for (let i = 0; i < 60 && !/\*\*(done|error)\*\*/.test(status); i++) {
        // eslint-disable-next-line no-await-in-loop
        status = (await call('memlab_job_status', {job_id: id, wait_ms: 5000}))
          .text;
      }
    }
    assert(!saved().includes('fx_bad'), `a failed eval was saved: ${saved()}`);
    assert(saved().includes('fx_good'), 'a successful eval was not saved');
  },
);

await shapeCheck(
  'hypothesis: a call past its budget stops instead of counting every rung',
  async () => {
    const {text} = await call('memlab_hypothesis', {
      paths: [nodeSnapshot, nodeSnapshotLater],
      predicate: "node.name === 'FixtureWidget'",
      timeout_ms: 1,
    });
    assert(
      /stopped at the \d+s analysis budget/.test(text) &&
        !/## Hypothesis across 2/.test(text),
      text.slice(0, 900),
    );
  },
);

await shapeCheck(
  "analyze_run: a deep-dive step does not run past the call's budget",
  async () => {
    const run = path.join(tmp, 'budget-round');
    fs.mkdirSync(run, {recursive: true});
    fs.writeFileSync(
      path.join(run, 'run.json'),
      JSON.stringify({
        rungs: [nodeSnapshot, nodeSnapshotLater].map((f, i) => ({
          index: i,
          path: f,
          cycles: i * 10,
        })),
      }),
    );
    const {text} = await call('memlab_analyze_run', {
      run_json: run,
      timeout_ms: 1,
    });
    assert(
      /- memlab_explain_delta did not run: the call's \d+s budget was spent/.test(
        text,
      ),
      text.slice(-1500),
    );
  },
);

await check(
  'SubtreeCollapser equals the pairwise collapse on random dominator trees',
  async () => {
    const {SubtreeCollapser} = await import(
      pathToFileURL(path.join(here, '..', 'dist', 'utils.js')).href
    );
    const EPS = 0.99;
    const MAX_WALK = 200;
    let seed = 12345;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    // Views of one subtree: chains of small, often zero, self sizes above a
    // big payload, so ancestors are near-equal; ids shuffled so scan order
    // often brings a child before its equal-size ancestor.
    const tree = n => {
      const nodes = [];
      const add = (parent, self) => {
        const node = {self, dominatorNode: parent, kids: []};
        parent?.kids.push(node);
        nodes.push(node);
        return node;
      };
      const root = add(null, 0);
      while (nodes.length < n) {
        let top = nodes[Math.floor(rand() * nodes.length)];
        const depth = 1 + Math.floor(rand() * 25);
        for (let d = 0; d < depth; d++) {
          top = add(top, rand() < 0.5 ? 0 : 8 + Math.floor(rand() * 16));
        }
        add(top, 10_000 + Math.floor(rand() * 90_000));
      }
      const ids = nodes.map((_, i) => i).sort(() => rand() - 0.5);
      nodes.forEach((node, i) => (node.id = ids[i] * 2 + 1));
      const total = node =>
        (node.retainedSize = node.kids.reduce(
          (s, k) => s + total(k),
          node.self,
        ));
      total(root);
      return nodes;
    };
    // The original collapse: scan the rows newest first.
    const dominates = (a, n) => {
      let cur = n.dominatorNode;
      for (let s = 0; cur != null && s < MAX_WALK; s++) {
        if (cur.id === a.id) return true;
        cur = cur.dominatorNode;
      }
      return false;
    };
    const reference = candidates => {
      const rows = [];
      for (const c of candidates) {
        let merged = false;
        for (let i = rows.length - 1; i >= 0; i--) {
          const k = rows[i];
          if (k.node.retainedSize * EPS > c.retainedSize) break;
          const lo = Math.min(c.retainedSize, k.node.retainedSize);
          const hi = Math.max(c.retainedSize, k.node.retainedSize);
          if (
            hi > 0 &&
            lo / hi >= EPS &&
            (dominates(k.node, c) || dominates(c, k.node))
          ) {
            if (dominates(c, k.node)) k.node = c;
            k.mergedCount++;
            merged = true;
            break;
          }
        }
        if (!merged) rows.push({node: c, mergedCount: 0});
      }
      return rows;
    };
    const signature = rows =>
      rows.map(r => `${r.node.id}:${r.mergedCount}`).join(',');
    for (let t = 0; t < 200; t++) {
      const candidates = tree(30 + Math.floor(rand() * 300)).sort(
        (a, b) => b.retainedSize - a.retainedSize || a.id - b.id,
      );
      const collapser = new SubtreeCollapser(EPS, MAX_WALK);
      for (const c of candidates) collapser.push(c);
      assert(
        signature(collapser.rows) === signature(reference(candidates)),
        `tree ${t}: the collapse differs from the pairwise scan`,
      );
    }
  },
);

await shapeCheck(
  'analyze_run: the deep dive leaves the resident snapshots and the active one as they were',
  async () => {
    const run = path.join(tmp, 'resident-round');
    fs.mkdirSync(run, {recursive: true});
    fs.writeFileSync(
      path.join(run, 'run.json'),
      JSON.stringify({
        rungs: [nodeSnapshot, nodeSnapshotLater].map((f, i) => ({
          index: i,
          path: f,
          cycles: i * 10,
        })),
      }),
    );
    for (const [alias, src] of [
      ['fx_base', nodeSnapshot],
      ['fx_target', nodeSnapshotLater],
    ]) {
      const copy = path.join(run, `${alias}.heapsnapshot`);
      fs.copyFileSync(src, copy);
      await call('memlab_load_snapshot', {
        file_path: copy,
        alias,
        keep_previous: true,
      });
    }
    await call('memlab_snapshots', {action: 'switch', handle: 'fx_base'});
    const before = (await call('memlab_snapshots', {})).text;
    const {text} = await call('memlab_analyze_run', {run_json: run});
    assert(/## 2\. Who owns the growth/.test(text), text.slice(0, 900));
    assert(!/active snapshot is now/i.test(text), text.slice(0, 900));
    const after = (await call('memlab_snapshots', {})).text;
    assert(
      after === before,
      `resident before analyze_run:\n${before}\nafter:\n${after}`,
    );
    assert(/^→ fx_base — /m.test(after), `active after analyze_run: ${after}`);
  },
);

await shapeCheck(
  "analyze_run: a second round's deep dive runs, after another round and alongside it",
  async () => {
    // Every round names its rungs alike; each round here is its own copy.
    const round = name => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir, {recursive: true});
      const rungs = [nodeSnapshot, nodeSnapshotLater].map((src, i) => {
        const file = path.join(dir, `rung_0${i}.heapsnapshot`);
        fs.copyFileSync(src, file);
        return {index: i, path: file, cycles: i * 10};
      });
      fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({rungs}));
      return dir;
    };
    const ran = text =>
      /## 2\. Who owns the growth/.test(text) &&
      !/unloaded while the call ran|Both snapshots must be resident/.test(text);
    const first = await call('memlab_analyze_run', {
      run_json: round('round-a'),
    });
    assert(ran(first.text), first.text.slice(0, 1500));
    const second = await call('memlab_analyze_run', {
      run_json: round('round-b'),
    });
    assert(ran(second.text), second.text.slice(0, 1500));
    const both = await Promise.all(
      ['round-c', 'round-d'].map(name =>
        call('memlab_analyze_run', {run_json: round(name)}),
      ),
    );
    for (const {text} of both) assert(ran(text), text.slice(0, 1500));
    const resident = (await call('memlab_snapshots', {})).text;
    assert(!/run_(first|last)/.test(resident), resident);
  },
);

child.kill();
fs.rmSync(tmp, {recursive: true, force: true});

const failed = results.filter(([, err]) => err != null);
for (const [label, err] of results) {
  console.log(
    `${err == null ? 'PASS' : 'FAIL'}  ${label}${err ? ` — ${err}` : ''}`,
  );
}
console.log(
  `check-fixtures: ${results.length - failed.length} of ${results.length} passed.`,
);
process.exit(failed.length > 0 ? 1 : 0);

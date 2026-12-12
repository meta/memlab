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
 * `memlab_island_doors({top_islands: N})` (tools/island-doors.ts) finds the
 * N largest detached DOM islands with no seed and no detached-DOM census,
 * lists the doors into each from one walk of the live graph, and says which
 * bound (node cap, time budget) cut it short.
 *
 *   npm run build-pkg && node scripts/check-island-top.mjs
 *
 * Runs against the BUILT dist/, on a hand-written browser heap snapshot.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import {writeDetachedSnapshot} from './fixtures/detached-snapshots.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'island-doors.js'))) {
  console.error(
    'check-island-top: dist/tools/island-doors.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerIslandDoors, findDoors} = await load('tools/island-doors.js');
const {NodeIndexSet} = await load('node-index-set.js');
const {collectDevRoots} = await load('tools/dev-artifacts.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const {beginAnalysisBudget, endAnalysisBudget} =
  await load('analysis-budget.js');
const {z} = await import('zod');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'island-top-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

// Three islands: the middle one is the largest, the first has two doors.
const file = writeDetachedSnapshot(path.join(dir, 'islands.heapsnapshot'), {
  islands: [
    {nodes: 40, holder: 'ToolbarFixture', extraDoor: 'NodeCacheFixture'},
    {nodes: 200, holder: 'DialogFixture', fillerBefore: 30000},
    {nodes: 10, holder: 'TooltipFixture', fillerBefore: 100},
  ],
  fillerAfter: 100,
});

// Island #0 is held only through a live closure that island #1 owns, and
// island #1 holds one more span through a live expando object it owns.
const linked = writeDetachedSnapshot(path.join(dir, 'linked.heapsnapshot'), {
  islands: [
    {nodes: 30, holder: null},
    {
      nodes: 50,
      holder: 'PanelFixture',
      self: 1000,
      ownedViaLive: 'ExpandoFixture',
    },
  ],
  links: [{from: 1, to: 0, via: 'ListenerFixture'}],
  fillerAfter: 10,
});

let shape;
let handler;
registerIslandDoors({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});

async function call(args, budgetMs = 0, at = file) {
  return withSnapshotAt(at, async () => {
    beginAnalysisBudget(budgetMs);
    try {
      const r = await handler(z.object(shape).parse(args), {});
      return {
        text: r.content.map(c => c.text).join('\n'),
        isError: r.isError === true,
      };
    } finally {
      endAnalysisBudget();
    }
  });
}

/** Each budget check trips at its first sample, after 16,384 nodes. */
async function onFastClock(fn) {
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + (skew += 5);
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

const tableRows = text => text.split('\n').filter(l => /^\| \d+ +\|/.test(l));

test('the largest islands come first, each with its doors', async () => {
  const {text, isError} = await call({top_islands: 2});
  assert.equal(isError, false, text);
  assert.match(text, /\*\*2 largest of 3 detached island\(s\)\*\*/);
  const rows = tableRows(text);
  assert.equal(rows.length, 2, text);
  assert.match(
    rows[0],
    /^\| 1 +\| Detached HTMLSpanElement ×199, Detached HTMLDivElement +\| +200 \|/,
  );
  assert.match(rows[0], /\| +1 \| @\d+ +\|$/, 'one app door');
  assert.match(
    rows[1],
    /^\| 2 +\| Detached HTMLSpanElement ×39, Detached HTMLDivElement +\| +40 \|/,
  );
  assert.match(rows[1], /\| +2 \| @\d+ +\|$/, 'two app doors');
  assert.doesNotMatch(text, /TooltipFixture/);
  // Island #2's doors are both application holders.
  const second = text.slice(text.indexOf('### #2:'));
  assert.match(second, /A fix must close all 2 application-side doors/);
  assert.match(second, /`ToolbarFixture` @\d+ +\| `element`/);
  assert.match(second, /`NodeCacheFixture` @\d+ +\| `lastNode`/);
  assert.match(text, /none of it ran out/);
  assert.doesNotMatch(text, /PARTIAL/);
});

test('the per-island doors match a seeded call on the same island', async () => {
  const {text} = await call({top_islands: 3});
  const seeds = [
    ...text.matchAll(/memlab_island_doors\(\{seed_node_ids: \[(\d+)\]\}\)/g),
  ].map(m => Number(m[1]));
  assert.equal(seeds.length, 3, text);
  const counts = tableRows(text).map(r => Number(r.split('|')[6].trim()));
  for (const [k, seed] of seeds.entries()) {
    const one = await call({seed_node_ids: [seed]});
    const m = one.text.match(/\*\*(\d+) application-side door\(s\)\*\*/);
    assert.ok(m != null, one.text);
    assert.equal(Number(m[1]), counts[k], `island #${k + 1}`);
  }
});

test('the node cap is a named bound, not a silent truncation', async () => {
  const {text, isError} = await call({top_islands: 3, max_detached_nodes: 50});
  assert.equal(isError, false, text);
  assert.match(text, /PARTIAL — a lower bound/);
  assert.match(
    text,
    /islands were built from the first 240 of 250 detached nodes \(`max_detached_nodes`\)/,
  );
});

test('a budget that runs out yields the islands found so far, labelled PARTIAL', async () => {
  const {text, isError} = await onFastClock(() =>
    call({top_islands: 3, timeout_ms: 8}, 8),
  );
  assert.equal(isError, false, text);
  assert.match(text, /PARTIAL — a lower bound/);
  assert.match(
    text,
    /the scan for detached nodes ran out of its share of the budget after 16,38\d of 30,\d{3} nodes/,
  );
  assert.match(text, /HTMLSpanElement ×39/, 'the island before the stop');
  assert.doesNotMatch(text, /×199/, 'not the one after it');
});

/**
 * Run `fn` on a clock that ticks 1 ms per read for the first `n` reads and
 * then 1,000 s per read, so every budget checked after read `n` has run out.
 */
async function onClockBreakingAt(n, fn) {
  const realNow = Date.now;
  let reads = 0;
  Date.now = () => 1e12 + (++reads <= n ? reads : n + (reads - n) * 1e6);
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

test('a grouping that runs out inside the first island says detached nodes were found', async () => {
  const one = writeDetachedSnapshot(path.join(dir, 'one-big.heapsnapshot'), {
    islands: [{nodes: 20000, holder: 'BigPanelFixture'}],
  });
  let scanDone = 0;
  for (let n = 1; n <= 12; n++) {
    const {text, isError} = await onClockBreakingAt(n, () =>
      call({top_islands: 3, timeout_ms: 60000}, 60000, one),
    );
    assert.equal(isError, false, text);
    if (!/splitting the detached nodes into islands ran out/.test(text)) {
      continue;
    }
    assert.doesNotMatch(
      text,
      /No detached (DOM nodes found|node in the part)/,
      text,
    );
    assert.match(
      text,
      /[\d,]+ detached node\(s\) found, but none was split into a whole island within the budget/,
      text,
    );
    if (!/the scan for detached nodes ran out/.test(text)) scanDone++;
  }
  assert.ok(
    scanDone > 0,
    'no clock break let the scan finish and cut the grouping',
  );
});

test('top_islands does not take a seed', async () => {
  const {text, isError} = await call({top_islands: 2, seed_node_ids: [5]});
  assert.equal(isError, true);
  assert.match(text, /finds its own seeds/);
  const mode = await call({top_islands: 2, island_mode: 'reachable'});
  assert.equal(mode.isError, true);
});

test('a door that passes through another ranked island is still found', async () => {
  const {text, isError} = await call({top_islands: 2}, 0, linked);
  assert.equal(isError, false, text);
  const rows = tableRows(text);
  assert.equal(rows.length, 2, text);
  assert.match(rows[1], /Detached HTMLSpanElement ×29/, text);
  assert.match(rows[1], /\| +1 \| @\d+ +\|$/, 'the closure door');
  const second = text.slice(text.indexOf('### #2:'));
  assert.match(second, /One application-side door holds it/);
  assert.match(second, /`ListenerFixture` @\d+ +\| `target`/);
  assert.doesNotMatch(second, /No application-side door/);
  const seed = Number(second.match(/seed_node_ids: \[(\d+)\]/)[1]);
  const one = await call({seed_node_ids: [seed]}, 0, linked);
  assert.match(one.text, /\*\*1 application-side door\(s\)\*\*/, one.text);
});

test('a member dominated through a live node is not counted twice', async () => {
  const {text} = await call({top_islands: 2}, 0, linked);
  const rows = tableRows(text);
  // 50 nodes and the owned span at 1,000 B, the expando (40 B), the closure
  // into the other island (32 B) and that island's 30 nodes at 100 B: the
  // root div dominates all of it, so the island retains 54,072 B, once.
  const retained = rows[0].split('|')[5].trim();
  assert.equal(retained, '52.8 KB', rows[0]);
});

// Six islands of 500 nodes: every phase but the door step stays under one
// budget sample, and the walks through the other islands (6 x 2,500 nodes)
// do not.
const many = writeDetachedSnapshot(path.join(dir, 'many.heapsnapshot'), {
  islands: Array.from({length: 6}, (_, k) => ({
    nodes: 500,
    holder: `HolderFixture${k}`,
  })),
});

test('walks through other islands that run out keep the doors found so far', async () => {
  const {text, isError} = await onFastClock(() =>
    call({top_islands: 6, timeout_ms: 8}, 8, many),
  );
  assert.equal(isError, false, text);
  assert.match(text, /PARTIAL — a lower bound/, text);
  assert.match(
    text,
    /the walks through the other islands ran out of the budget after \d of 6 island\(s\)/,
    text,
  );
  const rows = tableRows(text);
  assert.equal(rows.length, 6, text);
  for (const row of rows) assert.match(row, /\| +1 \| @\d+ +\|$/, text);
  assert.match(text, /`HolderFixture\d` @\d+ +\| `element`/);
});

/**
 * A copy of `from` with its edges rewritten: `edit(edge, nodeNamed)` gets
 * each edge as `{from, type, name, to}` (names, not indexes) and may change
 * `type`, `name` or `to`.
 */
function rewriteEdges(from, to, edit) {
  const j = JSON.parse(fs.readFileSync(from, 'utf8'));
  const edgeTypes = j.snapshot.meta.edge_types[0];
  const str = i => j.strings[i];
  const strIndex = v => {
    const i = j.strings.indexOf(v);
    return i >= 0 ? i : j.strings.push(v) - 1;
  };
  const names = [];
  const ids = [];
  for (let n = 0; n < j.nodes.length; n += 7) {
    names.push(str(j.nodes[n + 1]));
    ids.push(j.nodes[n + 2]);
  }
  const nodeNamed = name => {
    const i = names.indexOf(name);
    assert.ok(i >= 0, name);
    return {index: i, id: ids[i]};
  };
  let e = 0;
  for (let n = 0; n < names.length; n++) {
    for (let k = 0; k < j.nodes[n * 7 + 4]; k++, e += 3) {
      const type = edgeTypes[j.edges[e]];
      const numeric = type === 'element' || type === 'hidden';
      const edge = {
        from: names[n],
        type,
        name: numeric ? j.edges[e + 1] : str(j.edges[e + 1]),
        to: j.edges[e + 2] / 7,
      };
      if (edit(edge, nodeNamed) === false) continue;
      j.edges[e] = edgeTypes.indexOf(edge.type);
      j.edges[e + 1] =
        edge.type === 'element' || edge.type === 'hidden'
          ? edge.name
          : strIndex(String(edge.name));
      j.edges[e + 2] = edge.to * 7;
    }
  }
  fs.writeFileSync(to, JSON.stringify(j));
  return to;
}

/** findDoors over every detached island of `at`, one id per component. */
function doorsOfAllIslands(at) {
  return withSnapshotAt(at, snapshot => {
    const set = new NodeIndexSet(snapshot.nodes.length);
    const islandOf = new Map();
    const detached = n =>
      n != null && (n.is_detached || n.name.startsWith('Detached '));
    let count = 0;
    snapshot.nodes.forEach(node => {
      if (!detached(node) || islandOf.has(node.nodeIndex)) return;
      const id = count++;
      islandOf.set(node.nodeIndex, id);
      const stack = [node];
      while (stack.length > 0) {
        const x = stack.pop();
        set.add(x);
        const see = o => {
          if (!detached(o) || islandOf.has(o.nodeIndex)) return;
          islandOf.set(o.nodeIndex, id);
          stack.push(o);
        };
        x.forEachReference(edge => see(edge.toNode));
        for (const edge of x.referrers) see(edge.fromNode);
      }
    });
    assert.equal(count, 2);
    return findDoors(
      snapshot,
      set,
      collectDevRoots(snapshot),
      n => islandOf.get(n.nodeIndex) ?? -1,
      count,
    );
  });
}

test('a weak edge reached only through another island is counted as refused', async () => {
  const weak = rewriteEdges(
    linked,
    path.join(dir, 'weak.heapsnapshot'),
    edge => {
      if (edge.from !== 'ListenerFixture') return false;
      edge.type = 'weak';
    },
  );
  const found = await doorsOfAllIslands(weak);
  const doors = [...found.doors.values()];
  assert.ok(!doors.some(d => d.holderName === 'ListenerFixture'));
  assert.equal(found.excluded.weak, 1);
});

test('a WeakMap edge whose key is held through another island is a door, not a dead key', async () => {
  // The window's `global` slot becomes a WeakMap entry into the unheld
  // island, keyed by the expando object that only the other island reaches.
  const file = rewriteEdges(
    linked,
    path.join(dir, 'deadkey.heapsnapshot'),
    (edge, nodeNamed) => {
      if (edge.name !== 'global') return false;
      const key = nodeNamed('ExpandoFixture');
      const target = nodeNamed('HTMLDivElement');
      edge.type = 'internal';
      edge.name = `part of key (ExpandoFixture @${key.id}) -> value (HTMLDivElement @${target.id}) pair in WeakMap (table @1)`;
      edge.to = target.index;
    },
  );
  const found = await doorsOfAllIslands(file);
  const doors = [...found.doors.values()];
  assert.ok(
    doors.some(d => /part of key \(ExpandoFixture/.test(d.edgeName)),
    JSON.stringify(doors.map(d => d.edgeName)),
  );
  assert.equal(found.excluded.deadKeyEphemeron, 0);
});

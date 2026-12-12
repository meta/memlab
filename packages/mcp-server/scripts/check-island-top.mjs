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
const {registerIslandDoors} = await load('tools/island-doors.js');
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

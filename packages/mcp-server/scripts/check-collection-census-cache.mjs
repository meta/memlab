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
 * The per-rung collection census cache (tools/collection-diff.ts): a repeat
 * `memlab_collection_diff` reads every rung's census and the last rung's key
 * profile from memory and prints the same table, a rewritten rung is
 * censused again, and the auto-job estimate prices a cached rung at 0.
 *
 *   npm run build-pkg && node scripts/check-collection-census-cache.mjs
 *
 * Runs against the BUILT dist/, on three real heap snapshots of this process
 * in which a holder's arrays and Map grow.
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
if (!fs.existsSync(path.join(dist, 'tools', 'collection-diff.js'))) {
  console.error(
    'check-collection-census-cache: dist/tools/collection-diff.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {
  censusCollections,
  collectionCensusFor,
  hasCachedCollectionCensus,
  registerCollectionDiff,
} = await load('tools/collection-diff.js');
const {estimateRungReads, shouldAutoJob} = await load('auto-job.js');
const {runWithProgress} = await load('progress.js');
const core = (await import('@memlab/core')).default;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-census-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class CensusHolderFixture {
  constructor() {
    this.items = [];
    this.byKey = new Map();
    this.flat = [1, 2, 3];
  }
}
const holder = new CensusHolderFixture();
globalThis.__censusFixture = holder;
const rungs = [];
for (const [i, n] of [30, 90, 150].entries()) {
  while (holder.items.length < n) {
    const k = holder.items.length;
    holder.items.push({
      k,
      at: `2026-12-03T10:00:${String(k % 60).padStart(2, '0')}Z`,
    });
    holder.byKey.set(`/api/item?id=${k}&t=${k * 7}`, {k});
  }
  rungs.push(
    v8.writeHeapSnapshot(path.join(dir, `rung_0${i}_c${i * 10}.heapsnapshot`)),
  );
}
delete globalThis.__censusFixture;

let shape;
let handler;
registerCollectionDiff({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});
/** The tool's text, and the progress phases it reported. */
async function collectionDiff(args) {
  const phases = [];
  const reporter = {phase: (step, total, message) => phases.push(message)};
  const res = await runWithProgress(reporter, () =>
    handler(z.object(shape).parse(args), {}),
  );
  return {text: res.content.map(c => c.text).join('\n'), phases};
}

test('a repeat call reads every rung from the census cache and prints the same table', async () => {
  const first = await collectionDiff({paths: rungs, min_growth: 20});
  assert.match(first.text, /CensusHolderFixture\.items/, first.text);
  assert.match(first.text, /CensusHolderFixture\.byKey/);
  assert.match(first.text, /\| Keys/);
  assert.deepEqual(
    first.phases.map(p => p.replace(/^.*: /, '')),
    ['parsing, census', 'parsing, census', 'parsing, census'],
  );
  for (const r of rungs) assert.equal(hasCachedCollectionCensus(r), true);
  const again = await collectionDiff({paths: rungs, min_growth: 20});
  assert.deepEqual(
    again.phases.map(p => p.replace(/^.*: /, '')),
    ['census cached', 'census cached', 'census cached'],
  );
  assert.equal(again.text, first.text);
  // A wider table: the key profiles of rows not profiled yet are read on the
  // last rung, and the rows the first call showed are unchanged.
  const wider = await collectionDiff({paths: rungs, min_growth: 1, limit: 40});
  const row = t =>
    t.split('\n').find(l => l.includes('CensusHolderFixture.items'));
  assert.equal(row(wider.text), row(first.text));
});

test('the cached census equals a fresh one, and a rewritten rung is censused again', async () => {
  const snap = await core.utils.getSnapshotFromFile(rungs[1], {
    buildNodeIdIndex: true,
    verbose: false,
  });
  const norm = m =>
    JSON.stringify(
      [...m].map(([k, v]) => [k, {...v, kinds: [...v.kinds].sort()}]),
    );
  assert.equal(
    norm(collectionCensusFor(rungs[1], snap)),
    norm(censusCollections(snap)),
  );
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(rungs[1], later, later);
  assert.equal(hasCachedCollectionCensus(rungs[1]), false);
});

test('the auto-job estimate prices a rung with a cached census at 0', () => {
  const est = estimateRungReads(
    [rungs[0], rungs[2]],
    0.005,
    hasCachedCollectionCensus,
  );
  assert.equal(est.toParse, 0);
  assert.equal(est.cached, 2);
  assert.equal(est.ms, 0);
  assert.equal(
    estimateRungReads([rungs[1]], 0.005, hasCachedCollectionCensus).toParse,
    1,
  );
});

test('include_objects parses every rung, so the estimate does not price a cached census at 0', () => {
  const plain = shouldAutoJob('memlab_collection_diff', {
    paths: [rungs[0], rungs[2]],
    background: true,
  });
  assert.equal(plain.toParse, 0);
  const objects = shouldAutoJob('memlab_collection_diff', {
    paths: [rungs[0], rungs[2]],
    include_objects: true,
    background: true,
  });
  assert.equal(objects.toParse, 2);
  assert.ok(objects.ms > 0);
});

test('the estimate reads the ladder once per call, not once per rung', () => {
  const files = Array.from({length: 8}, (_, i) =>
    path.join(dir, `unread_${i}_c${i}.heapsnapshot`),
  );
  let reads = 0;
  shouldAutoJob('memlab_collection_diff', {
    get paths() {
      reads++;
      return files;
    },
    background: true,
  });
  assert.ok(reads <= 2, `paths read ${reads} times for 8 rung files`);
});

test('a ladder longer than 12 rungs stays cached for a repeat call', async () => {
  const long = Array.from({length: 14}, (_, i) => {
    const p = path.join(
      dir,
      `long_${String(i).padStart(2, '0')}_c${i}.heapsnapshot`,
    );
    fs.copyFileSync(rungs[i % rungs.length], p);
    return p;
  });
  await collectionDiff({paths: long, min_growth: 1000});
  for (const r of long) assert.equal(hasCachedCollectionCensus(r), true, r);
  const again = await collectionDiff({paths: long, min_growth: 1000});
  assert.ok(
    again.phases.every(p => p.endsWith('census cached')),
    again.phases.join(', '),
  );
  const est = shouldAutoJob('memlab_collection_diff', {
    paths: long,
    background: true,
  });
  assert.equal(est.toParse, 0);
});

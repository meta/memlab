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
 * Unit tests for `memlab_cohort_owners` as "who holds class X, by bytes":
 * `select: "largest" | "all"`, `order: "bytes"`, the "Held via" column and
 * the instance bytes / share, on native backing stores
 * (`system / JSArrayBufferData`), and the `memlab_tools` entry that finds it.
 *
 *   npm run build-pkg && node scripts/check-cohort-owners-bytes.mjs
 *
 * Runs against the BUILT dist/. The snapshot is a real heap snapshot of this
 * process: a cache holding a few LARGE buffers, and a pool of many SMALL
 * buffers allocated after it.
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
if (!fs.existsSync(path.join(dist, 'cohort-owners.js'))) {
  console.error(
    'check-cohort-owners-bytes: dist/cohort-owners.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {cohortOwners, heldVia, largestFirst, nearestOwner, spreadSample} =
  await load('cohort-owners.js');
const {registerCohortOwners} = await load('tools/cohort-owners.js');
const {registerToolsIndex} = await load('tools/tools-index.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

/** The tool's handler, with its schema's defaults applied as the SDK does. */
function handlerOf(register) {
  let handler;
  let shape;
  register({
    tool: (_name, _description, schema, cb) => {
      shape = schema;
      handler = cb;
    },
  });
  return args => handler(z.object(shape).parse(args));
}

const textOf = r => r.content.map(c => c.text ?? '').join('\n');

const BIG = 400 * 1024;
const SMALL = 2 * 1024;

class BufferCacheFixture {
  constructor() {
    this.buffers = [];
  }
}

function writeSnapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-bytes-'));
  globalThis.__fixtureBufferCache = new BufferCacheFixture();
  for (let i = 0; i < 12; i++) {
    globalThis.__fixtureBufferCache.buffers.push(
      new Uint8Array(new ArrayBuffer(BIG + i)),
    );
  }
  // Allocated last, so these are the NEWEST backing stores.
  globalThis.__fixtureSmallPool = Array.from(
    {length: 300},
    (_, i) => new ArrayBuffer(SMALL + i),
  );
  const file = v8.writeHeapSnapshot(path.join(dir, 'buffers.heapsnapshot'));
  delete globalThis.__fixtureBufferCache;
  delete globalThis.__fixtureSmallPool;
  return file;
}

const file = writeSnapshot();
const STORE = 'system / JSArrayBufferData';

function stores(snap) {
  const out = [];
  snap.nodes.forEach(n => {
    if (n.name === STORE && n.hasPathEdge) out.push(n);
  });
  return out;
}

test('a backing store is owned past its ArrayBuffer and typed-array view', async () => {
  await withSnapshotAt(file, snap => {
    const big = stores(snap).filter(n => n.self_size >= BIG);
    assert.equal(big.length, 12);
    for (const n of big) {
      const owner = nearestOwner(n);
      assert.equal(owner?.node.name, 'BufferCacheFixture');
      assert.equal(heldVia(n), 'BufferCacheFixture.buffers');
    }
    const small = stores(snap).find(n => n.self_size === SMALL);
    assert.ok(small);
    assert.match(heldVia(small), /\.__fixtureSmallPool$/);
  });
});

test('largest + bytes ranks the few big buffers first; count ranks the many', async () => {
  await withSnapshotAt(file, snap => {
    const all = stores(snap);
    const fixture = all.filter(
      n => n.self_size >= BIG || (n.self_size >= SMALL && n.self_size < 4096),
    );
    const byCount = cohortOwners(snap, fixture, {top: 2});
    assert.match(byCount.rows[0].heldVia, /__fixtureSmallPool/);
    const byBytes = cohortOwners(snap, fixture, {top: 2, order: 'bytes'});
    assert.equal(byBytes.rows[0].heldVia, 'BufferCacheFixture.buffers');
    assert.equal(byBytes.rows[0].count, 12);
    assert.ok(byBytes.rows[0].instanceBytes >= 12 * BIG);
    assert.ok(byBytes.rows[0].instanceBytes / byBytes.sampledBytes > 0.8);
    const top = largestFirst(all, 12);
    assert.ok(top.every(n => n.self_size >= BIG));
  });
});

class TwoEdgeHolderFixture {
  constructor() {
    this.pool = Array.from({length: 300}, (_, i) => new ArrayBuffer(SMALL + i));
    this.cache = Array.from(
      {length: 12},
      (_, i) => new Uint8Array(new ArrayBuffer(BIG + 64 + i)),
    );
  }
}

test('order: bytes names the edge that holds the most bytes in Held via', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-via-'));
  globalThis.__fixtureTwoEdgeHolder = new TwoEdgeHolderFixture();
  const two = v8.writeHeapSnapshot(path.join(dir, 'two.heapsnapshot'));
  delete globalThis.__fixtureTwoEdgeHolder;
  try {
    await withSnapshotAt(two, snap => {
      const held = stores(snap).filter(
        n => nearestOwner(n)?.node.name === 'TwoEdgeHolderFixture',
      );
      assert.equal(held.length, 312);
      const byBytes = cohortOwners(snap, held, {top: 1, order: 'bytes'});
      assert.equal(byBytes.rows[0].heldVia, 'TwoEdgeHolderFixture.cache');
      assert.equal(byBytes.rows[0].moreHolders, 1);
      const byCount = cohortOwners(snap, held, {top: 1});
      assert.equal(byCount.rows[0].heldVia, 'TwoEdgeHolderFixture.pool');
    });
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('spreadSample keeps every node up to n, else spreads n over the ids', () => {
  const nodes = Array.from({length: 10}, (_, i) => ({id: 10 - i}));
  assert.equal(spreadSample(nodes, 20).length, 10);
  const five = spreadSample(nodes, 5).map(n => n.id);
  assert.deepEqual(five, [1, 3, 5, 7, 9]);
});

test('memlab_cohort_owners answers "who holds these buffers" by bytes', async () => {
  const run = handlerOf(registerCohortOwners);
  const text = textOf(
    await run({
      snapshot: file,
      classes: [STORE],
      select: 'largest',
      order: 'bytes',
      n: 12,
      top: 3,
    }),
  );
  assert.match(text, /12 largest of \d+/, text);
  assert.match(text, /rows ranked by instance bytes/, text);
  assert.match(text, /Tallied instances retain [\d.]+ MB of the class's/, text);
  const firstRow = text
    .split('\n')
    .find(l => l.startsWith('| `') && !l.startsWith('| `Owner'));
  assert.ok(firstRow, text);
  assert.match(firstRow, /`BufferCacheFixture\.buffers`/);
  assert.match(firstRow, /\|\s*12 \(100%\)\s*\|\s*[\d.]+ MB\s*\|\s*100%\s*\|/);
  assert.match(firstRow, /global:__fixtureBufferCache/);
});

test('the default stays newest + count: the small pool wins', async () => {
  const run = handlerOf(registerCohortOwners);
  const text = textOf(
    await run({snapshot: file, classes: [STORE], n: 100, top: 2}),
  );
  assert.match(text, /100 newest of \d+/, text);
  assert.doesNotMatch(text, /ranked by instance bytes/);
  assert.match(text, /__fixtureSmallPool/);
  assert.doesNotMatch(text, /BufferCacheFixture\.buffers/);
});

test('select: "all" tallies everything up to n, and says when it capped', async () => {
  const run = handlerOf(registerCohortOwners);
  const every = textOf(
    await run({
      snapshot: file,
      classes: [STORE],
      select: 'all',
      order: 'bytes',
      n: 50000,
    }),
  );
  assert.match(every, /### `system \/ JSArrayBufferData` — all \d+/, every);
  assert.match(every, /\(100%\)\./);
  const capped = textOf(
    await run({snapshot: file, classes: [STORE], select: 'all', n: 20}),
  );
  assert.match(capped, /20 of \d+, spread evenly — capped at `n`/, capped);
});

test('memlab_tools finds cohort_owners for "top holders of class X"', async () => {
  const run = handlerOf(registerToolsIndex);
  for (const question of ['top holders of class', 'who holds these buffers']) {
    const text = textOf(await run({question}));
    assert.match(text, /`memlab_cohort_owners`/, `${question}: ${text}`);
  }
});

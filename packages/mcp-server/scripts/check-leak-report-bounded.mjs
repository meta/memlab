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
 * `memlab_leak_report` reads `memlab_bound_evidence` on the newest instance
 * of a row that would be a LEAK candidate: a class held by an LRU or a capped
 * collection reads "bounded by design", not a leak candidate.
 *
 *   npm run build-pkg && node scripts/check-leak-report-bounded.mjs
 *
 * Runs against the BUILT dist/, on heap snapshots of this process.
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
if (!fs.existsSync(path.join(dist, 'tools/leak-report.js'))) {
  console.error('check-leak-report-bounded: dist/ is missing; build first.');
  process.exit(1);
}
const {registerLeakReport} = await import(
  pathToFileURL(path.join(dist, 'tools/leak-report.js')).href
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-report-bounded-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class LruEntryFixture {}
class UnboundedEntryFixture {}

function writeRound() {
  const lru = {map: new Map(), head: null, tail: null};
  const plain = [];
  const paths = [0, 60, 120, 180, 180].map((count, i) => {
    while (lru.map.size < count) {
      const e = new LruEntryFixture();
      lru.map.set(lru.map.size, e);
      lru.head ??= e;
      lru.tail = e;
    }
    while (plain.length < count) plain.push(new UnboundedEntryFixture());
    globalThis.__boundedFixture = {lru, plain};
    return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
  });
  delete globalThis.__boundedFixture;
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({
      rungs: paths
        .slice(0, 4)
        .map((p, i) => ({index: i, path: p, cycles: i * 10})),
      settle_rung: {path: paths[4], after_rung_index: 3},
    }),
  );
}
writeRound();

test('a class an LRU holds is bounded by design, not a leak candidate', async () => {
  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const result = await handler(
    schema.parse({
      run_dir: dir,
      auto_baseline: false,
      compact: false,
      limit: 100,
    }),
    {},
  );
  const text = result.content.map(c => c.text ?? '').join('\n');
  const row = name =>
    text.split('\n').find(l => l.startsWith(`| ${name}`)) ?? '';
  assert.match(row('LruEntryFixture'), /bounded by design — LRU shape/, text);
  assert.doesNotMatch(row('LruEntryFixture'), /LEAK candidate/);
  assert.match(row('UnboundedEntryFixture'), /LEAK candidate/, text);
  assert.match(text, /1 BOUNDED BY DESIGN/);
});

const {documentSlotChain} = await import(
  pathToFileURL(path.join(dist, 'tools/leak-report.js')).href
);

/** A target-first chain of fake nodes: [[name, type, edge, edgeType], …]. */
function chainOf(target, hops) {
  let cur = {id: 1, name: target[0], type: target[1], hasPathEdge: false};
  const first = cur;
  hops.forEach(([name, type, edge, edgeType], i) => {
    const from = {id: i + 2, name, type, hasPathEdge: false};
    cur.hasPathEdge = true;
    cur.pathEdge = {fromNode: from, name_or_index: edge, type: edgeType};
    cur = from;
  });
  return first;
}

test("a native node held only through the document's internal slots is named so", () => {
  const held = chainOf(
    ['ReadableByteStreamController', 'native'],
    [
      ['InternalNode', 'native', '3', 'element'],
      ['InternalNode', 'native', '10', 'element'],
      ['InternalNode', 'native', '7', 'element'],
      ['HTMLDocument', 'native', '26', 'element'],
    ],
  );
  assert.equal(
    documentSlotChain(held),
    'HTMLDocument → InternalNode[26] → InternalNode[7] → InternalNode[10] → [3] ReadableByteStreamController',
  );
  // A JS object on the path is an owner a fix can change.
  const owned = chainOf(
    ['ReadableByteStreamController', 'native'],
    [
      ['Object', 'object', 'stream', 'property'],
      ['HTMLDocument', 'native', '26', 'element'],
    ],
  );
  assert.equal(documentSlotChain(owned), null);
  assert.equal(documentSlotChain(chainOf(['Object', 'object'], [])), null);
});

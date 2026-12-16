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
 * `memlab_largest_objects({roll_up: "owner"})` sums the retained size of the
 * largest objects by owner family, each counted once: what an async-local
 * store holds is one `request store` row even though its path starts at a
 * global, and a shared global's payload is its own row.
 *
 *   npm run build-pkg && node scripts/check-largest-owner-rollup.mjs
 *
 * Runs against the BUILT dist/, on a heap snapshot of this process.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {AsyncLocalStorage} from 'async_hooks';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'largest-objects.js'))) {
  console.error('check-largest-owner-rollup: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerLargestObjects, ownerRollUp} = await load(
  'tools/largest-objects.js',
);
const {withSnapshotAt} = await load('snapshot-borrow.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'largest-rollup-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class RollupRequestStoreFixture {
  constructor(n) {
    this.rows = Array.from({length: 4000}, (_, i) => ({
      text: `request-${n}-${i}-${'r'.repeat(60)}`,
    }));
  }
}
class RollupSharedFixture {
  constructor() {
    this.rows = Array.from({length: 6000}, (_, i) => ({
      text: `shared-${i}-${'s'.repeat(60)}`,
    }));
  }
}
// Three request stores, each kept by a pending timer started inside it.
const als = new AsyncLocalStorage();
const timers = [0, 1, 2].map(n =>
  als.run(new RollupRequestStoreFixture(n), () => setTimeout(() => {}, 1e8)),
);
globalThis.__rollupSharedFixture = new RollupSharedFixture();
const file = v8.writeHeapSnapshot(path.join(dir, 'rollup.heapsnapshot'));
for (const t of timers) clearTimeout(t);
delete globalThis.__rollupSharedFixture;

let schema;
let handler;
registerLargestObjects({
  tool: (_name, _description, shape, cb) => {
    schema = z.object(shape);
    handler = cb;
  },
});

test('request stores roll up into one row; a shared global is its own', async () => {
  const res = await withSnapshotAt(file, () =>
    handler(schema.parse({roll_up: 'owner'})),
  );
  const text = res.content.map(c => c.text).join('\n');
  assert.notEqual(res.isError, true, text);
  assert.match(
    text,
    /^Retained size by owner family, over the largest 2,000 objects/m,
  );
  const rows = res.structuredContent.roll_up;
  const store = rows.find(r => r.family === 'request store (async-local)');
  assert.ok(store, text);
  assert.ok(store.objects >= 3, JSON.stringify(store));
  const shared = rows.find(r => r.family === 'shared global');
  assert.ok(shared, text);
  assert.ok(
    shared.owners.some(o => o.owner === 'global:__rollupSharedFixture'),
    JSON.stringify(shared),
  );
  // Each store and the shared payload are counted once, not per nested row.
  const storeBytes = store.retained;
  assert.ok(storeBytes > 3 * 4000 * 60, String(storeBytes));
  assert.ok(storeBytes < 3 * 4000 * 400, String(storeBytes));
  assert.match(text, /\| request store \(async-local\) \|/);
});

test('bytes moved to another family leave the owner whose row counts them', () => {
  const node = (id, retainedSize, dominatorNode, family, owner) => ({
    id,
    retainedSize,
    dominatorNode,
    fam: {family, owner},
  });
  const roll = candidates =>
    Object.fromEntries(
      ownerRollUp(null, candidates, n => n.fam).map(r => [
        r.family,
        {
          retained: r.retained,
          owners: Object.fromEntries(r.owners.map(o => [o.owner, o.retained])),
        },
      ]),
    );
  // The holder of the moved object is itself counted with its ancestor.
  const a = node(1, 1000, null, 'module', 'module:a');
  const h = node(2, 600, a, 'module', 'module:h');
  const c = node(3, 400, h, 'request store', 'store');
  assert.deepEqual(roll([a, h, c]), {
    module: {retained: 600, owners: {'module:a': 600}},
    'request store': {retained: 400, owners: {store: 400}},
  });
  // Equal retained sizes: the nested object may come first.
  const top = node(4, 500, null, 'module', 'module:t');
  const inner = node(5, 500, top, 'request store', 'store');
  assert.deepEqual(roll([inner, top]), {
    'request store': {retained: 500, owners: {store: 500}},
    module: {retained: 0, owners: {'module:t': 0}},
  });
});

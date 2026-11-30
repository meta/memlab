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
 * Unit tests for `objectUrlCountsFromIndex` (tools/object-urls.ts): a rung's
 * sidecar index answers the ladder counts of `memlab_object_urls` without
 * the graph, and agrees with the graph walk on a real snapshot.
 *
 *   npm run build-pkg && npm run test-units
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import v8 from 'v8';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'object-urls.js'))) {
  console.error(
    'check-object-urls: dist/tools/object-urls.js is missing; build first.',
  );
  process.exit(1);
}
const {countObjectUrls, objectUrlCountsFromIndex} = await import(
  pathToFileURL(path.join(dist, 'tools', 'object-urls.js')).href
);
const {buildSnapshotIndex, normalizeClassName} = await import(
  pathToFileURL(path.join(dist, 'snapshot-index.js')).href
);

test('blob strings, wrappers and register entries come from the index', () => {
  const index = {
    classes: {
      'string::blob:https://x/1': [2, 80],
      'string::blob:https://x/2': [1, 40],
      'sliced string::blob:https://x/1': [1, 20],
      'string::https://x/not-a-blob': [5, 100],
      'object::Blob': [3, 96],
      'native::Blob': [1, 32],
      'object::File': [2, 64],
      'object::Object': [100, 3200],
    },
    edgeNames: {
      'blob:https://x/1': {property: 1},
      'blob:https://x/2': {property: 1, internal: 4},
      size: {property: 9},
    },
  };
  const c = objectUrlCountsFromIndex(index);
  assert.equal(c.blobStrings, 4);
  assert.equal(c.uniqueBlobUrls, 2);
  assert.equal(c.blobs, 4);
  assert.equal(c.files, 2);
  assert.equal(c.registerEntries, 2);
  assert.equal(c.holders.size, 0);
});

test('the index and the graph walk agree on a real snapshot', async () => {
  const urls = Array.from({length: 25}, (_, i) =>
    JSON.parse(JSON.stringify(`blob:https://example.test/${i}`)),
  );
  globalThis.__objectUrlsFixture = {
    urls,
    register: Object.fromEntries(urls.slice(0, 10).map(u => [u, {type: 'x'}])),
  };
  const file = v8.writeHeapSnapshot(
    path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'object-urls-')),
      'a.heapsnapshot',
    ),
  );
  delete globalThis.__objectUrlsFixture;
  const core = (await import('@memlab/core')).default;
  const snap = await core.utils.getSnapshotFromFile(file, {
    buildNodeIdIndex: true,
    verbose: false,
  });
  const graph = countObjectUrls(snap);
  const index = objectUrlCountsFromIndex(
    buildSnapshotIndex(snap, file, normalizeClassName),
  );
  assert.ok(graph.uniqueBlobUrls >= 25, `graph saw ${graph.uniqueBlobUrls}`);
  for (const k of ['blobStrings', 'uniqueBlobUrls', 'blobs', 'files']) {
    assert.equal(index[k], graph[k], k);
  }
  assert.equal(graph.registerEntries, 10);
  assert.equal(index.registerEntries, graph.registerEntries);
});

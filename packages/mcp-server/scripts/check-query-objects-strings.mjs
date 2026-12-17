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
 * `memlab_query_objects({class_name})` matches classes, not the content of
 * strings: a bundle's source text names every class in it and ranked first by
 * size. A string type in `node_type` still selects strings by content.
 *
 *   npm run build-pkg && node scripts/check-query-objects-strings.mjs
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

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {matchObjects, textPattern} = await load('tools/query-objects.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'query-objects-strings-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class QueryStringFixture {}
globalThis.__queryStringFixture = {
  instance: new QueryStringFixture(),
  source: Buffer.from('class QueryStringFixture {} '.repeat(50)).toString(),
};
const file = v8.writeHeapSnapshot(path.join(dir, 'one.heapsnapshot'));
delete globalThis.__queryStringFixture;
const snap = await heapAnalysis.getFullHeapFromFile(file);

const types = q =>
  new Set(
    matchObjects(snap, {
      selfSize: null,
      retainedSize: null,
      ...q,
    }).map(i => snap.nodes.get(i).type),
  );

test('class_name matches no string by content', () => {
  const re = textPattern('QueryStringFixture').re;
  const found = types({className: re});
  assert.ok(found.has('object'), [...found].join(','));
  assert.ok(!found.has('string') && !found.has('concatenated string'));
  assert.ok(types({className: re, nodeType: 'string'}).has('string'));
});

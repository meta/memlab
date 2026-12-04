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
 * A capture with numeric values gives every number node a `value` edge to a
 * string holding its text. Class censuses (snapshot-index.ts
 * `buildSnapshotIndex`, sequence-analysis.ts `buildHistogram`) count those
 * strings as one class, `(number value)`, not one class per value.
 *
 *   npm run build-pkg && node scripts/check-number-value-class.mjs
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
if (!fs.existsSync(path.join(dist, 'snapshot-index.js'))) {
  console.error('check-number-value-class: dist/snapshot-index.js is missing.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {buildSnapshotIndex, normalizeClassName, NUMBER_VALUE_CLASS} =
  await load('snapshot-index.js');
const {buildHistogram} = await load('tools/sequence-analysis.js');
const heapAnalysis = (await import('@memlab/heap-analysis')).default;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'number-value-class-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

// Heap numbers with values no string in this process has.
globalThis.__numberValueFixture = Array.from({length: 300}, (_, i) => ({
  ratio: 0.123456789 + i / 7919,
}));
const file = v8.writeHeapSnapshot(path.join(dir, 'numbers.heapsnapshot'), {
  exposeNumericValues: true,
});
const snapshot = await heapAnalysis.getFullHeapFromFile(file);
const sample = String(0.123456789 + 1 / 7919);

for (const [name, classesOf] of [
  [
    'the sidecar index',
    () =>
      new Map(
        Object.entries(
          buildSnapshotIndex(snapshot, file, normalizeClassName).classes,
        ),
      ),
  ],
  ['the class histogram', () => buildHistogram(snapshot).hist],
]) {
  test(`${name} counts number values as one class`, () => {
    const classes = classesOf();
    assert.equal(classes.has(`string::${sample}`), false, sample);
    const bucket = classes.get(NUMBER_VALUE_CLASS);
    const count = Array.isArray(bucket) ? bucket[0] : bucket?.count;
    assert.ok(count >= 300, `${NUMBER_VALUE_CLASS}: ${count}`);
  });
}

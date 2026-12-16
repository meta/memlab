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
 * `memlab_eval`'s `helpers.parallelArrays()` groups arrays holding the same
 * number of records of one shape: independent parses share no element, two
 * views of one parse share all of them, and each array names its holder.
 *
 *   npm run build-pkg && node scripts/check-eval-parallel-arrays.mjs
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
if (!fs.existsSync(path.join(dist, 'tools', 'eval.js'))) {
  console.error('check-eval-parallel-arrays: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {runEval} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-parallel-arrays-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

/** One parse of the same 157 records: new objects every time. */
const parse = () =>
  Array.from({length: 157}, (_, i) => ({
    parallelFixtureId: i,
    title: `title-${i}-${'x'.repeat(40)}`,
  }));
const once = Array.from({length: 131}, (_, i) => ({
  parallelFixtureId: i,
  body: `body-${i}`,
}));
globalThis.__parallelArraysFixture = {
  gens: [parse(), parse(), parse()],
  views: {a: once, b: [...once]},
};
const file = v8.writeHeapSnapshot(path.join(dir, 'parallel.heapsnapshot'));
delete globalThis.__parallelArraysFixture;

async function evalOn(code) {
  let value;
  const r = await withSnapshotAt(file, () =>
    runEval({
      code,
      onResult: x => {
        value = x;
      },
    }),
  );
  return {
    value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)),
    text: r.content.map(c => c.text).join('\n'),
    isError: r.isError === true,
  };
}

test('independent parses share no element; two views of one share all', async () => {
  const {value, text, isError} = await evalOn(
    'result = helpers.parallelArrays({limit: 50});',
  );
  assert.equal(isError, false, text);
  const gens = value.find(g => g.length === 157 && /\{title\}/.test(g.shape));
  assert.ok(gens, JSON.stringify(value));
  assert.equal(gens.arrays.length, 3);
  assert.equal(gens.sharedElements, 0);
  for (const a of gens.arrays) {
    assert.match(a.holder, /__parallelArraysFixture/);
    assert.ok(a.retained > 0);
  }
  assert.equal(
    gens.retained,
    gens.arrays.reduce((s, a) => s + a.retained, 0),
  );
  const views = value.find(g => g.length === 131 && /\{body\}/.test(g.shape));
  assert.ok(views, JSON.stringify(value));
  assert.equal(views.arrays.length, 2);
  assert.equal(views.sharedElements, 131);
});

test('minLength leaves shorter arrays out', async () => {
  const {value, text, isError} = await evalOn(
    'result = helpers.parallelArrays({minLength: 140, limit: 50}).map(g => g.length);',
  );
  assert.equal(isError, false, text);
  assert.ok(value.includes(157), JSON.stringify(value));
  assert.ok(!value.includes(131), JSON.stringify(value));
});

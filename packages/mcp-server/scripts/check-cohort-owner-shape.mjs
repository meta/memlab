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
 * `memlab_cohort_owners({shape: true})`: each owner row's instances counted
 * on every rung, with a growth Shape, so a table built once (lazily, after
 * the first rung) reads `step→flat` and the collection that grows every
 * cycle reads `linear`.
 *
 *   npm run build-pkg && node scripts/check-cohort-owner-shape.mjs
 *
 * Runs against the BUILT dist/. The rungs are real heap snapshots of this
 * process.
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
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerCohortOwners, ownerShapeCell} = await load(
  'tools/cohort-owners.js',
);
const {growthShape} = await load('ladder-shape.js');

const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

let handler;
let shape;
registerCohortOwners({
  tool: (_name, _description, schema, cb) => {
    shape = schema;
    handler = cb;
  },
});
const run = async args =>
  (await handler(z.object(shape).parse(args))).content
    .map(c => c.text ?? '')
    .join('\n');

class OwnerShapeFixture {
  constructor(i) {
    this.i = i;
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-owner-shape-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

// Four rungs: a lazily built table filled once between rung 0 and rung 1,
// and a Set that gains 100 instances before every rung.
globalThis.__fixtureGrowing = new Set();
const rungs = [];
for (let r = 0; r < 4; r++) {
  if (r === 1) {
    globalThis.__fixtureLazy = new Map();
    for (let i = 0; i < 400; i++) {
      globalThis.__fixtureLazy.set(i, new OwnerShapeFixture(i));
    }
  }
  for (let i = 0; i < 100; i++) {
    globalThis.__fixtureGrowing.add(new OwnerShapeFixture(1000 + r * 100 + i));
  }
  const file = v8.writeHeapSnapshot(
    path.join(dir, `rung_0${r}_c${r * 10}.heapsnapshot`),
  );
  rungs.push({index: r, path: file, cycles: r * 10});
}
delete globalThis.__fixtureLazy;
delete globalThis.__fixtureGrowing;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({rungs, totals: {cycles: 30}}),
);

test('ownerShapeCell prints the shape and the count per rung', () => {
  assert.equal(
    ownerShapeCell(growthShape([0, 400, 400, 400]), [0, 400, 400, 400], false),
    'step→flat (0 → 400 → 400 → 400)',
  );
});

test('a lazily built table reads step→flat, a per-cycle grower linear', async () => {
  const text = await run({
    run_dir: dir,
    classes: ['OwnerShapeFixture'],
    select: 'all',
    n: 5000,
    shape: true,
  });
  assert.match(text, /Shape \(instances per rung\)/);
  const row = label => text.split('\n').find(l => l.includes(`\`${label}\``));
  assert.match(
    row('global:__fixtureLazy') ?? text,
    /step→flat \(0 → 40\d → 40\d → 40\d\)/,
  );
  assert.match(
    row('global:__fixtureGrowing') ?? text,
    /linear \(no settle\) \(10\d → 20\d → 30\d → 40\d\)/,
  );
});

test('without shape the table is unchanged; shape needs run_dir', async () => {
  const text = await run({run_dir: dir, classes: ['OwnerShapeFixture']});
  assert.doesNotMatch(text, /Shape \(instances per rung\)/);
  const refused = await run({
    snapshot: rungs[3].path,
    classes: ['OwnerShapeFixture'],
    shape: true,
  });
  assert.match(refused, /pass `run_dir`/);
});

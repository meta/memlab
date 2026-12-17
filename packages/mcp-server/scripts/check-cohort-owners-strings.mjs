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
 * `memlab_cohort_owners` explains a string row by its whole value (its
 * copies, tallied by owner) instead of answering "0 of 0", keeps strings
 * out of a class that has objects, says when a name matches nothing (a
 * clipped one above all), and reads numbered owner labels (`…__7`, `…__8`)
 * as one owner.
 *
 *   npm run build-pkg && node scripts/check-cohort-owners-strings.mjs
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
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {collapseNumberedLabel} = await load('cohort-owners.js');
const {registerCohortOwners} = await load('tools/cohort-owners.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-owners-strings-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

const VALUE = 'cohort-string-fixture-'.repeat(3);

class StringHolderFixture {
  constructor() {
    // A fresh flat copy each time, not one shared or interned string.
    this.text = Buffer.from(VALUE).toString();
  }
}
globalThis.__cohortStringFixture = Array.from(
  {length: 50},
  () => new StringHolderFixture(),
);
const file = v8.writeHeapSnapshot(path.join(dir, 'one.heapsnapshot'));
delete globalThis.__cohortStringFixture;

let shape;
let handler;
registerCohortOwners({
  tool: (_n, _d, s, cb) => {
    shape = s;
    handler = cb;
  },
});
const call = async args =>
  (await handler(z.object(shape).parse(args), {})).content
    .map(c => c.text ?? '')
    .join('\n');

test('a string row is explained by its whole value', async () => {
  const text = await call({snapshot: file, classes: [VALUE]});
  assert.doesNotMatch(text, /0 newest of 0/, text);
  assert.match(text, /\d+ newest of \d+/);
  assert.match(text, /StringHolderFixture/);
});

test('a class is not mixed with strings that spell its name', async () => {
  // The 50 instances and their constructor; not the interned name string.
  const text = await call({snapshot: file, classes: ['StringHolderFixture']});
  assert.match(text, /`StringHolderFixture` — \d+ newest of 51\b/, text);
});

test('a name that matches nothing says so; a clipped one says why', async () => {
  const clipped = await call({
    snapshot: file,
    classes: ['NoSuchClassAnywhere…'],
  });
  assert.match(clipped, /this name is clipped/);
  const absent = await call({snapshot: file, classes: ['NoSuchClassAnywhere']});
  assert.match(absent, /No instance of this class in the snapshot/);
});

test('numbered owner labels collapse to one', () => {
  assert.equal(
    collapseNumberedLabel('global:__weakRef__Name__7'),
    'global:__weakRef__Name__<n>',
  );
  assert.equal(
    collapseNumberedLabel('module:__weakRef__Name__12.cache'),
    'module:__weakRef__Name__<n>.cache',
  );
  assert.equal(
    collapseNumberedLabel('module:Store.items'),
    'module:Store.items',
  );
  assert.equal(collapseNumberedLabel('global:v2__x'), 'global:v2__x');
});

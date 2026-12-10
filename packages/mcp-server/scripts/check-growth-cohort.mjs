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
 * `memlab_growth_cohort` selects unnamed nodes (`class_name: ""` with
 * `node_type`, or the leak report's `(unnamed closure)` label) and groups the
 * cohort by source module, with each module's growth over a baseline rung.
 *
 *   npm run build-pkg && node scripts/check-growth-cohort.mjs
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
if (!fs.existsSync(path.join(dist, 'tools/growth-cohort.js'))) {
  console.error('check-growth-cohort: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerGrowthCohort, readSelector, sourceModuleLabels} = await load(
  'tools/growth-cohort.js',
);
const {registerLoadSnapshot} = await load('tools/load-snapshot.js');

async function callTool(register, input) {
  let reg;
  register({tool: (...args) => (reg = args)});
  const shape = reg.find(
    a =>
      a != null &&
      typeof a === 'object' &&
      Object.values(a).some(v => v?._def != null),
  );
  const res = await reg.at(-1)(z.object(shape ?? {}).parse(input));
  return res.content.map(c => c.text).join('\n');
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-cohort-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

const rungs = [20, 220].map((count, i) => {
  globalThis.__cohortAnon = Array.from({length: count}, (_, j) => () => j);
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
delete globalThis.__cohortAnon;

test('the leak report label of an unnamed class selects it', () => {
  assert.deepEqual(readSelector('(unnamed closure)', undefined), {
    className: '',
    nodeType: 'closure',
    unnamed: true,
  });
  assert.equal(readSelector('', 'closure').unnamed, true);
  assert.equal(readSelector('', undefined).unnamed, false);
  assert.equal(readSelector('Foo', 'closure').unnamed, false);
});

test('anonymous closures grouped by source module, with growth over the baseline', async () => {
  await callTool(registerLoadSnapshot, {file_path: rungs[1], quiet: true});
  const text = await callTool(registerGrowthCohort, {
    class_name: '',
    node_type: 'closure',
    group_by: 'source_module',
    baseline_path: rungs[0],
    cohort: 200,
  });
  assert.match(text, /Selector: unnamed nodes, type `closure`/, text);
  assert.match(text, /### Newest instances by source module/, text);
  const row = text
    .split('\n')
    .find(l => /script check-growth-cohort\.mjs/.test(l));
  assert.ok(row != null, text);
  // `| module | newest | share | now | baseline | Δ | …`: this file made 200
  // more anonymous closures than at baseline.
  const delta = Number(row.split('|')[6].trim().replace(/[+,]/g, ''));
  assert.ok(delta >= 200, row);
  const refused = await callTool(registerGrowthCohort, {class_name: ''});
  assert.match(refused, /`class_name: ""` with `node_type`/);
});

test('two scripts with one file name are two source_module rows', async () => {
  const made = [];
  for (const [sub, count] of [
    ['app', 120],
    ['vendor', 60],
  ]) {
    fs.mkdirSync(path.join(dir, sub));
    const file = path.join(dir, sub, 'index.mjs');
    fs.writeFileSync(file, 'export const make = n => () => n;\n');
    const {make} = await import(pathToFileURL(file).href);
    for (let i = 0; i < count; i++) made.push(make(i));
  }
  globalThis.__cohortTwoScripts = made;
  const rung = v8.writeHeapSnapshot(path.join(dir, 'two-scripts.heapsnapshot'));
  delete globalThis.__cohortTwoScripts;
  await callTool(registerLoadSnapshot, {file_path: rung, quiet: true});
  const text = await callTool(registerGrowthCohort, {
    class_name: '',
    node_type: 'closure',
    group_by: 'source_module',
    cohort: 1000,
    top: 20,
  });
  const newest = sub => {
    const row = text
      .split('\n')
      .find(l => l.includes(`/${sub}/index.mjs`) && l.startsWith('|'));
    assert.ok(row != null, text);
    return Number(row.split('|')[2].trim().replace(/,/g, ''));
  };
  // Each file's own `make` arrow is one more anonymous closure of it.
  assert.equal(newest('app'), 121);
  assert.equal(newest('vendor'), 61);
});

test('long same-named script URLs that share their end still read apart', () => {
  const tail = `/static/${'x'.repeat(80)}/bundle.js`;
  const keys = [
    `\u0000https://a.example.com${tail}`,
    `\u0000https://b.example.com${tail}`,
    'SomeModule',
  ];
  const labels = sourceModuleLabels(keys);
  assert.equal(new Set(labels.values()).size, 3, [...labels.values()]);
  assert.match(labels.get(keys[0]), /^script https:\/\/a\.example\.com/);
  assert.equal(labels.get('SomeModule'), 'SomeModule');
  // Same start and end: told apart by a short hash of the whole URL.
  const mid = [
    `\u0000https://cdn.example.com/${'a'.repeat(40)}/one/${'y'.repeat(60)}/bundle.js`,
    `\u0000https://cdn.example.com/${'a'.repeat(40)}/two/${'y'.repeat(60)}/bundle.js`,
  ];
  const hashed = sourceModuleLabels(mid);
  assert.equal(new Set(hashed.values()).size, 2, [...hashed.values()]);
  assert.match(hashed.get(mid[0]), / #[0-9a-f]{6}$/);
});

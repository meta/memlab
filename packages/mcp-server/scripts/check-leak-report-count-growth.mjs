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
 * `memlab_leak_report` always appends "Count growth (all sizes)": classes
 * whose instance count rises linearly that the size-ranked table does not
 * list, however small they are and however few instances they add.
 *
 *   npm run build-pkg && node scripts/check-leak-report-count-growth.mjs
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
  console.error(
    'check-leak-report-count-growth: dist/ is missing; build first.',
  );
  process.exit(1);
}
const {registerLeakReport, countGrowthLines} = await import(
  pathToFileURL(path.join(dist, 'tools/leak-report.js')).href
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-report-count-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

class BigEntryFixture {
  constructor() {
    this.payload = new Array(64).fill(0);
  }
}
class SmallLeakFixture {}
class StepOnceFixture {}

const held = {big: [], small: [], step: []};
const paths = [0, 1, 2, 3].map(i => {
  while (held.big.length < i * 100) held.big.push(new BigEntryFixture());
  // Ten per rung, 1 per cycle: under the default count floor of 50.
  while (held.small.length < i * 10) held.small.push(new SmallLeakFixture());
  while (held.step.length < (i > 0 ? 40 : 0)) {
    held.step.push(new StepOnceFixture());
  }
  globalThis.__countGrowthFixture = held;
  return v8.writeHeapSnapshot(path.join(dir, `rung_0${i}.heapsnapshot`));
});
delete globalThis.__countGrowthFixture;
fs.writeFileSync(
  path.join(dir, 'run.json'),
  JSON.stringify({
    rungs: paths.map((p, i) => ({index: i, path: p, cycles: i * 10})),
  }),
);

async function report(args) {
  let schema;
  let handler;
  registerLeakReport({
    tool: (_name, _description, shape, cb) => {
      schema = z.object(shape);
      handler = cb;
    },
  });
  const result = await handler(
    schema.parse({run_dir: dir, auto_baseline: false, ...args}),
    {},
  );
  return result.content.map(c => c.text ?? '').join('\n');
}

function section(text) {
  const at = text.indexOf('### Count growth (all sizes)');
  if (at < 0) return '';
  const rest = text.slice(at + 1);
  const end = rest.search(/\n#{1,3} /);
  return end < 0 ? rest : rest.slice(0, end);
}

test('a small linear grower outside the size cut is listed by count', async () => {
  const text = await report({compact: false, limit: 100});
  const counts = section(text);
  assert.ok(counts !== '', text);
  const row = counts.split('\n').find(l => l.startsWith('| SmallLeakFixture'));
  assert.ok(row != null, counts);
  assert.match(row, /0 · 10 · 20 · 30/);
  assert.match(row, /\+1\.00/);
  assert.match(row, /1\.000/);
  // Listed in the size-ranked table, so not repeated.
  assert.ok(text.split('\n').some(l => l.startsWith('| BigEntryFixture')));
  assert.doesNotMatch(counts, /\| BigEntryFixture/);
  // A step is not a line.
  assert.doesNotMatch(counts, /StepOnceFixture/);
});

test('the section survives compact output', async () => {
  const text = await report({compact: true, limit: 100});
  assert.match(section(text), /\| SmallLeakFixture/, text);
});

test('the section is capped and says how many it left out', () => {
  const growers = Array.from({length: 35}, (_, i) => ({
    key: `object::C${i}`,
    type: 'object',
    name: `C${i}`,
    counts: [0, 1, 2],
    slope: 1,
    r2: 1,
    netSize: 32,
    artifact: null,
  }));
  const lines = countGrowthLines(growers, new Set(['object::C0']), true, false)
    .join('\n')
    .split('\n');
  assert.equal(lines.filter(l => /^\| C\d/.test(l)).length, 30);
  assert.ok(!lines.some(l => /^\| C0 /.test(l)));
  assert.match(lines.at(-1), /… 4 more linear count grower/);
  assert.deepEqual(countGrowthLines([], new Set(), true, false), []);
});

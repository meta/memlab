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
 * `memlab_eval` table results (tools/eval.ts `renderTableResult`): a
 * `{table: rows, total}` result prints as one compact markdown table under
 * "showing N of total", with only the rows that fit `max_result_bytes`.
 *
 *   npm run build-pkg && node scripts/check-eval-table.mjs
 *
 * Runs against the BUILT dist/, on a real heap snapshot of this process.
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
  console.error(
    'check-eval-table: dist/tools/eval.js is missing; build first.',
  );
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {renderTableResult, runEval} = await load('tools/eval.js');
const {withSnapshotAt} = await load('snapshot-borrow.js');
const core = (await import('@memlab/core')).default;
core.config.errorHandling = core.ErrorHandling.Throw;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-table-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));
const file = v8.writeHeapSnapshot(path.join(dir, 'table.heapsnapshot'));

async function evalText(args) {
  const r = await withSnapshotAt(file, () =>
    runEval({spill: 'eval', max_result_bytes: 8192, ...args}),
  );
  return r.content.map(c => c.text).join('\n');
}

test('rows render as a compact table with the population total', () => {
  const t = renderTableResult(
    {
      table: [
        {cls: 'A', count: 3},
        {cls: 'B|C', count: 1, note: 'x'},
      ],
      total: 40,
    },
    4096,
  );
  assert.equal(t.shown, 2);
  assert.equal(
    t.text,
    [
      '**showing 2 of 40 row(s)**',
      '',
      '|cls|count|note|',
      '|---|--:|---|',
      '|A|3||',
      '|B\\|C|1|x|',
    ].join('\n'),
  );
});

test('columns fix the order, array rows are read by position', () => {
  const t = renderTableResult(
    {table: [['a', 1, {deep: true}]], columns: ['name', 'n', 'extra']},
    4096,
  );
  assert.match(
    t.text,
    /\|name\|n\|extra\|\n\|---\|--:\|---\|\n\|a\|1\|\{"deep":true\}\|/,
  );
  assert.equal(t.total, 1);
});

test('only the rows that fit the byte budget are kept', () => {
  const rows = Array.from({length: 500}, (_, i) => ({id: i, name: `row-${i}`}));
  const t = renderTableResult({table: rows, total: 9000}, 1024);
  assert.ok(t.shown > 0 && t.shown < 500, String(t.shown));
  assert.ok(Buffer.byteLength(t.text) <= 1024);
  assert.match(t.text, new RegExp(`^\\*\\*showing ${t.shown} of 9,000 row`));
});

test('other values are not tables', () => {
  assert.equal(renderTableResult({table: [1, 2]}, 4096), null);
  assert.equal(renderTableResult({table: [], other: 1}, 4096), null);
  assert.equal(renderTableResult([{a: 1}], 4096), null);
  assert.equal(renderTableResult({rows: [{a: 1}]}, 4096), null);
});

test('memlab_eval prints a {table, total} result as the table', async () => {
  const text = await evalText({
    code: 'result = {table: helpers.classCounts({minCount: 1}).slice(0, 3).map(r => ({name: r.name, count: r.count})), total: helpers.classCounts({minCount: 1}).length};',
  });
  assert.match(
    text,
    /\*\*showing 3 of [\d,]+ row\(s\)\*\*\n\n\|name\|count\|\n\|---\|--:\|/,
    text,
  );
  assert.doesNotMatch(text, /"table":/, text);
});

test('a clipped table says how many rows were left out', async () => {
  const text = await evalText({
    code: "result = {table: Array.from({length: 2000}, (_, i) => ({i, label: 'label-' + i}))};",
    max_result_bytes: 2048,
  });
  assert.match(text, /\*\*showing \d+ of 2,000 row\(s\)\*\*/, text);
  assert.match(
    text,
    /truncated: true — [\d,]+ of the 2,000 rows did not fit in 2,048 bytes/,
    text,
  );
  assert.match(text, /The full result \([^)]+\) is in `[^`]+`/, text);
});

test('a cut cell spills the full result and says so', async () => {
  const text = await evalText({
    code: "result = {table: [{path: 'x'.repeat(300)}, {path: 'short'}]};",
  });
  assert.match(text, /x{119}…/, text);
  assert.match(text, /1 cell\(s\) longer than 120 characters are cut/, text);
  assert.match(text, /The full result \([^)]+\) is in `[^`]+`/, text);
});

test('columns of every row that can print are headers; huge row lists are bounded', () => {
  const rows = [
    ...Array.from({length: 1500}, (_, i) => ({i})),
    {i: 1500, late: 'yes'},
  ];
  const t = renderTableResult({table: rows}, 1_000_000);
  assert.match(t.text, /\|i\|late\|/);
  const huge = Array.from({length: 2_000_000}, (_, i) => ({i}));
  const started = Date.now();
  const h = renderTableResult({table: huge}, 8192);
  assert.ok(h.shown < 3000 && h.rows === 2_000_000, String(h.shown));
  assert.ok(Date.now() - started < 5000, 'bounded by the byte budget');
});

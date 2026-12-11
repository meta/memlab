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
 * `format: "json"` on memlab_largest_objects, memlab_class_histogram and
 * memlab_diff_snapshots returns typed rows (guardrail.ts `ROW_JSON_TOOLS`),
 * and `memlab-cli --json` passes each call's `structuredContent` through as
 * `structured_content`.
 *
 *   npm run build-pkg && node scripts/check-row-json.mjs
 *
 * Runs the BUILT server through bin/memlab-cli.js, on hand-written snapshots.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import {spawnSync} from 'child_process';
import fs from 'fs';
import {after, test} from 'node:test';
import os from 'os';
import path from 'path';
import {fileURLToPath} from 'url';
import {writeTinySnapshot} from './fixtures/tiny-snapshot.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'bin', 'memlab-cli.js');
const server = path.join(here, '..', 'dist', 'index.js');
if (!fs.existsSync(server)) {
  console.error('check-row-json: dist/index.js is missing; build first.');
  process.exit(1);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-json-'));
after(() => fs.rmSync(dir, {recursive: true, force: true}));

// No real uploader: a `meta` on the PATH would make the server child record
// into, and upload, the real records directory.
const PATH_WITHOUT_UPLOADER = (process.env.PATH ?? '')
  .split(path.delimiter)
  .filter(d => d === '' || !fs.existsSync(path.join(d, 'meta')))
  .join(path.delimiter);

/** `--json` entries of one `memlab-cli call` session over `pairs`. */
function cliCalls(pairs) {
  const env = {
    ...process.env,
    MEMLAB_MCP_SERVER: server,
    PATH: PATH_WITHOUT_UPLOADER,
    MEMLAB_RECORDS_DIR: fs.mkdtempSync(path.join(dir, 'records-')),
  };
  delete env.MEMLAB_RECORD_FILE;
  delete env.MEMLAB_RECORD_UPLOAD_CMD;
  const args = pairs.flatMap(([tool, a]) => [tool, JSON.stringify(a)]);
  const res = spawnSync(process.execPath, [cli, 'call', '--json', ...args], {
    env,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  return JSON.parse(res.stdout);
}

// The store holds a record and a blob, so both are nested rows of it.
const before = writeTinySnapshot(path.join(dir, 'a.heapsnapshot'), [
  {name: '(root)', type: 'synthetic', self: 0, edges: [['store', 1]]},
  {
    name: 'FixtureStore',
    type: 'object',
    self: 100,
    edges: [
      ['a', 2],
      ['b', 3],
    ],
  },
  {name: 'FixtureRecord', type: 'object', self: 64, edges: []},
  {name: 'FixtureBlob', type: 'object', self: 9000, edges: []},
]);
const afterFile = writeTinySnapshot(path.join(dir, 'b.heapsnapshot'), [
  {
    name: '(root)',
    type: 'synthetic',
    self: 0,
    edges: [['store', 1]],
  },
  {
    name: 'FixtureStore',
    type: 'object',
    self: 100,
    edges: [
      ['a', 2],
      ['b', 3],
      ['c', 4],
    ],
  },
  {name: 'FixtureRecord', type: 'object', self: 64, edges: []},
  {name: 'FixtureRecord', type: 'object', self: 64, edges: []},
  {name: 'FixtureBlob', type: 'object', self: 50_000, edges: []},
]);

const results = cliCalls([
  ['memlab_load_snapshot', {file_path: before}],
  ['memlab_largest_objects', {format: 'json', collapse_subtrees: false}],
  ['memlab_class_histogram', {format: 'json', name_pattern: '^Fixture'}],
  [
    'memlab_diff_snapshots',
    {before, after: afterFile, format: 'json', set_active: false},
  ],
  ['memlab_largest_objects', {limit: 2}],
]);
const [, largest, histogram, diff, markdown] = results;

test('largest_objects format json: typed rows with containment', () => {
  assert.equal(largest.is_error, false, largest.text);
  const json = JSON.parse(largest.text);
  assert.equal(json.tool, 'memlab_largest_objects');
  const store = json.objects.find(o => o.name === 'FixtureStore');
  const blob = json.objects.find(o => o.name === 'FixtureBlob');
  assert.equal(typeof store.retained_size, 'number');
  assert.equal(store.retained_size, 100 + 64 + 9000);
  assert.equal(store.contained_in, null);
  assert.deepEqual(blob.contained_in, {
    rank: store.rank,
    id: store.id,
    pct: Math.floor((9000 / 9164) * 100),
  });
  assert.ok(json.pagination != null);
});

test('class_histogram format json: one typed row per class', () => {
  assert.equal(histogram.is_error, false, histogram.text);
  const json = JSON.parse(histogram.text);
  assert.equal(json.tool, 'memlab_class_histogram');
  assert.deepEqual(
    json.classes.map(c => [c.name, c.count, c.self_size]),
    [
      ['FixtureBlob', 1, 9000],
      ['FixtureStore', 1, 100],
      ['FixtureRecord', 1, 64],
    ],
  );
});

test('diff_snapshots format json: grew rows with raw byte deltas', () => {
  assert.equal(diff.is_error, false, diff.text);
  const json = JSON.parse(diff.text);
  assert.equal(json.tool, 'memlab_diff_snapshots');
  const grew = Object.fromEntries(json.grew.map(r => [r.name, r]));
  assert.equal(grew.FixtureRecord.count_delta, 1);
  assert.equal(grew.FixtureBlob.size_delta, 41_000);
  assert.equal(json.top_byte_growth[0].name, 'FixtureBlob');
});

test('memlab-cli --json carries structuredContent as structured_content', () => {
  for (const r of [largest, histogram, diff]) {
    const {tool, ...rows} = JSON.parse(r.text);
    assert.equal(tool, r.tool);
    assert.deepEqual(r.structured_content, rows, r.tool);
  }
  // A markdown answer keeps its table in `text` and its rows beside it.
  assert.match(markdown.text, /^\| @/m, markdown.text);
  assert.equal(markdown.structured_content.objects.length, 2);
  assert.equal(
    typeof markdown.structured_content.objects[0].retained_size,
    'number',
  );
});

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
 * `memlab_snapshot_header({file_paths})` (tools/snapshot-header.ts): several
 * snapshots checked for existence in one call, local paths on disk and bare
 * snapshot filenames in the remote snapshot store (a stub here), nothing
 * downloaded; `file_path` alone still peeks one header.
 *
 *   npm run build-pkg && node scripts/check-snapshot-header-exists.mjs
 *
 * Runs against the BUILT dist/.
 */
import './test-isolation.mjs';
import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'url';
import {z} from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist');
if (!fs.existsSync(path.join(dist, 'tools', 'snapshot-header.js'))) {
  console.error('check-snapshot-header-exists: dist/ is missing; build first.');
  process.exit(1);
}
const load = rel => import(pathToFileURL(path.join(dist, rel)).href);
const {registerSnapshotHeader} = await load('tools/snapshot-header.js');
const {setRemoteExistsChecker} = await load('tools/load-snapshot.js');

let shape;
let handler;
registerSnapshotHeader({
  tool: (...a) => {
    shape = a[2];
    handler = a.at(-1);
  },
});
const call = async args => {
  const r = await handler(z.object(shape).parse(args), {});
  return {text: r.content.map(c => c.text).join('\n'), isError: r.isError};
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'header-exists-'));
after(() => {
  setRemoteExistsChecker(null);
  fs.rmSync(dir, {recursive: true, force: true});
});
const present = path.join(dir, 'present.heapsnapshot');
fs.writeFileSync(present, '{"snapshot":{"node_count":1,"edge_count":0}}');

const asked = [];
setRemoteExistsChecker(async key => {
  asked.push(key);
  if (key.endsWith('uploaded-1.heapsnapshot')) return {state: 'exists'};
  if (key.endsWith('throws-1.heapsnapshot')) throw new Error('checker blew up');
  if (key.endsWith('broken-1.heapsnapshot')) {
    return {state: 'unknown', error: 'permission denied'};
  }
  return {state: 'missing'};
});

test('file_paths reports EXISTS / MISSING / UNKNOWN per file in one call', async () => {
  const {text, isError} = await call({
    file_paths: [
      present,
      path.join(dir, 'gone.heapsnapshot'),
      'uploaded-1.heapsnapshot',
      'never-1.heapsnapshot',
      'broken-1.heapsnapshot',
    ],
  });
  assert.notEqual(isError, true, text);
  assert.match(
    text,
    /^Snapshot existence \(5 file\(s\)\): 2 exist, 2 missing, 1 unknown\. Nothing was downloaded\./,
  );
  const row = name => text.split('\n').find(l => l.includes(name)) ?? '';
  assert.match(row('present.heapsnapshot'), /\| EXISTS +\| local: /);
  assert.match(row('gone.heapsnapshot'), /\| MISSING +\| local path not found/);
  assert.match(row('uploaded-1'), /\| EXISTS +\| remote snapshot store /);
  assert.match(
    row('never-1'),
    /\| MISSING +\| remote snapshot store: never uploaded, or the name is wrong/,
  );
  assert.match(
    row('broken-1'),
    /\| UNKNOWN +\| remote check failed: permission denied/,
  );
  // Only the bare filenames were asked about, each once.
  assert.equal(asked.length, 3);
});

test('an empty path, a directory, or a cached copy of the same name is not EXISTS', async () => {
  const name = `collide-${process.pid}-1.heapsnapshot`;
  const cache = path.join(
    os.tmpdir(),
    `memlab-cache-${os.userInfo().uid}`,
    'fetch',
  );
  fs.mkdirSync(cache, {recursive: true, mode: 0o700});
  const cached = path.join(cache, `memlab-${name}`);
  fs.writeFileSync(cached, '{}');
  try {
    const {text} = await call({file_paths: ['', dir, name]});
    const rows = text
      .split('\n')
      .filter(l => /^\| .*\| (EXISTS|MISSING|UNKNOWN) /.test(l));
    assert.equal(rows.length, 3, text);
    for (const r of rows) assert.match(r, /\| MISSING +\|/, text);
  } finally {
    fs.rmSync(cached, {force: true});
  }
});

test('without file_path or file_paths the call says what to pass', async () => {
  const {text, isError} = await call({});
  assert.equal(isError, true);
  assert.match(text, /Pass `file_path` to peek one snapshot, or `file_paths`/);
});

test("a check that throws is that file's UNKNOWN row; the other rows stay", async () => {
  const {text, isError} = await call({
    file_paths: [present, 'throws-1.heapsnapshot', 'uploaded-1.heapsnapshot'],
  });
  assert.ok(!isError, text);
  assert.match(text, /2 exist, 0 missing, 1 unknown/);
  assert.match(
    text,
    /\| throws-1\.heapsnapshot +\| UNKNOWN \| check failed: checker blew up +\|/,
  );
});
